import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as api from '../src/expert-use.js';

const SYNTHETIC_HASHES = {
  'UX-CORE': '1'.repeat(64),
  'UX-EVIDENCE': '2'.repeat(64),
  'UX-INTERACTION': '3'.repeat(64),
  'UX-WEB': '4'.repeat(64),
  'UX-RESEARCH': '5'.repeat(64),
  'UX-SYSTEM': '6'.repeat(64),
  'UX-ACCESSIBILITY': '7'.repeat(64),
  'UX-DESKTOP': '8'.repeat(64),
  'UX-MOBILE': '9'.repeat(64),
  'UX-HMI': 'a'.repeat(64),
  'UX-TEMPLATES': 'b'.repeat(64),
  'UX-AUTOMATION': 'c'.repeat(64)
};

function moduleEntry(id, utf16Units = 10) {
  return {
    id,
    version: 'SYNTHETIC-1',
    sha256: SYNTHETIC_HASHES[id],
    utf16Units,
    reason: `SYNTHETIC reason for ${id}`
  };
}

function catalogEntry(entry) {
  return {
    id: entry.id,
    version: entry.version,
    sha256: entry.sha256,
    utf16Units: entry.utf16Units
  };
}

function makeRequest(overrides = {}) {
  const entries = [
    moduleEntry('UX-CORE'),
    moduleEntry('UX-EVIDENCE'),
    moduleEntry('UX-INTERACTION'),
    moduleEntry('UX-WEB')
  ];
  const request = {
    contract: 'pm.expert-use',
    contractVersion: 1,
    role: 'ux-expert',
    requestId: 'SYNTHETIC.REQUEST',
    requestRevision: 1,
    taskId: 'SYNTHETIC.TASK',
    attemptId: 'SYNTHETIC.ATTEMPT',
    source: {
      kind: 'verbatim',
      reference: 'SYNTHETIC request source declaration',
      reconciled: true
    },
    requirementIds: ['SYNTHETIC.R1'],
    goal: 'SYNTHETIC UX review goal',
    nonGoals: ['SYNTHETIC no real expert dispatch'],
    acceptance: 'SYNTHETIC declaration-only acceptance',
    reason: 'SYNTHETIC bounded need',
    evidenceLimits: ['SYNTHETIC declarations are not verified'],
    mode: 'design',
    depth: 'quick',
    platforms: ['Web'],
    model: { provider: 'SYNTHETIC-provider', model: 'SYNTHETIC-model' },
    scope: {
      revision: 1,
      complete: true,
      readResources: ['synthetic:/input'],
      writeResources: ['synthetic:/output'],
      externalActions: [],
      outputResource: 'synthetic:/output',
      dataClass: 'synthetic',
      prohibitions: ['SYNTHETIC no I/O']
    },
    runtimeRef: {
      baseRevision: 4,
      host: 'SYNTHETIC-host',
      expertProfileId: 'SYNTHETIC.PROFILE',
      expertProfileRevision: 2
    },
    modules: {
      catalogRevision: 3,
      contentBudgetUtf16: 40,
      entries
    },
    budget: {
      toolTimeoutSeconds: 20,
      taskTimeoutSeconds: 1190,
      cleanupSeconds: 10,
      attemptLimit: 1
    },
    independence: { required: true, from: ['SYNTHETIC.IMPLEMENTER'] },
    requiredCapabilities: ['synthetic.extra']
  };
  return { ...request, ...overrides };
}

function makeCatalog(request) {
  return {
    revision: request.modules.catalogRevision,
    entries: request.modules.entries.map(catalogEntry)
  };
}

function bindingFor(request, requestDigest = api.expertRequestDigest(request)) {
  return {
    requestId: request.requestId,
    requestRevision: request.requestRevision,
    taskId: request.taskId,
    attemptId: request.attemptId,
    requestDigest
  };
}

function makeDecision(request, overrides = {}) {
  return {
    decisionId: 'SYNTHETIC.DECISION',
    choice: 'specified',
    binding: bindingFor(request),
    model: { ...request.model },
    source: {
      origin: 'user',
      kind: 'verbatim',
      reference: 'SYNTHETIC user declaration',
      reconciled: true
    },
    executionAllowed: true,
    evidence: 'SYNTHETIC evidence declaration',
    revoked: false,
    ...overrides
  };
}

function verified(name) {
  return {
    name,
    availability: 'supported',
    verification: 'passed',
    evidence: `SYNTHETIC evidence for ${name}`
  };
}

function makeEnvironment(request, overrides = {}) {
  const digest = api.expertRequestDigest(request);
  return {
    need: 'needed',
    scopeVerified: true,
    conflict: 'none',
    runtime: {
      revision: request.runtimeRef.baseRevision,
      state: 'confirmed',
      host: request.runtimeRef.host,
      evidence: 'SYNTHETIC runtime declaration'
    },
    profile: {
      contract: 'pm.expert-profile',
      contractVersion: 1,
      role: 'ux-expert',
      id: request.runtimeRef.expertProfileId,
      revision: request.runtimeRef.expertProfileRevision,
      state: 'confirmed',
      host: request.runtimeRef.host,
      provider: request.model.provider,
      model: request.model.model,
      evidence: 'SYNTHETIC profile declaration'
    },
    modelAvailability: {
      availability: 'supported',
      verification: 'passed',
      evidence: 'SYNTHETIC model availability declaration'
    },
    capabilities: [
      verified('expert.dispatch'),
      verified('expert.observe'),
      verified('expert.modules'),
      verified('expert.independent'),
      verified('synthetic.extra')
    ],
    independence: {
      prepared: true,
      evidence: 'SYNTHETIC independence declaration'
    },
    execution: {
      binding: bindingFor(request, digest),
      state: 'unused'
    },
    catalog: makeCatalog(request),
    ...overrides
  };
}

function expectInvalid(operation) {
  assert.throws(operation, (error) => error instanceof Error && error.code === 'INVALID_ARGUMENT');
}

function canonicalOracle(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalOracle).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalOracle(value[key])}`).join(',')}}`;
}

function digestOracle(value) {
  return createHash('sha256').update(canonicalOracle(value), 'utf8').digest('hex');
}

function toNullPrototype(value) {
  if (Array.isArray(value)) return value.map(toNullPrototype);
  if (value && typeof value === 'object') {
    const result = Object.create(null);
    for (const [key, item] of Object.entries(value)) result[key] = toNullPrototype(item);
    return result;
  }
  return value;
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

function deepChain(levels) {
  let value = 'SYNTHETIC leaf';
  for (let index = 0; index < levels; index += 1) value = { next: value };
  return value;
}

test('exports exactly the four frozen APIs', () => {
  assert.deepEqual(Object.keys(api).sort(), [
    'assessExpertModules',
    'evaluateExpertUse',
    'expertRequestDigest',
    'validateExpertRequest'
  ]);
  for (const value of Object.values(api)) assert.equal(typeof value, 'function');
});

test('validates, normalizes null prototypes, detaches output, and accepts frozen data', () => {
  const input = toNullPrototype(makeRequest());
  const before = canonicalOracle(input);
  deepFreeze(input);
  const output = api.validateExpertRequest(input);
  assert.equal(Object.getPrototypeOf(output), Object.prototype);
  assert.equal(Object.getPrototypeOf(output.source), Object.prototype);
  assert.notEqual(output, input);
  assert.notEqual(output.modules.entries, input.modules.entries);
  assert.deepEqual(output, makeRequest());
  assert.equal(canonicalOracle(input), before);
  output.source.reference = 'SYNTHETIC detached mutation';
  assert.equal(input.source.reference, 'SYNTHETIC request source declaration');
});

test('rejects accessors without invoking getters and rejects forbidden descriptors', () => {
  let getterCalls = 0;
  const getterInput = makeRequest();
  Object.defineProperty(getterInput, 'extra', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'SYNTHETIC';
    }
  });
  expectInvalid(() => api.validateExpertRequest(getterInput));
  assert.equal(getterCalls, 0);

  const nonEnumerable = makeRequest();
  Object.defineProperty(nonEnumerable, 'hidden', { value: 'SYNTHETIC', enumerable: false });
  expectInvalid(() => api.validateExpertRequest(nonEnumerable));

  const symbolic = makeRequest();
  symbolic[Symbol('SYNTHETIC')] = true;
  expectInvalid(() => api.validateExpertRequest(symbolic));

  const sparse = makeRequest();
  sparse.requirementIds = new Array(1);
  expectInvalid(() => api.validateExpertRequest(sparse));

  const extended = makeRequest();
  extended.platforms.extra = 'SYNTHETIC';
  expectInvalid(() => api.validateExpertRequest(extended));

  let arrayGetterCalls = 0;
  const accessorArray = makeRequest();
  accessorArray.requirementIds = [];
  Object.defineProperty(accessorArray.requirementIds, '0', {
    enumerable: true,
    get() {
      arrayGetterCalls += 1;
      return 'SYNTHETIC.R1';
    }
  });
  expectInvalid(() => api.validateExpertRequest(accessorArray));
  assert.equal(arrayGetterCalls, 0);
});

test('rejects cycles but accepts and detaches acyclic shared references', () => {
  const cyclic = makeRequest();
  cyclic.scope.self = cyclic.scope;
  expectInvalid(() => api.validateExpertRequest(cyclic));

  const sharedTextList = ['SYNTHETIC shared declaration'];
  const shared = makeRequest({ nonGoals: sharedTextList, evidenceLimits: sharedTextList });
  const output = api.validateExpertRequest(shared);
  assert.deepEqual(output.nonGoals, output.evidenceLimits);
  assert.notEqual(output.nonGoals, sharedTextList);
  assert.notEqual(output.evidenceLimits, sharedTextList);
  assert.notEqual(output.nonGoals, output.evidenceLimits);
});

test('applies depth, node, string, object-key, and array limits before schema use', () => {
  for (const operation of [
    () => api.validateExpertRequest({ ...makeRequest(), extra: deepChain(12000) }),
    () => api.expertRequestDigest({ ...makeRequest(), extra: deepChain(12000) }),
    () => api.assessExpertModules(makeRequest(), { ...makeCatalog(makeRequest()), extra: deepChain(12000) }),
    () => api.evaluateExpertUse(makeRequest(), null, { ...makeEnvironment(makeRequest()), extra: deepChain(12000) })
  ]) expectInvalid(operation);

  const tooManyKeys = makeRequest();
  for (let index = 0; index < 101; index += 1) tooManyKeys[`x${index}`] = index;
  expectInvalid(() => api.validateExpertRequest(tooManyKeys));

  const tooLongArray = makeRequest();
  tooLongArray.extra = Array.from({ length: 201 }, () => null);
  expectInvalid(() => api.validateExpertRequest(tooLongArray));

  const tooManyStrings = makeRequest();
  tooManyStrings.extra = Array.from({ length: 101 }, () => 'x'.repeat(2000));
  expectInvalid(() => api.validateExpertRequest(tooManyStrings));

  const tooManyNodes = makeRequest();
  tooManyNodes.extra = Array.from({ length: 100 }, () => Array.from({ length: 100 }, () => null));
  expectInvalid(() => api.validateExpertRequest(tooManyNodes));
});

test('enforces closed request schema, scalar rules, uniqueness, and cross-field constraints', () => {
  const cases = [
    { contractVersion: 2 },
    { role: 'tester' },
    { requestRevision: -0 },
    { requestId: '1bad' },
    { goal: ' padded ' },
    { acceptance: 'bad\0text' },
    { requirementIds: ['SYNTHETIC.R1', 'SYNTHETIC.R1'] },
    { platforms: ['Web', 'Web'] },
    { mode: 'unknown' },
    { depth: 'wide' },
    { requiredCapabilities: [undefined] }
  ];
  for (const change of cases) expectInvalid(() => api.validateExpertRequest(makeRequest(change)));

  const unknown = makeRequest();
  unknown.unknown = true;
  expectInvalid(() => api.validateExpertRequest(unknown));

  const outputMissing = makeRequest();
  outputMissing.scope = { ...outputMissing.scope, writeResources: [] };
  expectInvalid(() => api.validateExpertRequest(outputMissing));

  const badBudget = makeRequest();
  badBudget.budget = { ...badBudget.budget, toolTimeoutSeconds: 21, taskTimeoutSeconds: 20 };
  expectInvalid(() => api.validateExpertRequest(badBudget));

  const overLifetime = makeRequest();
  overLifetime.budget = { ...overLifetime.budget, taskTimeoutSeconds: 1191, cleanupSeconds: 10 };
  expectInvalid(() => api.validateExpertRequest(overLifetime));

  const badIndependence = makeRequest();
  badIndependence.independence = { required: false, from: ['SYNTHETIC.OTHER'] };
  expectInvalid(() => api.validateExpertRequest(badIndependence));

  const duplicateModule = makeRequest();
  duplicateModule.modules = {
    ...duplicateModule.modules,
    entries: [...duplicateModule.modules.entries, moduleEntry('UX-CORE')]
  };
  expectInvalid(() => api.validateExpertRequest(duplicateModule));
});

test('computes canonical SHA-256 using sorted object keys and preserved array order', () => {
  const request = makeRequest();
  const expected = digestOracle(request);
  assert.equal(api.expertRequestDigest(request), expected);
  assert.equal(api.expertRequestDigest(toNullPrototype(request)), expected);

  const reordered = {};
  for (const key of Object.keys(request).reverse()) reordered[key] = request[key];
  assert.equal(api.expertRequestDigest(reordered), expected);

  const reversedRequirements = makeRequest({ requirementIds: ['SYNTHETIC.R2', 'SYNTHETIC.R1'] });
  const forwardRequirements = makeRequest({ requirementIds: ['SYNTHETIC.R1', 'SYNTHETIC.R2'] });
  assert.notEqual(api.expertRequestDigest(reversedRequirements), api.expertRequestDigest(forwardRequirements));

  const changedPermission = makeRequest();
  changedPermission.scope = { ...changedPermission.scope, externalActions: ['ux.automation'] };
  assert.notEqual(api.expertRequestDigest(changedPermission), expected);

  const composed = makeRequest({ goal: 'SYNTHETIC café' });
  const decomposed = makeRequest({ goal: 'SYNTHETIC café' });
  assert.notEqual(composed.goal, decomposed.goal);
  assert.notEqual(api.expertRequestDigest(composed), api.expertRequestDigest(decomposed));
});

test('accepts all mode/platform module mappings without quick/deep auto-expansion', () => {
  const modeModules = new Map([
    ['research', 'UX-RESEARCH'],
    ['design', 'UX-INTERACTION'],
    ['prototype', 'UX-INTERACTION'],
    ['audit', 'UX-INTERACTION'],
    ['redesign', 'UX-INTERACTION'],
    ['design-system', 'UX-SYSTEM'],
    ['implementation-review', 'UX-INTERACTION'],
    ['accessibility', 'UX-ACCESSIBILITY'],
    ['acceptance', 'UX-INTERACTION']
  ]);
  const platformModules = new Map([
    ['Desktop', 'UX-DESKTOP'],
    ['Web', 'UX-WEB'],
    ['Mobile', 'UX-MOBILE'],
    ['Industrial/HMI', 'UX-HMI']
  ]);
  for (const [mode, modeModule] of modeModules) {
    for (const [platform, platformModule] of platformModules) {
      for (const depth of ['quick', 'deep']) {
        const ids = [...new Set(['UX-CORE', 'UX-EVIDENCE', modeModule, platformModule])];
        const entries = ids.map((item) => moduleEntry(item));
        const request = makeRequest({
          mode,
          depth,
          platforms: [platform],
          modules: { catalogRevision: 8, contentBudgetUtf16: entries.length * 10, entries }
        });
        const result = api.assessExpertModules(request, makeCatalog(request));
        assert.equal(result.status, 'consistent_by_declaration');
        assert.deepEqual(result.reasons, []);
        assert.deepEqual(result.selectedIds, [...ids].sort());
        assert.equal(result.declaredUtf16Units, entries.length * 10);
        assert.equal(result.contentLoaded, false);
        assert.deepEqual(result.effects, []);
        assert.equal(result.hostActionExecuted, false);
        assert.equal(result.productAccepted, false);
      }
    }
  }
});

test('reports sorted exhaustive module declaration reasons and uses requested budget values', () => {
  const entries = [
    moduleEntry('UX-CORE', 10),
    moduleEntry('UX-DESKTOP', 15),
    moduleEntry('UX-AUTOMATION', 20),
    moduleEntry('UX-TEMPLATES', 5)
  ];
  const request = makeRequest({
    platforms: ['Web'],
    modules: { catalogRevision: 9, contentBudgetUtf16: 49, entries }
  });
  const catalog = {
    revision: 8,
    entries: [
      catalogEntry(entries[0]),
      { ...catalogEntry(entries[1]), version: 'SYNTHETIC-CHANGED' },
      catalogEntry(entries[2]),
      catalogEntry(entries[3]),
      catalogEntry(moduleEntry('UX-WEB'))
    ]
  };
  const result = api.assessExpertModules(request, catalog);
  assert.deepEqual(result, {
    status: 'blocked',
    selectedIds: ['UX-AUTOMATION', 'UX-CORE', 'UX-DESKTOP', 'UX-TEMPLATES'],
    declaredUtf16Units: 50,
    reasons: [
      'AUTOMATION_PERMISSION_MISSING',
      'CATALOG_STALE',
      'CONTENT_BUDGET_EXCEEDED',
      'CORE_MODULE_REQUIRED:UX-EVIDENCE',
      'MODE_MODULE_REQUIRED:UX-INTERACTION',
      'MODULE_CHANGED:UX-DESKTOP',
      'PLATFORM_MODULE_REQUIRED:UX-WEB',
      'UNRELATED_PLATFORM_MODULE:UX-DESKTOP'
    ],
    contentLoaded: false,
    effects: [],
    hostActionExecuted: false,
    productAccepted: false
  });

  const missing = api.assessExpertModules(request, { revision: 9, entries: [] });
  assert(missing.reasons.includes('MODULE_MISSING:UX-CORE'));
  assert(!missing.reasons.includes('MODULE_CHANGED:UX-CORE'));

  const baseline = makeRequest();
  for (const change of [
    { version: 'SYNTHETIC-2' },
    { sha256: 'd'.repeat(64) },
    { utf16Units: 11 }
  ]) {
    const changedCatalog = makeCatalog(baseline);
    changedCatalog.entries[0] = { ...changedCatalog.entries[0], ...change };
    assert(api.assessExpertModules(baseline, changedCatalog).reasons.includes('MODULE_CHANGED:UX-CORE'));
  }
});

test('module budget equality is allowed and automation permission is declaration-only', () => {
  const request = makeRequest();
  request.modules.entries.push(moduleEntry('UX-AUTOMATION', 10));
  request.modules.contentBudgetUtf16 = 50;
  request.scope = { ...request.scope, externalActions: ['ux.automation'] };
  const result = api.assessExpertModules(request, makeCatalog(request));
  assert.equal(result.status, 'consistent_by_declaration');
  assert.deepEqual(result.reasons, []);
});

test('returns eligible declaration result for specified and confirmed choices without consuming state', () => {
  const request = makeRequest();
  const environment = makeEnvironment(request);
  for (const choice of ['specified', 'confirmed']) {
    const decision = makeDecision(request, { choice });
    const first = api.evaluateExpertUse(request, decision, environment);
    const second = api.evaluateExpertUse(request, decision, environment);
    assert.deepEqual(first, second);
    assert.equal(first.status, 'eligible_by_declaration');
    assert.equal(first.requestDigest, digestOracle(request));
    assert.deepEqual(first.reasons, []);
    assert.equal(first.modulePlan.status, 'consistent_by_declaration');
    assert.deepEqual(first.effects, []);
    assert.equal(first.hostActionExecuted, false);
    assert.equal(first.productAccepted, false);
    assert.equal(environment.execution.state, 'unused');
  }
});

test('covers missing, refusal, deferral, source, stale, revoked, authorization, evidence, and model reasons', () => {
  const request = makeRequest();
  const environment = makeEnvironment(request);
  assert.deepEqual(api.evaluateExpertUse(request, null, environment).reasons, ['USER_DECISION_MISSING']);

  const declined = makeDecision(request, {
    choice: 'declined',
    model: null,
    executionAllowed: false,
    evidence: null
  });
  assert.deepEqual(api.evaluateExpertUse(request, declined, environment).reasons, ['USER_DECLINED']);

  const deferred = { ...declined, decisionId: 'SYNTHETIC.DEFERRED', choice: 'deferred' };
  assert.deepEqual(api.evaluateExpertUse(request, deferred, environment).reasons, ['USER_DEFERRED']);

  const decision = makeDecision(request, {
    binding: { ...bindingFor(request), requestRevision: 2 },
    source: {
      origin: 'other',
      kind: 'summary',
      reference: 'SYNTHETIC unverified source declaration',
      reconciled: false
    },
    executionAllowed: false,
    evidence: null,
    model: { provider: 'SYNTHETIC-other', model: 'SYNTHETIC-other' },
    revoked: true
  });
  assert.deepEqual(api.evaluateExpertUse(request, decision, environment).reasons, [
    'EXECUTION_NOT_AUTHORIZED',
    'USER_DECISION_REVOKED',
    'USER_DECISION_STALE',
    'USER_EVIDENCE_MISSING',
    'USER_MODEL_MISMATCH',
    'USER_SOURCE_UNVERIFIED'
  ]);
});

test('marks every decision and execution binding field stale when changed', () => {
  const request = makeRequest();
  const digest = api.expertRequestDigest(request);
  const changes = {
    requestId: 'SYNTHETIC.OTHER.REQUEST',
    requestRevision: 2,
    taskId: 'SYNTHETIC.OTHER.TASK',
    attemptId: 'SYNTHETIC.OTHER.ATTEMPT',
    requestDigest: 'f'.repeat(64)
  };
  for (const [field, value] of Object.entries(changes)) {
    const decision = makeDecision(request, { binding: { ...bindingFor(request, digest), [field]: value } });
    assert(api.evaluateExpertUse(request, decision, makeEnvironment(request)).reasons.includes('USER_DECISION_STALE'));

    const environment = makeEnvironment(request);
    environment.execution = {
      binding: { ...bindingFor(request, digest), [field]: value },
      state: 'unused'
    };
    assert(api.evaluateExpertUse(request, makeDecision(request), environment).reasons.includes('EXECUTION_SCOPE_MISMATCH'));
  }
});

test('enforces decision schema combinations instead of silently defaulting', () => {
  const request = makeRequest();
  const environment = makeEnvironment(request);
  expectInvalid(() => api.evaluateExpertUse(request, { ...makeDecision(request), model: null }, environment));
  expectInvalid(() => api.evaluateExpertUse(request, {
    ...makeDecision(request),
    choice: 'declined',
    executionAllowed: true,
    model: null
  }, environment));
  expectInvalid(() => api.evaluateExpertUse(request, {
    ...makeDecision(request),
    choice: 'deferred',
    executionAllowed: false
  }, environment));
});

test('collects exhaustive environment, capability, execution, and module reasons', () => {
  const request = makeRequest({
    source: {
      kind: 'summary',
      reference: 'SYNTHETIC reconciled state is false',
      reconciled: false
    },
    scope: { ...makeRequest().scope, complete: false }
  });
  const decision = makeDecision(request);
  const environment = makeEnvironment(request, {
    need: 'unknown',
    scopeVerified: false,
    conflict: 'unknown',
    runtime: {
      revision: 99,
      state: 'pending',
      host: 'SYNTHETIC-other-host',
      evidence: null
    },
    profile: {
      contract: 'pm.expert-profile',
      contractVersion: 1,
      role: 'ux-expert',
      id: 'SYNTHETIC.OTHER.PROFILE',
      revision: 99,
      state: 'revoked',
      host: 'SYNTHETIC-other-host',
      provider: 'SYNTHETIC-other-provider',
      model: 'SYNTHETIC-other-model',
      evidence: null
    },
    modelAvailability: {
      availability: 'supported',
      verification: 'passed',
      evidence: null
    },
    capabilities: [verified('expert.dispatch')],
    independence: { prepared: false, evidence: null },
    execution: {
      binding: { ...bindingFor(request), attemptId: 'SYNTHETIC.OTHER.ATTEMPT' },
      state: 'consumed'
    },
    catalog: { revision: 99, entries: [] }
  });
  assert.deepEqual(api.evaluateExpertUse(request, decision, environment).reasons, [
    'ATTEMPT_UNAVAILABLE',
    'CAPABILITY_UNVERIFIED:expert.independent',
    'CAPABILITY_UNVERIFIED:expert.modules',
    'CAPABILITY_UNVERIFIED:expert.observe',
    'CAPABILITY_UNVERIFIED:synthetic.extra',
    'CONFLICT_UNRESOLVED',
    'EXECUTION_SCOPE_MISMATCH',
    'HOST_MISMATCH',
    'INDEPENDENCE_UNPREPARED',
    'MODEL_UNVERIFIED',
    'MODULE_PLAN:CATALOG_STALE',
    'MODULE_PLAN:MODULE_MISSING:UX-CORE',
    'MODULE_PLAN:MODULE_MISSING:UX-EVIDENCE',
    'MODULE_PLAN:MODULE_MISSING:UX-INTERACTION',
    'MODULE_PLAN:MODULE_MISSING:UX-WEB',
    'NEED_UNCONFIRMED',
    'PROFILE_HOST_MISMATCH',
    'PROFILE_MISMATCH',
    'PROFILE_MODEL_MISMATCH',
    'PROFILE_NOT_CONFIRMED',
    'PROFILE_STALE',
    'REQUEST_SOURCE_UNRECONCILED',
    'RUNTIME_NOT_CONFIRMED',
    'RUNTIME_STALE',
    'SCOPE_INCOMPLETE',
    'SCOPE_UNVERIFIED'
  ]);
});

test('distinguishes not-needed/conflict and missing runtime/profile', () => {
  const request = makeRequest({ independence: { required: false, from: [] } });
  const decision = makeDecision(request);
  const environment = makeEnvironment(request, {
    need: 'not_needed',
    conflict: 'conflict',
    runtime: null,
    profile: null,
    capabilities: [
      verified('expert.dispatch'),
      verified('expert.observe'),
      verified('expert.modules'),
      verified('synthetic.extra')
    ]
  });
  assert.deepEqual(api.evaluateExpertUse(request, decision, environment).reasons, [
    'EXPERT_NOT_NEEDED',
    'PROFILE_MISSING',
    'RESOURCE_CONFLICT',
    'RUNTIME_MISSING'
  ]);
});

test('validates every argument even when expert is not needed or decision is null', () => {
  const request = makeRequest();
  const environment = makeEnvironment(request, { need: 'not_needed' });
  environment.catalog.entries[0].sha256 = 'BAD';
  expectInvalid(() => api.evaluateExpertUse(request, null, environment));

  const badCatalog = makeCatalog(request);
  badCatalog.entries[0].utf16Units = -0;
  expectInvalid(() => api.assessExpertModules(request, badCatalog));
});

test('permission and binding changes invalidate old confirmations through the digest', () => {
  const original = makeRequest();
  const decision = makeDecision(original);
  const changed = makeRequest();
  changed.scope = { ...changed.scope, externalActions: ['ux.automation'] };
  const environment = makeEnvironment(changed);
  const result = api.evaluateExpertUse(changed, decision, environment);
  assert(result.reasons.includes('USER_DECISION_STALE'));
  assert.notEqual(api.expertRequestDigest(original), api.expertRequestDigest(changed));
});

function defineOwnProtoData(target, value) {
  Object.defineProperty(target, '__proto__', {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
  return target;
}

function assertOwnProtoDataUnchanged(target, value, prototype) {
  const descriptor = Object.getOwnPropertyDescriptor(target, '__proto__');
  assert(descriptor);
  assert.equal(descriptor.value, value);
  assert.equal(descriptor.enumerable, true);
  assert.equal(descriptor.writable, true);
  assert.equal(descriptor.configurable, true);
  assert.equal(Object.getPrototypeOf(target), prototype);
}

function assertOrdinaryDetachedData(value, inputValues = new Set()) {
  if (value === null || typeof value !== 'object') return;
  assert(!inputValues.has(value));
  if (Array.isArray(value)) {
    assert.equal(Object.getPrototypeOf(value), Array.prototype);
    for (const item of value) assertOrdinaryDetachedData(item, inputValues);
    return;
  }
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  for (const item of Object.values(value)) assertOrdinaryDetachedData(item, inputValues);
}

function collectInputObjects(value, result = new Set()) {
  if (value === null || typeof value !== 'object' || result.has(value)) return result;
  result.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value')) collectInputObjects(descriptor.value, result);
  }
  return result;
}

test('UXP-001 rejects own enumerable __proto__ data keys across every public closed-schema entry', () => {
  const cleanRequest = makeRequest();
  const cleanCatalog = makeCatalog(cleanRequest);
  const cleanDecision = makeDecision(cleanRequest);
  const cleanEnvironment = makeEnvironment(cleanRequest);
  const fixtures = [];

  const validateRoot = makeRequest();
  const validatePayload = 'SYNTHETIC scalar payload';
  fixtures.push({
    label: 'request root / validate',
    target: defineOwnProtoData(validateRoot, validatePayload),
    payload: validatePayload,
    operation: () => api.validateExpertRequest(validateRoot)
  });

  const digestRoot = makeRequest();
  fixtures.push({
    label: 'request root / digest',
    target: defineOwnProtoData(digestRoot, null),
    payload: null,
    operation: () => api.expertRequestDigest(digestRoot)
  });

  const modulesRoot = makeRequest();
  const modulesPayload = { inert: 'SYNTHETIC object payload' };
  fixtures.push({
    label: 'request root / modules',
    target: defineOwnProtoData(modulesRoot, modulesPayload),
    payload: modulesPayload,
    operation: () => api.assessExpertModules(modulesRoot, cleanCatalog)
  });

  const useRoot = makeRequest();
  fixtures.push({
    label: 'request root / use',
    target: defineOwnProtoData(useRoot, false),
    payload: false,
    operation: () => api.evaluateExpertUse(useRoot, cleanDecision, cleanEnvironment)
  });

  const nestedRequest = makeRequest();
  const nestedPayload = { inert: 'SYNTHETIC nested object payload' };
  fixtures.push({
    label: 'request nested model',
    target: defineOwnProtoData(nestedRequest.model, nestedPayload),
    payload: nestedPayload,
    operation: () => api.validateExpertRequest(nestedRequest)
  });

  const catalog = makeCatalog(cleanRequest);
  fixtures.push({
    label: 'catalog root',
    target: defineOwnProtoData(catalog, null),
    payload: null,
    operation: () => api.assessExpertModules(cleanRequest, catalog)
  });

  const decision = makeDecision(cleanRequest);
  const decisionPayload = { inert: 'SYNTHETIC decision object payload' };
  fixtures.push({
    label: 'decision root',
    target: defineOwnProtoData(decision, decisionPayload),
    payload: decisionPayload,
    operation: () => api.evaluateExpertUse(cleanRequest, decision, cleanEnvironment)
  });

  const environment = makeEnvironment(cleanRequest);
  fixtures.push({
    label: 'environment root',
    target: defineOwnProtoData(environment, 7),
    payload: 7,
    operation: () => api.evaluateExpertUse(cleanRequest, cleanDecision, environment)
  });

  const accepted = [];
  for (const fixture of fixtures) {
    const prototype = Object.getPrototypeOf(fixture.target);
    try {
      fixture.operation();
      accepted.push(fixture.label);
    } catch (error) {
      assert(error instanceof Error, fixture.label);
      assert.equal(error.code, 'INVALID_ARGUMENT', fixture.label);
    }
    assertOwnProtoDataUnchanged(fixture.target, fixture.payload, prototype);
  }
  assert.deepEqual(accepted, []);
});

test('UXP-001 preserves ordinary detached positive outputs, input bytes, and getter count zero', () => {
  const request = toNullPrototype(makeRequest());
  const requestBefore = canonicalOracle(request);
  const inputObjects = collectInputObjects(request);
  deepFreeze(request);
  const validated = api.validateExpertRequest(request);
  assertOrdinaryDetachedData(validated, inputObjects);
  assert.equal(canonicalOracle(request), requestBefore);
  validated.model.provider = 'SYNTHETIC detached provider';
  assert.equal(request.model.provider, 'SYNTHETIC-provider');

  const cleanRequest = makeRequest();
  const catalog = makeCatalog(cleanRequest);
  const decision = makeDecision(cleanRequest);
  const environment = makeEnvironment(cleanRequest);
  const before = canonicalOracle({ cleanRequest, catalog, decision, environment });
  assertOrdinaryDetachedData(api.assessExpertModules(cleanRequest, catalog));
  assertOrdinaryDetachedData(api.evaluateExpertUse(cleanRequest, decision, environment));
  assert.equal(canonicalOracle({ cleanRequest, catalog, decision, environment }), before);

  let getterCalls = 0;
  const accessor = makeRequest();
  Object.defineProperty(accessor, '__proto__', {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls += 1;
      return { inert: 'SYNTHETIC getter payload' };
    }
  });
  expectInvalid(() => api.validateExpertRequest(accessor));
  assert.equal(getterCalls, 0);
});
