import test from 'node:test';
import { SYMLINK_SKIP } from "./fs-capabilities.js";
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

import {assessEvidenceInventory, validateEvidenceInventory} from '../src/evidence-inventory.js';
import {assessHandoffDeclaration, createHandoffDraft, validateHandoffDeclaration} from '../src/handoff-declaration.js';
import {
  assessConflict, assessHold, evaluateStart, reduceCompaction, reduceRun, validateTaskEnvelope,
} from '../src/host-protocol.js';
import {assessExpertModules, evaluateExpertUse, expertRequestDigest, validateExpertRequest} from '../src/expert-use.js';

const CLI = fileURLToPath(new URL('../src/preflight-cli.js', import.meta.url));
const MARK = 'SECRET-MARKER-9f3a7c';
const root = mkdtempSync(join(tmpdir(), `pfa-${MARK}-`));
test.after(() => rmSync(root, {recursive: true, force: true}));

let counter = 0;
function dir() {
  const path = join(root, `d${counter++}`);
  mkdirSync(path);
  return path;
}
function fixture(value, {name = 'in.json', where = dir()} = {}) {
  const path = join(where, name);
  writeFileSync(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  return path;
}
function cli(args, options = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {encoding: 'utf8', timeout: 20000, input: '', ...options});
  return {status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error, signal: r.signal};
}
const roundTrip = (v) => JSON.parse(JSON.stringify(v));
function route(category, action, value, extra = {}) {
  return cli([category, '--action', action, '--file', fixture(value)], extra);
}
function expectResult(r, expected, code) {
  assert.equal(r.error, undefined);
  assert.equal(r.status, code, r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^[^\n]*\n$/);
  assert.deepEqual(JSON.parse(r.stdout), roundTrip(expected));
}
function expectError(r, code = 'INVALID_ARGUMENT') {
  assert.equal(r.error, undefined);
  assert.equal(r.status, 1, `stdout=${r.stdout} stderr=${r.stderr}`);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^[^\n]*\n$/);
  const parsed = JSON.parse(r.stderr);
  assert.deepEqual(Object.keys(parsed), ['error']);
  assert.equal(parsed.error.code, code);
  assert.equal(typeof parsed.error.message, 'string');
  assert.ok(parsed.error.message.length > 0);
  assert.equal(r.stderr.includes(MARK), false);
  assert.equal(r.stderr.includes(root), false);
  assert.equal(r.stderr.includes(tmpdir()), false);
  assert.equal(/\bat .*\(|\.js:\d+/.test(r.stderr), false);
}

// ---------- fixtures: inventory ----------
const sha = (text) => createHash('sha256').update(text).digest('hex');
const mk = (path, text = path) => ({path, bytes: Buffer.byteLength(text), sha256: sha(text)});
const detached = (e) => ({path: e.path, bytes: e.bytes, sha256: e.sha256});
function inventory() {
  const manifest = mk('handoff/MANIFEST.json', 'manifest-control');
  const ready = mk('handoff/READY.json', 'ready-control');
  const source = mk('src/does-not-exist-anywhere.js', 'module-source');
  const guide = mk('docs/指南 文件.md', 'guide');
  return {
    contract: 'pm.evidence-inventory',
    version: 1,
    controls: {manifestPath: manifest.path, readyPath: ready.path},
    inventory: [manifest, ready, source, guide],
    manifest: {entries: [detached(source), detached(guide)], exclusions: [manifest.path, ready.path]},
    ownedPaths: [manifest.path, ready.path, source.path, guide.path],
    requiredPaths: [source.path, guide.path],
    preserved: [detached(source)],
  };
}
function inventoryBad() {
  const v = inventory();
  v.manifest.entries[0].sha256 = '0'.repeat(64);
  return v;
}

// ---------- fixtures: handoff ----------
const CODE_PATHS = ['src/handoff-declaration.js', 'test/handoff-declaration.test.js', 'docs/handoff-declaration.md'];
function codeMap(paths) {
  const out = {};
  for (const p of paths) out[p] = mk(p, `code:${p}`).sha256;
  return out;
}
function binding() {
  return {
    taskId: 'Task:Handoff',
    runId: 'Run:Implementer',
    attempt: 1,
    role: 'implementer',
    provider: 'openai-codex',
    model: 'gpt-5.6-sol',
    controls: {manifestPath: 'handoff/MANIFEST.json', readyPath: 'handoff/READY.json'},
    codePaths: [...CODE_PATHS],
    requiredPaths: ['docs/designs/015-handoff-declaration.md'],
    preserved: [mk('history/prior-ready.json', 'prior-ready')],
    executionPolicy: 'current_only',
    minimumCurrentProductCommands: 1,
  };
}
function handoffEnvelope() {
  const b = binding();
  const artifacts = {
    designed: mk('handoff/DESIGNED.md', 'designed'),
    audit: mk('handoff/AUDIT.json', 'audit'),
    findings: mk('handoff/FINDINGS.json', 'findings'),
    review: mk('handoff/REVIEW.md', 'review'),
    commands: mk('handoff/COMMANDS.json', 'commands'),
    check: mk('handoff/CHECK.json', 'check'),
    unchangedProof: mk('handoff/UNCHANGED.json', 'unchanged'),
    manifest: mk(b.controls.manifestPath, 'manifest-control'),
  };
  const failure = [mk('history/failures/initial.tap', 'initial-red')];
  const ready = {
    contract: 'pm.handoff-declaration',
    version: 1,
    identity: {taskId: b.taskId, runId: b.runId, attempt: b.attempt, role: b.role, provider: b.provider, model: b.model},
    completed: true,
    ready: true,
    independentReviewCompleted: false,
    evidenceComplete: true,
    productAccepted: false,
    verdict: 'pass',
    blockers: [],
    codeFiles: codeMap(b.codePaths),
    artifacts,
    findings: {open: [], resolved: [], processDeviations: ['Deviation:Recorded'], blockers: []},
    execution: {current: {productCommands: 2, receipt: artifacts.commands, results: artifacts.check}, inherited: []},
    failureEvidence: failure,
  };
  const files = new Map();
  const put = (f) => files.set(f.path, detached(f));
  put(artifacts.manifest);
  put(mk(b.controls.readyPath, 'ready-control'));
  for (const p of b.codePaths) put(mk(p, `code:${p}`));
  for (const p of b.requiredPaths) put(mk(p, `required:${p}`));
  for (const f of b.preserved) put(f);
  for (const k of Object.keys(artifacts)) put(artifacts[k]);
  for (const f of failure) put(f);
  const owned = new Set([b.controls.manifestPath, b.controls.readyPath, ...b.codePaths, ...b.requiredPaths]);
  for (const k of ['designed', 'audit', 'findings', 'review', 'commands', 'check', 'unchangedProof']) owned.add(artifacts[k].path);
  const required = new Set([...b.codePaths, ...b.requiredPaths]);
  for (const k of Object.keys(artifacts)) if (k !== 'manifest') required.add(artifacts[k].path);
  for (const f of failure) required.add(f.path);
  const preserved = new Map();
  for (const f of b.preserved) preserved.set(f.path, detached(f));
  for (const f of failure) if (!owned.has(f.path)) preserved.set(f.path, detached(f));
  const inv = {
    contract: 'pm.evidence-inventory',
    version: 1,
    controls: {...b.controls},
    inventory: [...files.values()],
    manifest: {
      entries: [...files.values()].filter((e) => e.path !== b.controls.manifestPath && e.path !== b.controls.readyPath),
      exclusions: [b.controls.manifestPath, b.controls.readyPath],
    },
    ownedPaths: [...owned],
    requiredPaths: [...required],
    preserved: [...preserved.values()],
  };
  return {binding: b, ready, inventory: inv};
}
function handoffBad() {
  const v = handoffEnvelope();
  v.inventory.manifest.entries[0].sha256 = '0'.repeat(64);
  return v;
}

// ---------- fixtures: host ----------
function task(patch = {}) {
  const value = {
    schemaVersion: 1, taskId: 'Task:A', runId: 'Run:A', attemptId: 'Attempt:A', role: 'tester',
    source: {kind: 'verbatim', reference: 'Synthetic source', reconciled: true},
    goal: 'Independently verify the frozen pure protocol.',
    acceptance: 'Every synthetic protocol assertion is deterministic.',
    readResources: ['logical:/read'], writeResources: ['logical:/write'], scopeComplete: true,
    runtime: {revision: 7, host: 'host-a', provider: 'provider-a', model: 'model-a'},
    budget: {toolTimeoutSeconds: 20, taskTimeoutSeconds: 1190, cleanupSeconds: 10, attemptLimit: 1},
    requiredCapabilities: ['dispatch', 'observe'],
  };
  return {...value, ...patch};
}
function startGate(allowed = true) {
  return {
    authorization: {allowed, runId: 'Run:A', attemptId: 'Attempt:A', evidence: 'Synthetic authorization'},
    runtime: {revision: 7, state: 'confirmed', host: 'host-a', provider: 'provider-a', model: 'model-a', confirmationEvidence: 'Synthetic configuration confirmation'},
    capabilities: [
      {name: 'dispatch', availability: 'supported', verification: 'passed', evidence: 'Synthetic dispatch evidence'},
      {name: 'observe', availability: 'supported', verification: 'passed', evidence: 'Synthetic observe evidence'},
    ],
  };
}
const ev = (n, type, fields = {}) => ({eventId: `R:${n}`, sequence: n, runId: 'Run:A', attemptId: 'Attempt:A', type, ...fields});
function runEvents(ready = true) {
  return [
    ev(1, 'started', {gate: startGate()}),
    ev(2, 'assistant_end', {provider: 'provider-a', model: 'model-a', stopReason: 'stop'}),
    ev(3, 'settled', {aborted: false, queuedCount: 0}),
    ev(4, 'process_exit', {exitCode: 0, signal: null, timedOut: false}),
    ev(5, 'artifact', {ready, scopeVerified: true, hashesVerified: true, evidenceVerified: true, blockers: ready ? [] : ['B']}),
  ];
}
const cctx = () => ({
  eventId: 'C:1', sequence: 1, type: 'context', epoch: 'Epoch:A', provider: 'provider-a', model: 'model-a', window: 101,
  capability: {availability: 'supported', verification: 'passed', evidence: 'Synthetic compaction evidence'},
});
const csample = () => ({eventId: 'C:2', sequence: 2, type: 'sample', epoch: 'Epoch:A', tokens: 51, kind: 'last_usage_plus_tail_estimate', boundary: 'between_turns'});
const holdObs = (patch = {}) => ({affected: true, capability: 'supported', acknowledged: true, activeToolCount: 0, queuedInputCount: 0, checkpointValid: true, ...patch});

// ---------- fixtures: expert ----------
const HASH = {'UX-CORE': '1', 'UX-EVIDENCE': '2', 'UX-INTERACTION': '3', 'UX-WEB': '4'};
const entry = (id, utf16Units, reason) => ({id, version: '1', sha256: HASH[id].repeat(64), utf16Units, reason});
function expertRequest() {
  return {
    contract: 'pm.expert-use', contractVersion: 1, role: 'ux-expert', requestId: 'REQ-1', requestRevision: 2,
    taskId: 'TASK-1', attemptId: 'ATTEMPT-1',
    source: {kind: 'verbatim', reference: 'User approved the bounded synthetic UX review.', reconciled: true},
    requirementIds: ['R-026', 'R-031'], goal: 'Review a synthetic web flow.', nonGoals: ['No host dispatch.'],
    acceptance: 'Return declaration-only eligibility.', reason: 'Exercise the frozen protocol.',
    evidenceLimits: ['No real project data.'], mode: 'design', depth: 'standard', platforms: ['Web'],
    model: {provider: 'openai-codex', model: 'gpt-5.6-sol'},
    scope: {revision: 3, complete: true, readResources: ['synthetic:brief'], writeResources: ['synthetic:report'], externalActions: [], outputResource: 'synthetic:report', dataClass: 'synthetic', prohibitions: ['No network.']},
    runtimeRef: {baseRevision: 4, host: 'pi', expertProfileId: 'UX-PROFILE', expertProfileRevision: 5},
    modules: {catalogRevision: 6, contentBudgetUtf16: 300, entries: [entry('UX-CORE', 100, 'Core.'), entry('UX-EVIDENCE', 80, 'Evidence.'), entry('UX-INTERACTION', 70, 'Mode.'), entry('UX-WEB', 50, 'Platform.')]},
    budget: {toolTimeoutSeconds: 20, taskTimeoutSeconds: 100, cleanupSeconds: 5, attemptLimit: 1},
    independence: {required: true, from: ['implementer-1']},
    requiredCapabilities: ['ux.review'],
  };
}
const catalogFor = (r) => ({revision: r.modules.catalogRevision, entries: r.modules.entries.map(({reason, ...m}) => ({...m}))});
function bindingFor(r) {
  return {requestId: r.requestId, requestRevision: r.requestRevision, taskId: r.taskId, attemptId: r.attemptId, requestDigest: expertRequestDigest(r)};
}
const cap = (name) => ({name, availability: 'supported', verification: 'passed', evidence: `Synthetic evidence for ${name}.`});
function decisionFor(r) {
  return {
    decisionId: 'DECISION-1', choice: 'specified', binding: bindingFor(r), model: {...r.model},
    source: {origin: 'user', kind: 'verbatim', reference: 'User explicitly approved this synthetic declaration.', reconciled: true},
    executionAllowed: true, evidence: 'Synthetic user-evidence declaration.', revoked: false,
  };
}
function environmentFor(r) {
  return {
    need: 'needed', scopeVerified: true, conflict: 'none',
    runtime: {revision: r.runtimeRef.baseRevision, state: 'confirmed', host: r.runtimeRef.host, evidence: 'Synthetic runtime evidence.'},
    profile: {contract: 'pm.expert-profile', contractVersion: 1, role: 'ux-expert', id: r.runtimeRef.expertProfileId, revision: r.runtimeRef.expertProfileRevision, state: 'confirmed', host: r.runtimeRef.host, provider: r.model.provider, model: r.model.model, evidence: 'Synthetic profile evidence.'},
    modelAvailability: {availability: 'supported', verification: 'passed', evidence: 'Synthetic model evidence.'},
    capabilities: ['expert.dispatch', 'expert.observe', 'expert.modules', 'expert.independent', 'ux.review'].map(cap),
    independence: {prepared: true, evidence: 'Synthetic isolation-preparation evidence.'},
    execution: {binding: bindingFor(r), state: 'unused'},
    catalog: catalogFor(r),
  };
}

// ---------- route table: [category, action, passValue, passResult, failValue, failResult] ----------
const R = expertRequest();
const routes = [
  ['inventory', 'validate', inventory(), validateEvidenceInventory(inventory()), null, null],
  ['inventory', 'assess', inventory(), assessEvidenceInventory(inventory()), inventoryBad(), assessEvidenceInventory(inventoryBad())],
  ['handoff', 'draft', binding(), createHandoffDraft(binding()), null, null],
  ['handoff', 'validate', handoffEnvelope(), validateHandoffDeclaration(handoffEnvelope()), null, null],
  ['handoff', 'assess', handoffEnvelope(), assessHandoffDeclaration(handoffEnvelope()), handoffBad(), assessHandoffDeclaration(handoffBad())],
  ['host', 'validate', task(), validateTaskEnvelope(task()), null, null],
  ['host', 'start', {envelope: task(), gate: startGate()}, evaluateStart(task(), startGate()), {envelope: task(), gate: startGate(false)}, evaluateStart(task(), startGate(false))],
  ['host', 'run', {envelope: task(), events: runEvents()}, reduceRun(task(), runEvents()), {envelope: task(), events: runEvents(false)}, reduceRun(task(), runEvents(false))],
  ['host', 'conflict',
    {activeEnvelopes: [task({runId: 'Other', attemptId: 'O', readResources: ['logical:/x'], writeResources: ['logical:/y']})], incoming: task({runId: 'Incoming'})},
    assessConflict([task({runId: 'Other', attemptId: 'O', readResources: ['logical:/x'], writeResources: ['logical:/y']})], task({runId: 'Incoming'})),
    {activeEnvelopes: [task({runId: 'Other', attemptId: 'O', writeResources: ['logical:/write']})], incoming: task({runId: 'Incoming'})},
    assessConflict([task({runId: 'Other', attemptId: 'O', writeResources: ['logical:/write']})], task({runId: 'Incoming'}))],
  ['host', 'hold', holdObs(), assessHold(holdObs()), holdObs({acknowledged: false}), assessHold(holdObs({acknowledged: false}))],
  ['host', 'compaction-legacy', [cctx(), csample()], reduceCompaction([cctx(), csample()]), [], reduceCompaction([])],
  ['expert', 'validate', R, validateExpertRequest(R), null, null],
  ['expert', 'digest', R, expertRequestDigest(R), null, null],
  ['expert', 'modules', {request: R, catalog: catalogFor(R)}, assessExpertModules(R, catalogFor(R)),
    {request: R, catalog: {...catalogFor(R), revision: 99}}, assessExpertModules(R, {...catalogFor(R), revision: 99})],
  ['expert', 'use', {request: R, decision: decisionFor(R), environment: environmentFor(R)}, evaluateExpertUse(R, decisionFor(R), environmentFor(R)),
    {request: R, decision: {...decisionFor(R), revoked: true}, environment: environmentFor(R)}, evaluateExpertUse(R, {...decisionFor(R), revoked: true}, environmentFor(R))],
];

// ================= tests =================
test('--help alone: exit 0, one JSON line, empty stderr, all categories and 15 actions', () => {
  const r = cli(['--help']);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^[^\n]*\n$/);
  const text = r.stdout;
  JSON.parse(text);
  for (const word of ['inventory', 'handoff', 'host', 'expert']) assert.ok(text.includes(word), word);
  for (const [, action] of routes) assert.ok(text.includes(`"${action}"`) || text.includes(action), action);
  for (const action of ['validate', 'assess', 'draft', 'start', 'run', 'conflict', 'hold', 'compaction-legacy', 'digest', 'modules', 'use']) {
    assert.ok(text.includes(action), action);
  }
  for (const code of ['0', '1', '2']) assert.ok(text.includes(code));
  assert.ok(/70%/.test(text) && /50%/.test(text), 'compaction-legacy is documented as not the current 70% control');
});

test('route table has exactly 15 routes', () => assert.equal(routes.length, 15));

for (const [category, action, passValue, passResult, failValue, failResult] of routes) {
  test(`route ${category} ${action}: pass result deep-equals direct API, exit 0`, () => {
    const r = route(category, action, passValue);
    const expected = passResult;
    if (action === 'digest') {
      assert.equal(typeof JSON.parse(r.stdout), 'string');
      assert.equal(r.stdout, `${JSON.stringify(expected)}\n`);
    }
    // Evaluative actions in the pass fixture must be exit 0; others always 0.
    expectResult(r, expected, 0);
  });
  if (failValue !== null) {
    test(`route ${category} ${action}: non-passing evaluation exits 2 with original result`, () => {
      const r = route(category, action, failValue);
      expectResult(r, failResult, 2);
    });
  }
}

test('pass fixtures hit the documented exit-0 conditions and fail fixtures do not', () => {
  const byKey = Object.fromEntries(routes.map((x) => [`${x[0]}/${x[1]}`, x]));
  assert.equal(byKey['inventory/assess'][3].status, 'consistent_by_declaration');
  assert.notEqual(byKey['inventory/assess'][5].status, 'consistent_by_declaration');
  assert.equal(byKey['handoff/assess'][3].status, 'consistent_by_declaration');
  assert.notEqual(byKey['handoff/assess'][5].status, 'consistent_by_declaration');
  assert.equal(byKey['host/start'][3].allowed, true);
  assert.notEqual(byKey['host/start'][5].allowed, true);
  assert.equal(byKey['host/run'][3].status, 'completed_verified');
  assert.notEqual(byKey['host/run'][5].status, 'completed_verified');
  assert.equal(byKey['host/conflict'][3].classification, 'none');
  assert.notEqual(byKey['host/conflict'][5].classification, 'none');
  assert.equal(byKey['host/hold'][3].status, 'held_at_boundary');
  assert.equal(byKey['expert/modules'][3].status, 'consistent_by_declaration');
  assert.notEqual(byKey['expert/modules'][5].status, 'consistent_by_declaration');
  assert.equal(byKey['expert/use'][3].status, 'eligible_by_declaration');
  assert.notEqual(byKey['expert/use'][5].status, 'eligible_by_declaration');
});

test('host hold: not_required exits 0, other statuses exit 2', () => {
  const nr = holdObs({affected: false});
  expectResult(route('host', 'hold', nr), assessHold(nr), 0);
  assert.equal(assessHold(nr).status, 'not_required');
  const unavailable = holdObs({capability: 'unknown'});
  assert.equal(assessHold(unavailable).status, 'pause_unavailable');
  expectResult(route('host', 'hold', unavailable), assessHold(unavailable), 2);
});

test('host compaction-legacy: blocked/unknown phase gives 2, armed phase gives 0', () => {
  const armed = [cctx(), {...csample(), tokens: 10}];
  expectResult(route('host', 'compaction-legacy', armed), reduceCompaction(armed), 0);
  expectResult(route('host', 'compaction-legacy', []), reduceCompaction([]), 2);
});

test('declared evidence paths that do not exist are not read; results keep conservative fields', () => {
  const r = route('inventory', 'assess', inventory());
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.filesRead, false);
  assert.equal(out.status, 'consistent_by_declaration');
});

// ----- argument errors -----
const F = join(root, 'never-read-nonexistent.json');
const argCases = {
  'empty command': [],
  'unknown category': ['bogus', '--action', 'validate', '--file', F],
  'category only': ['inventory'],
  'missing action': ['inventory', '--file', F],
  'missing file': ['inventory', '--action', 'validate'],
  'duplicate action': ['inventory', '--action', 'validate', '--action', 'assess', '--file', F],
  'duplicate file': ['inventory', '--action', 'validate', '--file', F, '--file', F],
  'unknown option': ['inventory', '--action', 'validate', '--file', F, '--foo', 'x'],
  'unknown action': ['inventory', '--action', 'digest', '--file', F],
  'action of other category': ['host', '--action', 'digest', '--file', F],
  'extra positional': ['inventory', 'extra', '--action', 'validate', '--file', F],
  'two categories': ['inventory', 'host', '--action', 'validate', '--file', F],
  'help mixed with args': ['--help', 'inventory'],
  'help mixed with options': ['inventory', '--action', 'validate', '--file', F, '--help'],
  'help twice': ['--help', '--help'],
  'equals form action': ['inventory', '--action=validate', '--file', F],
  'equals form file': ['inventory', '--action', 'validate', `--file=${F}`],
  'missing action value': ['inventory', '--file', F, '--action'],
  'missing file value': ['inventory', '--action', 'validate', '--file'],
  'blank file path': ['inventory', '--action', 'validate', '--file', '   '],
  'empty file path': ['inventory', '--action', 'validate', '--file', ''],
  'only options': ['--action', 'validate', '--file', F],
  'short options': ['inventory', '-a', 'validate', '-f', F],
};
for (const [name, args] of Object.entries(argCases)) {
  test(`arg error rejected: ${name}`, () => expectError(cli(args)));
}
test('no implicit stdin input: valid args with missing file do not read stdin', () => {
  const r = cli(['inventory', '--action', 'validate', '--file', F], {input: JSON.stringify(inventory())});
  expectError(r);
});

test('arg validation precedes file read: invalid action with a FIFO path does not block', (t) => {
  const fifo = join(dir(), 'pipe');
  const m = spawnSync('mkfifo', [fifo]);
  if (m.status !== 0) return t.skip('mkfifo unavailable');
  const started = Date.now();
  const r = cli(['inventory', '--action', 'nope', '--file', fifo], {timeout: 8000});
  assert.equal(r.error, undefined, 'must not hang');
  expectError(r);
  assert.ok(Date.now() - started < 8000);
});

test('arg validation precedes file read: a valid file with an invalid action never evaluates it', () => {
  const p = fixture(inventory());
  const r = cli(['inventory', '--action', 'bogus', '--file', p]);
  expectError(r);
});

test('options in either order, relative and absolute path, Chinese and space path', () => {
  const where = join(dir(), '中文 目录 with space');
  mkdirSync(where);
  const p = fixture(inventory(), {name: '清单 文件.json', where});
  const expected = validateEvidenceInventory(inventory());
  expectResult(cli(['inventory', '--action', 'validate', '--file', p]), expected, 0);
  expectResult(cli(['inventory', '--file', p, '--action', 'validate']), expected, 0);
  expectResult(cli(['inventory', '--action', 'validate', '--file', '清单 文件.json'], {cwd: where}), expected, 0);
  expectResult(cli(['inventory', '--file', relative(where, p), '--action', 'validate'], {cwd: where}), expected, 0);
});

// ----- file/data errors -----
test('missing file', () => expectError(cli(['inventory', '--action', 'validate', '--file', join(root, `missing-${MARK}.json`)])));
test('directory path', () => expectError(cli(['inventory', '--action', 'validate', '--file', dir()])));
test('last-component symlink rejected', { skip: SYMLINK_SKIP }, () => {
  const d = dir();
  const real = fixture(inventory(), {where: d});
  const link = join(d, 'link.json');
  symlinkSync(real, link);
  expectError(cli(['inventory', '--action', 'validate', '--file', link]));
});
test('FIFO does not hang and is rejected', (t) => {
  const fifo = join(dir(), 'pipe.json');
  if (spawnSync('mkfifo', [fifo]).status !== 0) return t.skip('mkfifo unavailable');
  const r = cli(['inventory', '--action', 'validate', '--file', fifo], {timeout: 8000});
  assert.equal(r.error, undefined, 'must not hang');
  expectError(r);
});

function paddedTo(size, value = expertRequest()) {
  const body = JSON.stringify(value);
  const pad = size - Buffer.byteLength(body);
  assert.ok(pad >= 0);
  return Buffer.from(body + ' '.repeat(pad));
}
test('exactly 4 MiB is accepted; 4 MiB + 1 is rejected', () => {
  const exact = paddedTo(4 * 1024 * 1024);
  assert.equal(exact.length, 4194304);
  expectResult(cli(['expert', '--action', 'validate', '--file', fixture(exact)]), validateExpertRequest(expertRequest()), 0);
  const over = paddedTo(4 * 1024 * 1024 + 1);
  assert.equal(over.length, 4194305);
  expectError(cli(['expert', '--action', 'validate', '--file', fixture(over)]));
});
test('invalid UTF-8 rejected', () => expectError(cli(['expert', '--action', 'validate', '--file', fixture(Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]))])));
test('truncated multibyte sequence rejected', () => expectError(cli(['expert', '--action', 'validate', '--file', fixture(Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xe4, 0xb8]), Buffer.from('"}')]))])));
test('UTF-8 BOM accepted', () => {
  const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(expertRequest()))]);
  expectResult(cli(['expert', '--action', 'validate', '--file', fixture(buf)]), validateExpertRequest(expertRequest()), 0);
});
test('Markdown fence rejected', () => {
  expectError(cli(['expert', '--action', 'validate', '--file', fixture('```json\n' + JSON.stringify(expertRequest()) + '\n```\n')]));
});
for (const [name, text] of Object.entries({
  'invalid JSON': `{"a": ${MARK}`, 'empty file': '', 'whitespace only': '  \n', 'trailing garbage': '{} {}', 'JSON with comment': '{/*x*/}',
})) {
  test(`data error: ${name}`, () => expectError(cli(['expert', '--action', 'validate', '--file', fixture(text)])));
}

const envelopeActions = [
  ['host', 'start', ['envelope', 'gate']],
  ['host', 'run', ['envelope', 'events']],
  ['host', 'conflict', ['activeEnvelopes', 'incoming']],
  ['expert', 'modules', ['request', 'catalog']],
  ['expert', 'use', ['request', 'decision', 'environment']],
];
for (const [category, action, keys] of envelopeActions) {
  const good = Object.fromEntries(routes.find((x) => x[0] === category && x[1] === action)[2] && Object.entries(routes.find((x) => x[0] === category && x[1] === action)[2]));
  test(`closed envelope ${category} ${action}: missing/extra/non-object/array rejected`, () => {
    for (const key of keys) {
      const missing = {...good};
      delete missing[key];
      expectError(route(category, action, missing));
    }
    expectError(route(category, action, {...good, extra: 1}));
    expectError(route(category, action, []));
    expectError(route(category, action, [good]));
    expectError(route(category, action, null));
    expectError(route(category, action, 'text'));
    expectError(route(category, action, 7));
    expectError(route(category, action, {}));
  });
}

test('no coercion: string number in envelope is delegated unchanged and fails API validation', () => {
  const r = route('host', 'start', {envelope: task(), gate: JSON.stringify(startGate())});
  expectError(r);
});

test('underlying API INVALID_ARGUMENT -> same code with generic message, no echo', () => {
  const bad = expertRequest();
  bad.goal = `${MARK} ${123}`;
  bad.unknownField = MARK;
  const r = route('expert', 'validate', bad);
  expectError(r, 'INVALID_ARGUMENT');
  const arr = route('expert', 'validate', [MARK]);
  expectError(arr, 'INVALID_ARGUMENT');
  const inv = inventory();
  inv.contract = MARK;
  expectError(route('inventory', 'validate', inv), 'INVALID_ARGUMENT');
  expectError(route('inventory', 'assess', inv), 'INVALID_ARGUMENT');
});

test('underlying API INVALID_STATE -> same code, generic message', () => {
  const dup = task({runId: 'Duplicate', attemptId: 'B1'});
  const r = route('host', 'conflict', {activeEnvelopes: [dup, structuredClone(dup)], incoming: task({runId: 'Incoming'})});
  expectError(r, 'INVALID_STATE');
  const r2 = route('host', 'conflict', {activeEnvelopes: [dup], incoming: task({runId: 'Duplicate'})});
  expectError(r2, 'INVALID_STATE');
});

test('errors never echo synthetic secret marker from file content or path', () => {
  const d = join(root, `dir-${MARK}`);
  mkdirSync(d);
  const p = join(d, `file-${MARK}.json`);
  writeFileSync(p, `not json ${MARK}`);
  expectError(cli(['inventory', '--action', 'validate', '--file', p]));
  expectError(cli(['inventory', '--action', 'validate', '--file', join(d, `missing-${MARK}.json`)]));
  expectError(cli(['inventory', '--action', 'bogus', '--file', p]));
  expectError(cli(['inventory', '--action', 'validate', '--file', d]));
});

test('successful runs keep stderr empty and never write files', () => {
  const d = dir();
  const p = fixture(inventory(), {where: d});
  const snap = () => readdirSync(d).map((n) => [n, statSync(join(d, n)).mtimeMs, readFileSync(join(d, n), 'utf8')]);
  const before = snap();
  for (const [category, action, value] of routes) {
    const q = fixture(value, {where: dir()});
    const r = cli([category, '--action', action, '--file', q], {cwd: d});
    assert.equal(r.stderr, '');
  }
  cli(['inventory', '--action', 'assess', '--file', p], {cwd: d});
  cli(['inventory', '--action', 'bogus', '--file', p], {cwd: d});
  assert.deepEqual(snap(), before);
  assert.deepEqual(readdirSync(d), ['in.json']);
});

test('implementation spawns no children and imports no pi SDK (source check)', () => {
  const src = readFileSync(CLI, 'utf8');
  assert.equal(/child_process|node:http|node:https|node:net|node:dgram|fetch\(/.test(src), false);
  assert.equal(/pi-coding-agent|@mariozechner|writeFileSync|appendFileSync|createWriteStream/.test(src), false);
});
