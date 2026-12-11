#!/usr/bin/env node

import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkUxResult, prepareUxTask, uxCatalog } from './ux-task.js';
import { sameFileIdentity } from "./file-identity.js";

const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const COMMANDS = Object.freeze({
  catalog: Object.freeze({required: Object.freeze([]), options: new Set()}),
  prepare: Object.freeze({required: Object.freeze(['envelope', 'out']), options: new Set(['envelope', 'out'])}),
  check: Object.freeze({required: Object.freeze(['request', 'result']), options: new Set(['request', 'result'])}),
});
const ERROR_MESSAGES = Object.freeze({
  INVALID_ARGUMENT: 'Invalid UX CLI argument',
  MODULE_SOURCE_CHANGED: 'UX module source has changed',
  NOT_ELIGIBLE: 'UX task is not eligible',
  MODULE_MISMATCH: 'UX module metadata does not match',
  STALE_RESULT: 'UX result does not match the request',
  INCONSISTENT_RESULT: 'UX result is internally inconsistent',
  OUTPUT_EXISTS: 'Output already exists',
  INTERNAL_ERROR: 'Operation failed',
});

function cliError(code, message = ERROR_MESSAGES[code] ?? ERROR_MESSAGES.INTERNAL_ERROR) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid() {
  return cliError('INVALID_ARGUMENT');
}

function helpPayload() {
  return {
    usage: 'node src/ux-cli.js <catalog|prepare|check> [options]',
    commands: {
      catalog: 'catalog',
      prepare: 'prepare --envelope FILE --out FILE',
      check: 'check --request FILE --result FILE',
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === '--help') {
    return {help: true};
  }
  if (argv.length === 0) throw invalid();
  const command = argv[0];
  if (!Object.hasOwn(COMMANDS, command)) throw invalid();
  const definition = COMMANDS[command];
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== 'string' || !token.startsWith('--') || token.length === 2) throw invalid();
    const name = token.slice(2);
    if (!definition.options.has(name) || Object.hasOwn(options, name)) throw invalid();
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw invalid();
    options[name] = value;
    index += 1;
  }
  for (const name of definition.required) {
    if (!Object.hasOwn(options, name)) throw invalid();
  }
  return {help: false, command, options};
}

function pathValue(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) throw invalid();
  return resolve(process.cwd(), value);
}

function parseJsonDocument(text, fenced) {
  let source = text;
  if (fenced) {
    const trimmed = text.trim();
    if (trimmed.startsWith('```')) {
      const match = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/u.exec(trimmed);
      if (!match) throw invalid();
      source = match[1];
    }
  }
  try {
    return JSON.parse(source);
  } catch {
    throw invalid();
  }
}

function readJsonFile(value, {fenced = false} = {}) {
  const path = pathValue(value);
  let descriptor;
  let bytes;
  let failure;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const openedStat = fstatSync(descriptor);
    const pathStat = lstatSync(path);
    if (
      !openedStat.isFile() ||
      !pathStat.isFile() ||
      !sameFileIdentity(openedStat, pathStat) ||
      openedStat.size > MAX_INPUT_BYTES
    ) {
      throw invalid();
    }
    bytes = readFileSync(descriptor);
  } catch {
    failure = invalid();
  }
  if (descriptor !== undefined) {
    try {
      closeSync(descriptor);
    } catch {
      failure ??= invalid();
    }
  }
  if (failure) throw failure;
  if (bytes.length > MAX_INPUT_BYTES) throw invalid();

  let text;
  try {
    text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    throw invalid();
  }
  return parseJsonDocument(text, fenced);
}

function writeExclusive(value, content) {
  const path = pathValue(value);
  const bytes = Buffer.from(content, 'utf8');
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let descriptor;
  let created = false;
  try {
    descriptor = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o600,
    );
    created = true;
    writeFileSync(descriptor, bytes);
    fchmodSync(descriptor, 0o600);
    closeSync(descriptor);
    descriptor = undefined;
    return {path, bytes: bytes.length};
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the original failure.
      }
    }
    if (created) {
      try {
        rmSync(path, {force: true});
      } catch {
        // Preserve the original failure.
      }
    }
    if (error?.code === 'EEXIST') throw cliError('OUTPUT_EXISTS');
    throw invalid();
  }
}

export function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  if (parsed.command === 'catalog') return uxCatalog();
  if (parsed.command === 'prepare') {
    const prepared = prepareUxTask(readJsonFile(parsed.options.envelope));
    const output = writeExclusive(parsed.options.out, prepared.prompt);
    return {
      out: output.path,
      requestId: prepared.requestId,
      requestDigest: prepared.requestDigest,
      moduleIds: prepared.moduleIds,
      bytes: output.bytes,
    };
  }
  if (parsed.command === 'check') {
    const request = readJsonFile(parsed.options.request);
    const result = readJsonFile(parsed.options.result, {fenced: true});
    return checkUxResult(request, result);
  }
  throw invalid();
}

function printFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : 'INTERNAL_ERROR';
  const payload = {
    code,
    message: ERROR_MESSAGES[code] ?? ERROR_MESSAGES.INTERNAL_ERROR,
  };
  if (Array.isArray(error?.reasons)) payload.reasons = [...error.reasons];
  process.stderr.write(`${JSON.stringify({error: payload})}\n`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
