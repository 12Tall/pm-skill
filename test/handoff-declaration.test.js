import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assessHandoffDeclaration,
  createHandoffDraft,
  validateHandoffDeclaration,
} from '../src/handoff-declaration.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const ARTIFACT_SLOTS = ['designed', 'audit', 'findings', 'review', 'commands', 'check', 'unchangedProof', 'manifest'];
const LOCAL_CODES = [
  'IDENTITY_UNREPORTED', 'IDENTITY_MISMATCH', 'COMPLETION_NOT_DECLARED', 'READY_NOT_DECLARED',
  'EVIDENCE_NOT_DECLARED', 'VERDICT_NOT_PASS', 'INDEPENDENCE_DECLARATION_MISMATCH', 'FINDINGS_UNREPORTED',
  'OPEN_FINDING', 'BLOCKING_FINDING', 'FINDING_STATE_CONFLICT', 'FINDING_BLOCKER_NOT_OPEN',
  'READY_BLOCKERS_MISMATCH', 'CODE_PATH_MISSING', 'CODE_PATH_UNEXPECTED', 'CODE_HASH_MISMATCH',
  'ARTIFACT_UNREPORTED', 'MANIFEST_PATH_MISMATCH', 'ARTIFACT_ALIAS', 'REFERENCE_USES_CONTROL',
  'CURRENT_EXECUTION_REFERENCE_MISMATCH', 'EXECUTION_UNREPORTED', 'EXECUTION_POLICY_MISMATCH',
  'CURRENT_COMMAND_MINIMUM_NOT_MET', 'INHERITED_TASK_MISMATCH', 'INHERITED_RUN_REUSED',
  'INHERITED_CODE_MISMATCH', 'INHERITED_REFERENCE_ALIAS', 'INVENTORY_UNREPORTED', 'INVENTORY_BLOCKED',
  'CONTROL_PATH_MISMATCH', 'TASK_PATH_IS_CONTROL', 'REQUIRED_PATH_UNDECLARED', 'TASK_FILE_UNOBSERVED',
  'TASK_ENTRY_MISSING', 'REFERENCE_UNOBSERVED', 'REFERENCE_METADATA_MISMATCH', 'CURRENT_FILE_NOT_OWNED',
  'PRESERVATION_UNDECLARED', 'PRESERVATION_BINDING_MISMATCH',
].sort();
const T013_CODES = [
  'CONTROL_FILE_UNOBSERVED', 'CONTROL_PATH_NOT_OWNED', 'EXCLUSION_MISSING', 'EXCLUSION_NOT_ALLOWED',
  'EXCLUDED_ENTRY_PRESENT', 'OWN_FILE_UNOBSERVED', 'OWN_FILE_OMITTED', 'REQUIRED_FILE_UNOBSERVED',
  'REQUIRED_ENTRY_MISSING', 'REQUIRED_PATH_EXCLUDED', 'MANIFEST_ENTRY_UNOBSERVED',
  'MANIFEST_METADATA_MISMATCH', 'PRESERVED_FILE_UNOBSERVED', 'PRESERVED_FILE_CHANGED',
].sort();

function file(path, sha256 = SHA_A, bytes = 1) {
  return {path, bytes, sha256};
}

function clone(value) {
  return structuredClone(value);
}

function define(target, key, value) {
  Object.defineProperty(target, key, {value, enumerable: true, configurable: true, writable: true});
}

function baseBinding(overrides = {}) {
  return {
    taskId: 'T016',
    runId: 'run-current',
    attempt: 1,
    role: 'implementer',
    provider: 'openai-codex',
    model: 'gpt-5.6-sol',
    controls: {
      manifestPath: 'evidence/manifest.json',
      readyPath: 'evidence/ready.json',
    },
    codePaths: ['src/handoff-declaration.js', 'test/handoff-declaration.test.js', 'docs/handoff-declaration.md'],
    requiredPaths: ['contract/input.md'],
    preserved: [],
    executionPolicy: 'current_only',
    minimumCurrentProductCommands: 2,
    ...overrides,
  };
}

function inheritedEntry(binding, overrides = {}) {
  const codeFiles = {};
  for (const path of binding.codePaths) define(codeFiles, path, SHA_A);
  return {
    identity: {
      taskId: binding.taskId,
      runId: 'run-old',
      attempt: 1,
      role: 'implementer',
      provider: binding.provider,
      model: binding.model,
    },
    sourceReady: file('history/ready.json'),
    receipt: file('history/commands.json'),
    results: file('history/check.json'),
    unchangedProof: file('history/unchanged.json'),
    codeFiles,
    productCommands: 3,
    ...overrides,
  };
}

function makeReady(binding, {currentCommands = 2, inherited = [], failureEvidence = []} = {}) {
  const codeFiles = {};
  for (const path of binding.codePaths) define(codeFiles, path, SHA_A);
  const artifacts = {
    designed: file('evidence/plan.md'),
    audit: file('evidence/audit.md'),
    findings: file('evidence/findings.json'),
    review: file('evidence/review.md'),
    commands: file('evidence/commands.json'),
    check: file('evidence/check.json'),
    unchangedProof: file('evidence/unchanged.json'),
    manifest: file(binding.controls.manifestPath),
  };
  return {
    contract: 'pm.handoff-declaration',
    version: 1,
    identity: {
      taskId: binding.taskId,
      runId: binding.runId,
      attempt: binding.attempt,
      role: binding.role,
      provider: binding.provider,
      model: binding.model,
    },
    completed: true,
    ready: true,
    independentReviewCompleted: binding.role === 'tester',
    evidenceComplete: true,
    productAccepted: false,
    verdict: 'pass',
    blockers: [],
    codeFiles,
    artifacts,
    findings: {open: [], resolved: [], processDeviations: ['PROC-RECORDED'], blockers: []},
    execution: {
      current: {
        productCommands: currentCommands,
        receipt: clone(artifacts.commands),
        results: clone(artifacts.check),
      },
      inherited,
    },
    failureEvidence,
  };
}

function putFile(map, value) {
  if (!map.has(value.path)) map.set(value.path, clone(value));
}

function rebuildInventory(handoff) {
  const {binding, ready} = handoff;
  const observed = new Map();
  const required = new Set([...binding.codePaths, ...binding.requiredPaths]);
  const owned = new Set([binding.controls.manifestPath, binding.controls.readyPath]);
  const preserved = new Map(binding.preserved.map((entry) => [entry.path, clone(entry)]));
  const references = [];

  putFile(observed, file(binding.controls.manifestPath));
  putFile(observed, file(binding.controls.readyPath));
  for (const path of binding.codePaths) putFile(observed, file(path, ready.codeFiles[path]));
  for (const path of binding.requiredPaths) putFile(observed, file(path));

  for (const [slot, artifact] of Object.entries(ready.artifacts)) {
    if (artifact === null) continue;
    references.push({file: artifact, manifestSlot: slot === 'manifest'});
    putFile(observed, artifact);
    if (slot !== 'manifest') owned.add(artifact.path);
  }
  if (ready.execution !== null) {
    const current = ready.execution.current;
    for (const currentFile of [current.receipt, current.results]) {
      references.push({file: currentFile, manifestSlot: false});
      putFile(observed, currentFile);
      owned.add(currentFile.path);
    }
    for (const inherited of ready.execution.inherited) {
      for (const oldFile of [inherited.sourceReady, inherited.receipt, inherited.results, inherited.unchangedProof]) {
        references.push({file: oldFile, manifestSlot: false});
        putFile(observed, oldFile);
        preserved.set(oldFile.path, clone(oldFile));
      }
    }
  }
  for (const failure of ready.failureEvidence) {
    references.push({file: failure, manifestSlot: false});
    putFile(observed, failure);
    if (!owned.has(failure.path)) preserved.set(failure.path, clone(failure));
  }
  for (const entry of binding.preserved) putFile(observed, entry);
  for (const {file: reference, manifestSlot} of references) {
    if (!manifestSlot) required.add(reference.path);
  }

  const manifestPaths = new Set([...required, ...owned]);
  manifestPaths.delete(binding.controls.manifestPath);
  manifestPaths.delete(binding.controls.readyPath);
  const entries = [...manifestPaths].map((path) => clone(observed.get(path) ?? file(path)));
  for (const entry of entries) putFile(observed, entry);

  handoff.inventory = {
    contract: 'pm.evidence-inventory',
    version: 1,
    controls: clone(binding.controls),
    inventory: [...observed.values()],
    manifest: {
      entries,
      exclusions: [binding.controls.manifestPath, binding.controls.readyPath],
    },
    ownedPaths: [...owned],
    requiredPaths: [...required],
    preserved: [...preserved.values()],
  };
  return handoff;
}

function validHandoff(options = {}) {
  const binding = baseBinding(options.binding);
  const inherited = options.inherited ?? [];
  const ready = makeReady(binding, {
    currentCommands: options.currentCommands ?? 2,
    inherited,
    failureEvidence: options.failureEvidence ?? [],
  });
  return rebuildInventory({binding, ready, inventory: null});
}

function mixedHandoff() {
  const binding = baseBinding({executionPolicy: 'mixed'});
  const inherited = inheritedEntry(binding);
  return validHandoff({binding: {executionPolicy: 'mixed'}, inherited: [inherited]});
}

function invalidArgument(operation) {
  assert.throws(operation, (error) => error instanceof Error && error.code === 'INVALID_ARGUMENT');
}

function codes(result) {
  return result.reasons.map((reason) => reason.code);
}

function removePath(array, path, selector = (value) => value) {
  const index = array.findIndex((value) => selector(value) === path);
  assert.notEqual(index, -1);
  array.splice(index, 1);
}

test('H01 draft uses the closed table, stays conservative, detached, and necessarily blocked', () => {
  const binding = baseBinding();
  const before = clone(binding);
  const first = createHandoffDraft(binding);
  const second = createHandoffDraft(binding);
  assert.deepEqual(binding, before);
  assert.deepEqual(Object.keys(first), ['binding', 'ready', 'inventory']);
  assert.equal(first.inventory, null);
  assert.equal(first.ready.identity, null);
  assert.equal(first.ready.completed, false);
  assert.equal(first.ready.ready, false);
  assert.equal(first.ready.independentReviewCompleted, false);
  assert.equal(first.ready.evidenceComplete, false);
  assert.equal(first.ready.productAccepted, false);
  assert.equal(first.ready.verdict, 'pending');
  assert.deepEqual(first.ready.blockers, []);
  assert.deepEqual(first.ready.codeFiles, {});
  assert.deepEqual(Object.keys(first.ready.artifacts), ARTIFACT_SLOTS);
  assert.ok(Object.values(first.ready.artifacts).every((value) => value === null));
  assert.equal(first.ready.findings, null);
  assert.equal(first.ready.execution, null);
  assert.deepEqual(first.ready.failureEvidence, []);
  assert.notEqual(first.binding, binding);
  assert.notEqual(first.binding, second.binding);
  assert.notEqual(first.ready, second.ready);
  assert.equal(assessHandoffDeclaration(first).status, 'blocked');
});

test('H02-H03 current, tester, inherited_only, and mixed declaration-consistent cases preserve fixed false boundaries', () => {
  const current = validHandoff();
  const tester = validHandoff({binding: {role: 'tester', runId: 'run-tester'}});
  const inheritedBinding = baseBinding({executionPolicy: 'inherited_only', minimumCurrentProductCommands: 0});
  const inheritedOnly = validHandoff({
    binding: {executionPolicy: 'inherited_only', minimumCurrentProductCommands: 0},
    currentCommands: 0,
    inherited: [inheritedEntry(inheritedBinding)],
  });
  const mixed = mixedHandoff();
  for (const value of [current, tester, inheritedOnly, mixed]) {
    const result = assessHandoffDeclaration(value);
    assert.equal(result.status, 'consistent_by_declaration');
    assert.deepEqual(result.reasons, []);
    assert.equal(result.filesRead, false);
    assert.equal(result.contentVerified, false);
    assert.equal(result.identityAuthenticated, false);
    assert.equal(result.lifecycleVerified, false);
    assert.equal(result.independenceVerified, false);
    assert.equal(result.hostActionExecuted, false);
    assert.equal(result.productAccepted, false);
    assert.deepEqual(result.effects, []);
  }
  assert.equal(assessHandoffDeclaration(inheritedOnly).checked.currentProductCommands, 0);
  assert.deepEqual(assessHandoffDeclaration(mixed).checked.inheritedProductCommands, [{runId: 'run-old', productCommands: 3}]);
});

test('H04-H06 every closed layer rejects missing/unknown fields while nullable positions remain structural', () => {
  const specimen = validHandoff();
  const layers = [
    [[], ['binding', 'ready', 'inventory']],
    [['binding'], Object.keys(specimen.binding)],
    [['binding', 'controls'], ['manifestPath', 'readyPath']],
    [['ready'], Object.keys(specimen.ready)],
    [['ready', 'identity'], Object.keys(specimen.ready.identity)],
    [['ready', 'artifacts'], ARTIFACT_SLOTS],
    [['ready', 'findings'], ['open', 'resolved', 'processDeviations', 'blockers']],
    [['ready', 'execution'], ['current', 'inherited']],
    [['ready', 'execution', 'current'], ['productCommands', 'receipt', 'results']],
    [['ready', 'execution', 'current', 'receipt'], ['path', 'bytes', 'sha256']],
  ];
  const withInherited = mixedHandoff();
  layers.push([['ready', 'execution', 'inherited', 0], Object.keys(withInherited.ready.execution.inherited[0])]);
  for (const [path, fields] of layers) {
    const source = path.includes('inherited') ? withInherited : specimen;
    for (const field of fields) {
      const value = clone(source);
      let target = value;
      for (const part of path) target = target[part];
      delete target[field];
      invalidArgument(() => validateHandoffDeclaration(value));
    }
    const value = clone(source);
    let target = value;
    for (const part of path) target = target[part];
    target.unknown = true;
    invalidArgument(() => validateHandoffDeclaration(value));
  }
  const draft = createHandoffDraft(baseBinding());
  assert.deepEqual(validateHandoffDeclaration(draft), draft);
  const bad = clone(draft);
  bad.ready.completed = null;
  invalidArgument(() => validateHandoffDeclaration(bad));
  const acceptedFalseOnly = clone(specimen);
  acceptedFalseOnly.ready.productAccepted = true;
  invalidArgument(() => validateHandoffDeclaration(acceptedFalseOnly));
});

test('H07-H20 and H21 exercise all 40 local reason classes without suppressing combined diagnostics', () => {
  const cases = [];
  const addCase = (mutate, base = validHandoff()) => {
    const value = clone(base);
    mutate(value);
    cases.push(value);
  };
  addCase((v) => { v.ready.identity = null; });
  addCase((v) => { v.ready.identity.model = 'other-model'; });
  addCase((v) => { v.ready.completed = false; });
  addCase((v) => { v.ready.ready = false; });
  addCase((v) => { v.ready.evidenceComplete = false; });
  addCase((v) => { v.ready.verdict = 'blocked'; });
  addCase((v) => { v.ready.independentReviewCompleted = true; });
  addCase((v) => { v.ready.findings = null; });
  addCase((v) => { v.ready.findings.open = ['OPEN-1']; });
  addCase((v) => { v.ready.findings.open = ['BLOCK-1']; v.ready.findings.blockers = ['BLOCK-1']; v.ready.blockers = ['BLOCK-1']; });
  addCase((v) => { v.ready.findings.open = ['SAME-1']; v.ready.findings.resolved = ['SAME-1']; });
  addCase((v) => { v.ready.findings.blockers = ['BLOCK-2']; v.ready.blockers = ['BLOCK-2']; });
  addCase((v) => { v.ready.blockers = ['BLOCK-3']; });
  addCase((v) => { delete v.ready.codeFiles[v.binding.codePaths[0]]; });
  addCase((v) => { define(v.ready.codeFiles, 'extra/code.js', SHA_A); });
  addCase((v) => { v.ready.codeFiles[v.binding.codePaths[0]] = SHA_B; });
  addCase((v) => { v.ready.artifacts.audit = null; });
  addCase((v) => { v.ready.artifacts.manifest.path = 'evidence/wrong-manifest.json'; });
  addCase((v) => { v.ready.artifacts.audit = clone(v.ready.artifacts.designed); });
  addCase((v) => { v.ready.artifacts.designed = file(v.binding.controls.readyPath); });
  addCase((v) => { v.ready.execution.current.receipt = file('evidence/other-commands.json'); });
  addCase((v) => { v.ready.execution = null; });
  addCase((v) => { v.binding.executionPolicy = 'inherited_only'; });
  addCase((v) => { v.binding.minimumCurrentProductCommands = 3; });
  addCase((v) => { v.ready.execution.inherited[0].identity.taskId = 'T999'; }, mixedHandoff());
  addCase((v) => { v.ready.execution.inherited[0].identity.runId = v.binding.runId; }, mixedHandoff());
  addCase((v) => { v.ready.execution.inherited[0].codeFiles[v.binding.codePaths[0]] = SHA_B; }, mixedHandoff());
  addCase((v) => { v.ready.execution.inherited[0].results = clone(v.ready.execution.inherited[0].receipt); }, mixedHandoff());
  addCase((v) => { v.inventory = null; });
  addCase((v) => { removePath(v.inventory.inventory, v.binding.controls.manifestPath, (entry) => entry.path); });
  addCase((v) => { v.inventory.controls.readyPath = 'evidence/other-ready.json'; });
  addCase((v) => { v.binding.requiredPaths.push(v.binding.controls.readyPath); });
  addCase((v) => { removePath(v.inventory.requiredPaths, v.binding.codePaths[0]); });
  addCase((v) => { removePath(v.inventory.inventory, v.binding.codePaths[0], (entry) => entry.path); });
  addCase((v) => { removePath(v.inventory.manifest.entries, v.binding.codePaths[0], (entry) => entry.path); });
  addCase((v) => { removePath(v.inventory.inventory, v.ready.artifacts.designed.path, (entry) => entry.path); });
  addCase((v) => { v.inventory.inventory.find((entry) => entry.path === v.ready.artifacts.designed.path).bytes += 1; });
  addCase((v) => { removePath(v.inventory.ownedPaths, v.ready.artifacts.designed.path); });
  const preserved = file('history/preserved.txt');
  const preservedBase = validHandoff({binding: {preserved: [preserved]}});
  addCase((v) => { v.inventory.preserved = []; }, preservedBase);
  addCase((v) => { v.inventory.preserved[0].sha256 = SHA_B; }, preservedBase);

  const seen = new Set();
  for (const value of cases) {
    const result = assessHandoffDeclaration(value);
    assert.equal(result.status, 'blocked');
    for (const reason of result.reasons) seen.add(reason.code);
  }
  assert.deepEqual([...seen].sort(), LOCAL_CODES);
});

test('H09 reports ready blockers even when findings are unreported', () => {
  const value = validHandoff();
  value.ready.findings = null;
  value.ready.blockers = ['BLOCK-WITHOUT-FINDINGS'];
  const result = assessHandoffDeclaration(value);
  assert.ok(result.reasons.some((reason) =>
    reason.code === 'FINDINGS_UNREPORTED' && reason.field === 'ready.findings' && reason.value === null));
  assert.ok(result.reasons.some((reason) =>
    reason.code === 'BLOCKING_FINDING' && reason.field === 'ready.blockers'
      && reason.value === 'BLOCK-WITHOUT-FINDINGS'));
});

test('H13 preserves a complete T013 blocked assessment with all 14 inventory diagnostics', () => {
  const value = validHandoff();
  value.inventory = {
    contract: 'pm.evidence-inventory',
    version: 1,
    controls: clone(value.binding.controls),
    inventory: [file('meta/mismatch.txt', SHA_A), file('meta/changed.txt', SHA_B)],
    manifest: {
      entries: [file('extra/excluded.txt'), file('meta/unobserved.txt'), file('meta/mismatch.txt', SHA_B)],
      exclusions: ['extra/excluded.txt'],
    },
    ownedPaths: ['own/missing.txt'],
    requiredPaths: ['required/missing.txt', 'extra/excluded.txt'],
    preserved: [file('preserved/missing.txt'), file('meta/changed.txt', SHA_A)],
  };
  const result = assessHandoffDeclaration(value);
  assert.equal(result.status, 'blocked');
  assert.ok(codes(result).includes('INVENTORY_BLOCKED'));
  assert.deepEqual([...new Set(result.inventoryAssessment.reasons.map((reason) => reason.code))].sort(), T013_CODES);
});

test('H14-H20 distinguish absence from mismatch, current ownership, reference equality, and preservation duties', () => {
  const absent = validHandoff();
  const path = absent.ready.artifacts.designed.path;
  removePath(absent.inventory.inventory, path, (entry) => entry.path);
  let result = assessHandoffDeclaration(absent);
  assert.ok(codes(result).includes('REFERENCE_UNOBSERVED'));
  assert.ok(!codes(result).includes('REFERENCE_METADATA_MISMATCH'));

  for (const field of ['bytes', 'sha256']) {
    const mismatch = validHandoff();
    const observed = mismatch.inventory.inventory.find((entry) => entry.path === path);
    observed[field] = field === 'bytes' ? observed.bytes + 1 : SHA_B;
    result = assessHandoffDeclaration(mismatch);
    assert.ok(codes(result).includes('REFERENCE_METADATA_MISMATCH'));
  }

  const failure = file('history/first-failure.tap');
  const historicalFailure = validHandoff({failureEvidence: [failure]});
  assert.equal(assessHandoffDeclaration(historicalFailure).status, 'consistent_by_declaration');
  historicalFailure.inventory.preserved = [];
  assert.ok(codes(assessHandoffDeclaration(historicalFailure)).includes('PRESERVATION_UNDECLARED'));

  const mismatch = validHandoff();
  mismatch.ready.execution.current.receipt.bytes += 1;
  assert.ok(codes(assessHandoffDeclaration(mismatch)).includes('CURRENT_EXECUTION_REFERENCE_MISMATCH'));
});

test('H21 reasons are deduplicated and sorted by raw UTF-16 code units, independent of array order', () => {
  const value = validHandoff();
  define(value.ready.codeFiles, '路径/\uE000.js', SHA_A);
  define(value.ready.codeFiles, '路径/😀.js', SHA_A);
  value.ready.failureEvidence = [file('历史/😀.tap'), file('历史/\uE000.tap')];
  const first = assessHandoffDeclaration(value);
  const reordered = clone(value);
  reordered.ready.failureEvidence.reverse();
  reordered.inventory.inventory.reverse();
  reordered.inventory.manifest.entries.reverse();
  const second = assessHandoffDeclaration(reordered);
  assert.deepEqual(first.reasons, second.reasons);
  const expected = [...first.reasons].sort((a, b) => {
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    if (a.field !== b.field) return a.field < b.field ? -1 : 1;
    if (a.value === null) return b.value === null ? 0 : -1;
    if (b.value === null) return 1;
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  });
  assert.deepEqual(first.reasons, expected);
  assert.equal(new Set(first.reasons.map((reason) => JSON.stringify(reason))).size, first.reasons.length);
});

test('H22 checked values are exact, unknown execution stays null, and inherited counts sort without summing', () => {
  const draftResult = assessHandoffDeclaration(createHandoffDraft(baseBinding()));
  assert.equal(draftResult.checked.currentProductCommands, null);
  assert.equal(draftResult.checked.inheritedProductCommands, null);

  const binding = baseBinding({executionPolicy: 'mixed'});
  const z = inheritedEntry(binding, {identity: {...inheritedEntry(binding).identity, runId: 'z-run'}, productCommands: 4});
  const a = inheritedEntry(binding, {
    identity: {...inheritedEntry(binding).identity, runId: 'a-run'},
    sourceReady: file('history/a-ready.json'), receipt: file('history/a-commands.json'),
    results: file('history/a-check.json'), unchangedProof: file('history/a-unchanged.json'), productCommands: 2,
  });
  const value = validHandoff({binding: {executionPolicy: 'mixed'}, inherited: [z, a]});
  const result = assessHandoffDeclaration(value);
  assert.deepEqual(result.checked.inheritedProductCommands, [
    {runId: 'a-run', productCommands: 2},
    {runId: 'z-run', productCommands: 4},
  ]);
  assert.equal(result.checked.codeFiles, value.binding.codePaths.length);
  assert.equal(result.checked.requiredPaths, new Set(value.inventory.requiredPaths).size);
});

test('H23-H25 enforce identifiers, full-string models, number/path/hash rules, uniqueness, and business bounds', () => {
  const good = baseBinding({attempt: Number.MAX_SAFE_INTEGER, minimumCurrentProductCommands: 1000});
  assert.deepEqual(createHandoffDraft(good).binding, good);
  for (const patch of [
    {taskId: 'bad\n'}, {runId: ' bad'}, {provider: 'model\n'}, {model: ''}, {attempt: 0},
    {attempt: -0}, {attempt: Number.MAX_SAFE_INTEGER + 1}, {minimumCurrentProductCommands: 1001},
    {minimumCurrentProductCommands: -0},
  ]) invalidArgument(() => createHandoffDraft({...baseBinding(), ...patch}));

  for (const path of ['', '/abs', 'a//b', 'a/./b', 'a/../b', 'a\\b', 'a:b', ' a', 'a ', 'a\n', 'a/']) {
    invalidArgument(() => createHandoffDraft(baseBinding({codePaths: [path]})));
  }
  assert.equal(createHandoffDraft(baseBinding({codePaths: ['中文/内部 空格.js']})).binding.codePaths[0], '中文/内部 空格.js');

  const duplicate = baseBinding({codePaths: ['a.js', 'a.js']});
  invalidArgument(() => createHandoffDraft(duplicate));
  invalidArgument(() => createHandoffDraft(baseBinding({requiredPaths: Array.from({length: 129}, (_, i) => `r/${i}`)})));
  invalidArgument(() => createHandoffDraft(baseBinding({codePaths: Array.from({length: 33}, (_, i) => `c/${i}`)})));

  const badHash = validHandoff();
  badHash.ready.codeFiles[badHash.binding.codePaths[0]] = 'A'.repeat(64);
  invalidArgument(() => validateHandoffDeclaration(badHash));
});

test('H26 accepts ordinary/null/frozen/shared acyclic data and returns detached ordinary outputs across APIs', () => {
  const binding = baseBinding();
  binding.controls = Object.freeze(Object.assign(Object.create(null), binding.controls));
  binding.codePaths = Object.freeze(binding.codePaths);
  const draft = createHandoffDraft(Object.freeze(binding));
  assert.equal(Object.getPrototypeOf(draft.binding), Object.prototype);
  assert.equal(Object.getPrototypeOf(draft.binding.controls), Object.prototype);
  assert.equal(Object.getPrototypeOf(draft.binding.codePaths), Array.prototype);

  const value = validHandoff();
  const shared = value.ready.artifacts.commands;
  value.ready.execution.current.receipt = shared;
  const validated = validateHandoffDeclaration(value);
  assert.notEqual(validated, value);
  assert.notEqual(validated.ready.artifacts.commands, shared);
  assert.notEqual(validated.ready.artifacts.commands, validated.ready.execution.current.receipt);
  const assessed1 = assessHandoffDeclaration(value);
  const assessed2 = assessHandoffDeclaration(value);
  assert.notEqual(assessed1, assessed2);
  assert.notEqual(assessed1.reasons, assessed2.reasons);
});

test('H27 own __proto__ is rejected in closed layers but preserved safely as a CodeMap path', () => {
  const closed = baseBinding();
  define(closed, '__proto__', 'unexpected');
  invalidArgument(() => createHandoffDraft(closed));

  const value = validHandoff({binding: {codePaths: ['__proto__']}});
  const validated = validateHandoffDeclaration(value);
  assert.equal(Object.getPrototypeOf(validated.ready.codeFiles), Object.prototype);
  assert.equal(Object.hasOwn(validated.ready.codeFiles, '__proto__'), true);
  assert.equal(validated.ready.codeFiles.__proto__, SHA_A);
  assert.equal(assessHandoffDeclaration(value).status, 'consistent_by_declaration');
});

test('H28 rejects accessors without invocation, symbols, hidden data, sparse/extended arrays, prototypes, and cycles', () => {
  let getterCalls = 0;
  const getter = baseBinding();
  Object.defineProperty(getter, 'taskId', {enumerable: true, get() { getterCalls += 1; return 'T016'; }});
  invalidArgument(() => createHandoffDraft(getter));
  assert.equal(getterCalls, 0);

  const setter = baseBinding();
  Object.defineProperty(setter, 'taskId', {enumerable: true, set() {}});
  invalidArgument(() => createHandoffDraft(setter));
  const symbol = baseBinding();
  symbol[Symbol('x')] = 1;
  invalidArgument(() => createHandoffDraft(symbol));
  const hidden = baseBinding();
  Object.defineProperty(hidden, 'hidden', {value: 1, enumerable: false});
  invalidArgument(() => createHandoffDraft(hidden));
  const sparse = baseBinding();
  sparse.codePaths = new Array(1);
  invalidArgument(() => createHandoffDraft(sparse));
  const extended = baseBinding();
  extended.codePaths.extra = true;
  invalidArgument(() => createHandoffDraft(extended));
  const exotic = baseBinding();
  exotic.controls = Object.create({manifestPath: 'x'});
  exotic.controls.readyPath = 'r';
  invalidArgument(() => createHandoffDraft(exotic));
  const cyclic = baseBinding();
  cyclic.self = cyclic;
  invalidArgument(() => createHandoffDraft(cyclic));
});

test('H29 enforces depth, node, string, key, array and object-key budgets with controlled INVALID_ARGUMENT', () => {
  const deep = baseBinding();
  let cursor = deep;
  for (let i = 0; i < 12_000; i += 1) {
    const next = {};
    define(cursor, i === 0 ? 'extra' : 'next', next);
    cursor = next;
  }
  invalidArgument(() => createHandoffDraft(deep));

  const strings = baseBinding();
  strings.extra = 'x'.repeat(1_000_001);
  invalidArgument(() => createHandoffDraft(strings));
  const longKey = baseBinding();
  define(longKey, 'k'.repeat(301), true);
  invalidArgument(() => createHandoffDraft(longKey));
  const tooManyArray = baseBinding();
  tooManyArray.extra = Array.from({length: 1001}, () => 0);
  invalidArgument(() => createHandoffDraft(tooManyArray));
  const tooManyKeys = baseBinding();
  tooManyKeys.extra = Object.fromEntries(Array.from({length: 101}, (_, i) => [`k${i}`, i]));
  invalidArgument(() => createHandoffDraft(tooManyKeys));
  const tooManyNodes = baseBinding();
  tooManyNodes.extra = Array.from({length: 1000}, () => Array.from({length: 40}, () => 0));
  invalidArgument(() => createHandoffDraft(tooManyNodes));
});

test('H30 validate only checks shape while assess gathers relation failures, and create never mutates binding', () => {
  const value = validHandoff();
  value.ready.completed = false;
  value.ready.artifacts.audit = null;
  const before = clone(value);
  assert.deepEqual(validateHandoffDeclaration(value), value);
  const result = assessHandoffDeclaration(value);
  assert.ok(codes(result).includes('COMPLETION_NOT_DECLARED'));
  assert.ok(codes(result).includes('ARTIFACT_UNREPORTED'));
  assert.deepEqual(value, before);
  const binding = baseBinding();
  const bindingBefore = clone(binding);
  createHandoffDraft(binding);
  assert.deepEqual(binding, bindingBefore);
});

test('H07 and H11 check each identity field and each artifact slot independently', () => {
  const replacements = {
    taskId: 'T999',
    runId: 'run-other',
    attempt: 2,
    role: 'tester',
    provider: 'other-provider',
    model: 'other-model',
  };
  for (const [field, replacement] of Object.entries(replacements)) {
    const value = validHandoff();
    value.ready.identity[field] = replacement;
    const result = assessHandoffDeclaration(value);
    assert.ok(result.reasons.some((reason) =>
      reason.code === 'IDENTITY_MISMATCH' && reason.field === `ready.identity.${field}`));
  }
  for (const slot of ARTIFACT_SLOTS) {
    const value = validHandoff();
    value.ready.artifacts[slot] = null;
    const result = assessHandoffDeclaration(value);
    assert.ok(result.reasons.some((reason) =>
      reason.code === 'ARTIFACT_UNREPORTED' && reason.field === `ready.artifacts.${slot}`));
  }
});

test('H10, H18, H19 and H23 enforce CodeMap shape, all policy counterexamples, current minimum, and inherited counts/runs', () => {
  const nestedCode = validHandoff();
  nestedCode.ready.codeFiles[nestedCode.binding.codePaths[0]] = file('not/a/hash');
  invalidArgument(() => validateHandoffDeclaration(nestedCode));

  const currentWithHistory = mixedHandoff();
  currentWithHistory.binding.executionPolicy = 'current_only';
  assert.ok(codes(assessHandoffDeclaration(currentWithHistory)).includes('EXECUTION_POLICY_MISMATCH'));

  const inheritedWithCurrent = mixedHandoff();
  inheritedWithCurrent.binding.executionPolicy = 'inherited_only';
  assert.ok(codes(assessHandoffDeclaration(inheritedWithCurrent)).includes('EXECUTION_POLICY_MISMATCH'));

  const inheritedWithoutHistory = validHandoff({binding: {executionPolicy: 'inherited_only', minimumCurrentProductCommands: 0}, currentCommands: 0});
  assert.ok(codes(assessHandoffDeclaration(inheritedWithoutHistory)).includes('EXECUTION_POLICY_MISMATCH'));

  const mixedWithoutCurrent = mixedHandoff();
  mixedWithoutCurrent.ready.execution.current.productCommands = 0;
  assert.ok(codes(assessHandoffDeclaration(mixedWithoutCurrent)).includes('EXECUTION_POLICY_MISMATCH'));

  const mixedWithoutHistory = validHandoff({binding: {executionPolicy: 'mixed'}});
  assert.ok(codes(assessHandoffDeclaration(mixedWithoutHistory)).includes('EXECUTION_POLICY_MISMATCH'));

  const minimum = mixedHandoff();
  minimum.binding.minimumCurrentProductCommands = 4;
  minimum.ready.execution.inherited[0].productCommands = 1000;
  assert.ok(codes(assessHandoffDeclaration(minimum)).includes('CURRENT_COMMAND_MINIMUM_NOT_MET'));

  for (const badCount of [0, -0, 1001]) {
    const value = mixedHandoff();
    value.ready.execution.inherited[0].productCommands = badCount;
    invalidArgument(() => validateHandoffDeclaration(value));
  }
  const duplicateRun = mixedHandoff();
  duplicateRun.ready.execution.inherited.push(clone(duplicateRun.ready.execution.inherited[0]));
  invalidArgument(() => validateHandoffDeclaration(duplicateRun));
});

test('H23-H25 cover surrogate/hash/bytes/control and every business collection uniqueness family', () => {
  for (const path of ['bad/\ud800', 'bad/\udc00']) {
    invalidArgument(() => createHandoffDraft(baseBinding({codePaths: [path]})));
  }
  invalidArgument(() => createHandoffDraft(baseBinding({controls: {manifestPath: 'same', readyPath: 'same'}})));

  const byteBoundary = baseBinding({preserved: [file('history/max', SHA_A, Number.MAX_SAFE_INTEGER)]});
  assert.equal(createHandoffDraft(byteBoundary).binding.preserved[0].bytes, Number.MAX_SAFE_INTEGER);
  for (const bytes of [-0, Number.MAX_SAFE_INTEGER + 1]) {
    invalidArgument(() => createHandoffDraft(baseBinding({preserved: [file('history/bad', SHA_A, bytes)]})));
  }
  for (const sha256 of [`${SHA_A}\n`, 'A'.repeat(64), 'a'.repeat(63)]) {
    invalidArgument(() => createHandoffDraft(baseBinding({preserved: [file('history/bad', sha256)]})));
  }

  const duplicateCases = [];
  duplicateCases.push(baseBinding({requiredPaths: ['same/path', 'same/path']}));
  duplicateCases.push(baseBinding({preserved: [file('same/path'), file('same/path', SHA_B)]}));
  for (const binding of duplicateCases) invalidArgument(() => createHandoffDraft(binding));

  const duplicateIds = validHandoff();
  duplicateIds.ready.blockers = ['DUP-1', 'DUP-1'];
  invalidArgument(() => validateHandoffDeclaration(duplicateIds));
  const duplicateFindingIds = validHandoff();
  duplicateFindingIds.ready.findings.open = ['DUP-2', 'DUP-2'];
  invalidArgument(() => validateHandoffDeclaration(duplicateFindingIds));
  const duplicateFailures = validHandoff();
  duplicateFailures.ready.failureEvidence = [file('history/f.tap'), file('history/f.tap', SHA_B)];
  invalidArgument(() => validateHandoffDeclaration(duplicateFailures));
  const duplicateInventory = validHandoff();
  duplicateInventory.inventory.requiredPaths.push(duplicateInventory.inventory.requiredPaths[0]);
  invalidArgument(() => validateHandoffDeclaration(duplicateInventory));
});

test('H31 mutually consistent fabricated declarations can pass but never claim real verification or acceptance', () => {
  const result = assessHandoffDeclaration(validHandoff());
  assert.equal(result.status, 'consistent_by_declaration');
  assert.deepEqual(Object.keys(result), [
    'status', 'reasons', 'inventoryAssessment', 'checked', 'filesRead', 'contentVerified',
    'identityAuthenticated', 'lifecycleVerified', 'independenceVerified', 'hostActionExecuted',
    'productAccepted', 'effects',
  ]);
  assert.equal(result.filesRead, false);
  assert.equal(result.contentVerified, false);
  assert.equal(result.identityAuthenticated, false);
  assert.equal(result.independenceVerified, false);
  assert.equal(result.lifecycleVerified, false);
  assert.equal(result.productAccepted, false);
});
