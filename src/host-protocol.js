const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const RESOURCE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:/-]{0,199}$/;
const STOP_REASONS = new Set(['stop', 'toolUse', 'error', 'aborted', 'length', 'unknown']);

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function invalidArgument(message) {
  fail('INVALID_ARGUMENT', message);
}

function invalidState(message) {
  fail('INVALID_STATE', message);
}

function cloneStrictData(value) {
  let result;
  const path = new Set();
  const clones = new WeakMap();
  const stack = [{ type: 'visit', value, assign: (cloned) => { result = cloned; } }];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame.type === 'leave') {
      path.delete(frame.value);
      continue;
    }

    const current = frame.value;
    if (
      current === null ||
      typeof current === 'string' ||
      typeof current === 'boolean' ||
      typeof current === 'number' ||
      current === undefined
    ) {
      frame.assign(current);
      continue;
    }
    if (typeof current !== 'object') {
      invalidArgument('value must contain only plain data');
    }
    if (path.has(current)) {
      invalidArgument('cyclic data is not allowed');
    }
    if (clones.has(current)) {
      frame.assign(clones.get(current));
      continue;
    }

    path.add(current);
    stack.push({ type: 'leave', value: current });

    if (Array.isArray(current)) {
      const length = current.length;
      if (length > 2000) {
        invalidArgument('array exceeds the protocol limit');
      }
      const keys = Reflect.ownKeys(current);
      if (keys.some((key) => typeof key === 'symbol') || keys.length !== length + 1 || !keys.includes('length')) {
        invalidArgument('array must be dense and have no extra keys');
      }
      const descriptors = Object.getOwnPropertyDescriptors(current);
      const lengthDescriptor = descriptors.length;
      if (!lengthDescriptor || !Object.hasOwn(lengthDescriptor, 'value')) {
        invalidArgument('array length must be a data property');
      }
      const cloned = new Array(length);
      clones.set(current, cloned);
      frame.assign(cloned);
      for (let index = length - 1; index >= 0; index -= 1) {
        const key = String(index);
        const descriptor = descriptors[key];
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
          invalidArgument('array must be dense and contain enumerable data elements');
        }
        stack.push({ type: 'visit', value: descriptor.value, assign: (item) => { cloned[index] = item; } });
      }
      continue;
    }

    const prototype = Object.getPrototypeOf(current);
    if (prototype !== Object.prototype && prototype !== null) {
      invalidArgument('object must have Object.prototype or null prototype');
    }
    const keys = Reflect.ownKeys(current);
    if (keys.some((key) => typeof key === 'symbol')) {
      invalidArgument('symbol keys are not allowed');
    }
    const descriptors = Object.getOwnPropertyDescriptors(current);
    const cloned = Object.create(null);
    clones.set(current, cloned);
    frame.assign(cloned);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index];
      const descriptor = descriptors[key];
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
        invalidArgument('object properties must be enumerable data properties');
      }
      stack.push({ type: 'visit', value: descriptor.value, assign: (item) => { cloned[key] = item; } });
    }
  }

  return result;
}

function expectObject(value, keys, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalidArgument(`${label} must be an object`);
  }
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    invalidArgument(`${label} has missing or extra fields`);
  }
  return value;
}

function expectArray(value, minimum, maximum, label) {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) {
    invalidArgument(`${label} must be an array of length ${minimum}..${maximum}`);
  }
  return value;
}

function expectEnum(value, allowed, label) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    invalidArgument(`${label} has an invalid value`);
  }
  return value;
}

function expectBoolean(value, label) {
  if (typeof value !== 'boolean') {
    invalidArgument(`${label} must be boolean`);
  }
  return value;
}

function expectInteger(value, minimum, maximum, label) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    invalidArgument(`${label} must be a safe integer in range`);
  }
  return value;
}

function expectText(value, maximum, label) {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > maximum ||
    value !== value.trim() ||
    value.includes('\0')
  ) {
    invalidArgument(`${label} must be non-empty trimmed text without NUL`);
  }
  return value;
}

function expectNullableText(value, maximum, label) {
  return value === null ? null : expectText(value, maximum, label);
}

function expectId(value, label) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    invalidArgument(`${label} must be an ID`);
  }
  return value;
}

function expectResourceId(value, label) {
  if (typeof value !== 'string' || !RESOURCE_ID_PATTERN.test(value)) {
    invalidArgument(`${label} must be a resource ID`);
  }
  return value;
}

function validateUniqueStringList(value, maximum, itemValidator, label) {
  expectArray(value, 0, maximum, label);
  const result = [];
  const seen = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const item = itemValidator(value[index], `${label}[${index}]`);
    if (seen.has(item)) {
      invalidArgument(`${label} must contain unique values`);
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function validateSource(value) {
  expectObject(value, ['kind', 'reference', 'reconciled'], 'source');
  return {
    kind: expectEnum(value.kind, ['verbatim', 'summary'], 'source.kind'),
    reference: expectText(value.reference, 2000, 'source.reference'),
    reconciled: expectBoolean(value.reconciled, 'source.reconciled'),
  };
}

function validateRuntimeEnvelope(value) {
  expectObject(value, ['revision', 'host', 'provider', 'model'], 'runtime');
  return {
    revision: expectInteger(value.revision, 1, MAX_SAFE_INTEGER, 'runtime.revision'),
    host: expectText(value.host, 300, 'runtime.host'),
    provider: expectText(value.provider, 300, 'runtime.provider'),
    model: expectText(value.model, 300, 'runtime.model'),
  };
}

function validateBudget(value) {
  expectObject(value, ['toolTimeoutSeconds', 'taskTimeoutSeconds', 'cleanupSeconds', 'attemptLimit'], 'budget');
  const result = {
    toolTimeoutSeconds: expectInteger(value.toolTimeoutSeconds, 1, 120, 'budget.toolTimeoutSeconds'),
    taskTimeoutSeconds: expectInteger(value.taskTimeoutSeconds, 1, 1200, 'budget.taskTimeoutSeconds'),
    cleanupSeconds: expectInteger(value.cleanupSeconds, 0, 10, 'budget.cleanupSeconds'),
    attemptLimit: expectInteger(value.attemptLimit, 1, 1, 'budget.attemptLimit'),
  };
  if (result.toolTimeoutSeconds > result.taskTimeoutSeconds || result.taskTimeoutSeconds + result.cleanupSeconds > 1200) {
    invalidArgument('budget limits are inconsistent');
  }
  return result;
}

function validateTaskEnvelopeData(value) {
  expectObject(
    value,
    [
      'schemaVersion',
      'taskId',
      'runId',
      'attemptId',
      'role',
      'source',
      'goal',
      'acceptance',
      'readResources',
      'writeResources',
      'scopeComplete',
      'runtime',
      'budget',
      'requiredCapabilities',
    ],
    'task envelope',
  );
  return {
    schemaVersion: expectInteger(value.schemaVersion, 1, 1, 'schemaVersion'),
    taskId: expectId(value.taskId, 'taskId'),
    runId: expectId(value.runId, 'runId'),
    attemptId: expectId(value.attemptId, 'attemptId'),
    role: expectEnum(value.role, ['implementer', 'tester'], 'role'),
    source: validateSource(value.source),
    goal: expectText(value.goal, 2000, 'goal'),
    acceptance: expectText(value.acceptance, 2000, 'acceptance'),
    readResources: validateUniqueStringList(value.readResources, 100, expectResourceId, 'readResources'),
    writeResources: validateUniqueStringList(value.writeResources, 100, expectResourceId, 'writeResources'),
    scopeComplete: expectBoolean(value.scopeComplete, 'scopeComplete'),
    runtime: validateRuntimeEnvelope(value.runtime),
    budget: validateBudget(value.budget),
    requiredCapabilities: validateUniqueStringList(value.requiredCapabilities, 16, expectId, 'requiredCapabilities'),
  };
}

export function validateTaskEnvelope(value) {
  return validateTaskEnvelopeData(cloneStrictData(value));
}

function validateAuthorization(value) {
  expectObject(value, ['allowed', 'runId', 'attemptId', 'evidence'], 'authorization');
  return {
    allowed: expectBoolean(value.allowed, 'authorization.allowed'),
    runId: expectId(value.runId, 'authorization.runId'),
    attemptId: expectId(value.attemptId, 'authorization.attemptId'),
    evidence: expectNullableText(value.evidence, 2000, 'authorization.evidence'),
  };
}

function validateGateRuntime(value) {
  expectObject(value, ['revision', 'state', 'host', 'provider', 'model', 'confirmationEvidence'], 'gate.runtime');
  return {
    revision: expectInteger(value.revision, 1, MAX_SAFE_INTEGER, 'gate.runtime.revision'),
    state: expectEnum(value.state, ['pending', 'confirmed', 'revoked'], 'gate.runtime.state'),
    host: expectText(value.host, 300, 'gate.runtime.host'),
    provider: expectText(value.provider, 300, 'gate.runtime.provider'),
    model: expectText(value.model, 300, 'gate.runtime.model'),
    confirmationEvidence: expectNullableText(value.confirmationEvidence, 2000, 'gate.runtime.confirmationEvidence'),
  };
}

function validateCapabilityFields(value, label, includeName) {
  const keys = includeName ? ['name', 'availability', 'verification', 'evidence'] : ['availability', 'verification', 'evidence'];
  expectObject(value, keys, label);
  const result = {
    availability: expectEnum(value.availability, ['unknown', 'supported', 'unsupported'], `${label}.availability`),
    verification: expectEnum(value.verification, ['not_run', 'passed', 'failed'], `${label}.verification`),
    evidence: expectNullableText(value.evidence, 2000, `${label}.evidence`),
  };
  if (includeName) {
    return { name: expectId(value.name, `${label}.name`), ...result };
  }
  return result;
}

function validateGateData(value) {
  expectObject(value, ['authorization', 'runtime', 'capabilities'], 'gate');
  expectArray(value.capabilities, 0, 16, 'gate.capabilities');
  const capabilities = [];
  const names = new Set();
  for (let index = 0; index < value.capabilities.length; index += 1) {
    const capability = validateCapabilityFields(value.capabilities[index], `gate.capabilities[${index}]`, true);
    if (names.has(capability.name)) {
      invalidArgument('gate.capabilities names must be unique');
    }
    names.add(capability.name);
    capabilities.push(capability);
  }
  return {
    authorization: validateAuthorization(value.authorization),
    runtime: validateGateRuntime(value.runtime),
    capabilities,
  };
}

function evaluateStartData(envelope, gate) {
  const reasons = new Set();
  if (!gate.authorization.allowed || gate.authorization.evidence === null) {
    reasons.add('AUTHORIZATION_MISSING');
  }
  if (gate.authorization.runId !== envelope.runId || gate.authorization.attemptId !== envelope.attemptId) {
    reasons.add('AUTHORIZATION_SCOPE_MISMATCH');
  }
  if (!envelope.source.reconciled) {
    reasons.add('SOURCE_UNRECONCILED');
  }
  if (!envelope.scopeComplete) {
    reasons.add('SCOPE_INCOMPLETE');
  }
  if (gate.runtime.state !== 'confirmed' || gate.runtime.confirmationEvidence === null) {
    reasons.add('RUNTIME_NOT_CONFIRMED');
  }
  if (gate.runtime.revision !== envelope.runtime.revision) {
    reasons.add('RUNTIME_STALE');
  }
  if (gate.runtime.host !== envelope.runtime.host) {
    reasons.add('HOST_MISMATCH');
  }
  if (gate.runtime.provider !== envelope.runtime.provider || gate.runtime.model !== envelope.runtime.model) {
    reasons.add('MODEL_MISMATCH');
  }
  const capabilities = new Map(gate.capabilities.map((capability) => [capability.name, capability]));
  for (const name of envelope.requiredCapabilities) {
    const capability = capabilities.get(name);
    if (
      !capability ||
      capability.availability !== 'supported' ||
      capability.verification !== 'passed' ||
      capability.evidence === null
    ) {
      reasons.add(`CAPABILITY_UNVERIFIED:${name}`);
    }
  }
  const sortedReasons = [...reasons].sort();
  return { allowed: sortedReasons.length === 0, reasons: sortedReasons, effects: [] };
}

export function evaluateStart(envelope, gate) {
  const validatedEnvelope = validateTaskEnvelope(envelope);
  const validatedGate = validateGateData(cloneStrictData(gate));
  return evaluateStartData(validatedEnvelope, validatedGate);
}

function validateRunEvent(value, index) {
  const label = `events[${index}]`;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalidArgument(`${label} must be an object`);
  }
  const common = ['eventId', 'sequence', 'runId', 'attemptId', 'type'];
  const type = expectEnum(
    value.type,
    ['started', 'assistant_end', 'agent_end', 'tool_start', 'tool_end', 'settled', 'process_exit', 'artifact', 'provider_blocked'],
    `${label}.type`,
  );
  const extraByType = {
    started: ['gate'],
    assistant_end: ['provider', 'model', 'stopReason'],
    agent_end: [],
    tool_start: ['toolCallId', 'parentToolCallId'],
    tool_end: ['toolCallId', 'isError'],
    settled: ['aborted', 'queuedCount'],
    process_exit: ['exitCode', 'signal', 'timedOut'],
    artifact: ['ready', 'scopeVerified', 'hashesVerified', 'evidenceVerified', 'blockers'],
    provider_blocked: ['evidence'],
  };
  expectObject(value, [...common, ...extraByType[type]], label);
  const event = {
    eventId: expectId(value.eventId, `${label}.eventId`),
    sequence: expectInteger(value.sequence, 1, MAX_SAFE_INTEGER, `${label}.sequence`),
    runId: expectId(value.runId, `${label}.runId`),
    attemptId: expectId(value.attemptId, `${label}.attemptId`),
    type,
  };
  if (type === 'started') {
    return { ...event, gate: validateGateData(value.gate) };
  }
  if (type === 'assistant_end') {
    return {
      ...event,
      provider: expectText(value.provider, 300, `${label}.provider`),
      model: expectText(value.model, 300, `${label}.model`),
      stopReason: expectEnum(value.stopReason, [...STOP_REASONS], `${label}.stopReason`),
    };
  }
  if (type === 'tool_start') {
    return {
      ...event,
      toolCallId: expectId(value.toolCallId, `${label}.toolCallId`),
      parentToolCallId: value.parentToolCallId === null ? null : expectId(value.parentToolCallId, `${label}.parentToolCallId`),
    };
  }
  if (type === 'tool_end') {
    return {
      ...event,
      toolCallId: expectId(value.toolCallId, `${label}.toolCallId`),
      isError: expectBoolean(value.isError, `${label}.isError`),
    };
  }
  if (type === 'settled') {
    return {
      ...event,
      aborted: expectBoolean(value.aborted, `${label}.aborted`),
      queuedCount: expectInteger(value.queuedCount, 0, 10000, `${label}.queuedCount`),
    };
  }
  if (type === 'process_exit') {
    return {
      ...event,
      exitCode: value.exitCode === null ? null : expectInteger(value.exitCode, 0, 255, `${label}.exitCode`),
      signal: expectNullableText(value.signal, 300, `${label}.signal`),
      timedOut: expectBoolean(value.timedOut, `${label}.timedOut`),
    };
  }
  if (type === 'artifact') {
    return {
      ...event,
      ready: expectBoolean(value.ready, `${label}.ready`),
      scopeVerified: expectBoolean(value.scopeVerified, `${label}.scopeVerified`),
      hashesVerified: expectBoolean(value.hashesVerified, `${label}.hashesVerified`),
      evidenceVerified: expectBoolean(value.evidenceVerified, `${label}.evidenceVerified`),
      blockers: validateUniqueStringList(value.blockers, 100, expectId, `${label}.blockers`),
    };
  }
  if (type === 'provider_blocked') {
    return { ...event, evidence: expectText(value.evidence, 2000, `${label}.evidence`) };
  }
  return event;
}

function structurallyEqual(left, right) {
  if (Object.is(left, right)) {
    return true;
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!structurallyEqual(left[index], right[index])) {
        return false;
      }
    }
    return true;
  }
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (let index = 0; index < leftKeys.length; index += 1) {
    if (leftKeys[index] !== rightKeys[index] || !structurallyEqual(left[leftKeys[index]], right[rightKeys[index]])) {
      return false;
    }
  }
  return true;
}

function addRunReasons(state, envelope) {
  const reasons = new Set();
  if (!state.startGate.allowed) {
    reasons.add('START_GATE_DENIED');
  }
  if (state.actualModels.some(({ provider, model }) => provider !== envelope.runtime.provider || model !== envelope.runtime.model)) {
    reasons.add('UNEXPECTED_MODEL');
  }
  if (state.lastStopReason === null) {
    reasons.add('MISSING_ASSISTANT');
  } else if (state.lastStopReason !== 'stop') {
    reasons.add('FINAL_NOT_STOP');
  }
  if (state.lastStopReason === 'error' || state.lastStopReason === 'length') {
    reasons.add('FINAL_MODEL_ERROR');
  }
  if (state.lastStopReason === 'aborted') {
    reasons.add('ABORTED');
  }
  if (state.providerBlocked) {
    reasons.add('PROVIDER_BLOCKED');
  }
  if (state.settled === null) {
    reasons.add('MISSING_SETTLED');
  } else {
    if (state.settled.aborted) {
      reasons.add('ABORTED');
    }
    if (state.settled.queuedCount > 0) {
      reasons.add('QUEUED_INPUT');
    }
  }
  if (state.activeTools.size > 0) {
    reasons.add('ACTIVE_TOOLS');
  }
  if (state.toolError) {
    reasons.add('TOOL_ERROR');
  }
  if (state.processExit === null || (state.processExit.exitCode === null && state.processExit.signal === null)) {
    reasons.add('MISSING_EXIT');
  }
  if (state.processExit !== null) {
    if (state.processExit.timedOut) {
      reasons.add('TIMED_OUT');
    }
    if (state.processExit.signal !== null) {
      reasons.add('SIGNALLED');
    }
    if (state.processExit.exitCode !== null && state.processExit.exitCode !== 0) {
      reasons.add('EXIT_FAILURE');
    }
  }
  if (state.artifact === null) {
    reasons.add('MISSING_ARTIFACT');
  } else {
    if (!state.artifact.ready) {
      reasons.add('READY_FALSE');
    }
    if (!state.artifact.scopeVerified) {
      reasons.add('SCOPE_UNVERIFIED');
    }
    if (!state.artifact.hashesVerified) {
      reasons.add('HASHES_UNVERIFIED');
    }
    if (!state.artifact.evidenceVerified) {
      reasons.add('EVIDENCE_UNVERIFIED');
    }
    if (state.artifact.blockers.length > 0) {
      reasons.add('BLOCKING_FINDINGS');
    }
  }
  return [...reasons].sort();
}

function classifyRun(reasons) {
  const reasonSet = new Set(reasons);
  if (reasonSet.has('PROVIDER_BLOCKED')) return 'provider_blocked';
  if (reasonSet.has('TIMED_OUT')) return 'timed_out';
  if (reasonSet.has('ABORTED')) return 'cancelled';
  if (reasonSet.has('SIGNALLED') || reasonSet.has('EXIT_FAILURE')) return 'process_failed';
  if (reasonSet.has('FINAL_MODEL_ERROR')) return 'model_failed';
  const findings = new Set(['READY_FALSE', 'BLOCKING_FINDINGS', 'TOOL_ERROR']);
  if (reasons.some((reason) => !findings.has(reason))) return 'incomplete';
  if (reasons.length > 0) return 'completed_with_findings';
  return 'completed_verified';
}

export function reduceRun(envelope, events) {
  const validatedEnvelope = validateTaskEnvelope(envelope);
  const eventData = cloneStrictData(events);
  expectArray(eventData, 0, 2000, 'events');
  const validatedEvents = eventData.map((event, index) => validateRunEvent(event, index));
  if (validatedEvents.length === 0) {
    return {
      runId: validatedEnvelope.runId,
      attemptId: validatedEnvelope.attemptId,
      status: 'not_started',
      reasons: ['NOT_STARTED'],
      actualModels: [],
      activeToolIds: [],
      lastStopReason: null,
      lastSequence: 0,
      startGate: null,
      productAccepted: false,
      effects: [],
    };
  }

  const state = {
    seenEvents: new Map(),
    lastSequence: 0,
    started: false,
    startGate: null,
    actualModels: [],
    actualModelKeys: new Set(),
    lastStopReason: null,
    seenToolIds: new Set(),
    activeTools: new Map(),
    toolError: false,
    settled: null,
    processExit: null,
    artifact: null,
    providerBlocked: false,
  };

  for (const event of validatedEvents) {
    const prior = state.seenEvents.get(event.eventId);
    if (prior !== undefined) {
      if (!structurallyEqual(prior, event)) {
        invalidState('an eventId was reused with different content');
      }
      continue;
    }
    if (event.sequence !== state.lastSequence + 1) {
      invalidState('event sequence must be contiguous and ordered');
    }
    if (event.runId !== validatedEnvelope.runId || event.attemptId !== validatedEnvelope.attemptId) {
      invalidState('event run or attempt does not match the envelope');
    }
    if (state.lastSequence === 0 && event.type !== 'started') {
      invalidState('the first unique event must be started');
    }
    if (state.settled !== null && event.type !== 'artifact' && event.type !== 'process_exit') {
      invalidState('only artifact or process_exit may follow settled');
    }
    if (state.processExit !== null && event.type !== 'artifact') {
      invalidState('only artifact may follow process_exit');
    }

    state.seenEvents.set(event.eventId, event);
    state.lastSequence = event.sequence;

    if (event.type === 'started') {
      if (state.started) invalidState('started may appear only once');
      state.started = true;
      state.startGate = evaluateStartData(validatedEnvelope, event.gate);
    } else if (event.type === 'assistant_end') {
      state.lastStopReason = event.stopReason;
      const key = `${event.provider}\0${event.model}`;
      if (!state.actualModelKeys.has(key)) {
        state.actualModelKeys.add(key);
        state.actualModels.push({ provider: event.provider, model: event.model });
      }
    } else if (event.type === 'tool_start') {
      if (state.seenToolIds.has(event.toolCallId)) {
        invalidState('toolCallId may not be reused');
      }
      if (event.parentToolCallId === event.toolCallId) {
        invalidState('a tool cannot be its own parent');
      }
      if (event.parentToolCallId !== null && !state.activeTools.has(event.parentToolCallId)) {
        invalidState('a parent tool must be active');
      }
      state.seenToolIds.add(event.toolCallId);
      state.activeTools.set(event.toolCallId, event.parentToolCallId);
    } else if (event.type === 'tool_end') {
      if (!state.activeTools.has(event.toolCallId)) {
        invalidState('tool_end must match an active tool');
      }
      for (const parentToolCallId of state.activeTools.values()) {
        if (parentToolCallId === event.toolCallId) {
          invalidState('a parent tool cannot end while a child is active');
        }
      }
      state.activeTools.delete(event.toolCallId);
      if (event.isError) state.toolError = true;
    } else if (event.type === 'settled') {
      if (state.settled !== null) invalidState('settled may appear only once');
      state.settled = { aborted: event.aborted, queuedCount: event.queuedCount };
    } else if (event.type === 'process_exit') {
      if (state.processExit !== null) invalidState('process_exit may appear only once');
      state.processExit = { exitCode: event.exitCode, signal: event.signal, timedOut: event.timedOut };
    } else if (event.type === 'artifact') {
      if (state.artifact !== null) invalidState('artifact may appear only once');
      state.artifact = {
        ready: event.ready,
        scopeVerified: event.scopeVerified,
        hashesVerified: event.hashesVerified,
        evidenceVerified: event.evidenceVerified,
        blockers: [...event.blockers],
      };
    } else if (event.type === 'provider_blocked') {
      state.providerBlocked = true;
    }
  }

  state.actualModels.sort((left, right) => {
    if (left.provider < right.provider) return -1;
    if (left.provider > right.provider) return 1;
    if (left.model < right.model) return -1;
    if (left.model > right.model) return 1;
    return 0;
  });
  const reasons = addRunReasons(state, validatedEnvelope);
  return {
    runId: validatedEnvelope.runId,
    attemptId: validatedEnvelope.attemptId,
    status: classifyRun(reasons),
    reasons,
    actualModels: state.actualModels.map((model) => ({ ...model })),
    activeToolIds: [...state.activeTools.keys()].sort(),
    lastStopReason: state.lastStopReason,
    lastSequence: state.lastSequence,
    startGate: {
      allowed: state.startGate.allowed,
      reasons: [...state.startGate.reasons],
      effects: [],
    },
    productAccepted: false,
    effects: [],
  };
}

export function assessConflict(activeEnvelopes, incoming) {
  const activeData = cloneStrictData(activeEnvelopes);
  expectArray(activeData, 0, 32, 'activeEnvelopes');
  const active = activeData.map((envelope) => validateTaskEnvelopeData(envelope));
  const validatedIncoming = validateTaskEnvelope(incoming);
  const runIds = new Set();
  for (const envelope of active) {
    if (runIds.has(envelope.runId) || envelope.runId === validatedIncoming.runId) {
      invalidState('active runIds must be unique and differ from incoming.runId');
    }
    runIds.add(envelope.runId);
  }

  const incomingRead = new Set(validatedIncoming.readResources);
  const incomingWrite = new Set(validatedIncoming.writeResources);
  const conflicts = [];
  const unknownRunIds = [];
  const affected = new Set();

  for (const envelope of active) {
    const resources = new Set();
    for (const resource of envelope.writeResources) {
      if (incomingRead.has(resource) || incomingWrite.has(resource)) resources.add(resource);
    }
    for (const resource of envelope.readResources) {
      if (incomingWrite.has(resource)) resources.add(resource);
    }
    if (resources.size > 0) {
      conflicts.push({ runId: envelope.runId, resources: [...resources].sort() });
      affected.add(envelope.runId);
    }
    if (!envelope.scopeComplete || !validatedIncoming.scopeComplete) {
      unknownRunIds.push(envelope.runId);
      affected.add(envelope.runId);
    }
  }

  conflicts.sort((left, right) => (left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0));
  unknownRunIds.sort();
  return {
    classification: conflicts.length > 0 ? 'conflict' : unknownRunIds.length > 0 ? 'unknown' : 'none',
    affectedRunIds: [...affected].sort(),
    conflicts,
    unknownRunIds,
    effects: [],
  };
}

export function assessHold(observation) {
  const value = cloneStrictData(observation);
  expectObject(
    value,
    ['affected', 'capability', 'acknowledged', 'activeToolCount', 'queuedInputCount', 'checkpointValid'],
    'observation',
  );
  const affected = expectBoolean(value.affected, 'observation.affected');
  const capability = expectEnum(value.capability, ['unknown', 'supported', 'unsupported'], 'observation.capability');
  const acknowledged = expectBoolean(value.acknowledged, 'observation.acknowledged');
  const activeToolCount = expectInteger(value.activeToolCount, 0, 10000, 'observation.activeToolCount');
  const queuedInputCount = expectInteger(value.queuedInputCount, 0, 10000, 'observation.queuedInputCount');
  const checkpointValid = expectBoolean(value.checkpointValid, 'observation.checkpointValid');

  if (!affected) {
    return { status: 'not_required', reasons: [], effects: [] };
  }
  if (capability !== 'supported') {
    return { status: 'pause_unavailable', reasons: ['PAUSE_UNAVAILABLE'], effects: [] };
  }
  const reasons = [];
  if (!acknowledged) reasons.push('ACK_MISSING');
  if (activeToolCount > 0) reasons.push('ACTIVE_TOOLS');
  if (queuedInputCount > 0) reasons.push('QUEUED_INPUT');
  if (!checkpointValid) reasons.push('CHECKPOINT_INVALID');
  reasons.sort();
  return { status: reasons.length === 0 ? 'held_at_boundary' : 'hold_requested', reasons, effects: [] };
}

function validateCompactionEvent(value, index) {
  const label = `events[${index}]`;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalidArgument(`${label} must be an object`);
  }
  const type = expectEnum(value.type, ['context', 'sample', 'begin', 'finished'], `${label}.type`);
  const common = ['eventId', 'sequence', 'type'];
  const extraByType = {
    context: ['epoch', 'provider', 'model', 'window', 'capability'],
    sample: ['epoch', 'tokens', 'kind', 'boundary'],
    begin: ['epoch', 'requestId'],
    finished: ['epoch', 'requestId', 'outcome', 'recordId'],
  };
  expectObject(value, [...common, ...extraByType[type]], label);
  const event = {
    eventId: expectId(value.eventId, `${label}.eventId`),
    sequence: expectInteger(value.sequence, 1, MAX_SAFE_INTEGER, `${label}.sequence`),
    type,
  };
  if (type === 'context') {
    return {
      ...event,
      epoch: expectId(value.epoch, `${label}.epoch`),
      provider: expectText(value.provider, 300, `${label}.provider`),
      model: expectText(value.model, 300, `${label}.model`),
      window: value.window === null ? null : expectInteger(value.window, 1, MAX_SAFE_INTEGER, `${label}.window`),
      capability: validateCapabilityFields(value.capability, `${label}.capability`, false),
    };
  }
  if (type === 'sample') {
    return {
      ...event,
      epoch: expectId(value.epoch, `${label}.epoch`),
      tokens: value.tokens === null ? null : expectInteger(value.tokens, 0, MAX_SAFE_INTEGER, `${label}.tokens`),
      kind: expectEnum(
        value.kind,
        ['canonical_projection_estimate', 'last_usage_plus_tail_estimate', 'unknown'],
        `${label}.kind`,
      ),
      boundary: expectEnum(value.boundary, ['pre_prompt', 'between_turns', 'unsupported'], `${label}.boundary`),
    };
  }
  if (type === 'begin') {
    return {
      ...event,
      epoch: expectId(value.epoch, `${label}.epoch`),
      requestId: expectId(value.requestId, `${label}.requestId`),
    };
  }
  const outcome = expectEnum(value.outcome, ['success', 'error', 'aborted'], `${label}.outcome`);
  const recordId = value.recordId === null ? null : expectId(value.recordId, `${label}.recordId`);
  if ((outcome === 'success' && recordId === null) || (outcome !== 'success' && recordId !== null)) {
    invalidArgument('finished outcome and recordId are inconsistent');
  }
  return {
    ...event,
    epoch: expectId(value.epoch, `${label}.epoch`),
    requestId: expectId(value.requestId, `${label}.requestId`),
    outcome,
    recordId,
  };
}

function halfCeiling(value) {
  return Math.floor(value / 2) + (value % 2);
}

export function reduceCompaction(events) {
  const eventData = cloneStrictData(events);
  expectArray(eventData, 0, 2000, 'events');
  const validatedEvents = eventData.map((event, index) => validateCompactionEvent(event, index));
  const result = {
    epoch: null,
    phase: 'unknown',
    threshold: null,
    lastTokens: null,
    pending: null,
    lastSequence: 0,
    decision: 'none',
    reason: null,
    hostActionExecuted: false,
  };
  if (validatedEvents.length === 0) {
    return result;
  }

  const seenEvents = new Map();
  const usedEpochs = new Set();
  let currentCapability = null;

  for (const event of validatedEvents) {
    const prior = seenEvents.get(event.eventId);
    if (prior !== undefined) {
      if (!structurallyEqual(prior, event)) {
        invalidState('an eventId was reused with different content');
      }
      continue;
    }
    if (event.sequence !== result.lastSequence + 1) {
      invalidState('event sequence must be contiguous and ordered');
    }
    if (result.lastSequence === 0 && event.type !== 'context') {
      invalidState('the first unique event must be context');
    }
    seenEvents.set(event.eventId, event);
    result.lastSequence = event.sequence;
    result.decision = 'none';
    result.reason = null;

    if (event.type === 'context') {
      if (usedEpochs.has(event.epoch)) {
        invalidState('a context epoch cannot be reused');
      }
      usedEpochs.add(event.epoch);
      result.epoch = event.epoch;
      result.phase = 'unknown';
      result.threshold = event.window === null ? null : halfCeiling(event.window);
      result.lastTokens = null;
      currentCapability = event.capability;
      continue;
    }

    if (event.type === 'sample') {
      if (event.epoch !== result.epoch) {
        result.decision = 'ignore_stale';
        result.reason = 'STALE_EPOCH';
        continue;
      }
      if (result.pending !== null) {
        result.decision = 'wait';
        result.reason = 'REQUEST_OUTSTANDING';
        continue;
      }
      if (result.phase === 'blocked') {
        result.decision = 'blocked';
        result.reason = 'REARM_REQUIRED';
        continue;
      }
      if (result.threshold === null || event.tokens === null || event.kind === 'unknown') {
        result.decision = 'unavailable';
        result.reason = 'MEASUREMENT_UNKNOWN';
        result.lastTokens = null;
        if (result.phase !== 'awaiting_fresh_measurement') result.phase = 'unknown';
        continue;
      }
      if (
        currentCapability.availability !== 'supported' ||
        currentCapability.verification !== 'passed' ||
        currentCapability.evidence === null
      ) {
        result.decision = 'unavailable';
        result.reason = 'CAPABILITY_UNVERIFIED';
        continue;
      }
      if (event.boundary === 'unsupported') {
        result.decision = 'unavailable';
        result.reason = 'BOUNDARY_UNSUPPORTED';
        continue;
      }
      result.lastTokens = event.tokens;
      if (result.phase === 'awaiting_fresh_measurement' && event.tokens >= result.threshold) {
        result.phase = 'blocked';
        result.decision = 'blocked';
        result.reason = 'STILL_ABOVE_THRESHOLD';
        continue;
      }
      if (event.tokens < result.threshold) {
        result.phase = 'armed';
        continue;
      }
      result.phase = 'requested';
      result.pending = {
        requestId: event.eventId,
        epoch: event.epoch,
        tokensBefore: event.tokens,
        started: false,
      };
      result.decision = 'request_compaction';
      continue;
    }

    if (event.type === 'begin') {
      if (
        result.pending === null ||
        result.pending.requestId !== event.requestId ||
        result.pending.epoch !== event.epoch ||
        result.pending.started
      ) {
        invalidState('begin must match one unstarted pending request');
      }
      result.pending.started = true;
      if (result.pending.epoch === result.epoch) {
        result.phase = 'compacting';
      } else {
        result.decision = 'wait';
        result.reason = 'PREVIOUS_EPOCH_REQUEST';
      }
      continue;
    }

    if (
      result.pending === null ||
      result.pending.requestId !== event.requestId ||
      result.pending.epoch !== event.epoch ||
      !result.pending.started
    ) {
      invalidState('finished must match one started pending request');
    }
    const finishedCurrentEpoch = result.pending.epoch === result.epoch;
    result.pending = null;
    if (!finishedCurrentEpoch) {
      result.decision = 'ignore_stale';
      result.reason = 'STALE_COMPLETION';
    } else if (event.outcome === 'success') {
      result.phase = 'awaiting_fresh_measurement';
      result.lastTokens = null;
    } else {
      result.phase = 'blocked';
      result.lastTokens = null;
      result.decision = 'blocked';
      result.reason = event.outcome === 'error' ? 'COMPACTION_FAILED' : 'COMPACTION_ABORTED';
    }
  }

  return {
    epoch: result.epoch,
    phase: result.phase,
    threshold: result.threshold,
    lastTokens: result.lastTokens,
    pending: result.pending === null ? null : { ...result.pending },
    lastSequence: result.lastSequence,
    decision: result.decision,
    reason: result.reason,
    hostActionExecuted: false,
  };
}
