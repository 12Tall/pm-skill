import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';

import * as protocol from '../src/host-protocol.js';

const {
  assessConflict,
  assessHold,
  evaluateStart,
  reduceCompaction,
  reduceRun,
  validateTaskEnvelope,
} = protocol;

function envelope(overrides = {}) {
  const base = {
    schemaVersion: 1,
    taskId: 'Task-1',
    runId: 'Run-1',
    attemptId: 'Attempt-1',
    role: 'implementer',
    source: { kind: 'verbatim', reference: 'Synthetic authorization', reconciled: true },
    goal: 'Implement the synthetic protocol.',
    acceptance: 'All synthetic assertions pass.',
    readResources: ['resource:/read'],
    writeResources: ['resource:/write'],
    scopeComplete: true,
    runtime: { revision: 3, host: 'synthetic-host', provider: 'synthetic-provider', model: 'synthetic-model' },
    budget: { toolTimeoutSeconds: 20, taskTimeoutSeconds: 1190, cleanupSeconds: 10, attemptLimit: 1 },
    requiredCapabilities: ['dispatch', 'observe'],
  };
  return {
    ...base,
    ...overrides,
    source: { ...base.source, ...(overrides.source ?? {}) },
    runtime: { ...base.runtime, ...(overrides.runtime ?? {}) },
    budget: { ...base.budget, ...(overrides.budget ?? {}) },
  };
}

function gate(overrides = {}) {
  const base = {
    authorization: { allowed: true, runId: 'Run-1', attemptId: 'Attempt-1', evidence: 'Synthetic approval' },
    runtime: {
      revision: 3,
      state: 'confirmed',
      host: 'synthetic-host',
      provider: 'synthetic-provider',
      model: 'synthetic-model',
      confirmationEvidence: 'Synthetic runtime confirmation',
    },
    capabilities: [
      { name: 'dispatch', availability: 'supported', verification: 'passed', evidence: 'Synthetic dispatch probe' },
      { name: 'observe', availability: 'supported', verification: 'passed', evidence: 'Synthetic observation probe' },
    ],
  };
  return {
    ...base,
    ...overrides,
    authorization: { ...base.authorization, ...(overrides.authorization ?? {}) },
    runtime: { ...base.runtime, ...(overrides.runtime ?? {}) },
    capabilities: overrides.capabilities ?? base.capabilities.map((item) => ({ ...item })),
  };
}

function runEvent(sequence, type, fields = {}) {
  return { eventId: `Event-${sequence}`, sequence, runId: 'Run-1', attemptId: 'Attempt-1', type, ...fields };
}

function completeRunEvents(overrides = {}) {
  return [
    runEvent(1, 'started', { gate: gate() }),
    runEvent(2, 'assistant_end', {
      provider: 'synthetic-provider',
      model: 'synthetic-model',
      stopReason: 'stop',
      ...(overrides.assistant ?? {}),
    }),
    runEvent(3, 'settled', { aborted: false, queuedCount: 0, ...(overrides.settled ?? {}) }),
    runEvent(4, 'process_exit', { exitCode: 0, signal: null, timedOut: false, ...(overrides.exit ?? {}) }),
    runEvent(5, 'artifact', {
      ready: true,
      scopeVerified: true,
      hashesVerified: true,
      evidenceVerified: true,
      blockers: [],
      ...(overrides.artifact ?? {}),
    }),
  ];
}

function contextEvent(sequence, epoch = 'Epoch-1', fields = {}) {
  return {
    eventId: `Compact-${sequence}`,
    sequence,
    type: 'context',
    epoch,
    provider: 'synthetic-provider',
    model: 'synthetic-model',
    window: 101,
    capability: { availability: 'supported', verification: 'passed', evidence: 'Synthetic compaction probe' },
    ...fields,
  };
}

function sampleEvent(sequence, fields = {}) {
  return {
    eventId: `Compact-${sequence}`,
    sequence,
    type: 'sample',
    epoch: 'Epoch-1',
    tokens: 51,
    kind: 'canonical_projection_estimate',
    boundary: 'pre_prompt',
    ...fields,
  };
}

function assertCode(fn, code) {
  assert.throws(fn, (error) => error instanceof Error && error.code === code);
}

test('module exposes exactly six synchronous named APIs and no default export', () => {
  assert.deepEqual(Object.keys(protocol).sort(), [
    'assessConflict',
    'assessHold',
    'evaluateStart',
    'reduceCompaction',
    'reduceRun',
    'validateTaskEnvelope',
  ]);
  for (const value of Object.values(protocol)) assert.equal(typeof value, 'function');
  assert.equal(Object.hasOwn(protocol, 'default'), false);
  assert.equal(validateTaskEnvelope(envelope()) instanceof Promise, false);
});

test('validateTaskEnvelope returns detached ordinary data and leaves input unchanged', () => {
  const input = envelope();
  const before = structuredClone(input);
  const output = validateTaskEnvelope(input);
  assert.deepEqual(input, before);
  assert.deepEqual(output, input);
  assert.equal(Object.getPrototypeOf(output), Object.prototype);
  assert.equal(Object.getPrototypeOf(output.source), Object.prototype);
  assert.notEqual(output, input);
  assert.notEqual(output.source, input.source);
  output.source.reference = 'Changed output only';
  output.readResources.push('resource:/other');
  assert.deepEqual(input, before);
});

test('strict data accepts null-prototype objects but rejects accessors without invoking getters', () => {
  const input = Object.assign(Object.create(null), envelope());
  input.source = Object.assign(Object.create(null), input.source);
  assert.deepEqual(validateTaskEnvelope(input), envelope());

  let getterCalls = 0;
  const withGetter = envelope();
  Object.defineProperty(withGetter, 'goal', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'Must not execute';
    },
  });
  assertCode(() => validateTaskEnvelope(withGetter), 'INVALID_ARGUMENT');
  assert.equal(getterCalls, 0);
});

test('strict data rejects symbols, non-enumerable fields, cycles, sparse arrays and extra array keys', () => {
  const symbolInput = envelope();
  symbolInput[Symbol('extra')] = true;
  assertCode(() => validateTaskEnvelope(symbolInput), 'INVALID_ARGUMENT');

  const hiddenInput = envelope();
  Object.defineProperty(hiddenInput, 'hidden', { value: true, enumerable: false });
  assertCode(() => validateTaskEnvelope(hiddenInput), 'INVALID_ARGUMENT');

  const cyclic = envelope();
  cyclic.source.loop = cyclic;
  assertCode(() => validateTaskEnvelope(cyclic), 'INVALID_ARGUMENT');

  const sparse = envelope();
  sparse.readResources = new Array(1);
  assertCode(() => validateTaskEnvelope(sparse), 'INVALID_ARGUMENT');

  const extraArrayKey = envelope();
  extraArrayKey.readResources.extra = 'not allowed';
  assertCode(() => validateTaskEnvelope(extraArrayKey), 'INVALID_ARGUMENT');
});

test('validateTaskEnvelope enforces exact schema, text, IDs, uniqueness and budgets', () => {
  assertCode(() => validateTaskEnvelope({ ...envelope(), extra: true }), 'INVALID_ARGUMENT');
  assertCode(() => validateTaskEnvelope(envelope({ schemaVersion: 2 })), 'INVALID_ARGUMENT');
  assertCode(() => validateTaskEnvelope(envelope({ taskId: ' bad ' })), 'INVALID_ARGUMENT');
  assertCode(() => validateTaskEnvelope(envelope({ goal: ' padded ' })), 'INVALID_ARGUMENT');
  assertCode(() => validateTaskEnvelope(envelope({ readResources: ['resource:/a', 'resource:/a'] })), 'INVALID_ARGUMENT');
  assertCode(() => validateTaskEnvelope(envelope({ budget: { toolTimeoutSeconds: 21, taskTimeoutSeconds: 20 } })), 'INVALID_ARGUMENT');
  assertCode(() => validateTaskEnvelope(envelope({ budget: { taskTimeoutSeconds: 1191, cleanupSeconds: 10 } })), 'INVALID_ARGUMENT');
  assertCode(() => validateTaskEnvelope(envelope({ budget: { toolTimeoutSeconds: 20000 } })), 'INVALID_ARGUMENT');
});

test('evaluateStart permits only a fully matched, verified gate', () => {
  assert.deepEqual(evaluateStart(envelope(), gate()), { allowed: true, reasons: [], effects: [] });
});

test('evaluateStart collects, deduplicates and sorts every applicable reason', () => {
  const result = evaluateStart(
    envelope({
      source: { reconciled: false },
      scopeComplete: false,
      requiredCapabilities: ['dispatch', 'missing'],
    }),
    gate({
      authorization: { allowed: false, runId: 'Other-Run', attemptId: 'Other-Attempt', evidence: null },
      runtime: {
        revision: 4,
        state: 'revoked',
        host: 'other-host',
        provider: 'other-provider',
        model: 'other-model',
        confirmationEvidence: null,
      },
      capabilities: [{ name: 'dispatch', availability: 'supported', verification: 'failed', evidence: null }],
    }),
  );
  assert.deepEqual(result, {
    allowed: false,
    reasons: [
      'AUTHORIZATION_MISSING',
      'AUTHORIZATION_SCOPE_MISMATCH',
      'CAPABILITY_UNVERIFIED:dispatch',
      'CAPABILITY_UNVERIFIED:missing',
      'HOST_MISMATCH',
      'MODEL_MISMATCH',
      'RUNTIME_NOT_CONFIRMED',
      'RUNTIME_STALE',
      'SCOPE_INCOMPLETE',
      'SOURCE_UNRECONCILED',
    ],
    effects: [],
  });
});

test('evaluateStart strictly validates gate capabilities and does not treat evidence as authentication', () => {
  const duplicate = gate({ capabilities: [gate().capabilities[0], gate().capabilities[0]] });
  assertCode(() => evaluateStart(envelope(), duplicate), 'INVALID_ARGUMENT');
  const unverified = gate({ capabilities: [{ ...gate().capabilities[0], evidence: 'A declaration only' }] });
  const result = evaluateStart(envelope({ requiredCapabilities: ['observe'] }), unverified);
  assert.deepEqual(result.reasons, ['CAPABILITY_UNVERIFIED:observe']);
});

test('reduceRun returns the exact empty observation shape', () => {
  assert.deepEqual(reduceRun(envelope(), []), {
    runId: 'Run-1',
    attemptId: 'Attempt-1',
    status: 'not_started',
    reasons: ['NOT_STARTED'],
    actualModels: [],
    activeToolIds: [],
    lastStopReason: null,
    lastSequence: 0,
    startGate: null,
    productAccepted: false,
    effects: [],
  });
});

test('reduceRun classifies a complete synthetic observation as completed_verified', () => {
  const result = reduceRun(envelope(), completeRunEvents());
  assert.deepEqual(result, {
    runId: 'Run-1',
    attemptId: 'Attempt-1',
    status: 'completed_verified',
    reasons: [],
    actualModels: [{ provider: 'synthetic-provider', model: 'synthetic-model' }],
    activeToolIds: [],
    lastStopReason: 'stop',
    lastSequence: 5,
    startGate: { allowed: true, reasons: [], effects: [] },
    productAccepted: false,
    effects: [],
  });
});

test('reduceRun ignores structurally equivalent duplicate events without changing sequence', () => {
  const started = runEvent(1, 'started', { gate: gate() });
  const duplicate = {
    type: 'started',
    attemptId: 'Attempt-1',
    runId: 'Run-1',
    sequence: 1,
    eventId: 'Event-1',
    gate: gate(),
  };
  const events = [started, duplicate, ...completeRunEvents().slice(1)];
  assert.equal(reduceRun(envelope(), events).lastSequence, 5);

  const changed = structuredClone(duplicate);
  changed.gate.authorization.evidence = 'Different evidence';
  assertCode(() => reduceRun(envelope(), [started, changed]), 'INVALID_STATE');
});

test('reduceRun rejects invalid event schema, first-event errors, gaps, duplicate sequences and identity mismatch', () => {
  assertCode(() => reduceRun(envelope(), [{ ...runEvent(1, 'agent_end'), extra: true }]), 'INVALID_ARGUMENT');
  assertCode(() => reduceRun(envelope(), [runEvent(1, 'agent_end')]), 'INVALID_STATE');
  assertCode(() => reduceRun(envelope(), [runEvent(1, 'started', { gate: gate() }), runEvent(3, 'agent_end')]), 'INVALID_STATE');
  assertCode(
    () => reduceRun(envelope(), [runEvent(1, 'started', { gate: gate() }), { ...runEvent(2, 'agent_end'), sequence: 1 }]),
    'INVALID_STATE',
  );
  assertCode(
    () => reduceRun(envelope(), [runEvent(1, 'started', { gate: gate() }), { ...runEvent(2, 'agent_end'), runId: 'Other-Run' }]),
    'INVALID_STATE',
  );
});

test('reduceRun does not mistake agent_end or OS exit zero for settled model success', () => {
  const events = [
    runEvent(1, 'started', { gate: gate() }),
    runEvent(2, 'assistant_end', { provider: 'synthetic-provider', model: 'synthetic-model', stopReason: 'error' }),
    runEvent(3, 'agent_end'),
    runEvent(4, 'process_exit', { exitCode: 0, signal: null, timedOut: false }),
    runEvent(5, 'artifact', { ready: true, scopeVerified: true, hashesVerified: true, evidenceVerified: true, blockers: [] }),
  ];
  const result = reduceRun(envelope(), events);
  assert.equal(result.status, 'model_failed');
  assert.deepEqual(result.reasons, ['FINAL_MODEL_ERROR', 'FINAL_NOT_STOP', 'MISSING_SETTLED']);
});

test('reduceRun uses the final assistant result: old error can recover and final error overrides old success', () => {
  const recovered = completeRunEvents();
  recovered.splice(1, 0, runEvent(2, 'assistant_end', {
    provider: 'synthetic-provider', model: 'synthetic-model', stopReason: 'error',
  }));
  for (let index = 2; index < recovered.length; index += 1) {
    recovered[index].sequence += 1;
    recovered[index].eventId = `Event-${recovered[index].sequence}`;
  }
  assert.equal(reduceRun(envelope(), recovered).status, 'completed_verified');

  const failed = completeRunEvents({ assistant: { stopReason: 'error' } });
  failed.splice(1, 0, runEvent(2, 'assistant_end', {
    provider: 'synthetic-provider', model: 'synthetic-model', stopReason: 'stop',
  }));
  for (let index = 2; index < failed.length; index += 1) {
    failed[index].sequence += 1;
    failed[index].eventId = `Event-${failed[index].sequence}`;
  }
  const result = reduceRun(envelope(), failed);
  assert.equal(result.status, 'model_failed');
  assert(result.reasons.includes('FINAL_MODEL_ERROR'));
});

test('reduceRun preserves all actual models and reports unexpected routing', () => {
  const events = completeRunEvents();
  events.splice(1, 0, runEvent(2, 'assistant_end', { provider: 'other-provider', model: 'other-model', stopReason: 'stop' }));
  for (let index = 2; index < events.length; index += 1) {
    events[index].sequence += 1;
    events[index].eventId = `Event-${events[index].sequence}`;
  }
  const result = reduceRun(envelope(), events);
  assert.equal(result.status, 'incomplete');
  assert(result.reasons.includes('UNEXPECTED_MODEL'));
  assert.deepEqual(result.actualModels, [
    { provider: 'other-provider', model: 'other-model' },
    { provider: 'synthetic-provider', model: 'synthetic-model' },
  ]);
});

test('reduceRun applies provider, timeout, abort, signal and exit priority without losing reasons', () => {
  const providerEvents = completeRunEvents();
  providerEvents.splice(2, 0, runEvent(3, 'provider_blocked', { evidence: 'Synthetic provider refusal' }));
  for (let index = 3; index < providerEvents.length; index += 1) {
    providerEvents[index].sequence += 1;
    providerEvents[index].eventId = `Event-${providerEvents[index].sequence}`;
  }
  assert.equal(reduceRun(envelope(), providerEvents).status, 'provider_blocked');

  assert.equal(reduceRun(envelope(), completeRunEvents({ exit: { timedOut: true } })).status, 'timed_out');
  assert.equal(reduceRun(envelope(), completeRunEvents({ settled: { aborted: true } })).status, 'cancelled');
  assert.equal(reduceRun(envelope(), completeRunEvents({ exit: { exitCode: null, signal: 'SIGTERM' } })).status, 'process_failed');
  assert.equal(reduceRun(envelope(), completeRunEvents({ exit: { exitCode: 7 } })).status, 'process_failed');
});

test('reduceRun distinguishes findings from incomplete artifact verification', () => {
  const findings = reduceRun(envelope(), completeRunEvents({ artifact: { ready: false, blockers: ['Finding-1'] } }));
  assert.equal(findings.status, 'completed_with_findings');
  assert.deepEqual(findings.reasons, ['BLOCKING_FINDINGS', 'READY_FALSE']);

  const unverified = reduceRun(envelope(), completeRunEvents({ artifact: { hashesVerified: false } }));
  assert.equal(unverified.status, 'incomplete');
  assert.deepEqual(unverified.reasons, ['HASHES_UNVERIFIED']);
});

test('reduceRun tracks interleaved and nested tools by ID and parent ID', () => {
  const events = [
    runEvent(1, 'started', { gate: gate() }),
    runEvent(2, 'tool_start', { toolCallId: 'Tool-A', parentToolCallId: null }),
    runEvent(3, 'tool_start', { toolCallId: 'Tool-B', parentToolCallId: null }),
    runEvent(4, 'tool_start', { toolCallId: 'Tool-C', parentToolCallId: 'Tool-A' }),
    runEvent(5, 'tool_end', { toolCallId: 'Tool-B', isError: false }),
    runEvent(6, 'tool_end', { toolCallId: 'Tool-C', isError: true }),
    runEvent(7, 'tool_end', { toolCallId: 'Tool-A', isError: false }),
    runEvent(8, 'assistant_end', { provider: 'synthetic-provider', model: 'synthetic-model', stopReason: 'stop' }),
    runEvent(9, 'settled', { aborted: false, queuedCount: 0 }),
    runEvent(10, 'process_exit', { exitCode: 0, signal: null, timedOut: false }),
    runEvent(11, 'artifact', { ready: true, scopeVerified: true, hashesVerified: true, evidenceVerified: true, blockers: [] }),
  ];
  const result = reduceRun(envelope(), events);
  assert.equal(result.status, 'completed_with_findings');
  assert.deepEqual(result.reasons, ['TOOL_ERROR']);
  assert.deepEqual(result.activeToolIds, []);

  const parentEndsFirst = events.slice(0, 4).concat(runEvent(5, 'tool_end', { toolCallId: 'Tool-A', isError: false }));
  assertCode(() => reduceRun(envelope(), parentEndsFirst), 'INVALID_STATE');
});

test('reduceRun preserves active tools at settlement and enforces terminal ordering', () => {
  const active = [
    runEvent(1, 'started', { gate: gate() }),
    runEvent(2, 'tool_start', { toolCallId: 'Tool-A', parentToolCallId: null }),
    runEvent(3, 'assistant_end', { provider: 'synthetic-provider', model: 'synthetic-model', stopReason: 'stop' }),
    runEvent(4, 'settled', { aborted: false, queuedCount: 1 }),
    runEvent(5, 'process_exit', { exitCode: 0, signal: null, timedOut: false }),
    runEvent(6, 'artifact', { ready: true, scopeVerified: true, hashesVerified: true, evidenceVerified: true, blockers: [] }),
  ];
  const result = reduceRun(envelope(), active);
  assert.deepEqual(result.activeToolIds, ['Tool-A']);
  assert(result.reasons.includes('ACTIVE_TOOLS'));
  assert(result.reasons.includes('QUEUED_INPUT'));

  assertCode(
    () => reduceRun(envelope(), [
      runEvent(1, 'started', { gate: gate() }),
      runEvent(2, 'settled', { aborted: false, queuedCount: 0 }),
      runEvent(3, 'agent_end'),
    ]),
    'INVALID_STATE',
  );
});

test('assessConflict distinguishes read/read, read/write, write/write and incomplete scope', () => {
  const incoming = envelope({ runId: 'Incoming', readResources: ['resource:/shared-read'], writeResources: ['resource:/shared-write'] });
  const readOnly = envelope({ runId: 'ReadOnly', attemptId: 'Attempt-2', readResources: ['resource:/shared-read'], writeResources: [] });
  const readerOfWrite = envelope({ runId: 'Reader', attemptId: 'Attempt-3', readResources: ['resource:/shared-write'], writeResources: [] });
  const writerOfRead = envelope({ runId: 'Writer', attemptId: 'Attempt-4', readResources: [], writeResources: ['resource:/shared-read'] });
  const unknown = envelope({ runId: 'Unknown', attemptId: 'Attempt-5', readResources: [], writeResources: [], scopeComplete: false });
  const result = assessConflict([readOnly, readerOfWrite, writerOfRead, unknown], incoming);
  assert.deepEqual(result, {
    classification: 'conflict',
    affectedRunIds: ['Reader', 'Unknown', 'Writer'],
    conflicts: [
      { runId: 'Reader', resources: ['resource:/shared-write'] },
      { runId: 'Writer', resources: ['resource:/shared-read'] },
    ],
    unknownRunIds: ['Unknown'],
    effects: [],
  });
  assert.deepEqual(assessConflict([], envelope({ runId: 'Incoming', scopeComplete: false })), {
    classification: 'none', affectedRunIds: [], conflicts: [], unknownRunIds: [], effects: [],
  });
});

test('assessConflict treats duplicate or incoming run identities as INVALID_STATE', () => {
  const active = envelope({ runId: 'Same', attemptId: 'Attempt-2' });
  assertCode(() => assessConflict([active, active], envelope({ runId: 'Incoming' })), 'INVALID_STATE');
  assertCode(() => assessConflict([active], envelope({ runId: 'Same' })), 'INVALID_STATE');
});

test('assessHold reports boundary state without abort, kill or queue-clearing effects', () => {
  assert.deepEqual(assessHold({
    affected: false, capability: 'unknown', acknowledged: false, activeToolCount: 3, queuedInputCount: 4, checkpointValid: false,
  }), { status: 'not_required', reasons: [], effects: [] });
  assert.deepEqual(assessHold({
    affected: true, capability: 'unsupported', acknowledged: true, activeToolCount: 0, queuedInputCount: 0, checkpointValid: true,
  }), { status: 'pause_unavailable', reasons: ['PAUSE_UNAVAILABLE'], effects: [] });
  assert.deepEqual(assessHold({
    affected: true, capability: 'supported', acknowledged: false, activeToolCount: 1, queuedInputCount: 2, checkpointValid: false,
  }), {
    status: 'hold_requested',
    reasons: ['ACK_MISSING', 'ACTIVE_TOOLS', 'CHECKPOINT_INVALID', 'QUEUED_INPUT'],
    effects: [],
  });
  assert.deepEqual(assessHold({
    affected: true, capability: 'supported', acknowledged: true, activeToolCount: 0, queuedInputCount: 0, checkpointValid: true,
  }), { status: 'held_at_boundary', reasons: [], effects: [] });
});

test('reduceCompaction returns the exact empty state and computes exact odd/even/max thresholds', () => {
  assert.deepEqual(reduceCompaction([]), {
    epoch: null,
    phase: 'unknown',
    threshold: null,
    lastTokens: null,
    pending: null,
    lastSequence: 0,
    decision: 'none',
    reason: null,
    hostActionExecuted: false,
  });
  assert.equal(reduceCompaction([contextEvent(1, 'Even', { window: 100 })]).threshold, 50);
  assert.equal(reduceCompaction([contextEvent(1, 'Odd', { window: 101 })]).threshold, 51);
  assert.equal(reduceCompaction([contextEvent(1, 'Max', { window: Number.MAX_SAFE_INTEGER })]).threshold, 4503599627370496);
});

test('reduceCompaction requests on equality and on the first over-limit sample', () => {
  const equal = reduceCompaction([contextEvent(1), sampleEvent(2, { tokens: 51 })]);
  assert.deepEqual(equal.pending, { requestId: 'Compact-2', epoch: 'Epoch-1', tokensBefore: 51, started: false });
  assert.equal(equal.phase, 'requested');
  assert.equal(equal.decision, 'request_compaction');

  const over = reduceCompaction([contextEvent(1), sampleEvent(2, { tokens: 90 })]);
  assert.equal(over.decision, 'request_compaction');
  assert.equal(over.lastTokens, 90);
});

test('reduceCompaction arms below threshold and keeps unknown/null measurement unavailable', () => {
  const armed = reduceCompaction([contextEvent(1), sampleEvent(2, { tokens: 50 })]);
  assert.equal(armed.phase, 'armed');
  assert.equal(armed.decision, 'none');
  assert.equal(armed.lastTokens, 50);

  const unknown = reduceCompaction([contextEvent(1), sampleEvent(2, { tokens: 20, kind: 'unknown' })]);
  assert.equal(unknown.phase, 'unknown');
  assert.equal(unknown.lastTokens, null);
  assert.equal(unknown.reason, 'MEASUREMENT_UNKNOWN');

  const noWindow = reduceCompaction([contextEvent(1, 'Epoch-1', { window: null }), sampleEvent(2, { tokens: 20 })]);
  assert.equal(noWindow.decision, 'unavailable');
  assert.equal(noWindow.reason, 'MEASUREMENT_UNKNOWN');
});

test('reduceCompaction requires verified capability and a supported boundary without consuming samples', () => {
  const capability = reduceCompaction([
    contextEvent(1, 'Epoch-1', { capability: { availability: 'supported', verification: 'failed', evidence: 'Synthetic failure' } }),
    sampleEvent(2, { tokens: 60 }),
  ]);
  assert.equal(capability.reason, 'CAPABILITY_UNVERIFIED');
  assert.equal(capability.lastTokens, null);
  assert.equal(capability.phase, 'unknown');

  const boundary = reduceCompaction([contextEvent(1), sampleEvent(2, { tokens: 60, boundary: 'unsupported' })]);
  assert.equal(boundary.reason, 'BOUNDARY_UNSUPPORTED');
  assert.equal(boundary.lastTokens, null);
});

test('reduceCompaction deduplicates pending requests and requires matching begin/finished events', () => {
  const waiting = reduceCompaction([
    contextEvent(1),
    sampleEvent(2),
    sampleEvent(3, { eventId: 'Compact-3', tokens: 80 }),
  ]);
  assert.equal(waiting.decision, 'wait');
  assert.equal(waiting.reason, 'REQUEST_OUTSTANDING');
  assert.deepEqual(waiting.pending, { requestId: 'Compact-2', epoch: 'Epoch-1', tokensBefore: 51, started: false });

  assertCode(() => reduceCompaction([
    contextEvent(1), sampleEvent(2),
    { eventId: 'Compact-3', sequence: 3, type: 'begin', epoch: 'Epoch-1', requestId: 'Wrong-Request' },
  ]), 'INVALID_STATE');
});

test('reduceCompaction does not automatically retry failed or aborted compaction', () => {
  const failedEvents = [
    contextEvent(1),
    sampleEvent(2),
    { eventId: 'Compact-3', sequence: 3, type: 'begin', epoch: 'Epoch-1', requestId: 'Compact-2' },
    { eventId: 'Compact-4', sequence: 4, type: 'finished', epoch: 'Epoch-1', requestId: 'Compact-2', outcome: 'error', recordId: null },
    sampleEvent(5, { eventId: 'Compact-5', tokens: 80 }),
  ];
  const failed = reduceCompaction(failedEvents);
  assert.equal(failed.phase, 'blocked');
  assert.equal(failed.decision, 'blocked');
  assert.equal(failed.reason, 'REARM_REQUIRED');
  assert.equal(failed.pending, null);

  const aborted = structuredClone(failedEvents.slice(0, 4));
  aborted[3].outcome = 'aborted';
  const abortedResult = reduceCompaction(aborted);
  assert.equal(abortedResult.reason, 'COMPACTION_ABORTED');
});

test('reduceCompaction waits for a fresh measurement and blocks if still at or above threshold', () => {
  const events = [
    contextEvent(1),
    sampleEvent(2),
    { eventId: 'Compact-3', sequence: 3, type: 'begin', epoch: 'Epoch-1', requestId: 'Compact-2' },
    { eventId: 'Compact-4', sequence: 4, type: 'finished', epoch: 'Epoch-1', requestId: 'Compact-2', outcome: 'success', recordId: 'Record-1' },
  ];
  const success = reduceCompaction(events);
  assert.equal(success.phase, 'awaiting_fresh_measurement');
  assert.equal(success.lastTokens, null);
  assert.equal(success.decision, 'none');

  const stillHigh = reduceCompaction([...events, sampleEvent(5, { eventId: 'Compact-5', tokens: 51 })]);
  assert.equal(stillHigh.phase, 'blocked');
  assert.equal(stillHigh.reason, 'STILL_ABOVE_THRESHOLD');

  const lower = reduceCompaction([...events, sampleEvent(5, { eventId: 'Compact-5', tokens: 50 })]);
  assert.equal(lower.phase, 'armed');
  assert.equal(lower.lastTokens, 50);
});

test('reduceCompaction isolates epochs and stale callbacks from current state', () => {
  const events = [
    contextEvent(1),
    sampleEvent(2),
    contextEvent(3, 'Epoch-2', { eventId: 'Compact-3', window: 200 }),
    { eventId: 'Compact-4', sequence: 4, type: 'begin', epoch: 'Epoch-1', requestId: 'Compact-2' },
    { eventId: 'Compact-5', sequence: 5, type: 'finished', epoch: 'Epoch-1', requestId: 'Compact-2', outcome: 'success', recordId: 'Record-1' },
  ];
  const result = reduceCompaction(events);
  assert.equal(result.epoch, 'Epoch-2');
  assert.equal(result.threshold, 100);
  assert.equal(result.phase, 'unknown');
  assert.equal(result.lastTokens, null);
  assert.equal(result.pending, null);
  assert.equal(result.decision, 'ignore_stale');
  assert.equal(result.reason, 'STALE_COMPLETION');

  const staleSample = reduceCompaction([contextEvent(1), contextEvent(2, 'Epoch-2', { eventId: 'Compact-2' }), sampleEvent(3)]);
  assert.equal(staleSample.epoch, 'Epoch-2');
  assert.equal(staleSample.decision, 'ignore_stale');
  assert.equal(staleSample.reason, 'STALE_EPOCH');
});

test('reduceCompaction duplicate events preserve the previous decision and conflicting duplicates fail', () => {
  const context = contextEvent(1);
  const sample = sampleEvent(2);
  const duplicate = { ...sample };
  const result = reduceCompaction([context, sample, duplicate]);
  assert.equal(result.decision, 'request_compaction');
  assert.equal(result.lastSequence, 2);

  const changed = { ...sample, tokens: 52 };
  assertCode(() => reduceCompaction([context, sample, changed]), 'INVALID_STATE');
});

test('reduceCompaction rejects sequence, epoch reuse and finished record inconsistencies precisely', () => {
  assertCode(() => reduceCompaction([sampleEvent(1)]), 'INVALID_STATE');
  assertCode(() => reduceCompaction([contextEvent(1), contextEvent(3, 'Epoch-2')]), 'INVALID_STATE');
  assertCode(() => reduceCompaction([contextEvent(1), contextEvent(2, 'Epoch-1')]), 'INVALID_STATE');
  assertCode(() => reduceCompaction([
    contextEvent(1), sampleEvent(2),
    { eventId: 'Compact-3', sequence: 3, type: 'begin', epoch: 'Epoch-1', requestId: 'Compact-2' },
    { eventId: 'Compact-4', sequence: 4, type: 'finished', epoch: 'Epoch-1', requestId: 'Compact-2', outcome: 'success', recordId: null },
  ]), 'INVALID_ARGUMENT');
});

function hp001DeepObject(depth, leaf = null) {
  let value = leaf;
  for (let index = 0; index < depth; index += 1) value = { extra: value };
  return value;
}

function hp001DeepArray(depth, leaf = null) {
  let value = leaf;
  for (let index = 0; index < depth; index += 1) value = [value];
  return value;
}

test('HP-001 six public APIs classify deeply malformed pure data as INVALID_ARGUMENT', () => {
  const malformed = hp001DeepObject(12000);
  const operations = [
    () => validateTaskEnvelope(malformed),
    () => evaluateStart(envelope(), malformed),
    () => reduceRun(envelope(), [malformed]),
    () => assessConflict([malformed], envelope({ runId: 'Incoming' })),
    () => assessHold(malformed),
    () => reduceCompaction([malformed]),
  ];
  for (const operation of operations) assertCode(operation, 'INVALID_ARGUMENT');
  assert.equal(Object.hasOwn(malformed, 'extra'), true);
});

test('HP-001 iterative strict-data validation handles deep arrays, cycles and accessors without getter calls', () => {
  assertCode(() => assessHold(hp001DeepArray(12000)), 'INVALID_ARGUMENT');

  const cyclicRoot = { extra: null };
  let cyclicTail = cyclicRoot;
  for (let index = 0; index < 12000; index += 1) {
    cyclicTail.extra = { extra: null };
    cyclicTail = cyclicTail.extra;
  }
  cyclicTail.extra = cyclicRoot;
  assertCode(() => reduceCompaction([cyclicRoot]), 'INVALID_ARGUMENT');
  assert.equal(cyclicTail.extra, cyclicRoot);

  let getterCalls = 0;
  const accessorLeaf = {};
  Object.defineProperty(accessorLeaf, 'extra', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return null;
    },
  });
  assertCode(() => evaluateStart(envelope(), hp001DeepObject(12000, accessorLeaf)), 'INVALID_ARGUMENT');
  assert.equal(getterCalls, 0);
});

test('HP-001 keeps shared acyclic input valid, unchanged and deeply detached', () => {
  const sharedResources = ['resource:/shared'];
  const input = envelope({ readResources: sharedResources, writeResources: sharedResources });
  const before = structuredClone(input);
  const output = validateTaskEnvelope(input);

  assert.deepEqual(input, before);
  assert.equal(input.readResources, input.writeResources);
  assert.notEqual(output, input);
  assert.notEqual(output.readResources, sharedResources);
  assert.notEqual(output.writeResources, sharedResources);
  assert.notEqual(output.readResources, output.writeResources);
  output.readResources[0] = 'resource:/changed';
  assert.deepEqual(input, before);
});

test('HP-R1 rejects a 12000-level shared acyclic DAG without exponential cloning', () => {
  let input = null;
  for (let index = 0; index < 12000; index += 1) input = { a: input, b: input };

  assert.throws(
    () => runInNewContext('assessHold(input)', { assessHold, input }, { timeout: 1000 }),
    (error) => error instanceof Error && error.code === 'INVALID_ARGUMENT',
  );
});
