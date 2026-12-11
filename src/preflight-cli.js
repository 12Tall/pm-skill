#!/usr/bin/env node

import {closeSync, constants, fstatSync, lstatSync, openSync, readSync} from 'node:fs';
import {sameFileIdentity} from './file-identity.js';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import {assessEvidenceInventory, validateEvidenceInventory} from './evidence-inventory.js';
import {assessHandoffDeclaration, createHandoffDraft, validateHandoffDeclaration} from './handoff-declaration.js';
import {
  assessConflict,
  assessHold,
  evaluateStart,
  reduceCompaction,
  reduceRun,
  validateTaskEnvelope,
} from './host-protocol.js';
import {assessExpertModules, evaluateExpertUse, expertRequestDigest, validateExpertRequest} from './expert-use.js';

const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const ERROR_MESSAGES = Object.freeze({
  INVALID_ARGUMENT: 'Invalid preflight argument or input',
  INVALID_STATE: 'Invalid preflight state',
  INTERNAL_ERROR: 'Operation failed',
});

const always = () => true;

// action -> {keys: exact own keys of a multi-argument envelope or null, call, ok: exit-0 predicate}
const ROUTES = Object.freeze({
  inventory: {
    validate: {keys: null, call: validateEvidenceInventory, ok: always},
    assess: {keys: null, call: assessEvidenceInventory, ok: (r) => r.status === 'consistent_by_declaration'},
  },
  handoff: {
    draft: {keys: null, call: createHandoffDraft, ok: always},
    validate: {keys: null, call: validateHandoffDeclaration, ok: always},
    assess: {keys: null, call: assessHandoffDeclaration, ok: (r) => r.status === 'consistent_by_declaration'},
  },
  host: {
    validate: {keys: null, call: validateTaskEnvelope, ok: always},
    start: {keys: ['envelope', 'gate'], call: (v) => evaluateStart(v.envelope, v.gate), ok: (r) => r.allowed === true},
    run: {
      keys: ['envelope', 'events'],
      call: (v) => reduceRun(v.envelope, v.events),
      ok: (r) => r.status === 'completed_verified',
    },
    conflict: {
      keys: ['activeEnvelopes', 'incoming'],
      call: (v) => assessConflict(v.activeEnvelopes, v.incoming),
      ok: (r) => r.classification === 'none',
    },
    hold: {keys: null, call: assessHold, ok: (r) => r.status === 'not_required' || r.status === 'held_at_boundary'},
    'compaction-legacy': {
      keys: null,
      call: reduceCompaction,
      ok: (r) => r.phase !== 'unknown' && r.phase !== 'blocked' && r.decision !== 'unavailable' && r.decision !== 'blocked',
    },
  },
  expert: {
    validate: {keys: null, call: validateExpertRequest, ok: always},
    digest: {keys: null, call: expertRequestDigest, ok: always},
    modules: {
      keys: ['request', 'catalog'],
      call: (v) => assessExpertModules(v.request, v.catalog),
      ok: (r) => r.status === 'consistent_by_declaration',
    },
    use: {
      keys: ['request', 'decision', 'environment'],
      call: (v) => evaluateExpertUse(v.request, v.decision, v.environment),
      ok: (r) => r.status === 'eligible_by_declaration',
    },
  },
});

function cliError(code) {
  const error = new Error(ERROR_MESSAGES[code]);
  error.code = code;
  return error;
}

const invalid = () => cliError('INVALID_ARGUMENT');

function helpPayload() {
  const categories = {};
  for (const [category, actions] of Object.entries(ROUTES)) {
    categories[category] = Object.entries(actions).map(([action, route]) => ({
      action,
      input: route.keys ? `object with exactly keys: ${route.keys.join(', ')}` : 'single JSON value passed to the API unchanged',
    }));
  }
  return {
    usage: 'node src/preflight-cli.js <inventory|handoff|host|expert> --action ACTION --file FILE',
    help: 'node src/preflight-cli.js --help',
    categories,
    boundaries: [
      'Read-only: reads only the one JSON file named by --file (regular file, at most 4 MiB, UTF-8, BOM allowed, no Markdown fences).',
      'Does not read paths declared inside the JSON; filesRead:false in results means declared evidence files were not read.',
      'Declaration checks only: no writes, no child processes, no network, no host, model or Git calls; not permission to execute.',
      'compaction-legacy replays the historical v1 50% pure-data protocol; it is not the current 70% / at most 5 per session control.',
      'Not an operating system sandbox.',
    ],
    exitCodes: {
      0: 'success or passing evaluation (one JSON line on stdout)',
      2: 'valid input but evaluation condition not met (original result on stdout)',
      1: 'error (one JSON line {"error":{"code","message"}} on stderr, stdout empty)',
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === '--help') return {help: true};
  if (argv.length === 0 || argv.includes('--help')) throw invalid();
  const category = argv[0];
  if (!Object.hasOwn(ROUTES, category)) throw invalid();
  const options = {};
  for (let index = 1; index < argv.length; index += 2) {
    const token = argv[index];
    if (token !== '--action' && token !== '--file') throw invalid();
    const name = token.slice(2);
    if (Object.hasOwn(options, name)) throw invalid();
    const value = argv[index + 1];
    if (typeof value !== 'string' || value.startsWith('--')) throw invalid();
    options[name] = value;
  }
  if (!Object.hasOwn(options, 'action') || !Object.hasOwn(options, 'file')) throw invalid();
  if (!Object.hasOwn(ROUTES[category], options.action)) throw invalid();
  if (options.file.trim() === '' || options.file.includes('\0')) throw invalid();
  return {help: false, category, action: options.action, file: options.file};
}

function readTextFile(path) {
  let fd;
  try {
    // 没有 O_NOFOLLOW（如 Windows）时：先 lstat 拒绝符号链接，打开后再核对是同一文件
    const before = constants.O_NOFOLLOW === undefined ? lstatSync(path, {bigint: true}) : null;
    if (before && (before.isSymbolicLink() || !before.isFile())) throw invalid();
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (before && !sameFileIdentity(fstatSync(fd, {bigint: true}), before)) throw invalid();
    if (!stat.isFile() || stat.size > MAX_INPUT_BYTES) throw invalid();
    const limit = MAX_INPUT_BYTES + 1;
    const buffer = Buffer.alloc(limit);
    let total = 0;
    while (total < limit) {
      const count = readSync(fd, buffer, total, limit - total, null);
      if (count === 0) break;
      total += count;
    }
    if (total > MAX_INPUT_BYTES) throw invalid();
    return new TextDecoder('utf-8', {fatal: true}).decode(buffer.subarray(0, total));
  } catch {
    throw invalid();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw invalid();
  }
}

function checkEnvelope(value, keys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw invalid();
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || !keys.every((key) => own.includes(key))) throw invalid();
}

function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return {payload: helpPayload(), exitCode: 0};
  const route = ROUTES[parsed.category][parsed.action];
  const value = parseJson(readTextFile(parsed.file));
  if (route.keys) checkEnvelope(value, route.keys);
  let result;
  try {
    result = route.call(value);
  } catch (error) {
    if (error?.code === 'INVALID_ARGUMENT' || error?.code === 'INVALID_STATE') throw cliError(error.code);
    throw cliError('INTERNAL_ERROR');
  }
  return {payload: result, exitCode: route.ok(result) ? 0 : 2};
}

function main(argv) {
  let outcome;
  try {
    outcome = run(argv);
  } catch (error) {
    const code = Object.hasOwn(ERROR_MESSAGES, error?.code) ? error.code : 'INTERNAL_ERROR';
    process.stderr.write(`${JSON.stringify({error: {code, message: ERROR_MESSAGES[code]}})}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify(outcome.payload)}\n`);
  process.exitCode = outcome.exitCode;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) main(process.argv.slice(2));
