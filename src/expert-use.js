import { createHash } from 'node:crypto';

const ID_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const RESOURCE_RE = /^[A-Za-z][A-Za-z0-9_.:/-]{0,199}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

const MODULE_IDS = new Set([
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
]);

const MODES = new Set([
  'research',
  'design',
  'prototype',
  'audit',
  'redesign',
  'design-system',
  'implementation-review',
  'accessibility',
  'acceptance'
]);
const DEPTHS = new Set(['quick', 'standard', 'deep']);
const PLATFORMS = new Set(['Desktop', 'Web', 'Mobile', 'Industrial/HMI']);
const PLATFORM_MODULES = new Map([
  ['Desktop', 'UX-DESKTOP'],
  ['Web', 'UX-WEB'],
  ['Mobile', 'UX-MOBILE'],
  ['Industrial/HMI', 'UX-HMI']
]);
const ALL_PLATFORM_MODULES = new Set(PLATFORM_MODULES.values());

function invalid(message = 'Invalid argument') {
  const error = new Error(message);
  error.code = 'INVALID_ARGUMENT';
  return error;
}

function publicCall(operation) {
  try {
    return operation();
  } catch (error) {
    if (error && error.code === 'INVALID_ARGUMENT') {
      throw error;
    }
    throw invalid();
  }
}

function cloneDataRoot(value) {
  const totals = { nodes: 0, stringUnits: 0 };

  function visit(current, depth, ancestors) {
    totals.nodes += 1;
    if (totals.nodes > 10000 || depth > 16) {
      throw invalid();
    }

    if (current === null) {
      return null;
    }

    const type = typeof current;
    if (type === 'string') {
      totals.stringUnits += current.length;
      if (totals.stringUnits > 200000) {
        throw invalid();
      }
      return current;
    }
    if (type === 'boolean' || type === 'number') {
      return current;
    }
    if (type !== 'object') {
      throw invalid();
    }
    if (ancestors.has(current)) {
      throw invalid();
    }

    const nextAncestors = new Set(ancestors);
    nextAncestors.add(current);

    if (Array.isArray(current)) {
      const lengthDescriptor = Object.getOwnPropertyDescriptor(current, 'length');
      if (!lengthDescriptor || !Object.hasOwn(lengthDescriptor, 'value')) {
        throw invalid();
      }
      const length = lengthDescriptor.value;
      if (!Number.isSafeInteger(length) || length < 0 || length > 200) {
        throw invalid();
      }
      const keys = Reflect.ownKeys(current);
      if (keys.some((key) => typeof key === 'symbol')) {
        throw invalid();
      }
      if (keys.length !== length + 1 || !keys.includes('length')) {
        throw invalid();
      }
      const result = new Array(length);
      for (let index = 0; index < length; index += 1) {
        const key = String(index);
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (
          !descriptor ||
          !Object.hasOwn(descriptor, 'value') ||
          descriptor.enumerable !== true
        ) {
          throw invalid();
        }
        result[index] = visit(descriptor.value, depth + 1, nextAncestors);
      }
      return result;
    }

    const prototype = Object.getPrototypeOf(current);
    if (prototype !== Object.prototype && prototype !== null) {
      throw invalid();
    }
    const keys = Reflect.ownKeys(current);
    if (keys.length > 100 || keys.some((key) => typeof key === 'symbol')) {
      throw invalid();
    }
    const result = {};
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (
        !descriptor ||
        !Object.hasOwn(descriptor, 'value') ||
        descriptor.enumerable !== true
      ) {
        throw invalid();
      }
      Object.defineProperty(result, key, {
        value: visit(descriptor.value, depth + 1, nextAncestors),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return result;
  }

  return visit(value, 0, new Set());
}

function exactObject(value, keys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid();
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length) {
    throw invalid();
  }
  for (let index = 0; index < actual.length; index += 1) {
    if (actual[index] !== expected[index]) {
      throw invalid();
    }
  }
  return value;
}

function arrayOf(value, minimum, maximum, itemValidator, uniqueKey = null) {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) {
    throw invalid();
  }
  const seen = new Set();
  for (const item of value) {
    itemValidator(item);
    if (uniqueKey !== null) {
      const key = uniqueKey(item);
      if (seen.has(key)) {
        throw invalid();
      }
      seen.add(key);
    }
  }
  return value;
}

function booleanValue(value) {
  if (typeof value !== 'boolean') {
    throw invalid();
  }
}

function integer(value, minimum, maximum) {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < minimum || value > maximum) {
    throw invalid();
  }
}

function text(value, maximum = 2000) {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > maximum ||
    value !== value.trim() ||
    value.includes('\0')
  ) {
    throw invalid();
  }
}

function short(value) {
  text(value, 300);
}

function id(value) {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw invalid();
  }
}

function resource(value) {
  if (typeof value !== 'string' || !RESOURCE_RE.test(value)) {
    throw invalid();
  }
}

function version(value) {
  if (typeof value !== 'string' || !VERSION_RE.test(value)) {
    throw invalid();
  }
}

function digest(value) {
  if (typeof value !== 'string' || !DIGEST_RE.test(value)) {
    throw invalid();
  }
}

function enumValue(value, allowed) {
  if (!allowed.has(value)) {
    throw invalid();
  }
}

function nullable(value, validator) {
  if (value !== null) {
    validator(value);
  }
}

function uniquePrimitiveArray(value, minimum, maximum, validator) {
  return arrayOf(value, minimum, maximum, validator, (item) => item);
}

function validateModel(value) {
  exactObject(value, ['provider', 'model']);
  short(value.provider);
  short(value.model);
}

function validateSource(value) {
  exactObject(value, ['kind', 'reference', 'reconciled']);
  enumValue(value.kind, new Set(['verbatim', 'summary']));
  text(value.reference);
  booleanValue(value.reconciled);
}

function validateScope(value) {
  exactObject(value, [
    'revision',
    'complete',
    'readResources',
    'writeResources',
    'externalActions',
    'outputResource',
    'dataClass',
    'prohibitions'
  ]);
  integer(value.revision, 1, Number.MAX_SAFE_INTEGER);
  booleanValue(value.complete);
  uniquePrimitiveArray(value.readResources, 0, 100, resource);
  uniquePrimitiveArray(value.writeResources, 0, 100, resource);
  uniquePrimitiveArray(value.externalActions, 0, 16, id);
  nullable(value.outputResource, resource);
  enumValue(value.dataClass, new Set(['synthetic', 'approved_project_data']));
  uniquePrimitiveArray(value.prohibitions, 0, 20, text);
  if (value.outputResource !== null && !value.writeResources.includes(value.outputResource)) {
    throw invalid();
  }
}

function validateRuntimeRef(value) {
  exactObject(value, ['baseRevision', 'host', 'expertProfileId', 'expertProfileRevision']);
  integer(value.baseRevision, 1, Number.MAX_SAFE_INTEGER);
  short(value.host);
  id(value.expertProfileId);
  integer(value.expertProfileRevision, 1, Number.MAX_SAFE_INTEGER);
}

function validateModuleRequest(value) {
  exactObject(value, ['id', 'version', 'sha256', 'utf16Units', 'reason']);
  enumValue(value.id, MODULE_IDS);
  version(value.version);
  digest(value.sha256);
  integer(value.utf16Units, 1, 1000000);
  text(value.reason);
}

function validateCatalogEntry(value) {
  exactObject(value, ['id', 'version', 'sha256', 'utf16Units']);
  enumValue(value.id, MODULE_IDS);
  version(value.version);
  digest(value.sha256);
  integer(value.utf16Units, 1, 1000000);
}

function validateModules(value) {
  exactObject(value, ['catalogRevision', 'contentBudgetUtf16', 'entries']);
  integer(value.catalogRevision, 1, Number.MAX_SAFE_INTEGER);
  integer(value.contentBudgetUtf16, 1, 1000000);
  arrayOf(value.entries, 0, 12, validateModuleRequest, (entry) => entry.id);
}

function validateBudget(value) {
  exactObject(value, ['toolTimeoutSeconds', 'taskTimeoutSeconds', 'cleanupSeconds', 'attemptLimit']);
  integer(value.toolTimeoutSeconds, 1, 120);
  integer(value.taskTimeoutSeconds, 1, 1200);
  integer(value.cleanupSeconds, 0, 10);
  integer(value.attemptLimit, 1, 1);
  if (
    value.toolTimeoutSeconds > value.taskTimeoutSeconds ||
    value.taskTimeoutSeconds + value.cleanupSeconds > 1200
  ) {
    throw invalid();
  }
}

function validateIndependenceRequest(value) {
  exactObject(value, ['required', 'from']);
  booleanValue(value.required);
  uniquePrimitiveArray(value.from, 0, 32, id);
  if ((value.required && value.from.length === 0) || (!value.required && value.from.length !== 0)) {
    throw invalid();
  }
}

function validateRequestData(value) {
  exactObject(value, [
    'contract',
    'contractVersion',
    'role',
    'requestId',
    'requestRevision',
    'taskId',
    'attemptId',
    'source',
    'requirementIds',
    'goal',
    'nonGoals',
    'acceptance',
    'reason',
    'evidenceLimits',
    'mode',
    'depth',
    'platforms',
    'model',
    'scope',
    'runtimeRef',
    'modules',
    'budget',
    'independence',
    'requiredCapabilities'
  ]);
  if (value.contract !== 'pm.expert-use' || value.contractVersion !== 1 || value.role !== 'ux-expert') {
    throw invalid();
  }
  id(value.requestId);
  integer(value.requestRevision, 1, Number.MAX_SAFE_INTEGER);
  id(value.taskId);
  id(value.attemptId);
  validateSource(value.source);
  uniquePrimitiveArray(value.requirementIds, 1, 32, id);
  text(value.goal);
  uniquePrimitiveArray(value.nonGoals, 0, 20, text);
  text(value.acceptance);
  text(value.reason);
  uniquePrimitiveArray(value.evidenceLimits, 0, 20, text);
  enumValue(value.mode, MODES);
  enumValue(value.depth, DEPTHS);
  uniquePrimitiveArray(value.platforms, 1, 4, (item) => enumValue(item, PLATFORMS));
  validateModel(value.model);
  validateScope(value.scope);
  validateRuntimeRef(value.runtimeRef);
  validateModules(value.modules);
  validateBudget(value.budget);
  validateIndependenceRequest(value.independence);
  uniquePrimitiveArray(value.requiredCapabilities, 0, 16, id);
  return value;
}

function validateCatalogData(value) {
  exactObject(value, ['revision', 'entries']);
  integer(value.revision, 1, Number.MAX_SAFE_INTEGER);
  arrayOf(value.entries, 0, 12, validateCatalogEntry, (entry) => entry.id);
  return value;
}

function validateBinding(value) {
  exactObject(value, ['requestId', 'requestRevision', 'taskId', 'attemptId', 'requestDigest']);
  id(value.requestId);
  integer(value.requestRevision, 1, Number.MAX_SAFE_INTEGER);
  id(value.taskId);
  id(value.attemptId);
  digest(value.requestDigest);
}

function validateDecisionSource(value) {
  exactObject(value, ['origin', 'kind', 'reference', 'reconciled']);
  enumValue(value.origin, new Set(['user', 'other']));
  enumValue(value.kind, new Set(['verbatim', 'summary']));
  text(value.reference);
  booleanValue(value.reconciled);
}

function validateDecisionData(value) {
  if (value === null) {
    return null;
  }
  exactObject(value, [
    'decisionId',
    'choice',
    'binding',
    'model',
    'source',
    'executionAllowed',
    'evidence',
    'revoked'
  ]);
  id(value.decisionId);
  enumValue(value.choice, new Set(['specified', 'confirmed', 'declined', 'deferred']));
  validateBinding(value.binding);
  nullable(value.model, validateModel);
  validateDecisionSource(value.source);
  booleanValue(value.executionAllowed);
  nullable(value.evidence, text);
  booleanValue(value.revoked);
  const positive = value.choice === 'specified' || value.choice === 'confirmed';
  if (positive) {
    if (value.model === null) {
      throw invalid();
    }
  } else if (value.model !== null || value.executionAllowed !== false) {
    throw invalid();
  }
  return value;
}

function validateAvailability(value) {
  exactObject(value, ['availability', 'verification', 'evidence']);
  enumValue(value.availability, new Set(['unknown', 'supported', 'unsupported']));
  enumValue(value.verification, new Set(['not_run', 'passed', 'failed']));
  nullable(value.evidence, text);
}

function validateCapability(value) {
  exactObject(value, ['name', 'availability', 'verification', 'evidence']);
  id(value.name);
  enumValue(value.availability, new Set(['unknown', 'supported', 'unsupported']));
  enumValue(value.verification, new Set(['not_run', 'passed', 'failed']));
  nullable(value.evidence, text);
}

function validateRuntime(value) {
  exactObject(value, ['revision', 'state', 'host', 'evidence']);
  integer(value.revision, 1, Number.MAX_SAFE_INTEGER);
  enumValue(value.state, new Set(['pending', 'confirmed', 'revoked']));
  short(value.host);
  nullable(value.evidence, text);
}

function validateProfile(value) {
  exactObject(value, [
    'contract',
    'contractVersion',
    'role',
    'id',
    'revision',
    'state',
    'host',
    'provider',
    'model',
    'evidence'
  ]);
  if (value.contract !== 'pm.expert-profile' || value.contractVersion !== 1 || value.role !== 'ux-expert') {
    throw invalid();
  }
  id(value.id);
  integer(value.revision, 1, Number.MAX_SAFE_INTEGER);
  enumValue(value.state, new Set(['pending', 'confirmed', 'revoked']));
  short(value.host);
  short(value.provider);
  short(value.model);
  nullable(value.evidence, text);
}

function validateEnvironmentIndependence(value) {
  exactObject(value, ['prepared', 'evidence']);
  booleanValue(value.prepared);
  nullable(value.evidence, text);
}

function validateExecution(value) {
  exactObject(value, ['binding', 'state']);
  validateBinding(value.binding);
  enumValue(value.state, new Set(['unused', 'in_flight', 'consumed']));
}

function validateEnvironmentData(value) {
  exactObject(value, [
    'need',
    'scopeVerified',
    'conflict',
    'runtime',
    'profile',
    'modelAvailability',
    'capabilities',
    'independence',
    'execution',
    'catalog'
  ]);
  enumValue(value.need, new Set(['needed', 'not_needed', 'unknown']));
  booleanValue(value.scopeVerified);
  enumValue(value.conflict, new Set(['none', 'conflict', 'unknown']));
  nullable(value.runtime, validateRuntime);
  nullable(value.profile, validateProfile);
  validateAvailability(value.modelAvailability);
  arrayOf(value.capabilities, 0, 16, validateCapability, (capability) => capability.name);
  validateEnvironmentIndependence(value.independence);
  validateExecution(value.execution);
  validateCatalogData(value.catalog);
  return value;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function digestValidatedRequest(request) {
  return createHash('sha256').update(canonicalJson(request), 'utf8').digest('hex');
}

function sortedUnique(values) {
  return [...new Set(values)].sort();
}

function requiredModeModule(mode) {
  if (mode === 'research') {
    return 'UX-RESEARCH';
  }
  if (mode === 'design-system') {
    return 'UX-SYSTEM';
  }
  if (mode === 'accessibility') {
    return 'UX-ACCESSIBILITY';
  }
  return 'UX-INTERACTION';
}

function assessValidatedModules(request, catalog) {
  const reasons = [];
  const selectedIds = request.modules.entries.map((entry) => entry.id);
  const selected = new Set(selectedIds);
  const catalogById = new Map(catalog.entries.map((entry) => [entry.id, entry]));

  if (catalog.revision !== request.modules.catalogRevision) {
    reasons.push('CATALOG_STALE');
  }
  for (const entry of request.modules.entries) {
    const available = catalogById.get(entry.id);
    if (!available) {
      reasons.push(`MODULE_MISSING:${entry.id}`);
    } else if (
      available.version !== entry.version ||
      available.sha256 !== entry.sha256 ||
      available.utf16Units !== entry.utf16Units
    ) {
      reasons.push(`MODULE_CHANGED:${entry.id}`);
    }
  }
  for (const required of ['UX-CORE', 'UX-EVIDENCE']) {
    if (!selected.has(required)) {
      reasons.push(`CORE_MODULE_REQUIRED:${required}`);
    }
  }
  const modeModule = requiredModeModule(request.mode);
  if (!selected.has(modeModule)) {
    reasons.push(`MODE_MODULE_REQUIRED:${modeModule}`);
  }
  const applicablePlatformModules = new Set(request.platforms.map((platform) => PLATFORM_MODULES.get(platform)));
  for (const moduleId of applicablePlatformModules) {
    if (!selected.has(moduleId)) {
      reasons.push(`PLATFORM_MODULE_REQUIRED:${moduleId}`);
    }
  }
  for (const moduleId of selected) {
    if (ALL_PLATFORM_MODULES.has(moduleId) && !applicablePlatformModules.has(moduleId)) {
      reasons.push(`UNRELATED_PLATFORM_MODULE:${moduleId}`);
    }
  }
  if (selected.has('UX-AUTOMATION') && !request.scope.externalActions.includes('ux.automation')) {
    reasons.push('AUTOMATION_PERMISSION_MISSING');
  }
  const declaredUtf16Units = request.modules.entries.reduce((sum, entry) => sum + entry.utf16Units, 0);
  if (declaredUtf16Units > request.modules.contentBudgetUtf16) {
    reasons.push('CONTENT_BUDGET_EXCEEDED');
  }

  const finalReasons = sortedUnique(reasons);
  return {
    status: finalReasons.length === 0 ? 'consistent_by_declaration' : 'blocked',
    selectedIds: sortedUnique(selectedIds),
    declaredUtf16Units,
    reasons: finalReasons,
    contentLoaded: false,
    effects: [],
    hostActionExecuted: false,
    productAccepted: false
  };
}

function bindingMatches(binding, request, requestDigest) {
  return (
    binding.requestId === request.requestId &&
    binding.requestRevision === request.requestRevision &&
    binding.taskId === request.taskId &&
    binding.attemptId === request.attemptId &&
    binding.requestDigest === requestDigest
  );
}

function availabilityVerified(value) {
  return value.availability === 'supported' && value.verification === 'passed' && value.evidence !== null;
}

export function validateExpertRequest(value) {
  return publicCall(() => validateRequestData(cloneDataRoot(value)));
}

export function expertRequestDigest(request) {
  return publicCall(() => digestValidatedRequest(validateRequestData(cloneDataRoot(request))));
}

export function assessExpertModules(request, catalog) {
  return publicCall(() => {
    const validatedRequest = validateRequestData(cloneDataRoot(request));
    const validatedCatalog = validateCatalogData(cloneDataRoot(catalog));
    return assessValidatedModules(validatedRequest, validatedCatalog);
  });
}

export function evaluateExpertUse(request, decision, environment) {
  return publicCall(() => {
    const validatedRequest = validateRequestData(cloneDataRoot(request));
    const validatedDecision = validateDecisionData(cloneDataRoot(decision));
    const validatedEnvironment = validateEnvironmentData(cloneDataRoot(environment));
    const requestDigest = digestValidatedRequest(validatedRequest);
    const modulePlan = assessValidatedModules(validatedRequest, validatedEnvironment.catalog);
    const reasons = [];

    if (validatedEnvironment.need === 'not_needed') {
      reasons.push('EXPERT_NOT_NEEDED');
    } else if (validatedEnvironment.need === 'unknown') {
      reasons.push('NEED_UNCONFIRMED');
    }
    if (!validatedRequest.source.reconciled) {
      reasons.push('REQUEST_SOURCE_UNRECONCILED');
    }
    if (!validatedRequest.scope.complete) {
      reasons.push('SCOPE_INCOMPLETE');
    }
    if (!validatedEnvironment.scopeVerified) {
      reasons.push('SCOPE_UNVERIFIED');
    }
    if (validatedEnvironment.conflict === 'conflict') {
      reasons.push('RESOURCE_CONFLICT');
    } else if (validatedEnvironment.conflict === 'unknown') {
      reasons.push('CONFLICT_UNRESOLVED');
    }

    if (validatedDecision === null) {
      reasons.push('USER_DECISION_MISSING');
    } else {
      if (
        validatedDecision.source.origin !== 'user' ||
        validatedDecision.source.kind !== 'verbatim' ||
        !validatedDecision.source.reconciled
      ) {
        reasons.push('USER_SOURCE_UNVERIFIED');
      }
      if (!bindingMatches(validatedDecision.binding, validatedRequest, requestDigest)) {
        reasons.push('USER_DECISION_STALE');
      }
      if (validatedDecision.revoked) {
        reasons.push('USER_DECISION_REVOKED');
      }
      if (validatedDecision.choice === 'declined') {
        reasons.push('USER_DECLINED');
      } else if (validatedDecision.choice === 'deferred') {
        reasons.push('USER_DEFERRED');
      } else {
        if (!validatedDecision.executionAllowed) {
          reasons.push('EXECUTION_NOT_AUTHORIZED');
        }
        if (validatedDecision.evidence === null) {
          reasons.push('USER_EVIDENCE_MISSING');
        }
        if (
          validatedDecision.model.provider !== validatedRequest.model.provider ||
          validatedDecision.model.model !== validatedRequest.model.model
        ) {
          reasons.push('USER_MODEL_MISMATCH');
        }
      }
    }

    const runtime = validatedEnvironment.runtime;
    if (runtime === null) {
      reasons.push('RUNTIME_MISSING');
    } else {
      if (runtime.state !== 'confirmed' || runtime.evidence === null) {
        reasons.push('RUNTIME_NOT_CONFIRMED');
      }
      if (runtime.revision !== validatedRequest.runtimeRef.baseRevision) {
        reasons.push('RUNTIME_STALE');
      }
      if (runtime.host !== validatedRequest.runtimeRef.host) {
        reasons.push('HOST_MISMATCH');
      }
    }

    const profile = validatedEnvironment.profile;
    if (profile === null) {
      reasons.push('PROFILE_MISSING');
    } else {
      if (profile.state !== 'confirmed' || profile.evidence === null) {
        reasons.push('PROFILE_NOT_CONFIRMED');
      }
      if (profile.id !== validatedRequest.runtimeRef.expertProfileId) {
        reasons.push('PROFILE_MISMATCH');
      }
      if (profile.revision !== validatedRequest.runtimeRef.expertProfileRevision) {
        reasons.push('PROFILE_STALE');
      }
      if (profile.host !== validatedRequest.runtimeRef.host) {
        reasons.push('PROFILE_HOST_MISMATCH');
      }
      if (
        profile.provider !== validatedRequest.model.provider ||
        profile.model !== validatedRequest.model.model
      ) {
        reasons.push('PROFILE_MODEL_MISMATCH');
      }
    }

    if (!availabilityVerified(validatedEnvironment.modelAvailability)) {
      reasons.push('MODEL_UNVERIFIED');
    }

    const requiredCapabilities = new Set([
      'expert.dispatch',
      'expert.observe',
      'expert.modules',
      ...validatedRequest.requiredCapabilities
    ]);
    if (validatedRequest.independence.required) {
      requiredCapabilities.add('expert.independent');
    }
    const capabilities = new Map(
      validatedEnvironment.capabilities.map((capability) => [capability.name, capability])
    );
    for (const name of requiredCapabilities) {
      const capability = capabilities.get(name);
      if (!capability || !availabilityVerified(capability)) {
        reasons.push(`CAPABILITY_UNVERIFIED:${name}`);
      }
    }

    if (
      validatedRequest.independence.required &&
      (!validatedEnvironment.independence.prepared || validatedEnvironment.independence.evidence === null)
    ) {
      reasons.push('INDEPENDENCE_UNPREPARED');
    }
    if (!bindingMatches(validatedEnvironment.execution.binding, validatedRequest, requestDigest)) {
      reasons.push('EXECUTION_SCOPE_MISMATCH');
    }
    if (validatedEnvironment.execution.state !== 'unused') {
      reasons.push('ATTEMPT_UNAVAILABLE');
    }
    for (const reason of modulePlan.reasons) {
      reasons.push(`MODULE_PLAN:${reason}`);
    }

    const finalReasons = sortedUnique(reasons);
    return {
      status: finalReasons.length === 0 ? 'eligible_by_declaration' : 'not_eligible',
      requestDigest,
      reasons: finalReasons,
      modulePlan,
      effects: [],
      hostActionExecuted: false,
      productAccepted: false
    };
  });
}
