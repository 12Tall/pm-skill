import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as subject from '../src/expert-use.js';

const HASH = {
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

function entry(id, utf16Units, reason = id) {
  return { id, version: '1', sha256: HASH[id], utf16Units, reason };
}

function fixedRequest() {
  return {
    contract: 'pm.expert-use',
    contractVersion: 1,
    role: 'ux-expert',
    requestId: 'REQ-1',
    requestRevision: 2,
    taskId: 'TASK-1',
    attemptId: 'ATTEMPT-1',
    source: {
      kind: 'verbatim',
      reference: 'User approved the bounded synthetic UX review.',
      reconciled: true
    },
    requirementIds: ['R-026', 'R-031'],
    goal: 'Review a synthetic web flow.',
    nonGoals: ['No host dispatch.'],
    acceptance: 'Return declaration-only eligibility.',
    reason: 'Exercise the frozen protocol.',
    evidenceLimits: ['No real project data.'],
    mode: 'design',
    depth: 'standard',
    platforms: ['Web'],
    model: { provider: 'openai-codex', model: 'gpt-5.6-sol' },
    scope: {
      revision: 3,
      complete: true,
      readResources: ['synthetic:brief'],
      writeResources: ['synthetic:report'],
      externalActions: [],
      outputResource: 'synthetic:report',
      dataClass: 'synthetic',
      prohibitions: ['No network.']
    },
    runtimeRef: {
      baseRevision: 4,
      host: 'pi',
      expertProfileId: 'UX-PROFILE',
      expertProfileRevision: 5
    },
    modules: {
      catalogRevision: 6,
      contentBudgetUtf16: 300,
      entries: [
        entry('UX-CORE', 100, 'Core.'),
        entry('UX-EVIDENCE', 80, 'Evidence.'),
        entry('UX-INTERACTION', 70, 'Mode.'),
        entry('UX-WEB', 50, 'Platform.')
      ]
    },
    budget: {
      toolTimeoutSeconds: 20,
      taskTimeoutSeconds: 100,
      cleanupSeconds: 5,
      attemptLimit: 1
    },
    independence: { required: true, from: ['implementer-1'] },
    requiredCapabilities: ['ux.review']
  };
}

function clone(value) {
  return structuredClone(value);
}

function catalogFor(request = fixedRequest()) {
  return {
    revision: request.modules.catalogRevision,
    entries: request.modules.entries.map(({ reason, ...metadata }) => ({ ...metadata }))
  };
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function oracleDigest(request) {
  return createHash('sha256').update(canonical(request), 'utf8').digest('hex');
}

function bindingFor(request) {
  return {
    requestId: request.requestId,
    requestRevision: request.requestRevision,
    taskId: request.taskId,
    attemptId: request.attemptId,
    requestDigest: oracleDigest(request)
  };
}

function decisionFor(request = fixedRequest(), choice = 'specified') {
  return {
    decisionId: 'DECISION-1',
    choice,
    binding: bindingFor(request),
    model: { ...request.model },
    source: {
      origin: 'user',
      kind: 'verbatim',
      reference: 'User explicitly approved this synthetic declaration.',
      reconciled: true
    },
    executionAllowed: true,
    evidence: 'Synthetic user-evidence declaration.',
    revoked: false
  };
}

function verifiedCapability(name) {
  return {
    name,
    availability: 'supported',
    verification: 'passed',
    evidence: `Synthetic evidence for ${name}.`
  };
}

function environmentFor(request = fixedRequest()) {
  return {
    need: 'needed',
    scopeVerified: true,
    conflict: 'none',
    runtime: {
      revision: request.runtimeRef.baseRevision,
      state: 'confirmed',
      host: request.runtimeRef.host,
      evidence: 'Synthetic runtime evidence.'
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
      evidence: 'Synthetic profile evidence.'
    },
    modelAvailability: {
      availability: 'supported',
      verification: 'passed',
      evidence: 'Synthetic model evidence.'
    },
    capabilities: [
      verifiedCapability('expert.dispatch'),
      verifiedCapability('expert.observe'),
      verifiedCapability('expert.modules'),
      verifiedCapability('expert.independent'),
      verifiedCapability('ux.review')
    ],
    independence: { prepared: true, evidence: 'Synthetic isolation-preparation evidence.' },
    execution: { binding: bindingFor(request), state: 'unused' },
    catalog: catalogFor(request)
  };
}

function invalid(operation, label = 'expected INVALID_ARGUMENT') {
  assert.throws(operation, (error) => {
    assert(error instanceof Error, label);
    assert.equal(error.code, 'INVALID_ARGUMENT', label);
    return true;
  });
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && Object.hasOwn(descriptor, 'value')) deepFreeze(descriptor.value);
    }
    Object.freeze(value);
  }
  return value;
}

function nullObjects(value) {
  if (Array.isArray(value)) return value.map(nullObjects);
  if (value && typeof value === 'object') {
    const result = Object.create(null);
    for (const [key, item] of Object.entries(value)) result[key] = nullObjects(item);
    return result;
  }
  return value;
}

function nested(levels) {
  let value = 'leaf';
  for (let index = 0; index < levels; index += 1) value = { next: value };
  return value;
}

function setAt(root, path, value) {
  let target = root;
  for (const key of path.slice(0, -1)) target = target[key];
  target[path.at(-1)] = value;
  return root;
}

function deleteAt(root, path) {
  let target = root;
  for (const key of path.slice(0, -1)) target = target[key];
  delete target[path.at(-1)];
  return root;
}

function exactBaseModuleResult() {
  return {
    status: 'consistent_by_declaration',
    selectedIds: ['UX-CORE', 'UX-EVIDENCE', 'UX-INTERACTION', 'UX-WEB'],
    declaredUtf16Units: 300,
    reasons: [],
    contentLoaded: false,
    effects: [],
    hostActionExecuted: false,
    productAccepted: false
  };
}

test('exports exactly four APIs and source has the bounded built-in import only', () => {
  assert.deepEqual(Object.keys(subject).sort(), [
    'assessExpertModules',
    'evaluateExpertUse',
    'expertRequestDigest',
    'validateExpertRequest'
  ]);
  assert.equal(Object.hasOwn(subject, 'default'), false);
  const source = readFileSync(new URL('../src/expert-use.js', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/^\s*import\s+.*?from\s+['"]([^'"]+)['"];?\s*$/gm)].map((match) => match[1]);
  assert.deepEqual(imports, ['node:crypto']);
  assert.doesNotMatch(source, /\b(?:eval|Function|setTimeout|setInterval|child_process)\b/);
});

test('fixed canonical hash is independent, object-order invariant, array-order sensitive, and Unicode exact', () => {
  const request = fixedRequest();
  const fixed = '8bbc6b14d2404afcbad21d5d422fac6c7a44ea39cd995dd4f7a6f4b8f7480e7d';
  assert.equal(oracleDigest(request), fixed);
  assert.equal(subject.expertRequestDigest(request), fixed);
  const reversed = Object.fromEntries(Object.entries(request).reverse());
  assert.equal(subject.expertRequestDigest(reversed), fixed);
  assert.equal(subject.expertRequestDigest(nullObjects(request)), fixed);

  const arrays = [
    ['requirementIds'], ['nonGoals'], ['evidenceLimits'], ['platforms'],
    ['scope', 'readResources'], ['scope', 'writeResources'], ['scope', 'prohibitions'],
    ['modules', 'entries'], ['independence', 'from'], ['requiredCapabilities']
  ];
  for (const path of arrays) {
    const changed = clone(request);
    const original = path.reduce((value, key) => value[key], changed);
    if (original.length < 2) {
      if (path.at(-1) === 'platforms') original.push('Desktop');
      else if (path.at(-1) === 'readResources') original.push('synthetic:second');
      else if (path.at(-1) === 'writeResources') original.push('synthetic:second');
      else if (path.at(-1) === 'prohibitions') original.push('No timers.');
      else if (path.at(-1) === 'nonGoals') original.push('No scoring.');
      else if (path.at(-1) === 'evidenceLimits') original.push('No authentication.');
      else if (path.at(-1) === 'from') original.push('implementer-2');
      else if (path.at(-1) === 'requiredCapabilities') original.push('ux.extra');
    }
    original.reverse();
    assert.equal(subject.expertRequestDigest(changed), oracleDigest(changed));
    assert.notEqual(subject.expertRequestDigest(changed), fixed, path.join('.'));
  }

  const composed = clone(request);
  composed.goal = 'Review café.';
  const decomposed = clone(request);
  decomposed.goal = 'Review café.';
  assert.notEqual(subject.expertRequestDigest(composed), subject.expertRequestDigest(decomposed));
});

test('every permission-bearing request area changes the digest and stale bindings cannot migrate', () => {
  const base = fixedRequest();
  const baseDigest = oracleDigest(base);
  const mutations = [
    (r) => { r.source.reconciled = false; },
    (r) => { r.scope.revision += 1; },
    (r) => { r.scope.complete = false; },
    (r) => { r.scope.readResources.push('synthetic:more'); },
    (r) => { r.scope.writeResources.push('synthetic:more'); },
    (r) => { r.scope.externalActions.push('ux.automation'); },
    (r) => { r.scope.outputResource = null; },
    (r) => { r.scope.dataClass = 'approved_project_data'; },
    (r) => { r.scope.prohibitions.push('No subprocess.'); },
    (r) => { r.model.model = 'gpt-other'; },
    (r) => { r.runtimeRef.baseRevision += 1; },
    (r) => { r.runtimeRef.host = 'other-host'; },
    (r) => { r.runtimeRef.expertProfileId = 'UX-OTHER'; },
    (r) => { r.runtimeRef.expertProfileRevision += 1; },
    (r) => { r.modules.catalogRevision += 1; },
    (r) => { r.modules.contentBudgetUtf16 += 1; },
    (r) => { r.modules.entries.reverse(); },
    (r) => { r.budget.toolTimeoutSeconds += 1; },
    (r) => { r.budget.taskTimeoutSeconds += 1; },
    (r) => { r.budget.cleanupSeconds += 1; },
    (r) => { r.independence.from.push('implementer-2'); },
    (r) => { r.requiredCapabilities.push('ux.extra'); },
    (r) => { r.requestRevision += 1; },
    (r) => { r.attemptId = 'ATTEMPT-2'; }
  ];
  for (const mutate of mutations) {
    const changed = clone(base);
    mutate(changed);
    const digest = subject.expertRequestDigest(changed);
    assert.equal(digest, oracleDigest(changed));
    assert.notEqual(digest, baseDigest);
    const result = subject.evaluateExpertUse(changed, decisionFor(base), environmentFor(changed));
    assert(result.reasons.includes('USER_DECISION_STALE'));
  }
});

test('validation accepts ordinary, null-prototype and frozen inputs, preserves inputs, and detaches all occurrences', () => {
  const shared = ['Shared declaration.'];
  const request = fixedRequest();
  request.nonGoals = shared;
  request.evidenceLimits = shared;
  const before = canonical(request);
  const result = subject.validateExpertRequest(deepFreeze(request));
  assert.equal(canonical(request), before);
  assert.notEqual(result, request);
  assert.notEqual(result.nonGoals, request.nonGoals);
  assert.notEqual(result.evidenceLimits, request.evidenceLimits);
  assert.notEqual(result.nonGoals, result.evidenceLimits);
  result.nonGoals.push('Detached.');
  assert.deepEqual(request.nonGoals, ['Shared declaration.']);

  const nullResult = subject.validateExpertRequest(deepFreeze(nullObjects(fixedRequest())));
  assert.equal(Object.getPrototypeOf(nullResult), Object.prototype);
  assert.equal(Object.getPrototypeOf(nullResult.scope), Object.prototype);
  assert.deepEqual(nullResult, fixedRequest());
});

test('request schema is closed at every object and required keys cannot be missing or undefined', () => {
  const objectPaths = [
    [], ['source'], ['model'], ['scope'], ['runtimeRef'], ['modules'], ['modules', 'entries', 0],
    ['budget'], ['independence']
  ];
  for (const path of objectPaths) {
    const object = path.reduce((value, key) => value[key], fixedRequest());
    for (const key of Object.keys(object)) {
      const missing = fixedRequest();
      const fullPath = [...path, key];
      deleteAt(missing, fullPath);
      invalid(() => subject.validateExpertRequest(missing), `missing ${fullPath.join('.')}`);
      const undefinedValue = fixedRequest();
      setAt(undefinedValue, fullPath, undefined);
      invalid(() => subject.validateExpertRequest(undefinedValue), `undefined ${fullPath.join('.')}`);
    }
    const extra = fixedRequest();
    const target = path.reduce((value, key) => value[key], extra);
    target.extra = true;
    invalid(() => subject.validateExpertRequest(extra), `extra ${path.join('.')}`);
  }
});

test('request scalar, regex, enum, numeric and conditional boundaries are exact', () => {
  const validBoundaries = [
    (r) => { r.requestRevision = Number.MAX_SAFE_INTEGER; },
    (r) => { r.goal = 'x'.repeat(2000); },
    (r) => { r.model.provider = 'x'.repeat(300); },
    (r) => { r.requestId = `A${'x'.repeat(79)}`; },
    (r) => { r.scope.readResources = [`A${'x'.repeat(199)}`]; },
    (r) => { r.modules.entries[0].version = `A${'x'.repeat(79)}`; },
    (r) => { r.budget = { toolTimeoutSeconds: 120, taskTimeoutSeconds: 1190, cleanupSeconds: 10, attemptLimit: 1 }; },
    (r) => { r.independence = { required: false, from: [] }; }
  ];
  for (const mutate of validBoundaries) {
    const request = fixedRequest();
    mutate(request);
    assert.doesNotThrow(() => subject.validateExpertRequest(request));
  }

  const invalidMutations = [
    (r) => { r.contract = 'pm.other'; },
    (r) => { r.contractVersion = 2; },
    (r) => { r.role = 'tester'; },
    (r) => { r.requestRevision = -0; },
    (r) => { r.requestRevision = 0; },
    (r) => { r.requestRevision = 1.5; },
    (r) => { r.requestRevision = Number.NaN; },
    (r) => { r.requestRevision = Number.POSITIVE_INFINITY; },
    (r) => { r.requestRevision = Number.MAX_SAFE_INTEGER + 1; },
    (r) => { r.requestId = `A${'x'.repeat(80)}`; },
    (r) => { r.requestId = '1bad'; },
    (r) => { r.goal = ''; },
    (r) => { r.goal = ' leading'; },
    (r) => { r.goal = 'trailing '; },
    (r) => { r.goal = 'bad\0text'; },
    (r) => { r.goal = 'x'.repeat(2001); },
    (r) => { r.model.provider = 'x'.repeat(301); },
    (r) => { r.scope.readResources = [`A${'x'.repeat(200)}`]; },
    (r) => { r.scope.readResources = ['bad resource']; },
    (r) => { r.modules.entries[0].version = `A${'x'.repeat(80)}`; },
    (r) => { r.modules.entries[0].sha256 = 'A'.repeat(64); },
    (r) => { r.mode = 'inspect'; },
    (r) => { r.depth = 'full'; },
    (r) => { r.platforms = ['Tablet']; },
    (r) => { r.requirementIds.push('R-026'); },
    (r) => { r.modules.entries.push(clone(r.modules.entries[0])); },
    (r) => { r.scope.outputResource = 'synthetic:absent'; },
    (r) => { r.budget.toolTimeoutSeconds = 121; },
    (r) => { r.budget.toolTimeoutSeconds = 101; r.budget.taskTimeoutSeconds = 100; },
    (r) => { r.budget.taskTimeoutSeconds = 1191; r.budget.cleanupSeconds = 10; },
    (r) => { r.budget.attemptLimit = 2; },
    (r) => { r.independence = { required: true, from: [] }; },
    (r) => { r.independence = { required: false, from: ['implementer-1'] }; }
  ];
  for (const mutate of invalidMutations) {
    const request = fixedRequest();
    mutate(request);
    invalid(() => subject.validateExpertRequest(request));
  }
});

test('descriptor validation rejects getters without calls, symbols, nonenumerables, sparse/extended arrays and exotic prototypes', () => {
  let calls = 0;
  const accessor = fixedRequest();
  Object.defineProperty(accessor.scope, 'extra', {
    enumerable: true,
    get() { calls += 1; return true; }
  });
  invalid(() => subject.validateExpertRequest(accessor));
  assert.equal(calls, 0);

  const setter = fixedRequest();
  Object.defineProperty(setter.model, 'provider', { enumerable: true, set() {} });
  invalid(() => subject.validateExpertRequest(setter));

  const hidden = fixedRequest();
  Object.defineProperty(hidden.source, 'hidden', { value: true, enumerable: false });
  invalid(() => subject.validateExpertRequest(hidden));

  const symbolic = fixedRequest();
  symbolic.modules[Symbol('hidden')] = true;
  invalid(() => subject.validateExpertRequest(symbolic));

  const sparse = fixedRequest();
  sparse.requirementIds = new Array(1);
  invalid(() => subject.validateExpertRequest(sparse));

  const extended = fixedRequest();
  extended.platforms.extra = true;
  invalid(() => subject.validateExpertRequest(extended));

  let indexCalls = 0;
  const arrayAccessor = fixedRequest();
  Object.defineProperty(arrayAccessor.requirementIds, '0', {
    enumerable: true,
    get() { indexCalls += 1; return 'R-026'; }
  });
  invalid(() => subject.validateExpertRequest(arrayAccessor));
  assert.equal(indexCalls, 0);

  const hiddenIndex = fixedRequest();
  Object.defineProperty(hiddenIndex.platforms, '0', { value: 'Web', enumerable: false });
  invalid(() => subject.validateExpertRequest(hiddenIndex));

  const symbolArray = fixedRequest();
  symbolArray.nonGoals[Symbol('extra')] = true;
  invalid(() => subject.validateExpertRequest(symbolArray));

  const exotic = fixedRequest();
  exotic.source = new (class Source {
    constructor() {
      this.kind = 'verbatim'; this.reference = 'Synthetic.'; this.reconciled = true;
    }
  })();
  invalid(() => subject.validateExpertRequest(exotic));
});

test('cycles and every relevant API parameter reject controlled 12000-deep malformed data', () => {
  const cyclic = fixedRequest();
  cyclic.scope.readResources.push(cyclic.scope);
  invalid(() => subject.validateExpertRequest(cyclic));

  const requestOperations = [
    (request) => subject.validateExpertRequest(request),
    (request) => subject.expertRequestDigest(request),
    (request) => subject.assessExpertModules(request, catalogFor()),
    (request) => subject.evaluateExpertUse(request, null, environmentFor())
  ];
  for (const operation of requestOperations) {
    const request = fixedRequest();
    request.extra = nested(12000);
    invalid(() => operation(request));
  }

  const catalog = catalogFor();
  catalog.extra = nested(12000);
  invalid(() => subject.assessExpertModules(fixedRequest(), catalog));

  const catalogEnvironment = environmentFor();
  catalogEnvironment.catalog.extra = nested(12000);
  invalid(() => subject.evaluateExpertUse(fixedRequest(), decisionFor(), catalogEnvironment));

  const decision = decisionFor();
  decision.extra = nested(12000);
  invalid(() => subject.evaluateExpertUse(fixedRequest(), decision, environmentFor()));

  const environment = environmentFor();
  environment.extra = nested(12000);
  invalid(() => subject.evaluateExpertUse(fixedRequest(), decisionFor(), environment));
});

test('common object, array, node and UTF-16 limits fail as INVALID_ARGUMENT rather than native errors', () => {
  const keys = fixedRequest();
  for (let index = 0; index < 101; index += 1) keys[`extra${index}`] = index;
  invalid(() => subject.validateExpertRequest(keys));

  const array = fixedRequest();
  array.extra = Array.from({ length: 201 }, () => null);
  invalid(() => subject.validateExpertRequest(array));

  const nodes = fixedRequest();
  nodes.extra = Array.from({ length: 100 }, () => Array.from({ length: 100 }, () => null));
  invalid(() => subject.validateExpertRequest(nodes));

  const strings = fixedRequest();
  strings.extra = Array.from({ length: 101 }, () => '😀'.repeat(1000));
  invalid(() => subject.validateExpertRequest(strings));
});

test('catalog, decision and environment schemas are independently closed and descriptor-safe', () => {
  const request = fixedRequest();
  const catalog = catalogFor(request);
  for (const path of [[], ['entries', 0]]) {
    const object = path.reduce((value, key) => value[key], catalog);
    for (const key of Object.keys(object)) {
      const candidate = catalogFor(request);
      deleteAt(candidate, [...path, key]);
      invalid(() => subject.assessExpertModules(request, candidate));
    }
  }
  const duplicateCatalog = catalogFor(request);
  duplicateCatalog.entries.push(clone(duplicateCatalog.entries[0]));
  invalid(() => subject.assessExpertModules(request, duplicateCatalog));
  const sparseCatalog = catalogFor(request);
  sparseCatalog.entries = new Array(1);
  invalid(() => subject.assessExpertModules(request, sparseCatalog));

  let decisionGetterCalls = 0;
  const getterDecision = decisionFor(request);
  Object.defineProperty(getterDecision.binding, 'extra', {
    enumerable: true,
    get() { decisionGetterCalls += 1; return true; }
  });
  invalid(() => subject.evaluateExpertUse(request, getterDecision, environmentFor(request)));
  assert.equal(decisionGetterCalls, 0);

  let environmentGetterCalls = 0;
  const getterEnvironment = environmentFor(request);
  Object.defineProperty(getterEnvironment.profile, 'extra', {
    enumerable: true,
    get() { environmentGetterCalls += 1; return true; }
  });
  invalid(() => subject.evaluateExpertUse(request, decisionFor(request), getterEnvironment));
  assert.equal(environmentGetterCalls, 0);

  const duplicateCapability = environmentFor(request);
  duplicateCapability.capabilities.push(clone(duplicateCapability.capabilities[0]));
  invalid(() => subject.evaluateExpertUse(request, decisionFor(request), duplicateCapability));
});

test('decision choice combinations and all environment enums and scalar fields are validated before eligibility', () => {
  const request = fixedRequest();
  const environment = environmentFor(request);
  const positiveNoModel = decisionFor(request);
  positiveNoModel.model = null;
  invalid(() => subject.evaluateExpertUse(request, positiveNoModel, environment));

  const declinedWithModel = decisionFor(request);
  declinedWithModel.choice = 'declined';
  declinedWithModel.executionAllowed = false;
  invalid(() => subject.evaluateExpertUse(request, declinedWithModel, environment));

  const deferredAllowed = decisionFor(request);
  deferredAllowed.choice = 'deferred';
  deferredAllowed.model = null;
  deferredAllowed.executionAllowed = true;
  invalid(() => subject.evaluateExpertUse(request, deferredAllowed, environment));

  const invalidEnvironments = [
    (e) => { e.need = 'maybe'; },
    (e) => { e.conflict = 'paused'; },
    (e) => { e.runtime.revision = -0; },
    (e) => { e.runtime.state = 'active'; },
    (e) => { e.profile.contractVersion = 2; },
    (e) => { e.profile.role = 'tester'; },
    (e) => { e.modelAvailability.verification = 'green'; },
    (e) => { e.capabilities[0].availability = 'yes'; },
    (e) => { e.execution.state = 'available'; },
    (e) => { e.catalog.revision = 0; }
  ];
  for (const mutate of invalidEnvironments) {
    const candidate = environmentFor(request);
    mutate(candidate);
    invalid(() => subject.evaluateExpertUse(request, decisionFor(request), candidate));
  }
});

test('base module output is exact and detached', () => {
  const request = fixedRequest();
  const catalog = catalogFor(request);
  const result = subject.assessExpertModules(request, catalog);
  assert.deepEqual(result, exactBaseModuleResult());
  result.selectedIds.push('UX-TEMPLATES');
  result.effects.push('effect');
  assert.equal(request.modules.entries.length, 4);
  assert.equal(catalog.entries.length, 4);
  assert.deepEqual(subject.assessExpertModules(request, catalog), exactBaseModuleResult());
});

test('all nine modes and all four platforms require exactly their mapped modules for quick, standard and deep', () => {
  const modes = {
    research: 'UX-RESEARCH',
    design: 'UX-INTERACTION',
    prototype: 'UX-INTERACTION',
    audit: 'UX-INTERACTION',
    redesign: 'UX-INTERACTION',
    'design-system': 'UX-SYSTEM',
    'implementation-review': 'UX-INTERACTION',
    accessibility: 'UX-ACCESSIBILITY',
    acceptance: 'UX-INTERACTION'
  };
  const platforms = {
    Desktop: 'UX-DESKTOP',
    Web: 'UX-WEB',
    Mobile: 'UX-MOBILE',
    'Industrial/HMI': 'UX-HMI'
  };
  for (const [mode, modeModule] of Object.entries(modes)) {
    for (const [platform, platformModule] of Object.entries(platforms)) {
      for (const depth of ['quick', 'standard', 'deep']) {
        const request = fixedRequest();
        request.mode = mode;
        request.depth = depth;
        request.platforms = [platform];
        request.modules.entries = [entry('UX-CORE', 1), entry('UX-EVIDENCE', 1), entry(platformModule, 1)];
        request.modules.contentBudgetUtf16 = 4;
        assert.deepEqual(subject.assessExpertModules(request, catalogFor(request)).reasons, [
          `MODE_MODULE_REQUIRED:${modeModule}`
        ]);
        request.modules.entries.push(entry(modeModule, 1));
        assert.deepEqual(subject.assessExpertModules(request, catalogFor(request)).reasons, []);
      }
    }
  }
});

test('module assessment composes exact catalog, core, mode, platform, automation and budget reasons', () => {
  const request = fixedRequest();
  request.modules = {
    catalogRevision: 6,
    contentBudgetUtf16: 300,
    entries: [
      entry('UX-CORE', 100),
      entry('UX-DESKTOP', 80),
      entry('UX-AUTOMATION', 70),
      entry('UX-TEMPLATES', 60)
    ]
  };
  const catalog = {
    revision: 7,
    entries: [
      { ...catalogFor({ modules: { catalogRevision: 6, entries: [entry('UX-CORE', 100)] } }).entries[0], version: '2' },
      ...[entry('UX-AUTOMATION', 70), entry('UX-TEMPLATES', 60), entry('UX-WEB', 50)]
        .map(({ reason, ...metadata }) => metadata)
    ]
  };
  assert.deepEqual(subject.assessExpertModules(request, catalog), {
    status: 'blocked',
    selectedIds: ['UX-AUTOMATION', 'UX-CORE', 'UX-DESKTOP', 'UX-TEMPLATES'],
    declaredUtf16Units: 310,
    reasons: [
      'AUTOMATION_PERMISSION_MISSING',
      'CATALOG_STALE',
      'CONTENT_BUDGET_EXCEEDED',
      'CORE_MODULE_REQUIRED:UX-EVIDENCE',
      'MODE_MODULE_REQUIRED:UX-INTERACTION',
      'MODULE_CHANGED:UX-CORE',
      'MODULE_MISSING:UX-DESKTOP',
      'PLATFORM_MODULE_REQUIRED:UX-WEB',
      'UNRELATED_PLATFORM_MODULE:UX-DESKTOP'
    ],
    contentLoaded: false,
    effects: [],
    hostActionExecuted: false,
    productAccepted: false
  });
});

test('catalog extras are ignored, missing is not changed, budget equality passes, and automation needs exact permission', () => {
  const request = fixedRequest();
  const extraCatalog = catalogFor(request);
  extraCatalog.entries.push({ id: 'UX-TEMPLATES', version: '1', sha256: HASH['UX-TEMPLATES'], utf16Units: 1 });
  assert.deepEqual(subject.assessExpertModules(request, extraCatalog).reasons, []);

  const missingCatalog = catalogFor(request);
  missingCatalog.entries.shift();
  const missingReasons = subject.assessExpertModules(request, missingCatalog).reasons;
  assert(missingReasons.includes('MODULE_MISSING:UX-CORE'));
  assert(!missingReasons.includes('MODULE_CHANGED:UX-CORE'));

  for (const field of ['version', 'sha256', 'utf16Units']) {
    const changed = catalogFor(request);
    changed.entries[0][field] = field === 'version' ? '2' : field === 'sha256' ? 'f'.repeat(64) : 101;
    assert.deepEqual(subject.assessExpertModules(request, changed).reasons, ['MODULE_CHANGED:UX-CORE']);
  }

  request.modules.entries.push(entry('UX-AUTOMATION', 1));
  request.modules.contentBudgetUtf16 = 301;
  assert.deepEqual(subject.assessExpertModules(request, catalogFor(request)).reasons, ['AUTOMATION_PERMISSION_MISSING']);
  request.scope.externalActions = ['ux.automation'];
  assert.deepEqual(subject.assessExpertModules(request, catalogFor(request)).reasons, []);
  request.modules.contentBudgetUtf16 = 300;
  assert.deepEqual(subject.assessExpertModules(request, catalogFor(request)).reasons, ['CONTENT_BUDGET_EXCEEDED']);
});

test('specified and confirmed, including a non-sol model, are eligible by declaration and repeated calls consume nothing', () => {
  for (const choice of ['specified', 'confirmed']) {
    const request = fixedRequest();
    request.model = { provider: 'another-provider', model: 'model-not-sol' };
    const decision = decisionFor(request, choice);
    const environment = environmentFor(request);
    const before = canonical({ request, decision, environment });
    const first = subject.evaluateExpertUse(request, decision, environment);
    const second = subject.evaluateExpertUse(request, decision, environment);
    assert.deepEqual(first, second);
    assert.deepEqual(first, {
      status: 'eligible_by_declaration',
      requestDigest: oracleDigest(request),
      reasons: [],
      modulePlan: exactBaseModuleResult(),
      effects: [],
      hostActionExecuted: false,
      productAccepted: false
    });
    assert.equal(environment.execution.state, 'unused');
    assert.equal(canonical({ request, decision, environment }), before);
  }
});

test('need, request source, scope and conflict reasons are exact and exhaustive', () => {
  const cases = [
    [(r, e) => { e.need = 'not_needed'; }, ['EXPERT_NOT_NEEDED']],
    [(r, e) => { e.need = 'unknown'; }, ['NEED_UNCONFIRMED']],
    [(r) => { r.source.reconciled = false; }, ['REQUEST_SOURCE_UNRECONCILED']],
    [(r) => { r.scope.complete = false; }, ['SCOPE_INCOMPLETE']],
    [(r, e) => { e.scopeVerified = false; }, ['SCOPE_UNVERIFIED']],
    [(r, e) => { e.conflict = 'conflict'; }, ['RESOURCE_CONFLICT']],
    [(r, e) => { e.conflict = 'unknown'; }, ['CONFLICT_UNRESOLVED']]
  ];
  for (const [mutate, expected] of cases) {
    const request = fixedRequest();
    const environment = environmentFor(request);
    mutate(request, environment);
    const decision = decisionFor(request);
    environment.execution.binding = bindingFor(request);
    environment.catalog = catalogFor(request);
    assert.deepEqual(subject.evaluateExpertUse(request, decision, environment).reasons, expected);
  }
});

test('decision missing, only-model, decline, defer, source, revoke, mismatch and every stale binding field are exact', () => {
  const request = fixedRequest();
  const environment = environmentFor(request);
  assert.deepEqual(subject.evaluateExpertUse(request, null, environment).reasons, ['USER_DECISION_MISSING']);

  const onlyModel = decisionFor(request);
  onlyModel.executionAllowed = false;
  onlyModel.evidence = null;
  assert.deepEqual(subject.evaluateExpertUse(request, onlyModel, environment).reasons, [
    'EXECUTION_NOT_AUTHORIZED', 'USER_EVIDENCE_MISSING'
  ]);

  for (const [choice, reason] of [['declined', 'USER_DECLINED'], ['deferred', 'USER_DEFERRED']]) {
    const decision = decisionFor(request);
    decision.choice = choice;
    decision.model = null;
    decision.executionAllowed = false;
    decision.evidence = null;
    assert.deepEqual(subject.evaluateExpertUse(request, decision, environment).reasons, [reason]);
  }

  const source = decisionFor(request);
  source.source = { origin: 'other', kind: 'summary', reference: 'Synthetic summary.', reconciled: false };
  assert.deepEqual(subject.evaluateExpertUse(request, source, environment).reasons, ['USER_SOURCE_UNVERIFIED']);

  const revoked = decisionFor(request);
  revoked.revoked = true;
  assert.deepEqual(subject.evaluateExpertUse(request, revoked, environment).reasons, ['USER_DECISION_REVOKED']);

  const mismatch = decisionFor(request);
  mismatch.model.model = 'other-model';
  assert.deepEqual(subject.evaluateExpertUse(request, mismatch, environment).reasons, ['USER_MODEL_MISMATCH']);

  const changes = {
    requestId: 'REQ-OTHER', requestRevision: 3, taskId: 'TASK-OTHER',
    attemptId: 'ATTEMPT-OTHER', requestDigest: 'f'.repeat(64)
  };
  for (const [field, value] of Object.entries(changes)) {
    const stale = decisionFor(request);
    stale.binding[field] = value;
    assert.deepEqual(subject.evaluateExpertUse(request, stale, environment).reasons, ['USER_DECISION_STALE']);
  }
  const allStale = decisionFor(request);
  Object.assign(allStale.binding, changes);
  assert.deepEqual(subject.evaluateExpertUse(request, allStale, environment).reasons, ['USER_DECISION_STALE']);
});

test('runtime and profile gates emit each exact reason and combine without priority short-circuit', () => {
  const request = fixedRequest();
  const decision = decisionFor(request);
  const runtimeCases = [
    [(e) => { e.runtime = null; }, ['RUNTIME_MISSING']],
    [(e) => { e.runtime.state = 'pending'; }, ['RUNTIME_NOT_CONFIRMED']],
    [(e) => { e.runtime.evidence = null; }, ['RUNTIME_NOT_CONFIRMED']],
    [(e) => { e.runtime.revision += 1; }, ['RUNTIME_STALE']],
    [(e) => { e.runtime.host = 'other'; }, ['HOST_MISMATCH']]
  ];
  for (const [mutate, expected] of runtimeCases) {
    const environment = environmentFor(request); mutate(environment);
    assert.deepEqual(subject.evaluateExpertUse(request, decision, environment).reasons, expected);
  }

  const profileCases = [
    [(e) => { e.profile = null; }, ['PROFILE_MISSING']],
    [(e) => { e.profile.state = 'revoked'; }, ['PROFILE_NOT_CONFIRMED']],
    [(e) => { e.profile.evidence = null; }, ['PROFILE_NOT_CONFIRMED']],
    [(e) => { e.profile.id = 'UX-OTHER'; }, ['PROFILE_MISMATCH']],
    [(e) => { e.profile.revision += 1; }, ['PROFILE_STALE']],
    [(e) => { e.profile.host = 'other'; }, ['PROFILE_HOST_MISMATCH']],
    [(e) => { e.profile.provider = 'other'; }, ['PROFILE_MODEL_MISMATCH']],
    [(e) => { e.profile.model = 'other'; }, ['PROFILE_MODEL_MISMATCH']]
  ];
  for (const [mutate, expected] of profileCases) {
    const environment = environmentFor(request); mutate(environment);
    assert.deepEqual(subject.evaluateExpertUse(request, decision, environment).reasons, expected);
  }

  const combined = environmentFor(request);
  combined.runtime = { revision: 9, state: 'revoked', host: 'other', evidence: null };
  combined.profile = {
    ...combined.profile, id: 'UX-OTHER', revision: 9, state: 'pending', host: 'other',
    provider: 'other', model: 'other', evidence: null
  };
  assert.deepEqual(subject.evaluateExpertUse(request, decision, combined).reasons, [
    'HOST_MISMATCH', 'PROFILE_HOST_MISMATCH', 'PROFILE_MISMATCH', 'PROFILE_MODEL_MISMATCH',
    'PROFILE_NOT_CONFIRMED', 'PROFILE_STALE', 'RUNTIME_NOT_CONFIRMED', 'RUNTIME_STALE'
  ]);
});

test('model, fixed/requested capabilities, independence, execution binding and attempt gates are exact', () => {
  const request = fixedRequest();
  const decision = decisionFor(request);
  for (const mutate of [
    (e) => { e.modelAvailability.availability = 'unknown'; },
    (e) => { e.modelAvailability.availability = 'unsupported'; },
    (e) => { e.modelAvailability.verification = 'not_run'; },
    (e) => { e.modelAvailability.verification = 'failed'; },
    (e) => { e.modelAvailability.evidence = null; }
  ]) {
    const environment = environmentFor(request); mutate(environment);
    assert.deepEqual(subject.evaluateExpertUse(request, decision, environment).reasons, ['MODEL_UNVERIFIED']);
  }

  for (const name of ['expert.dispatch', 'expert.observe', 'expert.modules', 'expert.independent', 'ux.review']) {
    const environment = environmentFor(request);
    environment.capabilities = environment.capabilities.filter((capability) => capability.name !== name);
    assert.deepEqual(subject.evaluateExpertUse(request, decision, environment).reasons, [
      `CAPABILITY_UNVERIFIED:${name}`
    ]);
  }

  const extra = environmentFor(request);
  extra.capabilities.push(verifiedCapability('irrelevant.extra'));
  assert.deepEqual(subject.evaluateExpertUse(request, decision, extra).reasons, []);

  for (const mutate of [
    (e) => { e.independence.prepared = false; },
    (e) => { e.independence.evidence = null; }
  ]) {
    const environment = environmentFor(request); mutate(environment);
    assert.deepEqual(subject.evaluateExpertUse(request, decision, environment).reasons, ['INDEPENDENCE_UNPREPARED']);
  }

  for (const state of ['in_flight', 'consumed']) {
    const environment = environmentFor(request); environment.execution.state = state;
    assert.deepEqual(subject.evaluateExpertUse(request, decision, environment).reasons, ['ATTEMPT_UNAVAILABLE']);
  }
  for (const [field, value] of Object.entries({
    requestId: 'REQ-X', requestRevision: 3, taskId: 'TASK-X', attemptId: 'ATTEMPT-X', requestDigest: 'e'.repeat(64)
  })) {
    const environment = environmentFor(request); environment.execution.binding[field] = value;
    assert.deepEqual(subject.evaluateExpertUse(request, decision, environment).reasons, ['EXECUTION_SCOPE_MISMATCH']);
  }
});

test('module-plan reasons are exactly prefixed and the fully composed evaluation reasons are sorted and deduplicated', () => {
  const request = fixedRequest();
  request.source.reconciled = false;
  request.scope.complete = false;
  request.modules.entries = [];
  request.modules.contentBudgetUtf16 = 1;
  const decision = decisionFor(request);
  decision.source = { origin: 'other', kind: 'summary', reference: 'Synthetic.', reconciled: false };
  decision.binding.requestDigest = 'f'.repeat(64);
  decision.executionAllowed = false;
  decision.evidence = null;
  decision.revoked = true;
  decision.model.model = 'other';
  const environment = environmentFor(request);
  environment.need = 'unknown';
  environment.scopeVerified = false;
  environment.conflict = 'unknown';
  environment.runtime = null;
  environment.profile = null;
  environment.modelAvailability.evidence = null;
  environment.capabilities = [];
  environment.independence = { prepared: false, evidence: null };
  environment.execution = { binding: { ...bindingFor(request), taskId: 'TASK-X' }, state: 'consumed' };
  environment.catalog = { revision: 7, entries: [] };

  const result = subject.evaluateExpertUse(request, decision, environment);
  const expectedModule = subject.assessExpertModules(request, environment.catalog);
  assert.deepEqual(result.modulePlan, expectedModule);
  const expected = [
    'ATTEMPT_UNAVAILABLE',
    'CAPABILITY_UNVERIFIED:expert.dispatch',
    'CAPABILITY_UNVERIFIED:expert.independent',
    'CAPABILITY_UNVERIFIED:expert.modules',
    'CAPABILITY_UNVERIFIED:expert.observe',
    'CAPABILITY_UNVERIFIED:ux.review',
    'CONFLICT_UNRESOLVED',
    'EXECUTION_NOT_AUTHORIZED',
    'EXECUTION_SCOPE_MISMATCH',
    'INDEPENDENCE_UNPREPARED',
    'MODEL_UNVERIFIED',
    ...expectedModule.reasons.map((reason) => `MODULE_PLAN:${reason}`),
    'NEED_UNCONFIRMED',
    'PROFILE_MISSING',
    'REQUEST_SOURCE_UNRECONCILED',
    'RUNTIME_MISSING',
    'SCOPE_INCOMPLETE',
    'SCOPE_UNVERIFIED',
    'USER_DECISION_REVOKED',
    'USER_DECISION_STALE',
    'USER_EVIDENCE_MISSING',
    'USER_MODEL_MISMATCH',
    'USER_SOURCE_UNVERIFIED'
  ].sort();
  assert.deepEqual(result.reasons, [...new Set(expected)]);
  assert.equal(result.status, 'not_eligible');
  assert.deepEqual(result.effects, []);
  assert.equal(result.hostActionExecuted, false);
  assert.equal(result.productAccepted, false);
});

test('null decisions never choose a default and declaration outputs never claim effects, loading, dispatch or acceptance', () => {
  const request = fixedRequest();
  request.model = { provider: 'custom-provider', model: 'custom-model' };
  const environment = environmentFor(request);
  const result = subject.evaluateExpertUse(request, null, environment);
  assert.deepEqual(result.reasons, ['USER_DECISION_MISSING']);
  assert.deepEqual(result.effects, []);
  assert.equal(result.hostActionExecuted, false);
  assert.equal(result.productAccepted, false);
  assert.equal(result.modulePlan.contentLoaded, false);
  assert.deepEqual(result.modulePlan.effects, []);
  assert.equal(result.modulePlan.hostActionExecuted, false);
  assert.equal(result.modulePlan.productAccepted, false);
});

function ownData(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
  return target;
}

function targetAt(root, path) {
  return path.reduce((value, key) => value[key], root);
}

function prototypeDescriptors(prototype) {
  return Reflect.ownKeys(prototype).map((key) => [key, Object.getOwnPropertyDescriptor(prototype, key)]);
}

function assertOwnDataRejected(label, target, key, payload, operation) {
  const prototype = Object.getPrototypeOf(target);
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  const keys = Reflect.ownKeys(target);
  invalid(operation, label);
  assert.deepEqual(Reflect.ownKeys(target), keys, `${label}: own keys changed`);
  assert.deepEqual(Object.getOwnPropertyDescriptor(target, key), descriptor, `${label}: descriptor changed`);
  assert.equal(Object.getOwnPropertyDescriptor(target, key).value, payload, `${label}: payload changed`);
  assert.equal(Object.getPrototypeOf(target), prototype, `${label}: input prototype changed`);
}

function closedSchemaFixtures(key, payloads) {
  const fixtures = [];
  let payloadIndex = 0;
  const nextPayload = () => payloads[(payloadIndex += 1) % payloads.length];

  const requestOperations = [
    ['validateExpertRequest', (request) => subject.validateExpertRequest(request)],
    ['expertRequestDigest', (request) => subject.expertRequestDigest(request)],
    ['assessExpertModules', (request) => subject.assessExpertModules(request, catalogFor())],
    ['evaluateExpertUse', (request) => subject.evaluateExpertUse(request, decisionFor(), environmentFor())]
  ];
  for (const [name, call] of requestOperations) {
    const request = fixedRequest();
    const payload = nextPayload();
    fixtures.push({
      label: `request root via ${name}`,
      target: ownData(request, key, payload), key, payload,
      operation: () => call(request)
    });
  }

  for (const path of [
    ['source'], ['model'], ['scope'], ['runtimeRef'], ['modules'], ['modules', 'entries', 0],
    ['budget'], ['independence']
  ]) {
    const request = fixedRequest();
    const target = targetAt(request, path);
    const payload = nextPayload();
    ownData(target, key, payload);
    fixtures.push({
      label: `request.${path.join('.')}`,
      target, key, payload,
      operation: () => subject.validateExpertRequest(request)
    });
  }

  for (const path of [[], ['entries', 0]]) {
    const request = fixedRequest();
    const catalog = catalogFor(request);
    const target = targetAt(catalog, path);
    const payload = nextPayload();
    ownData(target, key, payload);
    fixtures.push({
      label: `catalog${path.length ? `.${path.join('.')}` : ' root'}`,
      target, key, payload,
      operation: () => subject.assessExpertModules(request, catalog)
    });
  }

  for (const path of [[], ['binding'], ['model'], ['source']]) {
    const request = fixedRequest();
    const decision = decisionFor(request);
    const target = targetAt(decision, path);
    const payload = nextPayload();
    ownData(target, key, payload);
    fixtures.push({
      label: `decision${path.length ? `.${path.join('.')}` : ' root'}`,
      target, key, payload,
      operation: () => subject.evaluateExpertUse(request, decision, environmentFor(request))
    });
  }

  for (const path of [
    [], ['runtime'], ['profile'], ['modelAvailability'], ['capabilities', 0], ['independence'],
    ['execution'], ['execution', 'binding'], ['catalog'], ['catalog', 'entries', 0]
  ]) {
    const request = fixedRequest();
    const environment = environmentFor(request);
    const target = targetAt(environment, path);
    const payload = nextPayload();
    ownData(target, key, payload);
    fixtures.push({
      label: `environment${path.length ? `.${path.join('.')}` : ' root'}`,
      target, key, payload,
      operation: () => subject.evaluateExpertUse(request, decisionFor(request), environment)
    });
  }
  return fixtures;
}

function collectObjects(value, result = new Set()) {
  if (value === null || typeof value !== 'object' || result.has(value)) return result;
  result.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value')) collectObjects(descriptor.value, result);
  }
  return result;
}

function assertOrdinaryDetachedGraph(value, inputObjects) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(inputObjects.has(value), false);
  assert.equal(Object.getPrototypeOf(value), Array.isArray(value) ? Array.prototype : Object.prototype);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value')) {
      assertOrdinaryDetachedGraph(descriptor.value, inputObjects);
    }
  }
}

test('UXP-001 rejects own enumerable __proto__ data at every closed-schema object without mutation', () => {
  const objectPrototypeBefore = prototypeDescriptors(Object.prototype);
  const arrayPrototypeBefore = prototypeDescriptors(Array.prototype);
  const payloads = [null, 'Synthetic scalar payload.', 17, { inert: 'Synthetic object payload.' }];
  for (const fixture of closedSchemaFixtures('__proto__', payloads)) {
    assertOwnDataRejected(fixture.label, fixture.target, fixture.key, fixture.payload, fixture.operation);
  }
  assert.deepEqual(prototypeDescriptors(Object.prototype), objectPrototypeBefore);
  assert.deepEqual(prototypeDescriptors(Array.prototype), arrayPrototypeBefore);
});

test('UXP-001 keeps constructor/prototype closed and preserves descriptor-safe legacy rejection', () => {
  const objectPrototypeBefore = prototypeDescriptors(Object.prototype);
  for (const key of ['constructor', 'prototype']) {
    const payloads = [null, 'Synthetic scalar payload.', 29, { inert: `Synthetic ${key} payload.` }];
    for (const fixture of closedSchemaFixtures(key, payloads)) {
      assertOwnDataRejected(fixture.label, fixture.target, fixture.key, fixture.payload, fixture.operation);
    }
  }

  for (const [label, makeTarget, operation] of [
    ['request __proto__ accessor', () => fixedRequest().source, (root) => subject.validateExpertRequest(root)],
    ['catalog constructor accessor', () => catalogFor().entries[0], (root) => subject.assessExpertModules(fixedRequest(), root)],
    ['decision prototype accessor', () => decisionFor().binding, (root) => subject.evaluateExpertUse(fixedRequest(), root, environmentFor())],
    ['environment __proto__ accessor', () => environmentFor().capabilities[0], (root) => subject.evaluateExpertUse(fixedRequest(), decisionFor(), root)]
  ]) {
    let getterCalls = 0;
    let root;
    let target;
    if (label.startsWith('request')) {
      root = fixedRequest(); target = root.source;
    } else if (label.startsWith('catalog')) {
      root = catalogFor(); target = root.entries[0];
    } else if (label.startsWith('decision')) {
      root = decisionFor(); target = root.binding;
    } else {
      root = environmentFor(); target = root.capabilities[0];
    }
    const key = label.split(' ')[1];
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get() { getterCalls += 1; return 'must not run'; }
    });
    invalid(() => operation(root), label);
    assert.equal(getterCalls, 0, label);
  }

  const symbolRequest = fixedRequest();
  symbolRequest.scope[Symbol('synthetic')] = true;
  invalid(() => subject.validateExpertRequest(symbolRequest), 'symbol retained');
  const hiddenEnvironment = environmentFor();
  Object.defineProperty(hiddenEnvironment.profile, 'hidden', { value: true, enumerable: false });
  invalid(() => subject.evaluateExpertUse(fixedRequest(), decisionFor(), hiddenEnvironment), 'nonenumerable retained');
  const sparseCatalog = catalogFor();
  sparseCatalog.entries = new Array(1);
  invalid(() => subject.assessExpertModules(fixedRequest(), sparseCatalog), 'sparse retained');
  const cyclicDecision = decisionFor();
  cyclicDecision.binding.loop = cyclicDecision.binding;
  invalid(() => subject.evaluateExpertUse(fixedRequest(), cyclicDecision, environmentFor()), 'cycle retained');
  const deepEnvironment = environmentFor();
  deepEnvironment.extra = nested(12000);
  invalid(() => subject.evaluateExpertUse(fixedRequest(), decisionFor(), deepEnvironment), 'deep retained');
  assert.deepEqual(prototypeDescriptors(Object.prototype), objectPrototypeBefore);
});

test('UXP-001 valid ordinary, null-prototype and frozen inputs still yield exact detached ordinary data', () => {
  const request = deepFreeze(nullObjects(fixedRequest()));
  const requestBefore = canonical(request);
  const requestObjects = collectObjects(request);
  const validated = subject.validateExpertRequest(request);
  assert.deepEqual(validated, fixedRequest());
  assertOrdinaryDetachedGraph(validated, requestObjects);
  assert.equal(canonical(request), requestBefore);
  validated.source.reference = 'Detached output mutation.';
  assert.equal(request.source.reference, 'User approved the bounded synthetic UX review.');

  const moduleRequest = deepFreeze(fixedRequest());
  const catalog = deepFreeze(nullObjects(catalogFor(moduleRequest)));
  const moduleBefore = canonical({ moduleRequest, catalog });
  const moduleInputs = collectObjects(moduleRequest, collectObjects(catalog));
  const moduleResult = subject.assessExpertModules(moduleRequest, catalog);
  assert.deepEqual(moduleResult, exactBaseModuleResult());
  assertOrdinaryDetachedGraph(moduleResult, moduleInputs);
  assert.equal(canonical({ moduleRequest, catalog }), moduleBefore);

  const useRequest = deepFreeze(nullObjects(fixedRequest()));
  const decision = deepFreeze(nullObjects(decisionFor(useRequest)));
  const environment = deepFreeze(nullObjects(environmentFor(useRequest)));
  const useBefore = canonical({ useRequest, decision, environment });
  const useInputs = collectObjects(useRequest, collectObjects(decision, collectObjects(environment)));
  const result = subject.evaluateExpertUse(useRequest, decision, environment);
  assert.deepEqual(result, {
    status: 'eligible_by_declaration',
    requestDigest: oracleDigest(useRequest),
    reasons: [],
    modulePlan: exactBaseModuleResult(),
    effects: [],
    hostActionExecuted: false,
    productAccepted: false
  });
  assertOrdinaryDetachedGraph(result, useInputs);
  assert.equal(canonical({ useRequest, decision, environment }), useBefore);
  result.modulePlan.selectedIds.push('UX-TEMPLATES');
  assert.equal(environment.catalog.entries.length, 4);
});

const ALL_MODULE_IDS = [
  'UX-CORE',
  'UX-EVIDENCE',
  'UX-RESEARCH',
  'UX-INTERACTION',
  'UX-SYSTEM',
  'UX-DESKTOP',
  'UX-WEB',
  'UX-MOBILE',
  'UX-HMI',
  'UX-ACCESSIBILITY',
  'UX-TEMPLATES',
  'UX-AUTOMATION'
];

function numbered(prefix, count) {
  return Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
}

function assertClosedObjects(label, factory, rootKey, paths, invoke) {
  for (const path of paths) {
    const template = factory();
    const keys = Object.keys(targetAt(template[rootKey], path));
    for (const key of keys) {
      const missing = factory();
      delete targetAt(missing[rootKey], path)[key];
      invalid(() => invoke(missing), `${label}.${path.join('.') || '<root>'} missing ${key}`);

      const undefinedValue = factory();
      targetAt(undefinedValue[rootKey], path)[key] = undefined;
      invalid(() => invoke(undefinedValue), `${label}.${path.join('.') || '<root>'} undefined ${key}`);
    }

    const extra = factory();
    targetAt(extra[rootKey], path).extra = true;
    invalid(() => invoke(extra), `${label}.${path.join('.') || '<root>'} extra key`);

    const replaced = factory();
    const replacedTarget = targetAt(replaced[rootKey], path);
    delete replacedTarget[keys[0]];
    replacedTarget.extra = true;
    invalid(() => invoke(replaced), `${label}.${path.join('.') || '<root>'} same-count wrong key`);
  }
}

test('every mutable request field and every request array order participates in the independent digest', () => {
  const base = fixedRequest();
  const baseDigest = oracleDigest(base);
  const mutations = [
    ['requestId', (r) => { r.requestId = 'REQ-2'; }],
    ['requestRevision', (r) => { r.requestRevision = 3; }],
    ['taskId', (r) => { r.taskId = 'TASK-2'; }],
    ['attemptId', (r) => { r.attemptId = 'ATTEMPT-2'; }],
    ['source.kind', (r) => { r.source.kind = 'summary'; }],
    ['source.reference', (r) => { r.source.reference = 'Different synthetic source.'; }],
    ['source.reconciled', (r) => { r.source.reconciled = false; }],
    ['requirementIds', (r) => { r.requirementIds.push('R-032'); }],
    ['goal', (r) => { r.goal = 'Review a different synthetic web flow.'; }],
    ['nonGoals', (r) => { r.nonGoals.push('No scoring.'); }],
    ['acceptance', (r) => { r.acceptance = 'Return a different declaration-only result.'; }],
    ['reason', (r) => { r.reason = 'Exercise every digest-bound field.'; }],
    ['evidenceLimits', (r) => { r.evidenceLimits.push('No authentication.'); }],
    ['mode', (r) => { r.mode = 'prototype'; }],
    ['depth', (r) => { r.depth = 'deep'; }],
    ['platforms', (r) => { r.platforms = ['Desktop']; }],
    ['model.provider', (r) => { r.model.provider = 'other-provider'; }],
    ['model.model', (r) => { r.model.model = 'other-model'; }],
    ['scope.revision', (r) => { r.scope.revision = 4; }],
    ['scope.complete', (r) => { r.scope.complete = false; }],
    ['scope.readResources', (r) => { r.scope.readResources.push('synthetic:more'); }],
    ['scope.writeResources', (r) => { r.scope.writeResources.push('synthetic:more'); }],
    ['scope.externalActions', (r) => { r.scope.externalActions.push('ux.automation'); }],
    ['scope.outputResource', (r) => { r.scope.outputResource = null; }],
    ['scope.dataClass', (r) => { r.scope.dataClass = 'approved_project_data'; }],
    ['scope.prohibitions', (r) => { r.scope.prohibitions.push('No subprocess.'); }],
    ['runtimeRef.baseRevision', (r) => { r.runtimeRef.baseRevision = 5; }],
    ['runtimeRef.host', (r) => { r.runtimeRef.host = 'other-host'; }],
    ['runtimeRef.expertProfileId', (r) => { r.runtimeRef.expertProfileId = 'UX-PROFILE-2'; }],
    ['runtimeRef.expertProfileRevision', (r) => { r.runtimeRef.expertProfileRevision = 6; }],
    ['modules.catalogRevision', (r) => { r.modules.catalogRevision = 7; }],
    ['modules.contentBudgetUtf16', (r) => { r.modules.contentBudgetUtf16 = 301; }],
    ['modules.entries.id', (r) => { r.modules.entries[3].id = 'UX-TEMPLATES'; }],
    ['modules.entries.version', (r) => { r.modules.entries[0].version = '2'; }],
    ['modules.entries.sha256', (r) => { r.modules.entries[0].sha256 = 'f'.repeat(64); }],
    ['modules.entries.utf16Units', (r) => { r.modules.entries[0].utf16Units = 101; }],
    ['modules.entries.reason', (r) => { r.modules.entries[0].reason = 'Different synthetic reason.'; }],
    ['budget.toolTimeoutSeconds', (r) => { r.budget.toolTimeoutSeconds = 21; }],
    ['budget.taskTimeoutSeconds', (r) => { r.budget.taskTimeoutSeconds = 101; }],
    ['budget.cleanupSeconds', (r) => { r.budget.cleanupSeconds = 6; }],
    ['independence.required/from', (r) => { r.independence = { required: false, from: [] }; }],
    ['independence.from', (r) => { r.independence.from.push('implementer-2'); }],
    ['requiredCapabilities', (r) => { r.requiredCapabilities.push('ux.extra'); }]
  ];

  for (const [label, mutate] of mutations) {
    const request = clone(base);
    mutate(request);
    const actual = subject.expertRequestDigest(request);
    assert.equal(actual, oracleDigest(request), label);
    assert.notEqual(actual, baseDigest, label);
  }

  const orderedArrays = [
    [['requirementIds'], (r) => { r.requirementIds.push('R-032'); }],
    [['nonGoals'], (r) => { r.nonGoals.push('No scoring.'); }],
    [['evidenceLimits'], (r) => { r.evidenceLimits.push('No authentication.'); }],
    [['platforms'], (r) => { r.platforms.push('Desktop'); }],
    [['scope', 'readResources'], (r) => { r.scope.readResources.push('synthetic:more'); }],
    [['scope', 'writeResources'], (r) => { r.scope.writeResources.push('synthetic:more'); }],
    [['scope', 'externalActions'], (r) => { r.scope.externalActions.push('ux.automation', 'ux.observe'); }],
    [['scope', 'prohibitions'], (r) => { r.scope.prohibitions.push('No subprocess.'); }],
    [['modules', 'entries'], () => {}],
    [['independence', 'from'], (r) => { r.independence.from.push('implementer-2'); }],
    [['requiredCapabilities'], (r) => { r.requiredCapabilities.push('ux.extra'); }]
  ];
  for (const [path, prepare] of orderedArrays) {
    const forward = clone(base);
    prepare(forward);
    const reversed = clone(forward);
    targetAt(reversed, path).reverse();
    assert.notEqual(subject.expertRequestDigest(forward), subject.expertRequestDigest(reversed), path.join('.'));
  }
});

test('all request and catalog list cardinalities, uniqueness rules, empty lists and overlap semantics are enforced', () => {
  const maximal = fixedRequest();
  maximal.requirementIds = numbered('R-', 32);
  maximal.nonGoals = numbered('Non-goal ', 20);
  maximal.evidenceLimits = numbered('Evidence limit ', 20);
  maximal.platforms = ['Desktop', 'Web', 'Mobile', 'Industrial/HMI'];
  maximal.scope.readResources = numbered('read:', 100);
  maximal.scope.writeResources = numbered('write:', 100);
  maximal.scope.outputResource = maximal.scope.writeResources[0];
  maximal.scope.externalActions = ['ux.automation', ...numbered('action.', 15)];
  maximal.scope.prohibitions = numbered('Prohibition ', 20);
  maximal.modules.entries = ALL_MODULE_IDS.map((id) => entry(id, 1, `Reason for ${id}.`));
  maximal.modules.contentBudgetUtf16 = 12;
  maximal.independence.from = numbered('implementer-', 32);
  maximal.requiredCapabilities = numbered('capability.', 16);
  assert.doesNotThrow(() => subject.validateExpertRequest(maximal));
  assert.deepEqual(subject.assessExpertModules(maximal, catalogFor(maximal)).reasons, []);

  const overflowCases = [
    ['requirementIds empty', (r) => { r.requirementIds = []; }],
    ['requirementIds', (r) => { r.requirementIds = numbered('R-', 33); }],
    ['nonGoals', (r) => { r.nonGoals = numbered('Non-goal ', 21); }],
    ['evidenceLimits', (r) => { r.evidenceLimits = numbered('Evidence limit ', 21); }],
    ['platforms empty', (r) => { r.platforms = []; }],
    ['platforms', (r) => { r.platforms = ['Desktop', 'Web', 'Mobile', 'Industrial/HMI', 'Web']; }],
    ['readResources', (r) => { r.scope.readResources = numbered('read:', 101); }],
    ['writeResources', (r) => { r.scope.writeResources = numbered('write:', 101); r.scope.outputResource = null; }],
    ['externalActions', (r) => { r.scope.externalActions = numbered('action.', 17); }],
    ['prohibitions', (r) => { r.scope.prohibitions = numbered('Prohibition ', 21); }],
    ['module entries', (r) => {
      r.modules.entries = [...ALL_MODULE_IDS.map((id) => entry(id, 1)), entry('UX-CORE', 1)];
    }],
    ['independence.from', (r) => { r.independence.from = numbered('implementer-', 33); }],
    ['requiredCapabilities', (r) => { r.requiredCapabilities = numbered('capability.', 17); }]
  ];
  for (const [label, mutate] of overflowCases) {
    const request = fixedRequest();
    mutate(request);
    invalid(() => subject.validateExpertRequest(request), label);
  }

  const duplicateCases = [
    ['requirementIds', (r) => { r.requirementIds.push(r.requirementIds[0]); }],
    ['nonGoals', (r) => { r.nonGoals.push(r.nonGoals[0]); }],
    ['evidenceLimits', (r) => { r.evidenceLimits.push(r.evidenceLimits[0]); }],
    ['platforms', (r) => { r.platforms.push(r.platforms[0]); }],
    ['readResources', (r) => { r.scope.readResources.push(r.scope.readResources[0]); }],
    ['writeResources', (r) => { r.scope.writeResources.push(r.scope.writeResources[0]); }],
    ['externalActions', (r) => { r.scope.externalActions = ['ux.observe', 'ux.observe']; }],
    ['prohibitions', (r) => { r.scope.prohibitions.push(r.scope.prohibitions[0]); }],
    ['module entries', (r) => { r.modules.entries.push(clone(r.modules.entries[0])); }],
    ['independence.from', (r) => { r.independence.from.push(r.independence.from[0]); }],
    ['requiredCapabilities', (r) => { r.requiredCapabilities.push(r.requiredCapabilities[0]); }]
  ];
  for (const [label, mutate] of duplicateCases) {
    const request = fixedRequest();
    mutate(request);
    invalid(() => subject.validateExpertRequest(request), label);
  }

  const catalog = catalogFor(maximal);
  assert.equal(catalog.entries.length, 12);
  assert.doesNotThrow(() => subject.assessExpertModules(maximal, catalog));
  catalog.entries.push(clone(catalog.entries[0]));
  invalid(() => subject.assessExpertModules(maximal, catalog), 'catalog entries > 12 and duplicate');

  const capabilityRequest = fixedRequest();
  const capabilityEnvironment = environmentFor(capabilityRequest);
  capabilityEnvironment.capabilities.push(...numbered('irrelevant.', 11).map(verifiedCapability));
  assert.equal(capabilityEnvironment.capabilities.length, 16);
  assert.doesNotThrow(() => subject.evaluateExpertUse(
    capabilityRequest,
    decisionFor(capabilityRequest),
    capabilityEnvironment
  ));
  capabilityEnvironment.capabilities.push(verifiedCapability('irrelevant.12'));
  invalid(() => subject.evaluateExpertUse(
    capabilityRequest,
    decisionFor(capabilityRequest),
    capabilityEnvironment
  ), 'capabilities > 16');

  const flexible = fixedRequest();
  flexible.nonGoals = [];
  flexible.evidenceLimits = [];
  flexible.scope.readResources = ['synthetic:shared'];
  flexible.scope.writeResources = ['synthetic:shared'];
  flexible.scope.externalActions = [];
  flexible.scope.outputResource = 'synthetic:shared';
  flexible.scope.prohibitions = [];
  flexible.modules.entries = [];
  flexible.modules.contentBudgetUtf16 = 1;
  flexible.independence = { required: false, from: [] };
  flexible.requiredCapabilities = [];
  assert.doesNotThrow(() => subject.validateExpertRequest(flexible));
  assert.deepEqual(subject.assessExpertModules(flexible, { revision: 6, entries: [] }), {
    status: 'blocked',
    selectedIds: [],
    declaredUtf16Units: 0,
    reasons: [
      'CORE_MODULE_REQUIRED:UX-CORE',
      'CORE_MODULE_REQUIRED:UX-EVIDENCE',
      'MODE_MODULE_REQUIRED:UX-INTERACTION',
      'PLATFORM_MODULE_REQUIRED:UX-WEB'
    ],
    contentLoaded: false,
    effects: [],
    hostActionExecuted: false,
    productAccepted: false
  });
});

test('catalog, decision and environment closed schemas reject every missing, undefined, extra and replaced key', () => {
  assertClosedObjects(
    'catalog',
    () => {
      const request = fixedRequest();
      return { request, catalog: catalogFor(request) };
    },
    'catalog',
    [[], ['entries', 0]],
    ({ request, catalog }) => subject.assessExpertModules(request, catalog)
  );

  assertClosedObjects(
    'decision',
    () => {
      const request = fixedRequest();
      return { request, decision: decisionFor(request), environment: environmentFor(request) };
    },
    'decision',
    [[], ['binding'], ['model'], ['source']],
    ({ request, decision, environment }) => subject.evaluateExpertUse(request, decision, environment)
  );

  assertClosedObjects(
    'environment',
    () => {
      const request = fixedRequest();
      return { request, decision: decisionFor(request), environment: environmentFor(request) };
    },
    'environment',
    [
      [], ['runtime'], ['profile'], ['modelAvailability'], ['capabilities', 0], ['independence'],
      ['execution'], ['execution', 'binding'], ['catalog'], ['catalog', 'entries', 0]
    ],
    ({ request, decision, environment }) => subject.evaluateExpertUse(request, decision, environment)
  );

  for (const path of [
    [], ['source'], ['model'], ['scope'], ['runtimeRef'], ['modules'], ['modules', 'entries', 0],
    ['budget'], ['independence']
  ]) {
    const request = fixedRequest();
    const target = targetAt(request, path);
    const first = Object.keys(target)[0];
    delete target[first];
    target.extra = true;
    invalid(() => subject.validateExpertRequest(request), `request.${path.join('.') || '<root>'} same-count wrong key`);
  }
});

test('catalog, decision and environment wire every scalar family to the frozen validators', () => {
  const catalogMutations = [
    (catalog) => { catalog.revision = -0; },
    (catalog) => { catalog.entries[0].id = 'UX-UNKNOWN'; },
    (catalog) => { catalog.entries[0].version = ''; },
    (catalog) => { catalog.entries[0].sha256 = 'A'.repeat(64); },
    (catalog) => { catalog.entries[0].utf16Units = 0; }
  ];
  for (const mutate of catalogMutations) {
    const request = fixedRequest();
    const catalog = catalogFor(request);
    mutate(catalog);
    invalid(() => subject.assessExpertModules(request, catalog));
  }

  const decisionMutations = [
    (decision) => { decision.decisionId = '1bad'; },
    (decision) => { decision.choice = 'approved'; },
    (decision) => { decision.binding.requestId = '1bad'; },
    (decision) => { decision.binding.requestRevision = -0; },
    (decision) => { decision.binding.taskId = '1bad'; },
    (decision) => { decision.binding.attemptId = '1bad'; },
    (decision) => { decision.binding.requestDigest = 'A'.repeat(64); },
    (decision) => { decision.model.provider = ''; },
    (decision) => { decision.model.model = ' padded '; },
    (decision) => { decision.source.origin = 'agent'; },
    (decision) => { decision.source.kind = 'quote'; },
    (decision) => { decision.source.reference = 'bad\0reference'; },
    (decision) => { decision.source.reconciled = 'yes'; },
    (decision) => { decision.executionAllowed = 1; },
    (decision) => { decision.evidence = ''; },
    (decision) => { decision.revoked = 0; }
  ];
  for (const mutate of decisionMutations) {
    const request = fixedRequest();
    const decision = decisionFor(request);
    mutate(decision);
    invalid(() => subject.evaluateExpertUse(request, decision, environmentFor(request)));
  }

  const environmentMutations = [
    (environment) => { environment.need = 'maybe'; },
    (environment) => { environment.scopeVerified = 1; },
    (environment) => { environment.conflict = 'paused'; },
    (environment) => { environment.runtime.revision = -0; },
    (environment) => { environment.runtime.state = 'active'; },
    (environment) => { environment.runtime.host = ''; },
    (environment) => { environment.runtime.evidence = ''; },
    (environment) => { environment.profile.contract = 'pm.other'; },
    (environment) => { environment.profile.contractVersion = 2; },
    (environment) => { environment.profile.role = 'tester'; },
    (environment) => { environment.profile.id = '1bad'; },
    (environment) => { environment.profile.revision = -0; },
    (environment) => { environment.profile.state = 'active'; },
    (environment) => { environment.profile.host = ''; },
    (environment) => { environment.profile.provider = ''; },
    (environment) => { environment.profile.model = ' padded '; },
    (environment) => { environment.profile.evidence = ''; },
    (environment) => { environment.modelAvailability.availability = 'yes'; },
    (environment) => { environment.modelAvailability.verification = 'green'; },
    (environment) => { environment.modelAvailability.evidence = ''; },
    (environment) => { environment.capabilities[0].name = '1bad'; },
    (environment) => { environment.capabilities[0].availability = 'yes'; },
    (environment) => { environment.capabilities[0].verification = 'green'; },
    (environment) => { environment.capabilities[0].evidence = ''; },
    (environment) => { environment.independence.prepared = 1; },
    (environment) => { environment.independence.evidence = ''; },
    (environment) => { environment.execution.binding.requestDigest = 'A'.repeat(64); },
    (environment) => { environment.execution.state = 'available'; },
    (environment) => { environment.catalog.revision = -0; }
  ];
  for (const mutate of environmentMutations) {
    const request = fixedRequest();
    const environment = environmentFor(request);
    mutate(environment);
    invalid(() => subject.evaluateExpertUse(request, decisionFor(request), environment));
  }
});

test('all integer fields honor their exact inclusive ranges and reject negative zero', () => {
  const maximum = fixedRequest();
  maximum.requestRevision = Number.MAX_SAFE_INTEGER;
  maximum.scope.revision = Number.MAX_SAFE_INTEGER;
  maximum.runtimeRef.baseRevision = Number.MAX_SAFE_INTEGER;
  maximum.runtimeRef.expertProfileRevision = Number.MAX_SAFE_INTEGER;
  maximum.modules.catalogRevision = Number.MAX_SAFE_INTEGER;
  maximum.modules.contentBudgetUtf16 = 1_000_000;
  maximum.modules.entries[0].utf16Units = 1_000_000;
  maximum.budget = {
    toolTimeoutSeconds: 120,
    taskTimeoutSeconds: 1190,
    cleanupSeconds: 10,
    attemptLimit: 1
  };
  assert.doesNotThrow(() => subject.validateExpertRequest(maximum));

  const minimum = fixedRequest();
  minimum.requestRevision = 1;
  minimum.scope.revision = 1;
  minimum.runtimeRef.baseRevision = 1;
  minimum.runtimeRef.expertProfileRevision = 1;
  minimum.modules.catalogRevision = 1;
  minimum.modules.contentBudgetUtf16 = 1;
  minimum.modules.entries[0].utf16Units = 1;
  minimum.budget = {
    toolTimeoutSeconds: 1,
    taskTimeoutSeconds: 1,
    cleanupSeconds: 0,
    attemptLimit: 1
  };
  assert.doesNotThrow(() => subject.validateExpertRequest(minimum));

  const requestMutations = [
    (r) => { r.requestRevision = -0; },
    (r) => { r.scope.revision = 0; },
    (r) => { r.runtimeRef.baseRevision = 0; },
    (r) => { r.runtimeRef.expertProfileRevision = 0; },
    (r) => { r.modules.catalogRevision = 0; },
    (r) => { r.modules.contentBudgetUtf16 = 0; },
    (r) => { r.modules.contentBudgetUtf16 = 1_000_001; },
    (r) => { r.modules.entries[0].utf16Units = 0; },
    (r) => { r.modules.entries[0].utf16Units = 1_000_001; },
    (r) => { r.budget.toolTimeoutSeconds = 0; },
    (r) => { r.budget.toolTimeoutSeconds = 121; },
    (r) => { r.budget.taskTimeoutSeconds = 0; },
    (r) => { r.budget.taskTimeoutSeconds = 1201; },
    (r) => { r.budget.cleanupSeconds = -0; },
    (r) => { r.budget.cleanupSeconds = 11; },
    (r) => { r.budget.attemptLimit = -0; },
    (r) => { r.budget.attemptLimit = 2; }
  ];
  for (const mutate of requestMutations) {
    const request = fixedRequest();
    mutate(request);
    invalid(() => subject.validateExpertRequest(request));
  }

  const request = fixedRequest();
  const catalogMaximum = catalogFor(request);
  catalogMaximum.revision = Number.MAX_SAFE_INTEGER;
  catalogMaximum.entries[0].utf16Units = 1_000_000;
  assert.doesNotThrow(() => subject.assessExpertModules(request, catalogMaximum));

  const decisionMaximum = decisionFor(request);
  decisionMaximum.binding.requestRevision = Number.MAX_SAFE_INTEGER;
  assert.doesNotThrow(() => subject.evaluateExpertUse(request, decisionMaximum, environmentFor(request)));

  const environmentMaximum = environmentFor(request);
  environmentMaximum.runtime.revision = Number.MAX_SAFE_INTEGER;
  environmentMaximum.profile.revision = Number.MAX_SAFE_INTEGER;
  environmentMaximum.execution.binding.requestRevision = Number.MAX_SAFE_INTEGER;
  environmentMaximum.catalog.revision = Number.MAX_SAFE_INTEGER;
  assert.doesNotThrow(() => subject.evaluateExpertUse(request, decisionFor(request), environmentMaximum));
});

test('summary requests, negative-decision evidence and all decision failures follow the exact declaration semantics', () => {
  const summaryRequest = fixedRequest();
  summaryRequest.source = {
    kind: 'summary',
    reference: 'Reconciled synthetic request summary.',
    reconciled: true
  };
  assert.deepEqual(subject.evaluateExpertUse(
    summaryRequest,
    decisionFor(summaryRequest),
    environmentFor(summaryRequest)
  ).reasons, []);

  const request = fixedRequest();
  const environment = environmentFor(request);
  const selectedOnly = decisionFor(request);
  selectedOnly.executionAllowed = false;
  assert.deepEqual(subject.evaluateExpertUse(request, selectedOnly, environment).reasons, [
    'EXECUTION_NOT_AUTHORIZED'
  ]);

  for (const [choice, reason] of [['declined', 'USER_DECLINED'], ['deferred', 'USER_DEFERRED']]) {
    const decision = decisionFor(request);
    decision.choice = choice;
    decision.model = null;
    decision.executionAllowed = false;
    decision.evidence = 'Synthetic refusal evidence is allowed data.';
    assert.deepEqual(subject.evaluateExpertUse(request, decision, environment).reasons, [reason]);
  }

  const combined = decisionFor(request);
  combined.choice = 'declined';
  combined.model = null;
  combined.executionAllowed = false;
  combined.source = { origin: 'other', kind: 'summary', reference: 'Synthetic.', reconciled: false };
  combined.binding.requestDigest = 'f'.repeat(64);
  combined.revoked = true;
  assert.deepEqual(subject.evaluateExpertUse(request, combined, environment).reasons, [
    'USER_DECISION_REVOKED',
    'USER_DECISION_STALE',
    'USER_DECLINED',
    'USER_SOURCE_UNVERIFIED'
  ]);
});

test('capability verification is exact, fixed/requested names deduplicate, and optional independence adds no gate', () => {
  const request = fixedRequest();
  request.requiredCapabilities = ['expert.dispatch', 'ux.review'];
  assert.deepEqual(subject.evaluateExpertUse(
    request,
    decisionFor(request),
    environmentFor(request)
  ).reasons, []);

  for (const mutate of [
    (capability) => { capability.availability = 'unknown'; },
    (capability) => { capability.availability = 'unsupported'; },
    (capability) => { capability.verification = 'not_run'; },
    (capability) => { capability.verification = 'failed'; },
    (capability) => { capability.evidence = null; }
  ]) {
    const environment = environmentFor(request);
    mutate(environment.capabilities.find((capability) => capability.name === 'ux.review'));
    assert.deepEqual(subject.evaluateExpertUse(request, decisionFor(request), environment).reasons, [
      'CAPABILITY_UNVERIFIED:ux.review'
    ]);
  }

  const optional = fixedRequest();
  optional.independence = { required: false, from: [] };
  optional.requiredCapabilities = [];
  const environment = environmentFor(optional);
  environment.capabilities = environment.capabilities.filter((capability) =>
    ['expert.dispatch', 'expert.observe', 'expert.modules'].includes(capability.name));
  environment.capabilities.push({
    name: 'irrelevant.extra',
    availability: 'unsupported',
    verification: 'failed',
    evidence: null
  });
  environment.independence = { prepared: false, evidence: null };
  assert.deepEqual(subject.evaluateExpertUse(optional, decisionFor(optional), environment).reasons, []);
});

test('bounded source review finds no environment, time, randomness, network or dynamic-import hooks', () => {
  const source = readFileSync(new URL('../src/expert-use.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:process|Date|fetch|XMLHttpRequest|WebSocket|setImmediate|queueMicrotask|require)\b/);
  assert.doesNotMatch(source, /\bMath\s*\.\s*random\b/);
  assert.doesNotMatch(source, /\bimport\s*\(/);
});

test('all public arguments reject primitive or malformed roots with controlled errors and successful calls are synchronous', () => {
  const request = fixedRequest();
  const catalog = catalogFor(request);
  const decision = decisionFor(request);
  const environment = environmentFor(request);
  for (const operation of [
    () => subject.validateExpertRequest(1),
    () => subject.expertRequestDigest(Symbol('bad')),
    () => subject.assessExpertModules(request, []),
    () => subject.assessExpertModules([], catalog),
    () => subject.evaluateExpertUse(request, false, environment),
    () => subject.evaluateExpertUse(request, decision, []),
    () => subject.evaluateExpertUse([], decision, environment)
  ]) invalid(operation);

  for (const result of [
    subject.validateExpertRequest(request),
    subject.expertRequestDigest(request),
    subject.assessExpertModules(request, catalog),
    subject.evaluateExpertUse(request, decision, environment)
  ]) {
    assert.equal(result instanceof Promise, false);
  }
});
