import test from 'node:test';
import { SYMLINK_SKIP } from "./fs-capabilities.js";
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

import {assessEvidenceInventory, validateEvidenceInventory} from '../src/evidence-inventory.js';
import {assessHandoffDeclaration, createHandoffDraft, validateHandoffDeclaration} from '../src/handoff-declaration.js';
import * as host from '../src/host-protocol.js';
import * as expert from '../src/expert-use.js';

const CLI = fileURLToPath(new URL('../src/preflight-cli.js', import.meta.url));
const SECRET = 'SYNTHETIC-SECRET-MARKER-7f3a';
const dir = mkdtempSync(join(tmpdir(), `pf-${SECRET}-`));
test.after(() => rmSync(dir, {recursive: true, force: true}));

let counter = 0;
function put(content) {
  counter += 1;
  const path = join(dir, `in ${counter} 文件.json`);
  writeFileSync(path, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  return path;
}

function cli(args, options = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {encoding: 'utf8', timeout: 20000, ...options});
  return {status: result.status, stdout: result.stdout, stderr: result.stderr};
}

function assertError(result, code = 'INVALID_ARGUMENT') {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.ok(result.stderr.endsWith('\n'));
  assert.equal(result.stderr.split('\n').length, 2);
  const parsed = JSON.parse(result.stderr);
  assert.deepEqual(Object.keys(parsed), ['error']);
  assert.equal(parsed.error.code, code);
  assert.equal(typeof parsed.error.message, 'string');
  assert.ok(!result.stderr.includes(SECRET));
  assert.ok(!result.stderr.includes(dir));
  assert.ok(!result.stderr.includes('at '));
}

// ---------- fixtures ----------
const hash = (text) => createHash('sha256').update(text).digest('hex');
const efile = (path, text = path) => ({path, bytes: Buffer.byteLength(text), sha256: hash(text)});

function inventory() {
  const m = efile('reports/EVIDENCE-MANIFEST.json');
  const r = efile('reports/READY.json');
  const s = efile('src/x.js', 'source');
  return {
    contract: 'pm.evidence-inventory', version: 1,
    controls: {manifestPath: m.path, readyPath: r.path},
    inventory: [m, r, s],
    manifest: {entries: [{...s}], exclusions: [m.path, r.path]},
    ownedPaths: [m.path, r.path, s.path],
    requiredPaths: [s.path],
    preserved: [{...s}],
  };
}

const SHA_A = 'a'.repeat(64);
const hfile = (path) => ({path, bytes: 1, sha256: SHA_A});

function binding() {
  return {
    taskId: 'T016', runId: 'run-current', attempt: 1, role: 'implementer', provider: 'openai-codex', model: 'gpt-5.6-sol',
    controls: {manifestPath: 'evidence/manifest.json', readyPath: 'evidence/ready.json'},
    codePaths: ['src/a.js'], requiredPaths: ['contract/input.md'], preserved: [],
    executionPolicy: 'current_only', minimumCurrentProductCommands: 2,
  };
}

function handoff() {
  const b = binding();
  const artifacts = {
    designed: hfile('evidence/plan.md'), audit: hfile('evidence/audit.md'), findings: hfile('evidence/findings.json'),
    review: hfile('evidence/review.md'), commands: hfile('evidence/commands.json'), check: hfile('evidence/check.json'),
    unchangedProof: hfile('evidence/unchanged.json'), manifest: hfile(b.controls.manifestPath),
  };
  const ready = {
    contract: 'pm.handoff-declaration', version: 1,
    identity: {taskId: b.taskId, runId: b.runId, attempt: b.attempt, role: b.role, provider: b.provider, model: b.model},
    completed: true, ready: true, independentReviewCompleted: false, evidenceComplete: true, productAccepted: false,
    verdict: 'pass', blockers: [], codeFiles: {'src/a.js': SHA_A}, artifacts,
    findings: {open: [], resolved: [], processDeviations: ['PROC-RECORDED'], blockers: []},
    execution: {current: {productCommands: 2, receipt: {...artifacts.commands}, results: {...artifacts.check}}, inherited: []},
    failureEvidence: [],
  };
  const observed = new Map();
  const put1 = (f) => observed.set(f.path, {...f});
  const owned = new Set([b.controls.manifestPath, b.controls.readyPath]);
  const required = new Set([...b.codePaths, ...b.requiredPaths]);
  for (const f of [hfile(b.controls.manifestPath), hfile(b.controls.readyPath), hfile('src/a.js'), hfile('contract/input.md')]) put1(f);
  for (const [slot, f] of Object.entries(artifacts)) {
    put1(f);
    if (slot !== 'manifest') { owned.add(f.path); required.add(f.path); }
  }
  const paths = new Set([...required, ...owned]);
  paths.delete(b.controls.manifestPath);
  paths.delete(b.controls.readyPath);
  const entries = [...paths].map((p) => ({...observed.get(p)}));
  return {
    binding: b, ready,
    inventory: {
      contract: 'pm.evidence-inventory', version: 1, controls: {...b.controls},
      inventory: [...observed.values()],
      manifest: {entries, exclusions: [b.controls.manifestPath, b.controls.readyPath]},
      ownedPaths: [...owned], requiredPaths: [...required], preserved: [],
    },
  };
}

function envelope(overrides = {}) {
  return {
    schemaVersion: 1, taskId: 'Task-1', runId: 'Run-1', attemptId: 'Attempt-1', role: 'implementer',
    source: {kind: 'verbatim', reference: 'Synthetic authorization', reconciled: true},
    goal: 'Implement the synthetic protocol.', acceptance: 'All synthetic assertions pass.',
    readResources: ['resource:/read'], writeResources: ['resource:/write'], scopeComplete: true,
    runtime: {revision: 3, host: 'synthetic-host', provider: 'synthetic-provider', model: 'synthetic-model'},
    budget: {toolTimeoutSeconds: 20, taskTimeoutSeconds: 1190, cleanupSeconds: 10, attemptLimit: 1},
    requiredCapabilities: ['dispatch', 'observe'],
    ...overrides,
  };
}

function gate(allowed = true) {
  return {
    authorization: {allowed, runId: 'Run-1', attemptId: 'Attempt-1', evidence: 'Synthetic approval'},
    runtime: {
      revision: 3, state: 'confirmed', host: 'synthetic-host', provider: 'synthetic-provider',
      model: 'synthetic-model', confirmationEvidence: 'Synthetic runtime confirmation',
    },
    capabilities: ['dispatch', 'observe'].map((name) => ({name, availability: 'supported', verification: 'passed', evidence: `probe ${name}`})),
  };
}

function runEvents(complete = true) {
  const ev = (sequence, type, fields = {}) => ({eventId: `E-${sequence}`, sequence, runId: 'Run-1', attemptId: 'Attempt-1', type, ...fields});
  const events = [
    ev(1, 'started', {gate: gate()}),
    ev(2, 'assistant_end', {provider: 'synthetic-provider', model: 'synthetic-model', stopReason: 'stop'}),
    ev(3, 'settled', {aborted: false, queuedCount: 0}),
    ev(4, 'process_exit', {exitCode: 0, signal: null, timedOut: false}),
    ev(5, 'artifact', {ready: true, scopeVerified: true, hashesVerified: true, evidenceVerified: true, blockers: []}),
  ];
  return complete ? events : events.slice(0, 2);
}

const context = (sequence = 1) => ({
  eventId: `C-${sequence}`, sequence, type: 'context', epoch: 'Epoch-1', provider: 'synthetic-provider',
  model: 'synthetic-model', window: 101,
  capability: {availability: 'supported', verification: 'passed', evidence: 'Synthetic compaction probe'},
});
const sample = (sequence, tokens) => ({
  eventId: `C-${sequence}`, sequence, type: 'sample', epoch: 'Epoch-1', tokens,
  kind: 'canonical_projection_estimate', boundary: 'pre_prompt',
});

const SHA = (c) => c.repeat(64);
const UX = ['UX-CORE', 'UX-EVIDENCE', 'UX-INTERACTION', 'UX-WEB'];
const hashes = {'UX-CORE': SHA('1'), 'UX-EVIDENCE': SHA('2'), 'UX-INTERACTION': SHA('3'), 'UX-WEB': SHA('4')};

function request() {
  return {
    contract: 'pm.expert-use', contractVersion: 1, role: 'ux-expert', requestId: 'SYNTHETIC.REQUEST', requestRevision: 1,
    taskId: 'SYNTHETIC.TASK', attemptId: 'SYNTHETIC.ATTEMPT',
    source: {kind: 'verbatim', reference: 'SYNTHETIC request source declaration', reconciled: true},
    requirementIds: ['SYNTHETIC.R1'], goal: 'SYNTHETIC UX review goal', nonGoals: ['SYNTHETIC no real expert dispatch'],
    acceptance: 'SYNTHETIC declaration-only acceptance', reason: 'SYNTHETIC bounded need',
    evidenceLimits: ['SYNTHETIC declarations are not verified'], mode: 'design', depth: 'quick', platforms: ['Web'],
    model: {provider: 'SYNTHETIC-provider', model: 'SYNTHETIC-model'},
    scope: {
      revision: 1, complete: true, readResources: ['synthetic:/input'], writeResources: ['synthetic:/output'],
      externalActions: [], outputResource: 'synthetic:/output', dataClass: 'synthetic', prohibitions: ['SYNTHETIC no I/O'],
    },
    runtimeRef: {baseRevision: 4, host: 'SYNTHETIC-host', expertProfileId: 'SYNTHETIC.PROFILE', expertProfileRevision: 2},
    modules: {
      catalogRevision: 3, contentBudgetUtf16: 40,
      entries: UX.map((id) => ({id, version: 'SYNTHETIC-1', sha256: hashes[id], utf16Units: 10, reason: `SYNTHETIC reason ${id}`})),
    },
    budget: {toolTimeoutSeconds: 20, taskTimeoutSeconds: 1190, cleanupSeconds: 10, attemptLimit: 1},
    independence: {required: true, from: ['SYNTHETIC.IMPLEMENTER']},
    requiredCapabilities: ['synthetic.extra'],
  };
}

const catalog = (r, revision = r.modules.catalogRevision) => ({
  revision, entries: r.modules.entries.map(({id, version, sha256, utf16Units}) => ({id, version, sha256, utf16Units})),
});
const bindingFor = (r) => ({
  requestId: r.requestId, requestRevision: r.requestRevision, taskId: r.taskId, attemptId: r.attemptId,
  requestDigest: expert.expertRequestDigest(r),
});
const decision = (r) => ({
  decisionId: 'SYNTHETIC.DECISION', choice: 'specified', binding: bindingFor(r), model: {...r.model},
  source: {origin: 'user', kind: 'verbatim', reference: 'SYNTHETIC user declaration', reconciled: true},
  executionAllowed: true, evidence: 'SYNTHETIC evidence declaration', revoked: false,
});
const verified = (name) => ({name, availability: 'supported', verification: 'passed', evidence: `SYNTHETIC evidence ${name}`});
const environment = (r, need = 'needed') => ({
  need, scopeVerified: true, conflict: 'none',
  runtime: {revision: r.runtimeRef.baseRevision, state: 'confirmed', host: r.runtimeRef.host, evidence: 'SYNTHETIC runtime declaration'},
  profile: {
    contract: 'pm.expert-profile', contractVersion: 1, role: 'ux-expert', id: r.runtimeRef.expertProfileId,
    revision: r.runtimeRef.expertProfileRevision, state: 'confirmed', host: r.runtimeRef.host, provider: r.model.provider,
    model: r.model.model, evidence: 'SYNTHETIC profile declaration',
  },
  modelAvailability: {availability: 'supported', verification: 'passed', evidence: 'SYNTHETIC model availability declaration'},
  capabilities: ['expert.dispatch', 'expert.observe', 'expert.modules', 'expert.independent', 'synthetic.extra'].map(verified),
  independence: {prepared: true, evidence: 'SYNTHETIC independence declaration'},
  execution: {binding: bindingFor(r), state: 'unused'},
  catalog: catalog(r),
});

// ---------- routes ----------
const hf = handoff();
const hfBad = structuredClone(hf);
hfBad.ready.completed = false;
const rq = request();
const hold = (affected) => ({
  affected, capability: 'supported', acknowledged: true, activeToolCount: 0, queuedInputCount: 0, checkpointValid: true,
});

const ROUTES = [
  ['inventory', 'validate', inventory(), validateEvidenceInventory, 0],
  ['inventory', 'assess', inventory(), assessEvidenceInventory, 0],
  ['inventory', 'assess', {...inventory(), requiredPaths: ['missing.js']}, assessEvidenceInventory, 2],
  ['handoff', 'draft', binding(), createHandoffDraft, 0],
  ['handoff', 'validate', hf, validateHandoffDeclaration, 0],
  ['handoff', 'assess', hf, assessHandoffDeclaration, 0],
  ['handoff', 'assess', hfBad, assessHandoffDeclaration, 2],
  ['host', 'validate', envelope(), host.validateTaskEnvelope, 0],
  ['host', 'start', {envelope: envelope(), gate: gate()}, (v) => host.evaluateStart(v.envelope, v.gate), 0],
  ['host', 'start', {envelope: envelope(), gate: gate(false)}, (v) => host.evaluateStart(v.envelope, v.gate), 2],
  ['host', 'run', {envelope: envelope(), events: runEvents()}, (v) => host.reduceRun(v.envelope, v.events), 0],
  ['host', 'run', {envelope: envelope(), events: runEvents(false)}, (v) => host.reduceRun(v.envelope, v.events), 2],
  ['host', 'conflict', {activeEnvelopes: [], incoming: envelope()}, (v) => host.assessConflict(v.activeEnvelopes, v.incoming), 0],
  [
    'host', 'conflict',
    {activeEnvelopes: [envelope({runId: 'Other', attemptId: 'A2', writeResources: ['resource:/read']})], incoming: envelope({runId: 'In'})},
    (v) => host.assessConflict(v.activeEnvelopes, v.incoming), 2,
  ],
  ['host', 'hold', hold(false), host.assessHold, 0],
  ['host', 'hold', hold(true), host.assessHold, 0],
  ['host', 'hold', {...hold(true), capability: 'unsupported'}, host.assessHold, 2],
  ['host', 'compaction-legacy', [context(1), sample(2, 10)], host.reduceCompaction, 0],
  ['host', 'compaction-legacy', [], host.reduceCompaction, 2],
  ['expert', 'validate', rq, expert.validateExpertRequest, 0],
  ['expert', 'digest', rq, expert.expertRequestDigest, 0],
  ['expert', 'modules', {request: rq, catalog: catalog(rq)}, (v) => expert.assessExpertModules(v.request, v.catalog), 0],
  ['expert', 'modules', {request: rq, catalog: catalog(rq, 99)}, (v) => expert.assessExpertModules(v.request, v.catalog), 2],
  [
    'expert', 'use', {request: rq, decision: decision(rq), environment: environment(rq)},
    (v) => expert.evaluateExpertUse(v.request, v.decision, v.environment), 0,
  ],
  [
    'expert', 'use', {request: rq, decision: decision(rq), environment: environment(rq, 'not_needed')},
    (v) => expert.evaluateExpertUse(v.request, v.decision, v.environment), 2,
  ],
];

test('all 15 routes are covered and match the direct API with the frozen exit codes', () => {
  const covered = new Set(ROUTES.map(([c, a]) => `${c}:${a}`));
  assert.equal(covered.size, 15);
  for (const [category, action, value, api, exit] of ROUTES) {
    const direct = api(structuredClone(value));
    const result = cli([category, '--action', action, '--file', put(value)]);
    assert.equal(result.status, exit, `${category}:${action}`);
    assert.equal(result.stderr, '');
    assert.ok(result.stdout.endsWith('\n'));
    assert.equal(result.stdout.split('\n').length, 2);
    assert.deepEqual(JSON.parse(result.stdout), direct, `${category}:${action}`);
  }
});

test('digest prints the JSON string and the help is a single JSON line', () => {
  const digest = cli(['expert', '--action', 'digest', '--file', put(rq)]);
  assert.equal(digest.stdout, `${JSON.stringify(expert.expertRequestDigest(rq))}\n`);
  assert.match(digest.stdout, /^"/);
  const help = cli(['--help']);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, '');
  assert.equal(help.stdout.split('\n').length, 2);
  const parsed = JSON.parse(help.stdout);
  assert.deepEqual(Object.keys(parsed.categories).sort(), ['expert', 'handoff', 'host', 'inventory']);
  assert.equal(Object.values(parsed.categories).reduce((n, a) => n + a.length, 0), 15);
  assert.ok(parsed.exitCodes && parsed.boundaries && parsed.usage);
  assert.ok(parsed.boundaries.join(' ').includes('50%'));
});

test('options may be swapped and paths may be relative or contain spaces and Chinese', () => {
  const path = put(inventory());
  const swapped = cli(['inventory', '--file', path, '--action', 'validate']);
  assert.equal(swapped.status, 0);
  const rel = cli(['inventory', '--action', 'validate', '--file', relative(process.cwd(), path)]);
  assert.equal(rel.status, 0);
  assert.equal(rel.stdout, swapped.stdout);
});

// ---------- arguments ----------
test('argument errors are rejected before the file is opened', () => {
  const missing = join(dir, 'never-created.json');
  const ok = put(inventory());
  const cases = [
    [],
    ['--help', 'inventory'],
    ['inventory', '--help'],
    ['--help', '--help'],
    ['nope', '--action', 'validate', '--file', ok],
    ['inventory', '--action', 'nope', '--file', missing],
    ['inventory', '--action', 'draft', '--file', missing],
    ['host', '--action', 'assess', '--file', missing],
    ['inventory', '--action', 'validate'],
    ['inventory', '--file', missing],
    ['inventory', '--action', 'validate', '--action', 'validate', '--file', missing],
    ['inventory', '--action', 'validate', '--file', missing, '--file', missing],
    ['inventory', '--action', 'validate', '--file', missing, 'extra'],
    ['inventory', 'extra', '--action', 'validate', '--file', missing],
    ['inventory', 'host', '--action', 'validate', '--file', missing],
    ['inventory', '--action=validate', '--file', missing],
    ['inventory', '--action', 'validate', `--file=${missing}`],
    ['inventory', '--action', 'validate', '--file', missing, '--other', 'x'],
    ['inventory', '--action', 'validate', '--file'],
    ['inventory', '--action', '--file', missing],
    ['inventory', '--action', 'validate', '--file', ''],
    ['inventory', '--action', 'validate', '--file', '   '],
    ['--action', 'validate', 'inventory', '--file', missing],
  ];
  for (const args of cases) assertError(cli(args));
});

// ---------- file ----------
test('file errors: missing, directory, symlink, FIFO-free over-limit, bad UTF-8, invalid JSON, fences', { skip: SYMLINK_SKIP }, () => {
  const act = (path) => cli(['inventory', '--action', 'validate', '--file', path]);
  assertError(act(join(dir, `missing-${SECRET}.json`)));
  assertError(act(dir));
  const target = put(inventory());
  const link = join(dir, 'link.json');
  symlinkSync(target, link);
  assertError(act(link));
  assertError(act(put('{"a":')));
  assertError(act(put('')));
  assertError(act(put(Buffer.from([0x7b, 0xff, 0x7d]))));
  assertError(act(put('```json\n' + JSON.stringify(inventory()) + '\n```')));
  assertError(act(put(`not json ${SECRET}`)));
});

test('size limit is inclusive 4 MiB and limit+1 is rejected; BOM is accepted', () => {
  const MAX = 4 * 1024 * 1024;
  const act = (path) => cli(['host', '--action', 'compaction-legacy', '--file', path]);
  const exact = `[${' '.repeat(MAX - 2)}]`;
  assert.equal(Buffer.byteLength(exact), MAX);
  const ok = act(put(exact));
  assert.equal(ok.status, 2);
  assert.deepEqual(JSON.parse(ok.stdout), host.reduceCompaction([]));
  assertError(act(put(`[${' '.repeat(MAX - 1)}]`)));
  const bom = act(put(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('[]')])));
  assert.equal(bom.status, 2);
});

test('FIFO is rejected without blocking', () => {
  const fifo = join(dir, 'fifo.json');
  const made = spawnSync('mkfifo', [fifo]);
  if (made.status !== 0) return;
  assertError(cli(['inventory', '--action', 'validate', '--file', fifo]));
});

// ---------- envelopes and API errors ----------
test('multi-argument envelopes require exactly the listed own keys', () => {
  const cases = [
    ['host', 'start', {envelope: envelope()}],
    ['host', 'start', {envelope: envelope(), gate: gate(), extra: 1}],
    ['host', 'start', [envelope(), gate()]],
    ['host', 'start', null],
    ['host', 'start', 'text'],
    ['host', 'run', {envelope: envelope(), events: runEvents(), x: 1}],
    ['host', 'conflict', {activeEnvelopes: []}],
    ['expert', 'modules', {request: rq}],
    ['expert', 'use', {request: rq, decision: decision(rq)}],
    ['expert', 'use', {request: rq, decision: decision(rq), environment: environment(rq), more: 0}],
  ];
  for (const [category, action, value] of cases) {
    assertError(cli([category, '--action', action, '--file', put(value)]));
  }
});

test('API INVALID_ARGUMENT and INVALID_STATE map to the same code with generic messages', () => {
  const bad = cli(['host', '--action', 'validate', '--file', put({secret: SECRET})]);
  assertError(bad, 'INVALID_ARGUMENT');
  const dup = envelope({runId: 'Same', attemptId: 'A2'});
  const state = cli(['host', '--action', 'conflict', '--file', put({activeEnvelopes: [dup, dup], incoming: envelope({runId: 'In'})})]);
  assertError(state, 'INVALID_STATE');
  const numeric = cli(['inventory', '--action', 'validate', '--file', put(42)]);
  assertError(numeric);
});

test('no side effects: declared paths are not read and the project directory stays unchanged', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'pf-fx-'));
  try {
    const input = put(inventory());
    const before = readFileSync(input, 'utf8');
    const result = cli(['inventory', '--action', 'assess', '--file', input], {cwd: sandbox});
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout).filesRead, false);
    assert.equal(readFileSync(input, 'utf8'), before);
    mkdirSync(join(sandbox, 'x'));
    assert.deepEqual(spawnSync('ls', ['-A', sandbox], {encoding: 'utf8'}).stdout, 'x\n');
  } finally {
    rmSync(sandbox, {recursive: true, force: true});
  }
});

test('source imports no pi SDK, no child process, no network and no writes', () => {
  const source = readFileSync(CLI, 'utf8');
  assert.doesNotMatch(source, /child_process|node:net|node:http|node:https|fetch\(|writeFile|appendFile|mkdir|rmSync|@mariozechner|pi-coding/);
});
