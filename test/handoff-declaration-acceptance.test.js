import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

import * as handoff from '../src/handoff-declaration.js';

const {
  assessHandoffDeclaration,
  createHandoffDraft,
  validateHandoffDeclaration,
} = handoff;

const ARTIFACT_SLOTS = [
  'designed',
  'audit',
  'findings',
  'review',
  'commands',
  'check',
  'unchangedProof',
  'manifest',
];
const NON_MANIFEST_SLOTS = ARTIFACT_SLOTS.filter((slot) => slot !== 'manifest');
const DEFAULT_CODE_PATHS = [
  'src/handoff-declaration.js',
  'test/handoff-declaration.test.js',
  'test/handoff-declaration-acceptance.test.js',
  'docs/handoff-declaration.md',
];

function sha(text) {
  return createHash('sha256').update(text).digest('hex');
}

function makeFile(path, text = `content:${path}`) {
  return {path, bytes: Buffer.byteLength(text), sha256: sha(text)};
}

function copyFile(value) {
  return {path: value.path, bytes: value.bytes, sha256: value.sha256};
}

function defineData(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function codeFile(path) {
  return makeFile(path, `code:${path}`);
}

function makeCodeMap(paths) {
  const output = {};
  for (const path of paths) defineData(output, path, codeFile(path).sha256);
  return output;
}

function makeBinding({
  role = 'implementer',
  policy = 'current_only',
  minimum = policy === 'inherited_only' ? 0 : 1,
  codePaths = DEFAULT_CODE_PATHS,
  requiredPaths = ['docs/designs/015-handoff-declaration.md'],
  preserved = [makeFile('history/prior-ready.json', 'prior-ready')],
} = {}) {
  return {
    taskId: 'Task:Handoff',
    runId: role === 'tester' ? 'Run:Tester' : 'Run:Implementer',
    attempt: 1,
    role,
    provider: 'openai-codex',
    model: 'gpt-5.6-sol',
    controls: {
      manifestPath: 'handoff/MANIFEST.json',
      readyPath: 'handoff/READY.json',
    },
    codePaths: [...codePaths],
    requiredPaths: [...requiredPaths],
    preserved: preserved.map(copyFile),
    executionPolicy: policy,
    minimumCurrentProductCommands: minimum,
  };
}

function identityFor(binding, patch = {}) {
  return {
    taskId: binding.taskId,
    runId: binding.runId,
    attempt: binding.attempt,
    role: binding.role,
    provider: binding.provider,
    model: binding.model,
    ...patch,
  };
}

function safeRunPath(runId) {
  return runId.replaceAll(':', '-').replaceAll('.', '-');
}

function makeInherited(binding, {runId, productCommands = 3} = {}) {
  const root = `history/${safeRunPath(runId)}`;
  return {
    identity: identityFor(binding, {runId, role: 'implementer'}),
    sourceReady: makeFile(`${root}/READY.json`, `${runId}:ready`),
    receipt: makeFile(`${root}/COMMANDS.json`, `${runId}:commands`),
    results: makeFile(`${root}/RESULTS.json`, `${runId}:results`),
    unchangedProof: makeFile(`${root}/UNCHANGED.json`, `${runId}:unchanged`),
    codeFiles: makeCodeMap(binding.codePaths),
    productCommands,
  };
}

function makeReady(binding, {
  currentCommands = binding.executionPolicy === 'inherited_only' ? 0 : 2,
  inherited = [],
  failureEvidence = [makeFile('history/failures/initial.tap', 'initial-red')],
} = {}) {
  const artifacts = {
    designed: makeFile('handoff/DESIGNED.md', 'designed'),
    audit: makeFile('handoff/AUDIT.json', 'audit'),
    findings: makeFile('handoff/FINDINGS.json', 'findings'),
    review: makeFile('handoff/REVIEW.md', 'review'),
    commands: makeFile('handoff/COMMANDS.json', 'commands'),
    check: makeFile('handoff/CHECK.json', 'check'),
    unchangedProof: makeFile('handoff/UNCHANGED.json', 'unchanged'),
    manifest: makeFile(binding.controls.manifestPath, 'manifest-control'),
  };
  return {
    contract: 'pm.handoff-declaration',
    version: 1,
    identity: identityFor(binding),
    completed: true,
    ready: true,
    independentReviewCompleted: binding.role === 'tester',
    evidenceComplete: true,
    productAccepted: false,
    verdict: 'pass',
    blockers: [],
    codeFiles: makeCodeMap(binding.codePaths),
    artifacts,
    findings: {
      open: [],
      resolved: [],
      processDeviations: ['Deviation:Recorded'],
      blockers: [],
    },
    execution: {
      current: {
        productCommands: currentCommands,
        receipt: artifacts.commands,
        results: artifacts.check,
      },
      inherited,
    },
    failureEvidence: failureEvidence.map(copyFile),
  };
}

function allReferenceFiles(ready) {
  const output = [];
  for (const slot of ARTIFACT_SLOTS) {
    if (ready.artifacts[slot] !== null) output.push({slot, file: ready.artifacts[slot]});
  }
  if (ready.execution !== null) {
    output.push({slot: 'current.receipt', file: ready.execution.current.receipt});
    output.push({slot: 'current.results', file: ready.execution.current.results});
    for (const inherited of ready.execution.inherited) {
      output.push({slot: 'inherited.sourceReady', file: inherited.sourceReady});
      output.push({slot: 'inherited.receipt', file: inherited.receipt});
      output.push({slot: 'inherited.results', file: inherited.results});
      output.push({slot: 'inherited.unchangedProof', file: inherited.unchangedProof});
    }
  }
  for (const file of ready.failureEvidence) output.push({slot: 'failureEvidence', file});
  return output;
}

function expectedRequiredPaths(binding, ready) {
  const paths = new Set([...binding.codePaths, ...binding.requiredPaths]);
  for (const {slot, file} of allReferenceFiles(ready)) {
    if (slot !== 'manifest') paths.add(file.path);
  }
  return paths;
}

function currentOwnedPaths(binding, ready) {
  const paths = new Set([binding.controls.manifestPath, binding.controls.readyPath]);
  for (const path of binding.codePaths) paths.add(path);
  for (const path of binding.requiredPaths) paths.add(path);
  for (const slot of NON_MANIFEST_SLOTS) {
    if (ready.artifacts[slot] !== null) paths.add(ready.artifacts[slot].path);
  }
  if (ready.execution !== null) {
    paths.add(ready.execution.current.receipt.path);
    paths.add(ready.execution.current.results.path);
  }
  return paths;
}

function putConsistentFile(map, value) {
  const previous = map.get(value.path);
  if (previous) assert.deepEqual(previous, value, `synthetic fixture metadata differs for ${value.path}`);
  else map.set(value.path, copyFile(value));
}

function buildInventory(binding, ready) {
  const files = new Map();
  const manifestArtifact = ready.artifacts.manifest ?? makeFile(binding.controls.manifestPath, 'manifest-control');
  putConsistentFile(files, manifestArtifact);
  putConsistentFile(files, makeFile(binding.controls.readyPath, 'ready-control'));
  for (const path of binding.codePaths) putConsistentFile(files, codeFile(path));
  for (const path of binding.requiredPaths) {
    const preserved = binding.preserved.find((entry) => entry.path === path);
    putConsistentFile(files, preserved ?? makeFile(path, `required:${path}`));
  }
  for (const entry of binding.preserved) putConsistentFile(files, entry);
  for (const {file} of allReferenceFiles(ready)) putConsistentFile(files, file);

  const required = expectedRequiredPaths(binding, ready);
  const owned = currentOwnedPaths(binding, ready);
  const preserved = new Map();
  for (const entry of binding.preserved) putConsistentFile(preserved, entry);
  if (ready.execution !== null) {
    for (const inherited of ready.execution.inherited) {
      for (const entry of [inherited.sourceReady, inherited.receipt, inherited.results, inherited.unchangedProof]) {
        putConsistentFile(preserved, entry);
      }
    }
  }
  for (const entry of ready.failureEvidence) {
    if (!owned.has(entry.path)) putConsistentFile(preserved, entry);
  }

  return {
    contract: 'pm.evidence-inventory',
    version: 1,
    controls: {...binding.controls},
    inventory: [...files.values()].map(copyFile),
    manifest: {
      entries: [...files.values()]
        .filter((entry) => entry.path !== binding.controls.manifestPath && entry.path !== binding.controls.readyPath)
        .map(copyFile),
      exclusions: [binding.controls.manifestPath, binding.controls.readyPath],
    },
    ownedPaths: [...owned],
    requiredPaths: [...required],
    preserved: [...preserved.values()].map(copyFile),
  };
}

function makeScenario({
  role = 'implementer',
  policy = 'current_only',
  minimum,
  currentCommands,
  codePaths,
  requiredPaths,
  preserved,
  inheritedRuns = [],
  failureEvidence,
} = {}) {
  const binding = makeBinding({role, policy, minimum, codePaths, requiredPaths, preserved});
  const inherited = inheritedRuns.map((entry) => makeInherited(binding, typeof entry === 'string' ? {runId: entry} : entry));
  const ready = makeReady(binding, {currentCommands, inherited, failureEvidence});
  const inventory = buildInventory(binding, ready);
  return {binding, ready, inventory, envelope: {binding, ready, inventory}};
}

function clone(value) {
  return structuredClone(value);
}

function expectInvalid(operation) {
  assert.throws(
    operation,
    (error) => error instanceof Error
      && error.code === 'INVALID_ARGUMENT'
      && !(error instanceof RangeError)
      && !(error instanceof TypeError),
  );
}

function assess(value) {
  return assessHandoffDeclaration(value.envelope ?? value);
}

function findReason(result, code, field, value) {
  return result.reasons.find((reason) => reason.code === code && reason.field === field && reason.value === value);
}

function assertReason(result, code, field, value) {
  assert.ok(findReason(result, code, field, value), `${code} ${field} ${String(value)}`);
}

function differentSha(value) {
  return value === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
}

function removePath(list, path) {
  const index = list.indexOf(path);
  assert.notEqual(index, -1, `fixture path is present: ${path}`);
  list.splice(index, 1);
}

function removeFile(list, path) {
  const index = list.findIndex((entry) => entry.path === path);
  assert.notEqual(index, -1, `fixture file is present: ${path}`);
  list.splice(index, 1);
}

function expectedInventoryAssessment(inventory) {
  return {
    status: 'consistent_by_declaration',
    reasons: [],
    checked: {
      inventoryFiles: inventory.inventory.length,
      manifestEntries: inventory.manifest.entries.length,
      ownedPaths: inventory.ownedPaths.length,
      requiredPaths: inventory.requiredPaths.length,
      preservedFiles: inventory.preserved.length,
    },
    filesRead: false,
    contentVerified: false,
    hostActionExecuted: false,
    productAccepted: false,
    effects: [],
  };
}

function expectedAssessment(scenario, inherited = []) {
  return {
    status: 'consistent_by_declaration',
    reasons: [],
    inventoryAssessment: expectedInventoryAssessment(scenario.inventory),
    checked: {
      codeFiles: Object.keys(scenario.ready.codeFiles).length,
      requiredPaths: expectedRequiredPaths(scenario.binding, scenario.ready).size,
      currentProductCommands: scenario.ready.execution.current.productCommands,
      inheritedProductCommands: inherited,
    },
    filesRead: false,
    contentVerified: false,
    identityAuthenticated: false,
    lifecycleVerified: false,
    independenceVerified: false,
    hostActionExecuted: false,
    productAccepted: false,
    effects: [],
  };
}

function localReasonOrder(left, right) {
  if (left.code < right.code) return -1;
  if (left.code > right.code) return 1;
  if (left.field < right.field) return -1;
  if (left.field > right.field) return 1;
  if (left.value === right.value) return 0;
  if (left.value === null) return -1;
  if (right.value === null) return 1;
  return left.value < right.value ? -1 : 1;
}

function toNullPrototypeData(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const output = value.map(toNullPrototypeData);
    Object.setPrototypeOf(output, null);
    return output;
  }
  const output = Object.create(null);
  for (const key of Reflect.ownKeys(value)) defineData(output, key, toNullPrototypeData(value[key]));
  return output;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value')) deepFreeze(descriptor.value, seen);
  }
  return Object.freeze(value);
}

function inheritedScenario() {
  return makeScenario({policy: 'inherited_only', minimum: 0, currentCommands: 0, inheritedRuns: [{runId: 'Run:History', productCommands: 3}]});
}

function fourteenReasonInventory() {
  const manifestControl = makeFile('controls/manifest', 'manifest');
  const readyControl = makeFile('controls/ready', 'ready');
  const mismatchObserved = makeFile('m/mismatch', 'observed');
  const preservedObserved = makeFile('p/changed', 'observed');
  return {
    contract: 'pm.evidence-inventory',
    version: 1,
    controls: {manifestPath: manifestControl.path, readyPath: readyControl.path},
    inventory: [manifestControl, mismatchObserved, preservedObserved],
    manifest: {
      entries: [
        copyFile(manifestControl),
        makeFile('m/unobserved'),
        makeFile(mismatchObserved.path, 'declared-different'),
      ],
      exclusions: [manifestControl.path, 'extra/exclusion'],
    },
    ownedPaths: [manifestControl.path, 'owned/unobserved'],
    requiredPaths: ['required/missing', manifestControl.path],
    preserved: [makeFile('p/unobserved'), makeFile(preservedObserved.path, 'declared-different')],
  };
}

function fixedPath(index) {
  const prefix = `large/${String(index).padStart(4, '0')}/`;
  return prefix + 'x'.repeat(300 - prefix.length);
}

function largeEvidenceInventory(count) {
  const inventory = Array.from({length: count}, (_, index) => makeFile(fixedPath(index), `large-${index}`));
  return {
    contract: 'pm.evidence-inventory',
    version: 1,
    controls: {manifestPath: inventory[0].path, readyPath: inventory[1].path},
    inventory,
    manifest: {
      entries: inventory.slice(2).map(copyFile),
      exclusions: [inventory[0].path, inventory[1].path],
    },
    ownedPaths: inventory.map((entry) => entry.path),
    requiredPaths: [],
    preserved: [],
  };
}

test('H01 draft has the complete conservative shape, copies no expected identity, and is blocked', () => {
  const binding = makeBinding();
  const before = clone(binding);
  const first = createHandoffDraft(binding);
  const second = createHandoffDraft(binding);
  const nullArtifacts = Object.fromEntries(ARTIFACT_SLOTS.map((slot) => [slot, null]));
  assert.deepEqual(first, {
    binding,
    ready: {
      contract: 'pm.handoff-declaration',
      version: 1,
      identity: null,
      completed: false,
      ready: false,
      independentReviewCompleted: false,
      evidenceComplete: false,
      productAccepted: false,
      verdict: 'pending',
      blockers: [],
      codeFiles: {},
      artifacts: nullArtifacts,
      findings: null,
      execution: null,
      failureEvidence: [],
    },
    inventory: null,
  });
  assert.deepEqual(binding, before);
  assert.notEqual(first, second);
  assert.notEqual(first.binding, binding);
  assert.notEqual(first.binding.controls, binding.controls);
  assert.notEqual(first.binding.codePaths, binding.codePaths);
  assert.notEqual(first.binding.preserved, binding.preserved);
  assert.notEqual(first.binding.preserved[0], binding.preserved[0]);
  assert.notEqual(first.binding, second.binding);
  assert.notEqual(first.ready, second.ready);
  assert.notEqual(first.ready.artifacts, second.ready.artifacts);
  assert.equal(validateHandoffDeclaration(first).ready.identity, null);
  const result = assessHandoffDeclaration(first);
  assert.equal(result.status, 'blocked');
  assert.equal(result.inventoryAssessment, null);
  assertReason(result, 'IDENTITY_UNREPORTED', 'ready.identity', null);
  assertReason(result, 'INVENTORY_UNREPORTED', 'inventory', null);
  assert.equal(result.checked.currentProductCommands, null);
  assert.equal(result.checked.inheritedProductCommands, null);
});

test('H02 current-only implementer and tester declarations pass with every capability flag fixed false', () => {
  const implementer = makeScenario();
  assert.deepEqual(assess(implementer), expectedAssessment(implementer));

  const tester = makeScenario({role: 'tester'});
  assert.equal(tester.ready.independentReviewCompleted, true);
  assert.deepEqual(assess(tester), expectedAssessment(tester));
  for (const result of [assess(implementer), assess(tester)]) {
    assert.deepEqual(Object.keys(result).sort(), [
      'checked', 'contentVerified', 'effects', 'filesRead', 'hostActionExecuted', 'identityAuthenticated',
      'independenceVerified', 'inventoryAssessment', 'lifecycleVerified', 'productAccepted', 'reasons', 'status',
    ]);
    assert.equal(result.filesRead, false);
    assert.equal(result.contentVerified, false);
    assert.equal(result.identityAuthenticated, false);
    assert.equal(result.lifecycleVerified, false);
    assert.equal(result.independenceVerified, false);
    assert.equal(result.hostActionExecuted, false);
    assert.equal(result.productAccepted, false);
    assert.deepEqual(result.effects, []);
  }
});

test('H03 inherited-only and mixed positives keep explicit zero-current receipts and separate historical counts', () => {
  const inheritedOnly = makeScenario({
    policy: 'inherited_only',
    minimum: 0,
    currentCommands: 0,
    inheritedRuns: [{runId: 'Run:Old-B', productCommands: 5}, {runId: 'Run:Old-A', productCommands: 3}],
  });
  assert.ok(inheritedOnly.ready.execution.current.receipt);
  assert.ok(inheritedOnly.ready.execution.current.results);
  assert.deepEqual(assess(inheritedOnly), expectedAssessment(inheritedOnly, [
    {runId: 'Run:Old-A', productCommands: 3},
    {runId: 'Run:Old-B', productCommands: 5},
  ]));

  const mixed = makeScenario({
    policy: 'mixed',
    minimum: 2,
    currentCommands: 2,
    inheritedRuns: [{runId: 'Run:Old', productCommands: 8}],
  });
  assert.deepEqual(assess(mixed), expectedAssessment(mixed, [{runId: 'Run:Old', productCommands: 8}]));
  assert.equal(assess(mixed).checked.currentProductCommands, 2);
});

test('H04 every closed layer rejects every missing required key and representative aliases', () => {
  const layerDefinitions = [
    ['handoff', (value) => value, ['binding', 'ready', 'inventory']],
    ['binding', (value) => value.binding, ['taskId', 'runId', 'attempt', 'role', 'provider', 'model', 'controls', 'codePaths', 'requiredPaths', 'preserved', 'executionPolicy', 'minimumCurrentProductCommands']],
    ['binding.controls', (value) => value.binding.controls, ['manifestPath', 'readyPath']],
    ['ready', (value) => value.ready, ['contract', 'version', 'identity', 'completed', 'ready', 'independentReviewCompleted', 'evidenceComplete', 'productAccepted', 'verdict', 'blockers', 'codeFiles', 'artifacts', 'findings', 'execution', 'failureEvidence']],
    ['ready.identity', (value) => value.ready.identity, ['taskId', 'runId', 'attempt', 'role', 'provider', 'model']],
    ['ready.artifacts', (value) => value.ready.artifacts, ARTIFACT_SLOTS],
    ['File', (value) => value.ready.artifacts.designed, ['path', 'bytes', 'sha256']],
    ['ready.findings', (value) => value.ready.findings, ['open', 'resolved', 'processDeviations', 'blockers']],
    ['ready.execution', (value) => value.ready.execution, ['current', 'inherited']],
    ['ready.execution.current', (value) => value.ready.execution.current, ['productCommands', 'receipt', 'results']],
    ['Inherited', (value) => value.ready.execution.inherited[0], ['identity', 'sourceReady', 'receipt', 'results', 'unchangedProof', 'codeFiles', 'productCommands']],
    ['Inherited.identity', (value) => value.ready.execution.inherited[0].identity, ['taskId', 'runId', 'attempt', 'role', 'provider', 'model']],
    ['inventory', (value) => value.inventory, ['contract', 'version', 'controls', 'inventory', 'manifest', 'ownedPaths', 'requiredPaths', 'preserved']],
    ['inventory.controls', (value) => value.inventory.controls, ['manifestPath', 'readyPath']],
    ['inventory.manifest', (value) => value.inventory.manifest, ['entries', 'exclusions']],
  ];
  for (const [name, getLayer, keys] of layerDefinitions) {
    for (const key of keys) {
      const value = clone(inheritedScenario().envelope);
      delete getLayer(value)[key];
      expectInvalid(() => validateHandoffDeclaration(value), `${name}.${key}`);
      expectInvalid(() => assessHandoffDeclaration(value), `${name}.${key}`);
    }
  }

  const createLayers = [
    [(value) => value, ['taskId', 'runId', 'attempt', 'role', 'provider', 'model', 'controls', 'codePaths', 'requiredPaths', 'preserved', 'executionPolicy', 'minimumCurrentProductCommands']],
    [(value) => value.controls, ['manifestPath', 'readyPath']],
    [(value) => value.preserved[0], ['path', 'bytes', 'sha256']],
  ];
  for (const [getLayer, keys] of createLayers) {
    for (const key of keys) {
      const binding = clone(makeBinding());
      delete getLayer(binding)[key];
      expectInvalid(() => createHandoffDraft(binding));
    }
  }

  const aliases = [
    (value) => { delete value.binding.taskId; value.binding.task_id = 'Task:Handoff'; },
    (value) => { delete value.ready.independentReviewCompleted; value.ready.independent = false; },
    (value) => { delete value.ready.codeFiles; value.ready.codeHashes = {}; },
    (value) => { delete value.ready.execution.inherited[0].sourceReady; value.ready.execution.inherited[0].source = makeFile('history/source'); },
  ];
  for (const mutate of aliases) {
    const value = clone(inheritedScenario().envelope);
    mutate(value);
    expectInvalid(() => validateHandoffDeclaration(value));
  }
});

test('H05 unknown keys, wrong literals, scalar shapes, versions, and productAccepted true are invalid', () => {
  const closedLayers = [
    (value) => value,
    (value) => value.binding,
    (value) => value.binding.controls,
    (value) => value.ready,
    (value) => value.ready.identity,
    (value) => value.ready.artifacts,
    (value) => value.ready.artifacts.designed,
    (value) => value.ready.findings,
    (value) => value.ready.execution,
    (value) => value.ready.execution.current,
    (value) => value.ready.execution.inherited[0],
    (value) => value.inventory,
    (value) => value.inventory.controls,
    (value) => value.inventory.manifest,
  ];
  for (const getLayer of closedLayers) {
    const value = clone(inheritedScenario().envelope);
    getLayer(value).unknown = null;
    expectInvalid(() => validateHandoffDeclaration(value));
  }

  for (const getLayer of [(value) => value, (value) => value.controls, (value) => value.preserved[0]]) {
    const binding = clone(makeBinding());
    getLayer(binding).unknown = null;
    expectInvalid(() => createHandoffDraft(binding));
  }

  const mutations = [
    (value) => { value.ready.contract = 'pm.handoff'; },
    (value) => { value.ready.version = 2; },
    (value) => { value.inventory.contract = 'pm.other-inventory'; },
    (value) => { value.inventory.version = 2; },
    (value) => { value.ready.productAccepted = true; },
    (value) => { value.ready.verdict = 'ready'; },
    (value) => { value.binding.role = 'reviewer'; },
    (value) => { value.binding.executionPolicy = 'hybrid'; },
    (value) => { value.ready = 'ready'; },
    (value) => { value.ready.codeFiles = []; },
    (value) => { value.ready.artifacts = []; },
    (value) => { value.ready.execution.inherited[0] = 'history'; },
    (value) => { value.inventory = 1; },
    (value) => { value.ready.completed = 1; },
    (value) => { value.ready.version = 1n; },
    (value) => { value.ready.blockers = new Set(); },
  ];
  for (const mutate of mutations) {
    const value = clone(inheritedScenario().envelope);
    mutate(value);
    expectInvalid(() => validateHandoffDeclaration(value));
    expectInvalid(() => assessHandoffDeclaration(value));
  }
});

test('H06 every nullable slot accepts null structurally, while null cannot mask non-nullable fields', () => {
  const value = clone(makeScenario().envelope);
  value.ready.identity = null;
  for (const slot of ARTIFACT_SLOTS) value.ready.artifacts[slot] = null;
  value.ready.findings = null;
  value.ready.execution = null;
  value.inventory = null;
  assert.deepEqual(validateHandoffDeclaration(value), value);
  const result = assessHandoffDeclaration(value);
  assertReason(result, 'IDENTITY_UNREPORTED', 'ready.identity', null);
  assertReason(result, 'FINDINGS_UNREPORTED', 'ready.findings', null);
  assertReason(result, 'EXECUTION_UNREPORTED', 'ready.execution', null);
  assertReason(result, 'INVENTORY_UNREPORTED', 'inventory', null);
  for (const slot of ARTIFACT_SLOTS) assertReason(result, 'ARTIFACT_UNREPORTED', `ready.artifacts.${slot}`, null);
  for (const absentCode of [
    'IDENTITY_MISMATCH', 'OPEN_FINDING', 'BLOCKING_FINDING', 'EXECUTION_POLICY_MISMATCH',
    'CURRENT_COMMAND_MINIMUM_NOT_MET', 'INVENTORY_BLOCKED', 'REQUIRED_PATH_UNDECLARED',
    'TASK_FILE_UNOBSERVED', 'TASK_ENTRY_MISSING', 'REFERENCE_UNOBSERVED',
    'REFERENCE_METADATA_MISMATCH', 'CURRENT_FILE_NOT_OWNED', 'PRESERVATION_UNDECLARED',
  ]) assert.equal(result.reasons.some(({code}) => code === absentCode), false, absentCode);

  const nonNullableMutations = [
    (item) => { item.binding.taskId = null; },
    (item) => { item.binding.controls = null; },
    (item) => { item.binding.codePaths = null; },
    (item) => { item.ready.completed = null; },
    (item) => { item.ready.productAccepted = null; },
    (item) => { item.ready.blockers = null; },
    (item) => { item.ready.codeFiles = null; },
    (item) => { item.ready.artifacts = null; },
    (item) => { item.ready.failureEvidence = null; },
    (item) => { item.ready.findings.open = null; },
    (item) => { item.ready.execution.current = null; },
    (item) => { item.ready.execution.inherited = null; },
    (item) => { item.ready.execution.current.receipt = null; },
    (item) => { item.ready.execution.inherited[0].codeFiles = null; },
  ];
  for (const mutate of nonNullableMutations) {
    const item = clone(inheritedScenario().envelope);
    mutate(item);
    expectInvalid(() => validateHandoffDeclaration(item));
  }
});

test('H07 six identity mismatches, an unreported identity, and both role independence directions are diagnosed', () => {
  const alternatives = {
    taskId: 'Task:Other',
    runId: 'Run:Other',
    attempt: 2,
    role: 'tester',
    provider: 'provider-other',
    model: 'model-other',
  };
  for (const [key, replacement] of Object.entries(alternatives)) {
    const scenario = makeScenario();
    scenario.ready.identity[key] = replacement;
    const result = assess(scenario);
    assertReason(result, 'IDENTITY_MISMATCH', `ready.identity.${key}`, null);
  }
  const missing = makeScenario();
  missing.ready.identity = null;
  assertReason(assess(missing), 'IDENTITY_UNREPORTED', 'ready.identity', null);

  const implementer = makeScenario();
  implementer.ready.independentReviewCompleted = true;
  assertReason(assess(implementer), 'INDEPENDENCE_DECLARATION_MISMATCH', 'ready.independentReviewCompleted', null);
  const tester = makeScenario({role: 'tester'});
  tester.ready.independentReviewCompleted = false;
  assertReason(assess(tester), 'INDEPENDENCE_DECLARATION_MISMATCH', 'ready.independentReviewCompleted', null);
});

test('H08 completion, ready, evidence, verdict, and blockers each conservatively block a PASS-shaped declaration', () => {
  const flags = [
    ['completed', 'COMPLETION_NOT_DECLARED', 'ready.completed'],
    ['ready', 'READY_NOT_DECLARED', 'ready.ready'],
    ['evidenceComplete', 'EVIDENCE_NOT_DECLARED', 'ready.evidenceComplete'],
  ];
  for (const [key, code, field] of flags) {
    const scenario = makeScenario();
    scenario.ready[key] = false;
    assertReason(assess(scenario), code, field, null);
  }
  for (const verdict of ['pending', 'blocked']) {
    const scenario = makeScenario();
    scenario.ready.verdict = verdict;
    assertReason(assess(scenario), 'VERDICT_NOT_PASS', 'ready.verdict', null);
  }
  const blockedPass = makeScenario();
  blockedPass.ready.blockers = ['Finding:Block'];
  blockedPass.ready.findings.open = ['Finding:Block'];
  blockedPass.ready.findings.blockers = ['Finding:Block'];
  const result = assess(blockedPass);
  assert.equal(result.status, 'blocked');
  assertReason(result, 'BLOCKING_FINDING', 'ready.blockers', 'Finding:Block');
});

test('H09 finding conflicts, blocker openness, summary mismatch, and nonblocking deviations are preserved', () => {
  const positive = makeScenario();
  assert.deepEqual(validateHandoffDeclaration(positive.envelope).ready.findings.processDeviations, ['Deviation:Recorded']);
  assert.equal(assess(positive).status, 'consistent_by_declaration');

  const conflict = makeScenario();
  conflict.ready.findings.open = ['Finding:Same'];
  conflict.ready.findings.resolved = ['Finding:Same'];
  const conflictResult = assess(conflict);
  assertReason(conflictResult, 'OPEN_FINDING', 'ready.findings.open', 'Finding:Same');
  assertReason(conflictResult, 'FINDING_STATE_CONFLICT', 'ready.findings', 'Finding:Same');

  const notOpen = makeScenario();
  notOpen.ready.blockers = ['Finding:Closed'];
  notOpen.ready.findings.blockers = ['Finding:Closed'];
  assertReason(assess(notOpen), 'FINDING_BLOCKER_NOT_OPEN', 'ready.findings.blockers', 'Finding:Closed');

  const sameSet = makeScenario();
  sameSet.ready.blockers = ['Finding:A', 'Finding:B'];
  sameSet.ready.findings.open = ['Finding:A', 'Finding:B'];
  sameSet.ready.findings.blockers = ['Finding:B', 'Finding:A'];
  assert.equal(assess(sameSet).reasons.some(({code}) => code === 'READY_BLOCKERS_MISMATCH'), false);

  const mismatch = makeScenario();
  mismatch.ready.blockers = ['Finding:A'];
  mismatch.ready.findings.blockers = ['Finding:B'];
  const mismatchResult = assess(mismatch);
  assertReason(mismatchResult, 'READY_BLOCKERS_MISMATCH', 'ready.blockers', null);
  assertReason(mismatchResult, 'BLOCKING_FINDING', 'ready.blockers', 'Finding:A');
  assertReason(mismatchResult, 'BLOCKING_FINDING', 'ready.blockers', 'Finding:B');
});

test('H10 CodeMap detects missing, extra, nested, and aliased hashes without omitting guide or test candidates', () => {
  const baseline = makeScenario();
  for (const path of baseline.binding.codePaths) {
    const scenario = makeScenario();
    delete scenario.ready.codeFiles[path];
    assertReason(assess(scenario), 'CODE_PATH_MISSING', 'ready.codeFiles', path);
  }
  const extra = makeScenario();
  defineData(extra.ready.codeFiles, 'src/unexpected.js', sha('unexpected'));
  assertReason(assess(extra), 'CODE_PATH_UNEXPECTED', 'ready.codeFiles', 'src/unexpected.js');

  for (const badValue of [makeFile('src/handoff-declaration.js'), {sha256: '0'.repeat(64)}]) {
    const scenario = makeScenario();
    scenario.ready.codeFiles['src/handoff-declaration.js'] = badValue;
    expectInvalid(() => validateHandoffDeclaration(scenario.envelope));
  }
  assert.ok(baseline.binding.codePaths.includes('docs/handoff-declaration.md'));
  assert.ok(baseline.binding.codePaths.includes('test/handoff-declaration.test.js'));
  assert.ok(baseline.binding.codePaths.includes('test/handoff-declaration-acceptance.test.js'));
});

test('H11 each artifact null, role aliasing, and manifest control mismatch are independently diagnosed', () => {
  for (const slot of ARTIFACT_SLOTS) {
    const scenario = makeScenario();
    scenario.ready.artifacts[slot] = null;
    assertReason(assess(scenario), 'ARTIFACT_UNREPORTED', `ready.artifacts.${slot}`, null);
  }
  const alias = makeScenario();
  alias.ready.artifacts.audit = copyFile(alias.ready.artifacts.designed);
  assertReason(assess(alias), 'ARTIFACT_ALIAS', 'ready.artifacts', alias.ready.artifacts.designed.path);

  const manifest = makeScenario();
  manifest.ready.artifacts.manifest = makeFile('handoff/OTHER-MANIFEST.json', 'other');
  assertReason(assess(manifest), 'MANIFEST_PATH_MISMATCH', 'ready.artifacts.manifest', 'handoff/OTHER-MANIFEST.json');
});

test('H12 CHECK exclusions, ownership omissions, required shrinkage, and hash-only subsets cannot bypass coverage', () => {
  const excludedCheck = makeScenario();
  const checkPath = excludedCheck.ready.artifacts.check.path;
  excludedCheck.inventory.manifest.exclusions.push(checkPath);
  const excludedResult = assess(excludedCheck);
  assertReason(excludedResult, 'INVENTORY_BLOCKED', 'inventory', null);
  assert.ok(excludedResult.inventoryAssessment.reasons.some(({code, path}) => code === 'EXCLUSION_NOT_ALLOWED' && path === checkPath));
  assert.ok(excludedResult.inventoryAssessment.reasons.some(({code, path}) => code === 'EXCLUDED_ENTRY_PRESENT' && path === checkPath));

  const ownership = makeScenario();
  removePath(ownership.inventory.ownedPaths, ownership.ready.artifacts.audit.path);
  assertReason(assess(ownership), 'CURRENT_FILE_NOT_OWNED', 'inventory.ownedPaths', ownership.ready.artifacts.audit.path);

  const required = makeScenario();
  const codePath = required.binding.codePaths[0];
  removePath(required.inventory.requiredPaths, codePath);
  assertReason(assess(required), 'REQUIRED_PATH_UNDECLARED', 'inventory.requiredPaths', codePath);

  const subset = makeScenario();
  const artifactPath = subset.ready.artifacts.designed.path;
  removeFile(subset.inventory.inventory, artifactPath);
  removeFile(subset.inventory.manifest.entries, artifactPath);
  removePath(subset.inventory.ownedPaths, artifactPath);
  removePath(subset.inventory.requiredPaths, artifactPath);
  const subsetResult = assess(subset);
  assert.equal(subsetResult.status, 'blocked');
  assertReason(subsetResult, 'TASK_FILE_UNOBSERVED', 'inventory.inventory', artifactPath);
  assertReason(subsetResult, 'TASK_ENTRY_MISSING', 'inventory.manifest.entries', artifactPath);
  assertReason(subsetResult, 'REQUIRED_PATH_UNDECLARED', 'inventory.requiredPaths', artifactPath);
});

test('H13 inventory absence and all fourteen T013 diagnostics are retained, and malformed T013 data is rejected', () => {
  const absent = makeScenario();
  absent.envelope.inventory = null;
  assertReason(assess(absent.envelope), 'INVENTORY_UNREPORTED', 'inventory', null);

  const scenario = makeScenario();
  scenario.envelope.inventory = fourteenReasonInventory();
  const result = assess(scenario.envelope);
  const expectedCodes = [
    'CONTROL_FILE_UNOBSERVED', 'CONTROL_PATH_NOT_OWNED', 'EXCLUDED_ENTRY_PRESENT', 'EXCLUSION_MISSING',
    'EXCLUSION_NOT_ALLOWED', 'MANIFEST_ENTRY_UNOBSERVED', 'MANIFEST_METADATA_MISMATCH', 'OWN_FILE_OMITTED',
    'OWN_FILE_UNOBSERVED', 'PRESERVED_FILE_CHANGED', 'PRESERVED_FILE_UNOBSERVED', 'REQUIRED_ENTRY_MISSING',
    'REQUIRED_FILE_UNOBSERVED', 'REQUIRED_PATH_EXCLUDED',
  ];
  assert.deepEqual(result.inventoryAssessment.reasons.map(({code}) => code), expectedCodes);
  assertReason(result, 'INVENTORY_BLOCKED', 'inventory', null);

  const malformed = clone(makeScenario().envelope);
  malformed.inventory.requiredPaths = Array.from({length: 1_001}, (_, index) => `required/${index}`);
  expectInvalid(() => validateHandoffDeclaration(malformed));
  expectInvalid(() => assessHandoffDeclaration(malformed));
});

test('H14 every E source is checked against Q, I, and M; control conflicts and absence do not invent mismatch reasons', () => {
  const sources = [
    (scenario) => scenario.binding.codePaths[0],
    (scenario) => scenario.binding.requiredPaths[0],
    (scenario) => scenario.ready.artifacts.designed.path,
  ];
  for (const selectPath of sources) {
    const q = makeScenario();
    const qPath = selectPath(q);
    removePath(q.inventory.requiredPaths, qPath);
    assertReason(assess(q), 'REQUIRED_PATH_UNDECLARED', 'inventory.requiredPaths', qPath);

    const i = makeScenario();
    const iPath = selectPath(i);
    removeFile(i.inventory.inventory, iPath);
    const iResult = assess(i);
    assertReason(iResult, 'TASK_FILE_UNOBSERVED', 'inventory.inventory', iPath);
    assert.equal(iResult.reasons.some(({code, value}) => code === 'REFERENCE_METADATA_MISMATCH' && value === iPath), false);
    assert.equal(iResult.reasons.some(({code, value}) => code === 'CODE_HASH_MISMATCH' && value === iPath), false);

    const m = makeScenario();
    const mPath = selectPath(m);
    removeFile(m.inventory.manifest.entries, mPath);
    assertReason(assess(m), 'TASK_ENTRY_MISSING', 'inventory.manifest.entries', mPath);
  }

  const control = makeScenario();
  control.binding.requiredPaths.push(control.binding.controls.manifestPath);
  assertReason(assess(control), 'TASK_PATH_IS_CONTROL', 'binding.requiredPaths', control.binding.controls.manifestPath);
});

test('H15 bytes-only, hash-only, combined, CodeMap, and contradictory preservation metadata remain distinguishable', () => {
  const patches = [
    (file) => { file.bytes += 1; },
    (file) => { file.sha256 = differentSha(file.sha256); },
    (file) => { file.bytes += 1; file.sha256 = differentSha(file.sha256); },
  ];
  for (const patch of patches) {
    const scenario = makeScenario();
    const target = scenario.ready.artifacts.designed;
    patch(target);
    assertReason(assess(scenario), 'REFERENCE_METADATA_MISMATCH', 'ready.references', target.path);
  }

  const code = makeScenario();
  const codePath = code.binding.codePaths[0];
  code.ready.codeFiles[codePath] = differentSha(code.ready.codeFiles[codePath]);
  assertReason(assess(code), 'CODE_HASH_MISMATCH', 'ready.codeFiles', codePath);

  const contradiction = makeScenario();
  const failed = contradiction.ready.failureEvidence[0];
  contradiction.binding.preserved.push({...copyFile(failed), bytes: failed.bytes + 1});
  const contradictionResult = assess(contradiction);
  assertReason(contradictionResult, 'PRESERVATION_BINDING_MISMATCH', 'inventory.preserved', failed.path);
  assert.equal(contradictionResult.reasons.filter(({code: item, value}) => item === 'PRESERVATION_BINDING_MISMATCH' && value === failed.path).length, 1);
});

test('H16 current ownership excludes inherited files, while binding, inherited, and historical failures require preservation', () => {
  for (const slot of NON_MANIFEST_SLOTS) {
    const scenario = makeScenario();
    const path = scenario.ready.artifacts[slot].path;
    removePath(scenario.inventory.ownedPaths, path);
    assertReason(assess(scenario), 'CURRENT_FILE_NOT_OWNED', 'inventory.ownedPaths', path);
  }

  const inherited = inheritedScenario();
  const inheritedItem = inherited.ready.execution.inherited[0];
  const inheritedPaths = [inheritedItem.sourceReady, inheritedItem.receipt, inheritedItem.results, inheritedItem.unchangedProof].map((entry) => entry.path);
  const inheritedResult = assess(inherited);
  for (const path of inheritedPaths) {
    assert.equal(inheritedResult.reasons.some(({code, value}) => code === 'CURRENT_FILE_NOT_OWNED' && value === path), false);
  }
  const unownedCandidate = makeScenario();
  removePath(unownedCandidate.inventory.ownedPaths, unownedCandidate.binding.codePaths[0]);
  assert.equal(assess(unownedCandidate).status, 'consistent_by_declaration');
  const ownedFailure = makeScenario();
  const ownedFailurePath = ownedFailure.ready.failureEvidence[0].path;
  ownedFailure.inventory.ownedPaths.push(ownedFailurePath);
  removeFile(ownedFailure.inventory.preserved, ownedFailurePath);
  assert.equal(assess(ownedFailure).status, 'consistent_by_declaration');

  const preservationSources = [
    (scenario) => scenario.binding.preserved[0].path,
    (scenario) => scenario.ready.execution.inherited[0].sourceReady.path,
    (scenario) => scenario.ready.execution.inherited[0].receipt.path,
    (scenario) => scenario.ready.execution.inherited[0].results.path,
    (scenario) => scenario.ready.execution.inherited[0].unchangedProof.path,
    (scenario) => scenario.ready.failureEvidence[0].path,
  ];
  for (const selectPath of preservationSources) {
    const scenario = inheritedScenario();
    const path = selectPath(scenario);
    removeFile(scenario.inventory.preserved, path);
    assertReason(assess(scenario), 'PRESERVATION_UNDECLARED', 'inventory.preserved', path);
  }

  for (const selectPath of [preservationSources[0], preservationSources[1], preservationSources[5]]) {
    const scenario = inheritedScenario();
    const path = selectPath(scenario);
    const entry = scenario.inventory.preserved.find((item) => item.path === path);
    entry.sha256 = differentSha(entry.sha256);
    assertReason(assess(scenario), 'PRESERVATION_BINDING_MISMATCH', 'inventory.preserved', path);
  }
});

test('H17 current receipt and result must equal commands and CHECK, while zero commands still requires both files', () => {
  const receiptPatches = [
    (file) => { file.path = 'handoff/OTHER-COMMANDS.json'; },
    (file) => { file.bytes += 1; },
    (file) => { file.sha256 = differentSha(file.sha256); },
  ];
  for (const patch of receiptPatches) {
    const scenario = makeScenario();
    scenario.ready.execution.current.receipt = copyFile(scenario.ready.execution.current.receipt);
    patch(scenario.ready.execution.current.receipt);
    assertReason(assess(scenario), 'CURRENT_EXECUTION_REFERENCE_MISMATCH', 'ready.execution.current.receipt', null);
  }
  const results = makeScenario();
  results.ready.execution.current.results = {...copyFile(results.ready.execution.current.results), bytes: results.ready.execution.current.results.bytes + 1};
  assertReason(assess(results), 'CURRENT_EXECUTION_REFERENCE_MISMATCH', 'ready.execution.current.results', null);

  const zero = inheritedScenario();
  assert.equal(zero.ready.execution.current.productCommands, 0);
  assert.ok(zero.ready.execution.current.receipt);
  assert.ok(zero.ready.execution.current.results);
  assert.equal(assess(zero).status, 'consistent_by_declaration');

  for (const key of ['receipt', 'results']) {
    const missing = clone(zero.envelope);
    delete missing.ready.execution.current[key];
    expectInvalid(() => validateHandoffDeclaration(missing));
    const nullValue = clone(zero.envelope);
    nullValue.ready.execution.current[key] = null;
    expectInvalid(() => validateHandoffDeclaration(nullValue));
  }
});

test('H18 all execution policies reject their counterexamples and inherited work cannot satisfy the current minimum', () => {
  const cases = [
    makeScenario({policy: 'current_only', inheritedRuns: ['Run:Old']}),
    makeScenario({policy: 'inherited_only', minimum: 0, currentCommands: 1, inheritedRuns: ['Run:Old']}),
    makeScenario({policy: 'inherited_only', minimum: 0, currentCommands: 0, inheritedRuns: []}),
    makeScenario({policy: 'mixed', minimum: 0, currentCommands: 0, inheritedRuns: ['Run:Old']}),
    makeScenario({policy: 'mixed', minimum: 1, currentCommands: 1, inheritedRuns: []}),
  ];
  for (const scenario of cases) assertReason(assess(scenario), 'EXECUTION_POLICY_MISMATCH', 'ready.execution', null);

  const minimum = makeScenario({policy: 'mixed', minimum: 3, currentCommands: 2, inheritedRuns: [{runId: 'Run:Old', productCommands: 1000}]});
  const result = assess(minimum);
  assertReason(result, 'CURRENT_COMMAND_MINIMUM_NOT_MET', 'ready.execution.current.productCommands', null);
  assert.equal(result.checked.currentProductCommands, 2);
  assert.deepEqual(result.checked.inheritedProductCommands, [{runId: 'Run:Old', productCommands: 1000}]);
});

test('H19 inherited task, run, uniqueness, exact code map, hashes, and four-reference alias rules are enforced', () => {
  const taskMismatch = inheritedScenario();
  const taskItem = taskMismatch.ready.execution.inherited[0];
  taskItem.identity.taskId = 'Task:Other';
  assertReason(assess(taskMismatch), 'INHERITED_TASK_MISMATCH', 'ready.execution.inherited.identity.taskId', taskItem.identity.runId);

  const reused = inheritedScenario();
  const reusedItem = reused.ready.execution.inherited[0];
  reusedItem.identity.runId = reused.binding.runId;
  assertReason(assess(reused), 'INHERITED_RUN_REUSED', 'ready.execution.inherited.identity.runId', reused.binding.runId);

  const duplicate = makeScenario({policy: 'inherited_only', minimum: 0, currentCommands: 0, inheritedRuns: ['Run:A', 'Run:B']});
  duplicate.ready.execution.inherited[1].identity.runId = 'Run:A';
  expectInvalid(() => validateHandoffDeclaration(duplicate.envelope));

  for (const mutate of [
    (item, path) => { delete item.codeFiles[path]; },
    (item) => { defineData(item.codeFiles, 'src/extra.js', '0'.repeat(64)); },
    (item, path) => { item.codeFiles[path] = differentSha(item.codeFiles[path]); },
  ]) {
    const scenario = inheritedScenario();
    const item = scenario.ready.execution.inherited[0];
    mutate(item, scenario.binding.codePaths[0]);
    assertReason(assess(scenario), 'INHERITED_CODE_MISMATCH', 'ready.execution.inherited.codeFiles', item.identity.runId);
  }

  const crossRunSharing = makeScenario({
    policy: 'inherited_only', minimum: 0, currentCommands: 0, inheritedRuns: ['Run:A', 'Run:B'],
  });
  const [firstHistory, secondHistory] = crossRunSharing.ready.execution.inherited;
  secondHistory.sourceReady = copyFile(firstHistory.sourceReady);
  secondHistory.receipt = copyFile(firstHistory.receipt);
  secondHistory.results = copyFile(firstHistory.results);
  secondHistory.unchangedProof = copyFile(firstHistory.unchangedProof);
  assert.equal(assess(crossRunSharing).status, 'consistent_by_declaration');

  const alias = inheritedScenario();
  const aliasItem = alias.ready.execution.inherited[0];
  aliasItem.receipt = copyFile(aliasItem.sourceReady);
  assertReason(assess(alias), 'INHERITED_REFERENCE_ALIAS', 'ready.execution.inherited', aliasItem.identity.runId);
});

test('H20 initial failures, negative gates, and pre-fix evidence are preserved, while undeclared history remains an outer-binding limit', () => {
  const failures = [
    makeFile('history/failures/initial.tap', 'initial-red'),
    makeFile('history/failures/negative-gate.json', 'negative-gate'),
    makeFile('history/failures/pre-fix.js', 'pre-fix'),
  ];
  const scenario = makeScenario({failureEvidence: failures});
  assert.equal(assess(scenario).status, 'consistent_by_declaration');
  for (const failure of failures) {
    const missing = makeScenario({failureEvidence: failures});
    removeFile(missing.inventory.preserved, failure.path);
    assertReason(assess(missing), 'PRESERVATION_UNDECLARED', 'inventory.preserved', failure.path);
  }

  const omitted = makeScenario({failureEvidence: [], preserved: []});
  const omittedResult = assess(omitted);
  assert.equal(omittedResult.status, 'consistent_by_declaration');
  assert.equal(omittedResult.contentVerified, false);
  assert.equal(omittedResult.lifecycleVerified, false);

  const knownByBinding = makeScenario({failureEvidence: [], preserved: [failures[0]], requiredPaths: [failures[0].path]});
  assert.equal(assess(knownByBinding).status, 'consistent_by_declaration');
});

test('H21 all forty local reason codes trigger with exact triples, deduplicate, sort by UTF-16, and ignore array order', () => {
  const standard = () => makeScenario();
  const inherited = () => inheritedScenario();
  const cases = [
    ['IDENTITY_UNREPORTED', standard, (s) => { s.ready.identity = null; }, 'ready.identity', null],
    ['IDENTITY_MISMATCH', standard, (s) => { s.ready.identity.model = 'other-model'; }, 'ready.identity.model', null],
    ['COMPLETION_NOT_DECLARED', standard, (s) => { s.ready.completed = false; }, 'ready.completed', null],
    ['READY_NOT_DECLARED', standard, (s) => { s.ready.ready = false; }, 'ready.ready', null],
    ['EVIDENCE_NOT_DECLARED', standard, (s) => { s.ready.evidenceComplete = false; }, 'ready.evidenceComplete', null],
    ['VERDICT_NOT_PASS', standard, (s) => { s.ready.verdict = 'blocked'; }, 'ready.verdict', null],
    ['INDEPENDENCE_DECLARATION_MISMATCH', standard, (s) => { s.ready.independentReviewCompleted = true; }, 'ready.independentReviewCompleted', null],
    ['FINDINGS_UNREPORTED', standard, (s) => { s.ready.findings = null; }, 'ready.findings', null],
    ['OPEN_FINDING', standard, (s) => { s.ready.findings.open = ['Finding:Open']; }, 'ready.findings.open', 'Finding:Open'],
    ['BLOCKING_FINDING', standard, (s) => { s.ready.blockers = ['Finding:Block']; }, 'ready.blockers', 'Finding:Block'],
    ['FINDING_STATE_CONFLICT', standard, (s) => { s.ready.findings.open = ['Finding:Same']; s.ready.findings.resolved = ['Finding:Same']; }, 'ready.findings', 'Finding:Same'],
    ['FINDING_BLOCKER_NOT_OPEN', standard, (s) => { s.ready.findings.blockers = ['Finding:Closed']; }, 'ready.findings.blockers', 'Finding:Closed'],
    ['READY_BLOCKERS_MISMATCH', standard, (s) => { s.ready.blockers = ['Finding:OnlyReady']; }, 'ready.blockers', null],
    ['CODE_PATH_MISSING', standard, (s) => { delete s.ready.codeFiles[s.binding.codePaths[0]]; }, 'ready.codeFiles', DEFAULT_CODE_PATHS[0]],
    ['CODE_PATH_UNEXPECTED', standard, (s) => { defineData(s.ready.codeFiles, 'src/extra.js', '0'.repeat(64)); }, 'ready.codeFiles', 'src/extra.js'],
    ['CODE_HASH_MISMATCH', standard, (s) => { const path = s.binding.codePaths[0]; s.ready.codeFiles[path] = differentSha(s.ready.codeFiles[path]); }, 'ready.codeFiles', DEFAULT_CODE_PATHS[0]],
    ['ARTIFACT_UNREPORTED', standard, (s) => { s.ready.artifacts.audit = null; }, 'ready.artifacts.audit', null],
    ['MANIFEST_PATH_MISMATCH', standard, (s) => { s.ready.artifacts.manifest = makeFile('handoff/other-manifest.json'); }, 'ready.artifacts.manifest', 'handoff/other-manifest.json'],
    ['ARTIFACT_ALIAS', standard, (s) => { s.ready.artifacts.audit = copyFile(s.ready.artifacts.designed); }, 'ready.artifacts', 'handoff/DESIGNED.md'],
    ['REFERENCE_USES_CONTROL', standard, (s) => { s.ready.artifacts.designed = copyFile(s.inventory.inventory.find((entry) => entry.path === s.binding.controls.readyPath)); }, 'ready.references', 'handoff/READY.json'],
    ['CURRENT_EXECUTION_REFERENCE_MISMATCH', standard, (s) => { s.ready.execution.current.receipt = {...copyFile(s.ready.execution.current.receipt), bytes: s.ready.execution.current.receipt.bytes + 1}; }, 'ready.execution.current.receipt', null],
    ['EXECUTION_UNREPORTED', standard, (s) => { s.ready.execution = null; }, 'ready.execution', null],
    ['EXECUTION_POLICY_MISMATCH', standard, (s) => { s.binding.executionPolicy = 'inherited_only'; }, 'ready.execution', null],
    ['CURRENT_COMMAND_MINIMUM_NOT_MET', standard, (s) => { s.binding.minimumCurrentProductCommands = s.ready.execution.current.productCommands + 1; }, 'ready.execution.current.productCommands', null],
    ['INHERITED_TASK_MISMATCH', inherited, (s) => { s.ready.execution.inherited[0].identity.taskId = 'Task:Other'; }, 'ready.execution.inherited.identity.taskId', 'Run:History'],
    ['INHERITED_RUN_REUSED', inherited, (s) => { s.ready.execution.inherited[0].identity.runId = s.binding.runId; }, 'ready.execution.inherited.identity.runId', 'Run:Implementer'],
    ['INHERITED_CODE_MISMATCH', inherited, (s) => { delete s.ready.execution.inherited[0].codeFiles[s.binding.codePaths[0]]; }, 'ready.execution.inherited.codeFiles', 'Run:History'],
    ['INHERITED_REFERENCE_ALIAS', inherited, (s) => { s.ready.execution.inherited[0].receipt = copyFile(s.ready.execution.inherited[0].sourceReady); }, 'ready.execution.inherited', 'Run:History'],
    ['INVENTORY_UNREPORTED', standard, (s) => { s.envelope.inventory = null; }, 'inventory', null],
    ['INVENTORY_BLOCKED', standard, (s) => { removePath(s.inventory.manifest.exclusions, s.binding.controls.readyPath); }, 'inventory', null],
    ['CONTROL_PATH_MISMATCH', standard, (s) => { s.inventory.controls.readyPath = 'handoff/OTHER-READY.json'; }, 'inventory.controls.readyPath', null],
    ['TASK_PATH_IS_CONTROL', standard, (s) => { s.binding.requiredPaths.push(s.binding.controls.manifestPath); }, 'binding.requiredPaths', 'handoff/MANIFEST.json'],
    ['REQUIRED_PATH_UNDECLARED', standard, (s) => { removePath(s.inventory.requiredPaths, s.binding.codePaths[0]); }, 'inventory.requiredPaths', DEFAULT_CODE_PATHS[0]],
    ['TASK_FILE_UNOBSERVED', standard, (s) => { removeFile(s.inventory.inventory, s.binding.codePaths[0]); }, 'inventory.inventory', DEFAULT_CODE_PATHS[0]],
    ['TASK_ENTRY_MISSING', standard, (s) => { removeFile(s.inventory.manifest.entries, s.binding.codePaths[0]); }, 'inventory.manifest.entries', DEFAULT_CODE_PATHS[0]],
    ['REFERENCE_UNOBSERVED', standard, (s) => { removeFile(s.inventory.inventory, s.ready.artifacts.designed.path); }, 'ready.references', 'handoff/DESIGNED.md'],
    ['REFERENCE_METADATA_MISMATCH', standard, (s) => { s.ready.artifacts.designed.bytes += 1; }, 'ready.references', 'handoff/DESIGNED.md'],
    ['CURRENT_FILE_NOT_OWNED', standard, (s) => { removePath(s.inventory.ownedPaths, s.ready.artifacts.designed.path); }, 'inventory.ownedPaths', 'handoff/DESIGNED.md'],
    ['PRESERVATION_UNDECLARED', standard, (s) => { removeFile(s.inventory.preserved, s.binding.preserved[0].path); }, 'inventory.preserved', 'history/prior-ready.json'],
    ['PRESERVATION_BINDING_MISMATCH', standard, (s) => { s.inventory.preserved.find((entry) => entry.path === s.binding.preserved[0].path).bytes += 1; }, 'inventory.preserved', 'history/prior-ready.json'],
  ];
  assert.equal(cases.length, 40);
  assert.equal(new Set(cases.map(([code]) => code)).size, 40);
  for (const [code, factory, mutate, field, value] of cases) {
    const scenario = factory();
    mutate(scenario);
    assertReason(assess(scenario), code, field, value);
  }

  const duplicate = makeScenario();
  duplicate.ready.blockers = ['Finding:Shared'];
  duplicate.ready.findings.open = ['Finding:Shared'];
  duplicate.ready.findings.blockers = ['Finding:Shared'];
  duplicate.ready.artifacts.commands.bytes += 1;
  const duplicateResult = assess(duplicate);
  assert.equal(duplicateResult.reasons.filter(({code, value}) => code === 'BLOCKING_FINDING' && value === 'Finding:Shared').length, 1);
  assert.equal(duplicateResult.reasons.filter(({code, value}) => code === 'REFERENCE_METADATA_MISMATCH' && value === 'handoff/COMMANDS.json').length, 1);

  const orderedA = makeScenario();
  orderedA.ready.findings.open = ['Finding:Z', 'Finding:a', 'Finding:A'];
  orderedA.ready.blockers = ['Finding:b', 'Finding:a'];
  orderedA.ready.failureEvidence = [
    makeFile('history/order/😀.tap'),
    makeFile('history/order/\ue000.tap'),
    makeFile('history/order/Z.tap'),
  ];
  const orderedB = clone(orderedA.envelope);
  orderedB.ready.findings.open.reverse();
  orderedB.ready.blockers.reverse();
  orderedB.ready.failureEvidence.reverse();
  const reasonsA = assessHandoffDeclaration(orderedA.envelope).reasons;
  const reasonsB = assessHandoffDeclaration(orderedB).reasons;
  assert.deepEqual(reasonsA, [...reasonsA].sort(localReasonOrder));
  assert.deepEqual(reasonsA, reasonsB);
  assert.deepEqual(
    reasonsA.filter(({code}) => code === 'REFERENCE_UNOBSERVED').map(({value}) => value),
    ['history/order/Z.tap', 'history/order/😀.tap', 'history/order/\ue000.tap'],
  );
});

test('H22 checked counts use E set cardinality, null for unknown execution, and sorted unsummed inherited counts', () => {
  const scenario = makeScenario({
    policy: 'inherited_only',
    minimum: 0,
    currentCommands: 0,
    inheritedRuns: [
      {runId: 'Run:Z', productCommands: 8},
      {runId: 'Run:A', productCommands: 2},
      {runId: 'Run:M', productCommands: 5},
    ],
  });
  const result = assess(scenario);
  assert.deepEqual(result.checked, {
    codeFiles: Object.keys(scenario.ready.codeFiles).length,
    requiredPaths: expectedRequiredPaths(scenario.binding, scenario.ready).size,
    currentProductCommands: 0,
    inheritedProductCommands: [
      {runId: 'Run:A', productCommands: 2},
      {runId: 'Run:M', productCommands: 5},
      {runId: 'Run:Z', productCommands: 8},
    ],
  });

  const unknown = makeScenario();
  unknown.ready.execution = null;
  const unknownResult = assess(unknown);
  assert.equal(unknownResult.checked.currentProductCommands, null);
  assert.equal(unknownResult.checked.inheritedProductCommands, null);

  const overlap = makeScenario();
  overlap.binding.requiredPaths.push(overlap.binding.codePaths[0]);
  const overlapResult = assess(overlap);
  assert.equal(overlapResult.checked.requiredPaths, expectedRequiredPaths(overlap.binding, overlap.ready).size);
});

test('H23 Id, ModelToken, Attempt, Count, and PositiveCount enforce full-string and exact numeric boundaries', () => {
  const maxId = `A${'x'.repeat(79)}`;
  const maxModel = `M${'x'.repeat(119)}`;
  const acceptedBinding = makeBinding();
  acceptedBinding.taskId = maxId;
  acceptedBinding.runId = 'Run.Mixed-CASE_1';
  acceptedBinding.attempt = Number.MAX_SAFE_INTEGER;
  acceptedBinding.provider = maxModel;
  acceptedBinding.model = 'OpenAI/model-V1:preview';
  acceptedBinding.minimumCurrentProductCommands = 1000;
  const draft = createHandoffDraft(acceptedBinding);
  assert.equal(draft.binding.taskId, maxId);
  assert.equal(draft.binding.provider, maxModel);
  assert.equal(draft.binding.model, 'OpenAI/model-V1:preview');
  assert.equal(draft.binding.attempt, Number.MAX_SAFE_INTEGER);

  const inherited = inheritedScenario();
  inherited.ready.execution.inherited[0].productCommands = 1000;
  inherited.ready.execution.current.productCommands = 1000;
  inherited.binding.minimumCurrentProductCommands = 1000;
  inherited.binding.attempt = Number.MAX_SAFE_INTEGER;
  inherited.ready.identity.attempt = Number.MAX_SAFE_INTEGER;
  inherited.ready.execution.inherited[0].identity.attempt = Number.MAX_SAFE_INTEGER;
  assert.equal(validateHandoffDeclaration(inherited.envelope).ready.execution.inherited[0].productCommands, 1000);

  const invalidBindingPatches = [
    ['taskId', '1bad'], ['taskId', '-bad'], ['taskId', `A${'x'.repeat(80)}`], ['taskId', 'Task:A\n'],
    ['taskId', new String('Task:A')], ['runId', ' Run:A'], ['provider', '-provider'],
    ['provider', `M${'x'.repeat(120)}`], ['model', 'model\n'], ['model', new String('model')],
    ['attempt', 0], ['attempt', -0], ['attempt', Number.MAX_SAFE_INTEGER + 1], ['attempt', 1.5],
    ['minimumCurrentProductCommands', -0], ['minimumCurrentProductCommands', -1], ['minimumCurrentProductCommands', 1001],
  ];
  for (const [key, value] of invalidBindingPatches) {
    const binding = makeBinding();
    binding[key] = value;
    expectInvalid(() => createHandoffDraft(binding));
  }

  for (const value of [-0, -1, 1001, 1.5, Number.MAX_SAFE_INTEGER]) {
    const scenario = inheritedScenario();
    scenario.ready.execution.current.productCommands = value;
    expectInvalid(() => validateHandoffDeclaration(scenario.envelope));
  }
  for (const value of [0, -0, -1, 1001, 1.5]) {
    const scenario = inheritedScenario();
    scenario.ready.execution.inherited[0].productCommands = value;
    expectInvalid(() => validateHandoffDeclaration(scenario.envelope));
  }
  for (const mutate of [
    (scenario) => { scenario.ready.identity.attempt = -0; },
    (scenario) => { scenario.ready.identity.model = 'model\n'; },
    (scenario) => { scenario.ready.execution.inherited[0].identity.provider = '-provider'; },
    (scenario) => { scenario.ready.findings.open = ['1bad']; },
  ]) {
    const scenario = inheritedScenario();
    mutate(scenario);
    expectInvalid(() => validateHandoffDeclaration(scenario.envelope));
  }
});

test('H24 Path, Bytes, and Sha256 exactly reuse T013 lexical rules including Chinese spaces and surrogate safety', () => {
  const exact300 = 'a'.repeat(298) + '😀';
  assert.equal(exact300.length, 300);
  for (const path of ['中文/内部 空格.md', 'Case/Name', 'case/Name', 'n/é', 'n/é', 'emoji/😀', exact300]) {
    const scenario = makeScenario();
    scenario.ready.artifacts.designed.path = path;
    assert.equal(validateHandoffDeclaration(scenario.envelope).ready.artifacts.designed.path, path);
  }
  const rejectedPaths = [
    '', ' a', 'a ', '\u00a0a', 'a\u00a0', 'a\tb', 'a\nb', 'a\0b', 'a\u007fb', 'a\\b', 'a:b',
    '/a', 'a/', 'a//b', '.', '..', './a', 'a/.', 'a/../b', '\ud800', '\udc00', 'a/\ud800',
    'a'.repeat(299) + '😀',
  ];
  for (const path of rejectedPaths) {
    const scenario = makeScenario();
    scenario.ready.artifacts.designed.path = path;
    expectInvalid(() => validateHandoffDeclaration(scenario.envelope));
  }

  for (const bytes of [0, Number.MAX_SAFE_INTEGER]) {
    const scenario = makeScenario();
    scenario.ready.artifacts.designed.bytes = bytes;
    assert.equal(validateHandoffDeclaration(scenario.envelope).ready.artifacts.designed.bytes, bytes);
  }
  for (const bytes of [-0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    const scenario = makeScenario();
    scenario.ready.artifacts.designed.bytes = bytes;
    expectInvalid(() => validateHandoffDeclaration(scenario.envelope));
  }
  const hashScenario = makeScenario();
  hashScenario.ready.artifacts.designed.sha256 = '0'.repeat(64);
  assert.equal(validateHandoffDeclaration(hashScenario.envelope).ready.artifacts.designed.sha256, '0'.repeat(64));
  for (const hash of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(64)}\n`, ` ${'a'.repeat(64)}`, 'g'.repeat(64)]) {
    const scenario = makeScenario();
    scenario.ready.artifacts.designed.sha256 = hash;
    expectInvalid(() => validateHandoffDeclaration(scenario.envelope));
  }
});

test('H25 unique collections and every business maximum enforce ±1 while cross-collection overlap remains structural data', () => {
  const paths = (count, root) => Array.from({length: count}, (_, index) => `${root}/${index}`);
  const files = (count, root) => paths(count, root).map((path) => makeFile(path));
  const ids = (count, root) => Array.from({length: count}, (_, index) => `${root}:${index}`);

  assert.equal(createHandoffDraft(makeBinding({codePaths: paths(32, 'code')})).binding.codePaths.length, 32);
  expectInvalid(() => createHandoffDraft(makeBinding({codePaths: paths(33, 'code')})));
  const codeMap32 = makeScenario({codePaths: paths(32, 'code')});
  assert.equal(Object.keys(validateHandoffDeclaration(codeMap32.envelope).ready.codeFiles).length, 32);
  const codeMap33 = clone(codeMap32.envelope);
  defineData(codeMap33.ready.codeFiles, 'code/extra', '0'.repeat(64));
  expectInvalid(() => validateHandoffDeclaration(codeMap33));
  assert.equal(createHandoffDraft(makeBinding({requiredPaths: paths(128, 'required')})).binding.requiredPaths.length, 128);
  expectInvalid(() => createHandoffDraft(makeBinding({requiredPaths: paths(129, 'required')})));
  assert.equal(createHandoffDraft(makeBinding({preserved: files(128, 'preserved')})).binding.preserved.length, 128);
  expectInvalid(() => createHandoffDraft(makeBinding({preserved: files(129, 'preserved')})));
  const sameControls = makeBinding();
  sameControls.controls.readyPath = sameControls.controls.manifestPath;
  expectInvalid(() => createHandoffDraft(sameControls));

  const hundred = makeScenario();
  hundred.ready.blockers = ids(100, 'Blocker');
  hundred.ready.findings.open = ids(100, 'Open');
  hundred.ready.findings.resolved = ids(100, 'Resolved');
  hundred.ready.findings.processDeviations = ids(100, 'Deviation');
  hundred.ready.findings.blockers = ids(100, 'FindingBlocker');
  assert.equal(validateHandoffDeclaration(hundred.envelope).ready.blockers.length, 100);
  for (const key of ['blockers']) {
    const tooMany = makeScenario();
    tooMany.ready[key] = ids(101, 'TooMany');
    expectInvalid(() => validateHandoffDeclaration(tooMany.envelope));
  }
  for (const key of ['open', 'resolved', 'processDeviations', 'blockers']) {
    const tooMany = makeScenario();
    tooMany.ready.findings[key] = ids(101, 'TooMany');
    expectInvalid(() => validateHandoffDeclaration(tooMany.envelope));
  }

  const failures128 = files(128, 'failure');
  assert.equal(validateHandoffDeclaration(makeScenario({failureEvidence: failures128}).envelope).ready.failureEvidence.length, 128);
  expectInvalid(() => validateHandoffDeclaration(makeScenario({failureEvidence: files(129, 'failure')}).envelope));

  const inherited16 = makeScenario({
    policy: 'inherited_only', minimum: 0, currentCommands: 0,
    inheritedRuns: Array.from({length: 16}, (_, index) => ({runId: `Run:Old-${index}`, productCommands: 1})),
  });
  assert.equal(validateHandoffDeclaration(inherited16.envelope).ready.execution.inherited.length, 16);
  const inherited17 = makeScenario({
    policy: 'inherited_only', minimum: 0, currentCommands: 0,
    inheritedRuns: Array.from({length: 17}, (_, index) => ({runId: `Run:Old-${index}`, productCommands: 1})),
  });
  expectInvalid(() => validateHandoffDeclaration(inherited17.envelope));

  const duplicateMutations = [
    (value) => value.binding.codePaths.push(value.binding.codePaths[0]),
    (value) => value.binding.requiredPaths.push(value.binding.requiredPaths[0]),
    (value) => value.binding.preserved.push(copyFile(value.binding.preserved[0])),
    (value) => value.ready.blockers.push(value.ready.blockers[0] ?? 'Finding:Dup', value.ready.blockers[0] ?? 'Finding:Dup'),
    (value) => value.ready.findings.open.push('Finding:Dup', 'Finding:Dup'),
    (value) => value.ready.failureEvidence.push(copyFile(value.ready.failureEvidence[0])),
    (value) => value.inventory.inventory.push(copyFile(value.inventory.inventory[0])),
    (value) => value.inventory.manifest.entries.push(copyFile(value.inventory.manifest.entries[0])),
    (value) => value.inventory.manifest.exclusions.push(value.inventory.manifest.exclusions[0]),
    (value) => value.inventory.ownedPaths.push(value.inventory.ownedPaths[0]),
    (value) => value.inventory.requiredPaths.push(value.inventory.requiredPaths[0]),
    (value) => value.inventory.preserved.push(copyFile(value.inventory.preserved[0])),
  ];
  for (const mutate of duplicateMutations) {
    const value = clone(makeScenario().envelope);
    mutate(value);
    expectInvalid(() => validateHandoffDeclaration(value));
  }

  const overlap = makeScenario();
  overlap.binding.requiredPaths.push(overlap.binding.codePaths[0]);
  overlap.ready.findings.open = ['Finding:Overlap'];
  overlap.ready.findings.resolved = ['Finding:Overlap'];
  overlap.binding.preserved.push(copyFile(overlap.ready.failureEvidence[0]));
  assert.deepEqual(validateHandoffDeclaration(overlap.envelope), overlap.envelope);
});

test('H26 plain, null-prototype, frozen, and shared acyclic inputs are accepted with deep detachment and call isolation', () => {
  const scenario = makeScenario();
  const nullData = deepFreeze(toNullPrototypeData(scenario.envelope));
  const validated = validateHandoffDeclaration(nullData);
  assert.deepEqual(validated, scenario.envelope);
  assert.equal(Object.getPrototypeOf(validated), Object.prototype);
  assert.equal(Object.getPrototypeOf(validated.binding), Object.prototype);
  assert.equal(Object.getPrototypeOf(validated.ready.failureEvidence), Array.prototype);
  assert.notEqual(validated, nullData);

  const shared = makeScenario();
  shared.ready.execution.current.receipt = shared.ready.artifacts.commands;
  shared.ready.execution.current.results = shared.ready.artifacts.check;
  const before = clone(shared.envelope);
  const first = validateHandoffDeclaration(shared.envelope);
  const second = validateHandoffDeclaration(shared.envelope);
  assert.deepEqual(shared.envelope, before);
  assert.notEqual(first, second);
  assert.notEqual(first.binding, second.binding);
  assert.notEqual(first.ready.artifacts.commands, first.ready.execution.current.receipt);
  assert.notEqual(first.ready.artifacts.check, first.ready.execution.current.results);
  first.binding.codePaths[0] = 'mutated/path';
  first.ready.failureEvidence[0].path = 'mutated/failure';
  assert.deepEqual(shared.envelope, before);
  assert.deepEqual(second, before);

  const assessedA = assessHandoffDeclaration(shared.envelope);
  const assessedB = assessHandoffDeclaration(shared.envelope);
  assert.notEqual(assessedA, assessedB);
  assert.notEqual(assessedA.checked, assessedB.checked);
  assert.notEqual(assessedA.effects, assessedB.effects);
});

test('H27 closed own __proto__ is rejected while CodeMap __proto__ is preserved as data without invoking inheritance setters', () => {
  const closed = clone(makeScenario().envelope);
  defineData(closed.ready, '__proto__', null);
  expectInvalid(() => validateHandoffDeclaration(closed));

  const scenario = makeScenario({codePaths: ['__proto__', ...DEFAULT_CODE_PATHS.slice(0, 3)]});
  assert.equal(Object.hasOwn(scenario.ready.codeFiles, '__proto__'), true);
  const validated = validateHandoffDeclaration(scenario.envelope);
  assert.equal(Object.hasOwn(validated.ready.codeFiles, '__proto__'), true);
  assert.equal(validated.ready.codeFiles.__proto__, codeFile('__proto__').sha256);
  assert.equal(Object.getPrototypeOf(validated.ready.codeFiles), Object.prototype);
  assert.equal(assess(scenario).status, 'consistent_by_declaration');
});

test('H28 accessors, symbols, hidden data, sparse or extended arrays, foreign prototypes, and cycles reject without getter calls', () => {
  let getterCalls = 0;
  for (const api of [validateHandoffDeclaration, assessHandoffDeclaration]) {
    const value = clone(makeScenario().envelope);
    Object.defineProperty(value.ready, 'completed', {
      enumerable: true,
      configurable: true,
      get() {
        getterCalls += 1;
        return true;
      },
    });
    expectInvalid(() => api(value));
  }
  const arrayAccessor = clone(makeScenario().envelope);
  Object.defineProperty(arrayAccessor.ready.blockers, '0', {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls += 1;
      return 'Finding:Never';
    },
  });
  arrayAccessor.ready.blockers.length = 1;
  expectInvalid(() => validateHandoffDeclaration(arrayAccessor));

  const binding = makeBinding();
  Object.defineProperty(binding, 'taskId', {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls += 1;
      return 'Task:Handoff';
    },
  });
  expectInvalid(() => createHandoffDraft(binding));
  assert.equal(getterCalls, 0);

  const variants = [];
  const setter = clone(makeScenario().envelope);
  Object.defineProperty(setter.ready, 'completed', {enumerable: true, configurable: true, set() {}});
  variants.push(setter);
  const symbol = clone(makeScenario().envelope);
  symbol.ready[Symbol('hidden')] = true;
  variants.push(symbol);
  const hidden = clone(makeScenario().envelope);
  Object.defineProperty(hidden.ready, 'hidden', {value: true});
  variants.push(hidden);
  const sparse = clone(makeScenario().envelope);
  sparse.ready.blockers = new Array(2);
  variants.push(sparse);
  const extended = clone(makeScenario().envelope);
  extended.ready.blockers.extra = true;
  variants.push(extended);
  const foreign = clone(makeScenario().envelope);
  foreign.ready.identity = Object.assign(Object.create({inherited: true}), foreign.ready.identity);
  variants.push(foreign);
  const cyclic = clone(makeScenario().envelope);
  cyclic.ready.loop = cyclic.ready;
  variants.push(cyclic);
  for (const value of variants) expectInvalid(() => validateHandoffDeclaration(value));
});

test('H29 depth, node, string, key, object, and array budgets fail as controlled INVALID_ARGUMENT errors', () => {
  let deep = null;
  for (let index = 0; index < 12_000; index += 1) deep = {next: deep};
  const envelope = makeScenario().envelope;
  envelope.unexpected = deep;
  expectInvalid(() => validateHandoffDeclaration(envelope));
  expectInvalid(() => assessHandoffDeclaration(envelope));
  const binding = makeBinding();
  binding.unexpected = deep;
  expectInvalid(() => createHandoffDraft(binding));

  const tooManyNodes = makeScenario().envelope;
  tooManyNodes.unexpected = Object.fromEntries(Array.from({length: 41}, (_, index) => [`k${index}`, Array(1_000).fill(null)]));
  expectInvalid(() => validateHandoffDeclaration(tooManyNodes));

  const tooManyStrings = makeScenario().envelope;
  tooManyStrings.inventory = largeEvidenceInventory(972);
  expectInvalid(() => validateHandoffDeclaration(tooManyStrings));

  const longKey = makeScenario().envelope;
  defineData(longKey, 'k'.repeat(301), null);
  expectInvalid(() => validateHandoffDeclaration(longKey));
  const tooManyKeys = Object.fromEntries(Array.from({length: 101}, (_, index) => [`k${index}`, null]));
  expectInvalid(() => validateHandoffDeclaration(tooManyKeys));
  expectInvalid(() => validateHandoffDeclaration(Array(1_001).fill(null)));
});

test('H30 validate is shape-only and detached, assess collects all relations, and create validates without mutation', () => {
  const scenario = makeScenario();
  scenario.ready.completed = false;
  scenario.ready.ready = false;
  scenario.ready.evidenceComplete = false;
  scenario.ready.verdict = 'blocked';
  scenario.ready.identity.model = 'different-model';
  scenario.ready.artifacts.audit = null;
  scenario.envelope.inventory = null;
  const before = clone(scenario.envelope);
  const validated = validateHandoffDeclaration(scenario.envelope);
  assert.deepEqual(validated, before);
  assert.notEqual(validated, scenario.envelope);
  assert.notEqual(validated.ready, scenario.ready);
  const result = assessHandoffDeclaration(scenario.envelope);
  for (const code of [
    'ARTIFACT_UNREPORTED', 'COMPLETION_NOT_DECLARED', 'EVIDENCE_NOT_DECLARED', 'IDENTITY_MISMATCH',
    'INVENTORY_UNREPORTED', 'READY_NOT_DECLARED', 'VERDICT_NOT_PASS',
  ]) assert.ok(result.reasons.some((reason) => reason.code === code), code);
  assert.deepEqual(scenario.envelope, before);

  const binding = makeBinding();
  const bindingBefore = clone(binding);
  const draft = createHandoffDraft(binding);
  assert.deepEqual(binding, bindingBefore);
  assert.notEqual(draft.binding, binding);
  const invalidBinding = makeBinding();
  invalidBinding.codePaths = [];
  expectInvalid(() => createHandoffDraft(invalidBinding));
  assert.equal(draft instanceof Promise, false);
  assert.equal(validated instanceof Promise, false);
  assert.equal(result instanceof Promise, false);
});

test('H31 fabricated consistency proves no real capability, and the module exposes only three APIs with the allowed import source', () => {
  assert.deepEqual(Object.keys(handoff), [
    'assessHandoffDeclaration',
    'createHandoffDraft',
    'validateHandoffDeclaration',
  ]);
  assert.equal('default' in handoff, false);
  for (const operation of Object.values(handoff)) assert.equal(typeof operation, 'function');

  const scenario = makeScenario();
  const seen = new Set();
  const rewriteFiles = (value) => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Object.hasOwn(value, 'path') && Object.hasOwn(value, 'bytes') && Object.hasOwn(value, 'sha256')) {
      value.bytes = 7;
      value.sha256 = '0'.repeat(64);
    }
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && Object.hasOwn(descriptor, 'value')) rewriteFiles(descriptor.value);
    }
  };
  rewriteFiles(scenario.envelope);
  for (const path of Object.keys(scenario.ready.codeFiles)) scenario.ready.codeFiles[path] = '0'.repeat(64);
  for (const inherited of scenario.ready.execution.inherited) {
    for (const path of Object.keys(inherited.codeFiles)) inherited.codeFiles[path] = '0'.repeat(64);
  }
  const fabricated = assess(scenario);
  assert.equal(fabricated.status, 'consistent_by_declaration');
  assert.equal(fabricated.filesRead, false);
  assert.equal(fabricated.contentVerified, false);
  assert.equal(fabricated.identityAuthenticated, false);
  assert.equal(fabricated.lifecycleVerified, false);
  assert.equal(fabricated.independenceVerified, false);
  assert.equal(fabricated.hostActionExecuted, false);
  assert.equal(fabricated.productAccepted, false);
  assert.deepEqual(fabricated.effects, []);

  const source = readFileSync(new URL('../src/handoff-declaration.js', import.meta.url), 'utf8');
  const importSources = [...source.matchAll(/\bimport\s+(?:[^'";]*?\sfrom\s*)?['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(importSources.length > 0);
  assert.equal(importSources.every((specifier) => specifier === './evidence-inventory.js'), true);
  const executableSource = source
    .replace(/'(?:\\[\s\S]|[^'\\])*'/g, ' ')
    .replace(/"(?:\\[\s\S]|[^"\\])*"/g, ' ')
    .replace(/`(?:\\[\s\S]|[^`\\])*`/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n\r]*/g, ' ');
  for (const forbidden of [
    /\bimport\s*\(/,
    /\brequire\s*\(/,
    /\bprocess(?:\.|\[)/,
    /\b(?:eval|Function)\s*\(/,
    /\b(?:setTimeout|setInterval|setImmediate|queueMicrotask)\s*\(/,
    /\b(?:fetch|XMLHttpRequest|WebSocket)\b/,
    /\bconsole(?:\.|\[)/,
  ]) assert.doesNotMatch(executableSource, forbidden);
});
