import test from 'node:test';
import assert from 'node:assert/strict';

import * as api from '../src/host-protocol.js';

const {
  validateTaskEnvelope,
  evaluateStart,
  reduceRun,
  assessConflict,
  assessHold,
  reduceCompaction,
} = api;

function task(patch = {}) {
  const value = {
    schemaVersion: 1,
    taskId: 'Task:A',
    runId: 'Run:A',
    attemptId: 'Attempt:A',
    role: 'tester',
    source: { kind: 'verbatim', reference: 'Synthetic source', reconciled: true },
    goal: 'Independently verify the frozen pure protocol.',
    acceptance: 'Every synthetic protocol assertion is deterministic.',
    readResources: ['logical:/read'],
    writeResources: ['logical:/write'],
    scopeComplete: true,
    runtime: { revision: 7, host: 'host-a', provider: 'provider-a', model: 'model-a' },
    budget: { toolTimeoutSeconds: 20, taskTimeoutSeconds: 1190, cleanupSeconds: 10, attemptLimit: 1 },
    requiredCapabilities: ['dispatch', 'observe'],
  };
  return {
    ...value,
    ...patch,
    source: { ...value.source, ...(patch.source ?? {}) },
    runtime: { ...value.runtime, ...(patch.runtime ?? {}) },
    budget: { ...value.budget, ...(patch.budget ?? {}) },
  };
}

function startGate(patch = {}) {
  const value = {
    authorization: { allowed: true, runId: 'Run:A', attemptId: 'Attempt:A', evidence: 'Synthetic authorization' },
    runtime: {
      revision: 7,
      state: 'confirmed',
      host: 'host-a',
      provider: 'provider-a',
      model: 'model-a',
      confirmationEvidence: 'Synthetic configuration confirmation',
    },
    capabilities: [
      { name: 'dispatch', availability: 'supported', verification: 'passed', evidence: 'Synthetic dispatch evidence' },
      { name: 'observe', availability: 'supported', verification: 'passed', evidence: 'Synthetic observe evidence' },
    ],
  };
  return {
    ...value,
    ...patch,
    authorization: { ...value.authorization, ...(patch.authorization ?? {}) },
    runtime: { ...value.runtime, ...(patch.runtime ?? {}) },
    capabilities: patch.capabilities ?? value.capabilities.map((item) => ({ ...item })),
  };
}

function runEvent(sequence, type, fields = {}, eventId = `R:${sequence}`) {
  return { eventId, sequence, runId: 'Run:A', attemptId: 'Attempt:A', type, ...fields };
}

function artifactFields(patch = {}) {
  return {
    ready: true,
    scopeVerified: true,
    hashesVerified: true,
    evidenceVerified: true,
    blockers: [],
    ...patch,
  };
}

function verifiedRun({ gate = startGate(), assistants = [{ provider: 'provider-a', model: 'model-a', stopReason: 'stop' }], settled = {}, exit = {}, artifact = {} } = {}) {
  const events = [runEvent(1, 'started', { gate })];
  for (const assistant of assistants) {
    events.push(runEvent(events.length + 1, 'assistant_end', assistant));
  }
  events.push(runEvent(events.length + 1, 'settled', { aborted: false, queuedCount: 0, ...settled }));
  events.push(runEvent(events.length + 1, 'process_exit', { exitCode: 0, signal: null, timedOut: false, ...exit }));
  events.push(runEvent(events.length + 1, 'artifact', artifactFields(artifact)));
  return events;
}

function context(sequence, patch = {}) {
  return {
    eventId: `C:${sequence}`,
    sequence,
    type: 'context',
    epoch: 'Epoch:A',
    provider: 'provider-a',
    model: 'model-a',
    window: 101,
    capability: { availability: 'supported', verification: 'passed', evidence: 'Synthetic compaction evidence' },
    ...patch,
  };
}

function sample(sequence, patch = {}) {
  return {
    eventId: `C:${sequence}`,
    sequence,
    type: 'sample',
    epoch: 'Epoch:A',
    tokens: 51,
    kind: 'last_usage_plus_tail_estimate',
    boundary: 'between_turns',
    ...patch,
  };
}

function begin(sequence, epoch = 'Epoch:A', requestId = 'C:2') {
  return { eventId: `C:${sequence}`, sequence, type: 'begin', epoch, requestId };
}

function finished(sequence, outcome = 'success', patch = {}) {
  return {
    eventId: `C:${sequence}`,
    sequence,
    type: 'finished',
    epoch: 'Epoch:A',
    requestId: 'C:2',
    outcome,
    recordId: outcome === 'success' ? 'Record:A' : null,
    ...patch,
  };
}

function expectCode(code, operation) {
  assert.throws(operation, (error) => error instanceof Error && error.code === code);
}

function clone(value) {
  return structuredClone(value);
}

function reorderGate(value) {
  return {
    capabilities: value.capabilities.map((capability) => ({
      evidence: capability.evidence,
      verification: capability.verification,
      availability: capability.availability,
      name: capability.name,
    })),
    runtime: {
      confirmationEvidence: value.runtime.confirmationEvidence,
      model: value.runtime.model,
      provider: value.runtime.provider,
      host: value.runtime.host,
      state: value.runtime.state,
      revision: value.runtime.revision,
    },
    authorization: {
      evidence: value.authorization.evidence,
      attemptId: value.authorization.attemptId,
      runId: value.authorization.runId,
      allowed: value.authorization.allowed,
    },
  };
}

function accessorCopy(base, key, getter) {
  const value = { ...base };
  Object.defineProperty(value, key, { enumerable: true, configurable: true, get: getter });
  return value;
}

test('public surface is exactly the six frozen synchronous named exports', () => {
  assert.deepEqual(Object.keys(api).sort(), [
    'assessConflict',
    'assessHold',
    'evaluateStart',
    'reduceCompaction',
    'reduceRun',
    'validateTaskEnvelope',
  ]);
  assert.equal('default' in api, false);
  for (const operation of Object.values(api)) assert.equal(operation.constructor.name, 'Function');
});

test('task envelope accepts exact null-prototype data and returns a deeply detached ordinary copy', () => {
  const input = Object.assign(Object.create(null), task());
  input.source = Object.assign(Object.create(null), input.source);
  input.runtime = Object.assign(Object.create(null), input.runtime);
  input.budget = Object.assign(Object.create(null), input.budget);
  const before = clone(input);
  const output = validateTaskEnvelope(input);
  assert.deepEqual(output, before);
  assert.equal(Object.getPrototypeOf(output), Object.prototype);
  assert.equal(Object.getPrototypeOf(output.source), Object.prototype);
  assert.notEqual(output, input);
  assert.notEqual(output.source, input.source);
  assert.notEqual(output.readResources, input.readResources);
  output.source.reference = 'Changed result';
  output.readResources[0] = 'logical:/changed';
  assert.equal(JSON.stringify(input), JSON.stringify(before));
  assert.equal(Object.getPrototypeOf(input), null);
  assert.equal(Object.getPrototypeOf(input.source), null);
  assert.equal(Object.getPrototypeOf(input.runtime), null);
  assert.equal(Object.getPrototypeOf(input.budget), null);
});

test('task envelope enforces exact ID, resource, text, integer, list and budget boundaries', () => {
  assert.equal(validateTaskEnvelope(task({ taskId: `A${'x'.repeat(79)}` })).taskId.length, 80);
  assert.equal(validateTaskEnvelope(task({ readResources: [`A${'x'.repeat(199)}`] })).readResources[0].length, 200);
  assert.equal(validateTaskEnvelope(task({ goal: 'x'.repeat(2000), acceptance: 'y'.repeat(2000) })).goal.length, 2000);
  assert.equal(validateTaskEnvelope(task({ budget: { toolTimeoutSeconds: 120, taskTimeoutSeconds: 1200, cleanupSeconds: 0 } })).budget.taskTimeoutSeconds, 1200);

  const invalid = [
    task({ schemaVersion: 2 }),
    task({ taskId: `A${'x'.repeat(80)}` }),
    task({ runId: '1bad' }),
    task({ attemptId: 'bad/value' }),
    task({ goal: '' }),
    task({ acceptance: ' padded' }),
    task({ source: { reference: `x\0y` } }),
    task({ readResources: ['logical:?'] }),
    task({ writeResources: ['same', 'same'] }),
    task({ requiredCapabilities: ['Observe', 'Observe'] }),
    task({ runtime: { revision: Number.MAX_SAFE_INTEGER + 1 } }),
    task({ budget: { toolTimeoutSeconds: 121 } }),
    task({ budget: { toolTimeoutSeconds: 21, taskTimeoutSeconds: 20 } }),
    task({ budget: { taskTimeoutSeconds: 1191, cleanupSeconds: 10 } }),
    task({ budget: { attemptLimit: 2 } }),
    { ...task(), extra: true },
  ];
  for (const value of invalid) expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(value));
});

test('strict data rejects hidden, Symbol, accessor, sparse, extra-array and cyclic data without invoking getters', () => {
  let calls = 0;
  const accessor = accessorCopy(task(), 'goal', () => {
    calls += 1;
    return 'Never read';
  });
  expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(accessor));
  assert.equal(calls, 0);

  const hidden = task();
  Object.defineProperty(hidden, 'hidden', { enumerable: false, value: true });
  expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(hidden));

  const symbol = task();
  symbol[Symbol('extra')] = true;
  expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(symbol));

  const sparse = task({ readResources: new Array(2) });
  expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(sparse));

  const arrayExtra = task();
  Object.defineProperty(arrayExtra.writeResources, 'hidden', { enumerable: false, value: 'extra' });
  expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(arrayExtra));

  const arrayAccessor = task();
  let arrayCalls = 0;
  Object.defineProperty(arrayAccessor.requiredCapabilities, '0', {
    enumerable: true,
    configurable: true,
    get() {
      arrayCalls += 1;
      return 'dispatch';
    },
  });
  expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(arrayAccessor));
  assert.equal(arrayCalls, 0);

  const cyclic = task();
  cyclic.runtime.loop = cyclic.runtime;
  expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(cyclic));
});

test('every public entry point applies strict data validation before getters can execute', () => {
  const operations = [];
  let calls = 0;
  operations.push(() => evaluateStart(task(), accessorCopy(startGate(), 'authorization', () => { calls += 1; return {}; })));
  operations.push(() => reduceRun(task(), [accessorCopy(runEvent(1, 'started', { gate: startGate() }), 'gate', () => { calls += 1; return {}; })]));
  operations.push(() => assessConflict([accessorCopy(task({ runId: 'Run:B' }), 'goal', () => { calls += 1; return 'x'; })], task()));
  operations.push(() => assessHold(accessorCopy({ affected: true, capability: 'supported', acknowledged: true, activeToolCount: 0, queuedInputCount: 0, checkpointValid: true }, 'affected', () => { calls += 1; return true; })));
  operations.push(() => reduceCompaction([accessorCopy(context(1), 'window', () => { calls += 1; return 100; })]));
  for (const operation of operations) expectCode('INVALID_ARGUMENT', operation);
  assert.equal(calls, 0);
});

test('evaluateStart allows a summary only when reconciled and never treats it as verbatim', () => {
  const summary = task({ source: { kind: 'summary', reconciled: true, reference: 'Synthetic reconciled summary' } });
  assert.deepEqual(evaluateStart(summary, startGate()), { allowed: true, reasons: [], effects: [] });
  assert.deepEqual(evaluateStart(task({ source: { kind: 'summary', reconciled: false } }), startGate()).reasons, ['SOURCE_UNRECONCILED']);
  assert.equal(summary.source.kind, 'summary');
});

test('evaluateStart reports each independent authorization/runtime/model/source/scope/capability failure in sorted order', () => {
  const scenarios = [
    [task(), startGate({ authorization: { allowed: false } }), ['AUTHORIZATION_MISSING']],
    [task(), startGate({ authorization: { evidence: null } }), ['AUTHORIZATION_MISSING']],
    [task(), startGate({ authorization: { runId: 'Run:B', attemptId: 'Attempt:B' } }), ['AUTHORIZATION_SCOPE_MISMATCH']],
    [task({ scopeComplete: false }), startGate(), ['SCOPE_INCOMPLETE']],
    [task(), startGate({ runtime: { state: 'pending' } }), ['RUNTIME_NOT_CONFIRMED']],
    [task(), startGate({ runtime: { state: 'revoked', confirmationEvidence: null } }), ['RUNTIME_NOT_CONFIRMED']],
    [task(), startGate({ runtime: { revision: 8 } }), ['RUNTIME_STALE']],
    [task(), startGate({ runtime: { host: 'host-b' } }), ['HOST_MISMATCH']],
    [task(), startGate({ runtime: { provider: 'provider-b' } }), ['MODEL_MISMATCH']],
    [task(), startGate({ runtime: { model: 'model-b' } }), ['MODEL_MISMATCH']],
    [task(), startGate({ capabilities: [] }), ['CAPABILITY_UNVERIFIED:dispatch', 'CAPABILITY_UNVERIFIED:observe']],
    [task({ requiredCapabilities: ['dispatch'] }), startGate({ capabilities: [{ name: 'dispatch', availability: 'unknown', verification: 'not_run', evidence: null }] }), ['CAPABILITY_UNVERIFIED:dispatch']],
    [task({ requiredCapabilities: ['dispatch'] }), startGate({ capabilities: [{ name: 'dispatch', availability: 'unsupported', verification: 'passed', evidence: 'claim' }] }), ['CAPABILITY_UNVERIFIED:dispatch']],
    [task({ requiredCapabilities: ['dispatch'] }), startGate({ capabilities: [{ name: 'dispatch', availability: 'supported', verification: 'failed', evidence: 'failure' }] }), ['CAPABILITY_UNVERIFIED:dispatch']],
    [task({ requiredCapabilities: ['dispatch'] }), startGate({ capabilities: [{ name: 'dispatch', availability: 'supported', verification: 'passed', evidence: null }] }), ['CAPABILITY_UNVERIFIED:dispatch']],
  ];
  for (const [envelope, gate, reasons] of scenarios) {
    assert.deepEqual(evaluateStart(envelope, gate), { allowed: false, reasons, effects: [] });
  }

  const all = evaluateStart(
    task({ source: { reconciled: false }, scopeComplete: false, requiredCapabilities: ['dispatch', 'missing'] }),
    startGate({
      authorization: { allowed: false, runId: 'Run:B', attemptId: 'Attempt:B', evidence: null },
      runtime: { revision: 8, state: 'revoked', host: 'host-b', provider: 'provider-b', model: 'model-b', confirmationEvidence: null },
      capabilities: [{ name: 'dispatch', availability: 'supported', verification: 'failed', evidence: null }],
    }),
  );
  assert.deepEqual(all.reasons, [...all.reasons].sort());
  assert.deepEqual(all.reasons, [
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
  ]);
});

test('evaluateStart strictly rejects malformed gates and duplicate capability names', () => {
  expectCode('INVALID_ARGUMENT', () => evaluateStart(task(), { ...startGate(), extra: true }));
  expectCode('INVALID_ARGUMENT', () => evaluateStart(task(), startGate({ capabilities: [startGate().capabilities[0], startGate().capabilities[0]] })));
  expectCode('INVALID_ARGUMENT', () => evaluateStart(task(), startGate({ authorization: { evidence: ' padded ' } })));
});

test('reduceRun returns exact detached empty and verified result shapes without accepting the product', () => {
  assert.deepEqual(reduceRun(task(), []), {
    runId: 'Run:A',
    attemptId: 'Attempt:A',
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
  const events = verifiedRun();
  const before = clone(events);
  const result = reduceRun(task(), events);
  assert.deepEqual(result, {
    runId: 'Run:A',
    attemptId: 'Attempt:A',
    status: 'completed_verified',
    reasons: [],
    actualModels: [{ provider: 'provider-a', model: 'model-a' }],
    activeToolIds: [],
    lastStopReason: 'stop',
    lastSequence: 5,
    startGate: { allowed: true, reasons: [], effects: [] },
    productAccepted: false,
    effects: [],
  });
  result.actualModels[0].model = 'changed';
  assert.deepEqual(events, before);
});

test('reduceRun ignores reordered structurally equivalent copies but rejects changed copies, occupied sequences, gaps and disorder', () => {
  const first = runEvent(1, 'started', { gate: startGate() }, 'Same:1');
  const equivalent = {
    gate: reorderGate(startGate()),
    type: 'started',
    attemptId: 'Attempt:A',
    runId: 'Run:A',
    sequence: 1,
    eventId: 'Same:1',
  };
  const tail = verifiedRun().slice(1);
  const result = reduceRun(task(), [first, equivalent, ...tail]);
  assert.equal(result.lastSequence, 5);

  const changed = clone(equivalent);
  changed.gate.authorization.evidence = 'Different';
  expectCode('INVALID_STATE', () => reduceRun(task(), [first, changed]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [first, runEvent(1, 'agent_end', {}, 'Other:1')]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [first, runEvent(3, 'agent_end')]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [first, runEvent(2, 'agent_end'), runEvent(1, 'agent_end', {}, 'Late:1')]));
});

test('reduceRun distinguishes schema errors from valid-schema state and identity errors', () => {
  expectCode('INVALID_ARGUMENT', () => reduceRun(task(), [{ ...runEvent(1, 'started', { gate: startGate() }), extra: true }]));
  expectCode('INVALID_ARGUMENT', () => reduceRun(task(), [runEvent(1, 'assistant_end', { provider: 'provider-a', model: 'model-a', stopReason: 'future' })]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [runEvent(1, 'agent_end')]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [{ ...runEvent(1, 'started', { gate: startGate() }), runId: 'Run:B' }]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [{ ...runEvent(1, 'started', { gate: startGate() }), attemptId: 'Attempt:B' }]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [runEvent(1, 'started', { gate: startGate() }), runEvent(2, 'started', { gate: startGate() })]));
});

test('reduceRun final assistant controls success while the full actual-model set remains visible', () => {
  const recovered = reduceRun(task(), verifiedRun({ assistants: [
    { provider: 'provider-a', model: 'model-a', stopReason: 'error' },
    { provider: 'provider-a', model: 'model-a', stopReason: 'stop' },
  ] }));
  assert.equal(recovered.status, 'completed_verified');
  assert.equal(recovered.lastStopReason, 'stop');

  const overwritten = reduceRun(task(), verifiedRun({ assistants: [
    { provider: 'provider-a', model: 'model-a', stopReason: 'stop' },
    { provider: 'provider-a', model: 'model-a', stopReason: 'length' },
  ] }));
  assert.equal(overwritten.status, 'model_failed');
  assert.deepEqual(overwritten.reasons, ['FINAL_MODEL_ERROR', 'FINAL_NOT_STOP']);

  const routed = reduceRun(task(), verifiedRun({ assistants: [
    { provider: 'z-provider', model: 'a-model', stopReason: 'stop' },
    { provider: 'provider-a', model: 'model-a', stopReason: 'stop' },
    { provider: 'provider-a', model: 'a-model', stopReason: 'stop' },
  ] }));
  assert.equal(routed.status, 'incomplete');
  assert.deepEqual(routed.reasons, ['UNEXPECTED_MODEL']);
  assert.deepEqual(routed.actualModels, [
    { provider: 'provider-a', model: 'a-model' },
    { provider: 'provider-a', model: 'model-a' },
    { provider: 'z-provider', model: 'a-model' },
  ]);
});

test('reduceRun covers every final stop class and does not treat agent_end as settled', () => {
  const expected = new Map([
    ['toolUse', ['incomplete', ['FINAL_NOT_STOP']]],
    ['unknown', ['incomplete', ['FINAL_NOT_STOP']]],
    ['error', ['model_failed', ['FINAL_MODEL_ERROR', 'FINAL_NOT_STOP']]],
    ['length', ['model_failed', ['FINAL_MODEL_ERROR', 'FINAL_NOT_STOP']]],
    ['aborted', ['cancelled', ['ABORTED', 'FINAL_NOT_STOP']]],
  ]);
  for (const [stopReason, [status, reasons]] of expected) {
    const result = reduceRun(task(), verifiedRun({ assistants: [{ provider: 'provider-a', model: 'model-a', stopReason }] }));
    assert.equal(result.status, status);
    assert.deepEqual(result.reasons, reasons);
  }

  const onlyAgentEnd = reduceRun(task(), [runEvent(1, 'started', { gate: startGate() }), runEvent(2, 'agent_end')]);
  assert.equal(onlyAgentEnd.status, 'incomplete');
  assert.deepEqual(onlyAgentEnd.reasons, ['MISSING_ARTIFACT', 'MISSING_ASSISTANT', 'MISSING_EXIT', 'MISSING_SETTLED']);
});

test('reduceRun status priority is provider, timeout, abort, process, model, incomplete, findings, verified while retaining all reasons', () => {
  const events = [
    runEvent(1, 'started', { gate: startGate({ authorization: { allowed: false } }) }),
    runEvent(2, 'assistant_end', { provider: 'provider-b', model: 'model-b', stopReason: 'error' }),
    runEvent(3, 'provider_blocked', { evidence: 'Synthetic provider block' }),
    runEvent(4, 'settled', { aborted: true, queuedCount: 2 }),
    runEvent(5, 'process_exit', { exitCode: 9, signal: 'SIGTERM', timedOut: true }),
    runEvent(6, 'artifact', artifactFields({ ready: false, scopeVerified: false, hashesVerified: false, evidenceVerified: false, blockers: ['Finding:A'] })),
  ];
  const provider = reduceRun(task(), events);
  assert.equal(provider.status, 'provider_blocked');
  assert.deepEqual(provider.reasons, [...provider.reasons].sort());
  for (const reason of [
    'ABORTED', 'BLOCKING_FINDINGS', 'EVIDENCE_UNVERIFIED', 'EXIT_FAILURE', 'FINAL_MODEL_ERROR', 'FINAL_NOT_STOP',
    'HASHES_UNVERIFIED', 'PROVIDER_BLOCKED', 'QUEUED_INPUT', 'READY_FALSE', 'SCOPE_UNVERIFIED', 'SIGNALLED',
    'START_GATE_DENIED', 'TIMED_OUT', 'UNEXPECTED_MODEL',
  ]) assert(provider.reasons.includes(reason), reason);

  const timeout = reduceRun(task(), verifiedRun({ settled: { aborted: true }, exit: { exitCode: 9, signal: 'SIGTERM', timedOut: true } }));
  assert.equal(timeout.status, 'timed_out');
  const abort = reduceRun(task(), verifiedRun({ assistants: [{ provider: 'provider-a', model: 'model-a', stopReason: 'error' }], settled: { aborted: true }, exit: { exitCode: 9, signal: 'SIGTERM' } }));
  assert.equal(abort.status, 'cancelled');
  const process = reduceRun(task(), verifiedRun({ assistants: [{ provider: 'provider-a', model: 'model-a', stopReason: 'error' }], exit: { exitCode: 9 } }));
  assert.equal(process.status, 'process_failed');
});

test('reduceRun reports missing/false artifact evidence precisely and false artifact cannot be overwritten', () => {
  const noArtifactEvents = verifiedRun().slice(0, -1);
  assert.deepEqual(reduceRun(task(), noArtifactEvents).reasons, ['MISSING_ARTIFACT']);

  const findings = reduceRun(task(), verifiedRun({ artifact: { ready: false, blockers: ['Finding:A'] } }));
  assert.equal(findings.status, 'completed_with_findings');
  assert.deepEqual(findings.reasons, ['BLOCKING_FINDINGS', 'READY_FALSE']);

  const falseClaims = reduceRun(task(), verifiedRun({ artifact: { scopeVerified: false, hashesVerified: false, evidenceVerified: false } }));
  assert.equal(falseClaims.status, 'incomplete');
  assert.deepEqual(falseClaims.reasons, ['EVIDENCE_UNVERIFIED', 'HASHES_UNVERIFIED', 'SCOPE_UNVERIFIED']);

  const twice = verifiedRun({ artifact: { ready: false } });
  twice.push(runEvent(6, 'artifact', artifactFields()));
  expectCode('INVALID_STATE', () => reduceRun(task(), twice));
});

test('reduceRun process exit reasons include missing-null exit, timeout, signal and nonzero code independently', () => {
  assert.deepEqual(reduceRun(task(), verifiedRun({ exit: { exitCode: null, signal: null } })).reasons, ['MISSING_EXIT']);
  assert.deepEqual(reduceRun(task(), verifiedRun({ exit: { exitCode: null, signal: null, timedOut: true } })).reasons, ['MISSING_EXIT', 'TIMED_OUT']);
  assert.deepEqual(reduceRun(task(), verifiedRun({ exit: { exitCode: null, signal: 'SIGKILL' } })).reasons, ['SIGNALLED']);
  assert.deepEqual(reduceRun(task(), verifiedRun({ exit: { exitCode: 4 } })).reasons, ['EXIT_FAILURE']);
});

test('reduceRun supports independent parallel and nested tools but rejects reuse, bad parents and parent-first completion', () => {
  const events = [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'tool_start', { toolCallId: 'Tool:A', parentToolCallId: null }),
    runEvent(3, 'tool_start', { toolCallId: 'Tool:B', parentToolCallId: null }),
    runEvent(4, 'tool_start', { toolCallId: 'Tool:C', parentToolCallId: 'Tool:A' }),
    runEvent(5, 'tool_end', { toolCallId: 'Tool:B', isError: false }),
    runEvent(6, 'tool_end', { toolCallId: 'Tool:C', isError: true }),
    runEvent(7, 'tool_end', { toolCallId: 'Tool:A', isError: false }),
    runEvent(8, 'assistant_end', { provider: 'provider-a', model: 'model-a', stopReason: 'stop' }),
    runEvent(9, 'settled', { aborted: false, queuedCount: 0 }),
    runEvent(10, 'process_exit', { exitCode: 0, signal: null, timedOut: false }),
    runEvent(11, 'artifact', artifactFields()),
  ];
  const result = reduceRun(task(), events);
  assert.equal(result.status, 'completed_with_findings');
  assert.deepEqual(result.reasons, ['TOOL_ERROR']);

  expectCode('INVALID_STATE', () => reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'tool_start', { toolCallId: 'Tool:A', parentToolCallId: null }),
    runEvent(3, 'tool_start', { toolCallId: 'Tool:A', parentToolCallId: null }),
  ]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'tool_start', { toolCallId: 'Tool:A', parentToolCallId: 'Tool:A' }),
  ]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'tool_start', { toolCallId: 'Tool:B', parentToolCallId: 'Missing' }),
  ]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'tool_end', { toolCallId: 'Missing', isError: false }),
  ]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'tool_start', { toolCallId: 'Tool:A', parentToolCallId: null }),
    runEvent(3, 'tool_start', { toolCallId: 'Tool:C', parentToolCallId: 'Tool:A' }),
    runEvent(4, 'tool_end', { toolCallId: 'Tool:A', isError: false }),
  ]));
});

test('reduceRun retains active tools/queue at settlement and enforces all terminal-event restrictions', () => {
  const active = reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'tool_start', { toolCallId: 'Tool:A', parentToolCallId: null }),
    runEvent(3, 'assistant_end', { provider: 'provider-a', model: 'model-a', stopReason: 'stop' }),
    runEvent(4, 'settled', { aborted: false, queuedCount: 1 }),
    runEvent(5, 'process_exit', { exitCode: 0, signal: null, timedOut: false }),
    runEvent(6, 'artifact', artifactFields()),
  ]);
  assert.deepEqual(active.activeToolIds, ['Tool:A']);
  assert.deepEqual(active.reasons, ['ACTIVE_TOOLS', 'QUEUED_INPUT']);

  expectCode('INVALID_STATE', () => reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'settled', { aborted: false, queuedCount: 0 }),
    runEvent(3, 'tool_end', { toolCallId: 'Tool:A', isError: false }),
  ]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'process_exit', { exitCode: 0, signal: null, timedOut: false }),
    runEvent(3, 'settled', { aborted: false, queuedCount: 0 }),
  ]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'settled', { aborted: false, queuedCount: 0 }),
    runEvent(3, 'settled', { aborted: false, queuedCount: 0 }),
  ]));
  expectCode('INVALID_STATE', () => reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'process_exit', { exitCode: 0, signal: null, timedOut: false }),
    runEvent(3, 'process_exit', { exitCode: 0, signal: null, timedOut: false }),
  ]));
});

test('assessConflict handles read/read, read/write, write/write, dual-mode and unknown scope across multiple runs', () => {
  const incoming = task({
    runId: 'Incoming',
    readResources: ['logical:/read-only', 'logical:/active-write'],
    writeResources: ['logical:/incoming-write', 'logical:/dual'],
  });
  const active = [
    task({ runId: 'ReadRead', attemptId: 'B1', readResources: ['logical:/read-only'], writeResources: [] }),
    task({ runId: 'WriteRead', attemptId: 'B2', readResources: [], writeResources: ['logical:/read-only'] }),
    task({ runId: 'ReadWrite', attemptId: 'B3', readResources: ['logical:/incoming-write'], writeResources: [] }),
    task({ runId: 'WriteWrite', attemptId: 'B4', readResources: [], writeResources: ['logical:/incoming-write'] }),
    task({ runId: 'ActiveWrite', attemptId: 'B5', readResources: [], writeResources: ['logical:/active-write'] }),
    task({ runId: 'Dual', attemptId: 'B6', readResources: ['logical:/dual'], writeResources: ['logical:/dual'] }),
    task({ runId: 'Unknown', attemptId: 'B7', readResources: [], writeResources: [], scopeComplete: false }),
    task({ runId: 'Unrelated', attemptId: 'B8', readResources: ['logical:/else'], writeResources: [] }),
  ];
  const result = assessConflict(active, incoming);
  assert.equal(result.classification, 'conflict');
  assert.deepEqual(result.affectedRunIds, ['ActiveWrite', 'Dual', 'ReadWrite', 'Unknown', 'WriteRead', 'WriteWrite']);
  assert.deepEqual(result.unknownRunIds, ['Unknown']);
  assert.deepEqual(result.conflicts, [
    { runId: 'ActiveWrite', resources: ['logical:/active-write'] },
    { runId: 'Dual', resources: ['logical:/dual'] },
    { runId: 'ReadWrite', resources: ['logical:/incoming-write'] },
    { runId: 'WriteRead', resources: ['logical:/read-only'] },
    { runId: 'WriteWrite', resources: ['logical:/incoming-write'] },
  ]);
  assert.deepEqual(result.effects, []);
});

test('assessConflict keeps logical IDs literal, preserves unknown with known conflict, and empty active remains none', () => {
  const literal = assessConflict(
    [task({ runId: 'Literal', attemptId: 'B1', readResources: [], writeResources: ['logical:/a/../b'] })],
    task({ runId: 'Incoming', readResources: ['logical:/b'], writeResources: [] }),
  );
  assert.equal(literal.classification, 'none');

  const both = assessConflict(
    [task({ runId: 'Both', attemptId: 'B2', readResources: [], writeResources: ['logical:/shared'], scopeComplete: false })],
    task({ runId: 'Incoming', readResources: ['logical:/shared'], writeResources: [] }),
  );
  assert.deepEqual(both.unknownRunIds, ['Both']);
  assert.deepEqual(both.conflicts, [{ runId: 'Both', resources: ['logical:/shared'] }]);
  assert.deepEqual(both.affectedRunIds, ['Both']);

  assert.deepEqual(assessConflict([], task({ runId: 'Incoming', scopeComplete: false })), {
    classification: 'none', affectedRunIds: [], conflicts: [], unknownRunIds: [], effects: [],
  });
});

test('assessConflict rejects excessive/duplicate/incoming run identities as state conflicts', () => {
  const duplicate = task({ runId: 'Duplicate', attemptId: 'B1' });
  expectCode('INVALID_STATE', () => assessConflict([duplicate, clone(duplicate)], task({ runId: 'Incoming' })));
  expectCode('INVALID_STATE', () => assessConflict([duplicate], task({ runId: 'Duplicate' })));
  expectCode('INVALID_ARGUMENT', () => assessConflict(Array.from({ length: 33 }, (_, index) => task({ runId: `Run:${index}`, attemptId: `Attempt:${index}` })), task({ runId: 'Incoming' })));
});

test('assessHold reaches held_at_boundary only with every condition and never emits cancellation effects', () => {
  assert.deepEqual(assessHold({ affected: false, capability: 'unknown', acknowledged: false, activeToolCount: 9, queuedInputCount: 9, checkpointValid: false }), {
    status: 'not_required', reasons: [], effects: [],
  });
  for (const capability of ['unknown', 'unsupported']) {
    assert.deepEqual(assessHold({ affected: true, capability, acknowledged: true, activeToolCount: 0, queuedInputCount: 0, checkpointValid: true }), {
      status: 'pause_unavailable', reasons: ['PAUSE_UNAVAILABLE'], effects: [],
    });
  }
  assert.deepEqual(assessHold({ affected: true, capability: 'supported', acknowledged: false, activeToolCount: 1, queuedInputCount: 2, checkpointValid: false }), {
    status: 'hold_requested', reasons: ['ACK_MISSING', 'ACTIVE_TOOLS', 'CHECKPOINT_INVALID', 'QUEUED_INPUT'], effects: [],
  });
  assert.deepEqual(assessHold({ affected: true, capability: 'supported', acknowledged: true, activeToolCount: 0, queuedInputCount: 0, checkpointValid: true }), {
    status: 'held_at_boundary', reasons: [], effects: [],
  });
});

test('reduceCompaction exact empty shape and safe odd/even/maximum thresholds never execute a host action', () => {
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
  assert.equal(reduceCompaction([context(1, { window: 100 })]).threshold, 50);
  assert.equal(reduceCompaction([context(1, { window: 101 })]).threshold, 51);
  assert.equal(reduceCompaction([context(1, { window: Number.MAX_SAFE_INTEGER })]).threshold, 4503599627370496);
});

test('reduceCompaction arms below threshold and requests exactly once at equality or initial excess', () => {
  const below = reduceCompaction([context(1), sample(2, { tokens: 50 })]);
  assert.deepEqual({ phase: below.phase, lastTokens: below.lastTokens, decision: below.decision, pending: below.pending }, {
    phase: 'armed', lastTokens: 50, decision: 'none', pending: null,
  });
  for (const tokens of [51, 900]) {
    const requested = reduceCompaction([context(1), sample(2, { tokens })]);
    assert.equal(requested.phase, 'requested');
    assert.equal(requested.decision, 'request_compaction');
    assert.deepEqual(requested.pending, { requestId: 'C:2', epoch: 'Epoch:A', tokensBefore: tokens, started: false });
    const waiting = reduceCompaction([context(1), sample(2, { tokens }), sample(3, { tokens: tokens + 1 })]);
    assert.equal(waiting.decision, 'wait');
    assert.equal(waiting.reason, 'REQUEST_OUTSTANDING');
    assert.deepEqual(waiting.pending, requested.pending);
  }
});

test('reduceCompaction unknown measurement, capability and boundary follow priority without consuming valid state', () => {
  const unknownCases = [
    [context(1, { window: null }), sample(2, { tokens: 10 }), 'MEASUREMENT_UNKNOWN'],
    [context(1), sample(2, { tokens: null }), 'MEASUREMENT_UNKNOWN'],
    [context(1), sample(2, { kind: 'unknown' }), 'MEASUREMENT_UNKNOWN'],
    [context(1, { capability: { availability: 'unknown', verification: 'not_run', evidence: null } }), sample(2), 'CAPABILITY_UNVERIFIED'],
    [context(1, { capability: { availability: 'unsupported', verification: 'passed', evidence: 'claim' } }), sample(2, { boundary: 'unsupported' }), 'CAPABILITY_UNVERIFIED'],
    [context(1), sample(2, { boundary: 'unsupported' }), 'BOUNDARY_UNSUPPORTED'],
  ];
  for (const [first, second, reason] of unknownCases) {
    const result = reduceCompaction([first, second]);
    assert.equal(result.decision, 'unavailable');
    assert.equal(result.reason, reason);
    assert.equal(result.lastTokens, null);
    assert.equal(result.phase, 'unknown');
  }
});

test('reduceCompaction enforces begin/finished matching and record outcome schemas', () => {
  expectCode('INVALID_STATE', () => reduceCompaction([context(1), begin(2)]));
  expectCode('INVALID_STATE', () => reduceCompaction([context(1), sample(2), begin(3, 'Epoch:A', 'Wrong') ]));
  expectCode('INVALID_STATE', () => reduceCompaction([context(1), sample(2), begin(3), begin(4)]));
  expectCode('INVALID_STATE', () => reduceCompaction([context(1), sample(2), finished(3)]));
  expectCode('INVALID_STATE', () => reduceCompaction([context(1), sample(2), begin(3), finished(4, 'success', { requestId: 'Wrong' })]));
  expectCode('INVALID_ARGUMENT', () => reduceCompaction([context(1), sample(2), begin(3), finished(4, 'success', { recordId: null })]));
  expectCode('INVALID_ARGUMENT', () => reduceCompaction([context(1), sample(2), begin(3), finished(4, 'error', { recordId: 'Record:A' })]));
});

test('reduceCompaction failure and abort block without retry, while success requires a fresh measurement', () => {
  for (const [outcome, firstReason] of [['error', 'COMPACTION_FAILED'], ['aborted', 'COMPACTION_ABORTED']]) {
    const failed = reduceCompaction([context(1), sample(2), begin(3), finished(4, outcome)]);
    assert.deepEqual({ phase: failed.phase, pending: failed.pending, lastTokens: failed.lastTokens, decision: failed.decision, reason: failed.reason }, {
      phase: 'blocked', pending: null, lastTokens: null, decision: 'blocked', reason: firstReason,
    });
    const noRetry = reduceCompaction([context(1), sample(2), begin(3), finished(4, outcome), sample(5, { tokens: 80 })]);
    assert.equal(noRetry.reason, 'REARM_REQUIRED');
    assert.equal(noRetry.pending, null);
  }

  const successful = [context(1), sample(2), begin(3), finished(4, 'success')];
  const waiting = reduceCompaction(successful);
  assert.equal(waiting.phase, 'awaiting_fresh_measurement');
  assert.equal(waiting.lastTokens, null);
  assert.equal(waiting.pending, null);

  const unknown = reduceCompaction([...successful, sample(5, { tokens: null })]);
  assert.equal(unknown.phase, 'awaiting_fresh_measurement');
  assert.equal(unknown.reason, 'MEASUREMENT_UNKNOWN');
  assert.equal(unknown.pending, null);

  const stillHigh = reduceCompaction([...successful, sample(5, { tokens: 51 })]);
  assert.equal(stillHigh.phase, 'blocked');
  assert.equal(stillHigh.reason, 'STILL_ABOVE_THRESHOLD');
  assert.equal(stillHigh.pending, null);

  const lowered = reduceCompaction([...successful, sample(5, { tokens: 50 })]);
  assert.equal(lowered.phase, 'armed');
  assert.equal(lowered.lastTokens, 50);
});

test('reduceCompaction preserves an old pending request across a new epoch and isolates old begin/completion', () => {
  const switched = [
    context(1),
    sample(2),
    context(3, { eventId: 'C:3', epoch: 'Epoch:B', window: 200 }),
  ];
  const retained = reduceCompaction(switched);
  assert.equal(retained.epoch, 'Epoch:B');
  assert.equal(retained.threshold, 100);
  assert.equal(retained.phase, 'unknown');
  assert.deepEqual(retained.pending, { requestId: 'C:2', epoch: 'Epoch:A', tokensBefore: 51, started: false });

  const oldBegin = reduceCompaction([...switched, begin(4)]);
  assert.equal(oldBegin.phase, 'unknown');
  assert.equal(oldBegin.decision, 'wait');
  assert.equal(oldBegin.reason, 'PREVIOUS_EPOCH_REQUEST');
  assert.equal(oldBegin.pending.started, true);

  const oldFinished = reduceCompaction([...switched, begin(4), finished(5)]);
  assert.equal(oldFinished.epoch, 'Epoch:B');
  assert.equal(oldFinished.phase, 'unknown');
  assert.equal(oldFinished.lastTokens, null);
  assert.equal(oldFinished.pending, null);
  assert.equal(oldFinished.decision, 'ignore_stale');
  assert.equal(oldFinished.reason, 'STALE_COMPLETION');

  const currentSampleWhileOldPending = reduceCompaction([...switched, sample(4, { eventId: 'C:4', epoch: 'Epoch:B', tokens: 120 })]);
  assert.equal(currentSampleWhileOldPending.decision, 'wait');
  assert.equal(currentSampleWhileOldPending.reason, 'REQUEST_OUTSTANDING');
});

test('reduceCompaction stale samples, duplicate equivalence, sequence conflicts and epoch reuse are deterministic', () => {
  const stale = reduceCompaction([
    context(1),
    context(2, { eventId: 'C:2', epoch: 'Epoch:B', window: 200 }),
    sample(3, { epoch: 'Epoch:A', tokens: 500 }),
  ]);
  assert.equal(stale.epoch, 'Epoch:B');
  assert.equal(stale.decision, 'ignore_stale');
  assert.equal(stale.reason, 'STALE_EPOCH');
  assert.equal(stale.lastTokens, null);

  const first = context(1);
  const second = sample(2);
  const reorderedDuplicate = {
    boundary: second.boundary,
    kind: second.kind,
    tokens: second.tokens,
    epoch: second.epoch,
    type: second.type,
    sequence: second.sequence,
    eventId: second.eventId,
  };
  const duplicate = reduceCompaction([first, second, reorderedDuplicate]);
  assert.equal(duplicate.lastSequence, 2);
  assert.equal(duplicate.decision, 'request_compaction');

  expectCode('INVALID_STATE', () => reduceCompaction([first, second, { ...second, tokens: 52 }]));
  expectCode('INVALID_STATE', () => reduceCompaction([first, { ...sample(2), eventId: 'Other', sequence: 1 }]));
  expectCode('INVALID_STATE', () => reduceCompaction([first, sample(3)]));
  expectCode('INVALID_STATE', () => reduceCompaction([sample(1)]));
  expectCode('INVALID_STATE', () => reduceCompaction([context(1), context(2, { eventId: 'C:2', epoch: 'Epoch:A' })]));
});

function deepMalformedObject(depth, leaf = null) {
  let value = leaf;
  for (let index = 0; index < depth; index += 1) value = { extra: value };
  return value;
}

function deepMalformedArray(depth, leaf = null) {
  let value = leaf;
  for (let index = 0; index < depth; index += 1) value = [value];
  return value;
}

function expectNonRangeCode(code, operation) {
  let caught = null;
  try {
    operation();
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof Error);
  assert.equal(caught instanceof RangeError, false);
  assert.equal(caught.code, code);
}

test('T-047 HP-001: all six APIs reject 12000-level malformed objects and arrays without RangeError', () => {
  for (const malformed of [deepMalformedObject(12000), deepMalformedArray(12000)]) {
    const list = Array.isArray(malformed) ? malformed : [malformed];
    const operations = [
      () => validateTaskEnvelope(malformed),
      () => evaluateStart(task(), malformed),
      () => reduceRun(task(), list),
      () => assessConflict(list, task({ runId: 'Incoming' })),
      () => assessHold(malformed),
      () => reduceCompaction(list),
    ];
    for (const operation of operations) expectNonRangeCode('INVALID_ARGUMENT', operation);
  }
});

test('T-047 HP-001: deep cycles/accessors are safe and shared legal input stays unchanged and detached', () => {
  const cyclicRoot = { extra: null };
  let cyclicTail = cyclicRoot;
  for (let index = 0; index < 12000; index += 1) {
    cyclicTail.extra = { extra: null };
    cyclicTail = cyclicTail.extra;
  }
  cyclicTail.extra = cyclicRoot;
  expectNonRangeCode('INVALID_ARGUMENT', () => assessHold(cyclicRoot));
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
  expectNonRangeCode('INVALID_ARGUMENT', () => evaluateStart(task(), deepMalformedObject(12000, accessorLeaf)));
  assert.equal(getterCalls, 0);

  const sharedResources = ['logical:/shared'];
  const input = task({ readResources: sharedResources, writeResources: sharedResources });
  const before = clone(input);
  const output = validateTaskEnvelope(input);
  assert.deepEqual(input, before);
  assert.equal(input.readResources, input.writeResources);
  assert.notEqual(output.readResources, sharedResources);
  assert.notEqual(output.writeResources, sharedResources);
  assert.notEqual(output.readResources, output.writeResources);
  output.readResources[0] = 'logical:/changed';
  assert.deepEqual(input, before);
});

test('task envelope covers remaining exact enums, text/list maxima, booleans and case-sensitive uniqueness', () => {
  const maximum = task({
    role: 'implementer',
    source: { kind: 'summary', reference: 's'.repeat(2000), reconciled: false },
    goal: 'g'.repeat(2000),
    acceptance: 'a'.repeat(2000),
    readResources: Array.from({ length: 100 }, (_, index) => `Read:/${index}`),
    writeResources: Array.from({ length: 100 }, (_, index) => `Write:/${index}`),
    scopeComplete: false,
    runtime: { revision: Number.MAX_SAFE_INTEGER, host: 'h'.repeat(300), provider: 'p'.repeat(300), model: 'm'.repeat(300) },
    budget: { toolTimeoutSeconds: 120, taskTimeoutSeconds: 1200, cleanupSeconds: 0, attemptLimit: 1 },
    requiredCapabilities: Array.from({ length: 16 }, (_, index) => `Cap:${index}`),
  });
  assert.deepEqual(validateTaskEnvelope(maximum), maximum);
  assert.deepEqual(validateTaskEnvelope(task({ requiredCapabilities: ['Observe', 'observe'] })).requiredCapabilities, ['Observe', 'observe']);

  const invalid = [
    task({ role: 'worker' }),
    task({ source: { kind: 'future' } }),
    task({ source: { reference: 's'.repeat(2001) } }),
    task({ source: { reconciled: 1 } }),
    task({ goal: 'g'.repeat(2001) }),
    task({ acceptance: 'a\0b' }),
    task({ readResources: Array.from({ length: 101 }, (_, index) => `Read:/${index}`) }),
    task({ writeResources: Array.from({ length: 101 }, (_, index) => `Write:/${index}`) }),
    task({ scopeComplete: 1 }),
    task({ runtime: { revision: 0 } }),
    task({ runtime: { host: 'h'.repeat(301) } }),
    task({ runtime: { provider: '' } }),
    task({ runtime: { model: ' padded ' } }),
    task({ budget: { cleanupSeconds: 11 } }),
    task({ requiredCapabilities: Array.from({ length: 17 }, (_, index) => `Cap:${index}`) }),
  ];
  for (const value of invalid) expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(value));
});

test('event-list limits count duplicate copies and malformed schema keeps INVALID_ARGUMENT precedence', () => {
  const started = runEvent(1, 'started', { gate: startGate() }, 'Duplicate:Run');
  const runDuplicates = Array.from({ length: 2000 }, () => clone(started));
  const runResult = reduceRun(task(), runDuplicates);
  assert.equal(runResult.lastSequence, 1);
  assert.equal(runResult.status, 'incomplete');
  expectCode('INVALID_ARGUMENT', () => reduceRun(task(), [...runDuplicates, clone(started)]));

  const firstContext = context(1, { eventId: 'Duplicate:Context' });
  const compactionDuplicates = Array.from({ length: 2000 }, () => clone(firstContext));
  const compactionResult = reduceCompaction(compactionDuplicates);
  assert.equal(compactionResult.lastSequence, 1);
  assert.equal(compactionResult.epoch, 'Epoch:A');
  expectCode('INVALID_ARGUMENT', () => reduceCompaction([...compactionDuplicates, clone(firstContext)]));

  expectCode('INVALID_ARGUMENT', () => reduceRun(task(), [runEvent(1, 'agent_end'), {}]));
  expectCode('INVALID_ARGUMENT', () => reduceCompaction([sample(1), {}]));
});

test('run replay accepts every contracted artifact position and retains denied starts/provider blocks', () => {
  const artifactBeforeTerminal = [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'artifact', artifactFields()),
    runEvent(3, 'assistant_end', { provider: 'provider-a', model: 'model-a', stopReason: 'stop' }),
    runEvent(4, 'settled', { aborted: false, queuedCount: 0 }),
    runEvent(5, 'process_exit', { exitCode: 0, signal: null, timedOut: false }),
  ];
  assert.equal(reduceRun(task(), artifactBeforeTerminal).status, 'completed_verified');

  const artifactBetweenTerminalEvents = [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'assistant_end', { provider: 'provider-a', model: 'model-a', stopReason: 'stop' }),
    runEvent(3, 'settled', { aborted: false, queuedCount: 0 }),
    runEvent(4, 'artifact', artifactFields()),
    runEvent(5, 'process_exit', { exitCode: 0, signal: null, timedOut: false }),
  ];
  assert.equal(reduceRun(task(), artifactBetweenTerminalEvents).status, 'completed_verified');

  const denied = reduceRun(task(), verifiedRun({ gate: startGate({ authorization: { allowed: false } }) }));
  assert.equal(denied.status, 'incomplete');
  assert.deepEqual(denied.reasons, ['START_GATE_DENIED']);
  assert.deepEqual(denied.startGate, { allowed: false, reasons: ['AUTHORIZATION_MISSING'], effects: [] });

  const blockedThenStopped = [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'provider_blocked', { evidence: 'Synthetic provider block' }),
    runEvent(3, 'assistant_end', { provider: 'provider-a', model: 'model-a', stopReason: 'stop' }),
    runEvent(4, 'settled', { aborted: false, queuedCount: 0 }),
    runEvent(5, 'process_exit', { exitCode: 0, signal: null, timedOut: false }),
    runEvent(6, 'artifact', artifactFields()),
  ];
  const blocked = reduceRun(task(), blockedThenStopped);
  assert.equal(blocked.status, 'provider_blocked');
  assert.deepEqual(blocked.reasons, ['PROVIDER_BLOCKED']);
});

test('duplicate event equivalence preserves array order and all output ordering uses default string order', () => {
  const firstArtifact = runEvent(2, 'artifact', artifactFields({ blockers: ['Finding:A', 'Finding:B'] }), 'Artifact:Same');
  const reorderedArtifact = runEvent(2, 'artifact', artifactFields({ blockers: ['Finding:B', 'Finding:A'] }), 'Artifact:Same');
  expectCode('INVALID_STATE', () => reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    firstArtifact,
    reorderedArtifact,
  ]));

  const active = reduceRun(task(), [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'tool_start', { toolCallId: 'z', parentToolCallId: null }),
    runEvent(3, 'tool_start', { toolCallId: 'A', parentToolCallId: null }),
  ]);
  assert.deepEqual(active.activeToolIds, ['A', 'z']);
});

test('incoming incomplete scope marks every active run unknown while preserving known conflicts', () => {
  const result = assessConflict([
    task({ runId: 'Run:B', attemptId: 'Attempt:B', readResources: [], writeResources: ['logical:/shared'] }),
    task({ runId: 'Run:C', attemptId: 'Attempt:C', readResources: ['logical:/else'], writeResources: [] }),
  ], task({ runId: 'Incoming', readResources: ['logical:/shared'], writeResources: [], scopeComplete: false }));
  assert.deepEqual(result, {
    classification: 'conflict',
    affectedRunIds: ['Run:B', 'Run:C'],
    conflicts: [{ runId: 'Run:B', resources: ['logical:/shared'] }],
    unknownRunIds: ['Run:B', 'Run:C'],
    effects: [],
  });
});

test('hold validation is exact even when no hold is required and accepts declared count maxima', () => {
  const base = { affected: false, capability: 'unknown', acknowledged: false, activeToolCount: 0, queuedInputCount: 0, checkpointValid: false };
  for (const invalid of [
    { ...base, extra: true },
    { ...base, affected: 0 },
    { ...base, capability: 'future' },
    { ...base, acknowledged: 1 },
    { ...base, activeToolCount: 10001 },
    { ...base, queuedInputCount: -1 },
    { ...base, checkpointValid: null },
  ]) expectCode('INVALID_ARGUMENT', () => assessHold(invalid));

  assert.deepEqual(assessHold({
    affected: true,
    capability: 'supported',
    acknowledged: false,
    activeToolCount: 10000,
    queuedInputCount: 10000,
    checkpointValid: false,
  }), {
    status: 'hold_requested',
    reasons: ['ACK_MISSING', 'ACTIVE_TOOLS', 'CHECKPOINT_INVALID', 'QUEUED_INPUT'],
    effects: [],
  });
});

test('compaction transition and sample priorities preserve the frozen state machine exactly', () => {
  const compacting = reduceCompaction([context(1), sample(2), begin(3)]);
  assert.equal(compacting.phase, 'compacting');
  assert.deepEqual(compacting.pending, { requestId: 'C:2', epoch: 'Epoch:A', tokensBefore: 51, started: true });
  assert.equal(compacting.decision, 'none');
  assert.equal(compacting.reason, null);

  const boundaryAfterArmed = reduceCompaction([
    context(1),
    sample(2, { tokens: 50 }),
    sample(3, { eventId: 'C:3', tokens: 90, boundary: 'unsupported' }),
  ]);
  assert.equal(boundaryAfterArmed.phase, 'armed');
  assert.equal(boundaryAfterArmed.lastTokens, 50);
  assert.equal(boundaryAfterArmed.decision, 'unavailable');
  assert.equal(boundaryAfterArmed.reason, 'BOUNDARY_UNSUPPORTED');

  const pendingBeatsUnknownMeasurement = reduceCompaction([
    context(1),
    sample(2),
    sample(3, { eventId: 'C:3', tokens: null, kind: 'unknown' }),
  ]);
  assert.equal(pendingBeatsUnknownMeasurement.decision, 'wait');
  assert.equal(pendingBeatsUnknownMeasurement.reason, 'REQUEST_OUTSTANDING');

  const staleBeatsOutstanding = reduceCompaction([
    context(1),
    sample(2),
    context(3, { eventId: 'C:3', epoch: 'Epoch:B', window: 200 }),
    sample(4, { eventId: 'C:4', epoch: 'Epoch:A', tokens: 500 }),
  ]);
  assert.equal(staleBeatsOutstanding.decision, 'ignore_stale');
  assert.equal(staleBeatsOutstanding.reason, 'STALE_EPOCH');
  assert.deepEqual(staleBeatsOutstanding.pending, { requestId: 'C:2', epoch: 'Epoch:A', tokensBefore: 51, started: false });

  const blockedBeatsUnknownMeasurement = reduceCompaction([
    context(1), sample(2), begin(3), finished(4, 'error'),
    sample(5, { eventId: 'C:5', tokens: null, kind: 'unknown' }),
  ]);
  assert.equal(blockedBeatsUnknownMeasurement.phase, 'blocked');
  assert.equal(blockedBeatsUnknownMeasurement.decision, 'blocked');
  assert.equal(blockedBeatsUnknownMeasurement.reason, 'REARM_REQUIRED');

  const rearmedByContext = reduceCompaction([
    context(1), sample(2), begin(3), finished(4, 'error'),
    context(5, { eventId: 'C:5', epoch: 'Epoch:B', window: 200 }),
  ]);
  assert.deepEqual(rearmedByContext, {
    epoch: 'Epoch:B',
    phase: 'unknown',
    threshold: 100,
    lastTokens: null,
    pending: null,
    lastSequence: 5,
    decision: 'none',
    reason: null,
    hostActionExecuted: false,
  });

  const stillHigh = reduceCompaction([context(1), sample(2), begin(3), finished(4), sample(5)]);
  assert.equal(stillHigh.phase, 'blocked');
  assert.equal(stillHigh.lastTokens, 51);
  assert.equal(stillHigh.reason, 'STILL_ABOVE_THRESHOLD');
});

test('strict-data validation rejects custom prototypes, unsupported value types and every extra array key kind', () => {
  const customPrototype = task();
  customPrototype.source = Object.assign(Object.create({ inherited: true }), customPrototype.source);
  expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(customPrototype));

  for (const value of [
    task({ goal: () => 'not data' }),
    task({ goal: Symbol('not data') }),
    task({ runtime: { revision: 1n } }),
  ]) expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(value));

  const symbolKey = task();
  symbolKey.readResources[Symbol('extra')] = true;
  expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(symbolKey));

  const enumerableExtra = task();
  enumerableExtra.writeResources.extra = 'not allowed';
  expectCode('INVALID_ARGUMENT', () => validateTaskEnvelope(enumerableExtra));
});

test('start gate covers exact field maxima, capability limits and non-required capability neutrality', () => {
  const names = Array.from({ length: 16 }, (_, index) => `Cap:${index}`);
  const maximumEnvelope = task({
    runtime: {
      revision: Number.MAX_SAFE_INTEGER,
      host: 'h'.repeat(300),
      provider: 'p'.repeat(300),
      model: 'm'.repeat(300),
    },
    requiredCapabilities: names,
  });
  const maximumGate = startGate({
    authorization: { evidence: 'a'.repeat(2000) },
    runtime: {
      revision: Number.MAX_SAFE_INTEGER,
      host: 'h'.repeat(300),
      provider: 'p'.repeat(300),
      model: 'm'.repeat(300),
      confirmationEvidence: 'c'.repeat(2000),
    },
    capabilities: names.map((name) => ({
      name,
      availability: 'supported',
      verification: 'passed',
      evidence: 'e'.repeat(2000),
    })),
  });
  assert.deepEqual(evaluateStart(maximumEnvelope, maximumGate), { allowed: true, reasons: [], effects: [] });

  assert.deepEqual(evaluateStart(task({ requiredCapabilities: [] }), startGate({ capabilities: [{
    name: 'Unused', availability: 'unsupported', verification: 'failed', evidence: null,
  }] })), { allowed: true, reasons: [], effects: [] });

  const invalidGates = [
    startGate({ capabilities: Array.from({ length: 17 }, (_, index) => ({ name: `Cap:${index}`, availability: 'supported', verification: 'passed', evidence: 'ok' })) }),
    startGate({ authorization: { allowed: 1 } }),
    startGate({ authorization: { evidence: 'e'.repeat(2001) } }),
    startGate({ runtime: { revision: 0 } }),
    startGate({ runtime: { host: 'h'.repeat(301) } }),
    startGate({ runtime: { confirmationEvidence: 'bad\0evidence' } }),
    startGate({ capabilities: [{ name: '1bad', availability: 'supported', verification: 'passed', evidence: 'ok' }] }),
    startGate({ capabilities: [{ name: 'Cap', availability: 'future', verification: 'passed', evidence: 'ok' }] }),
    startGate({ capabilities: [{ name: 'Cap', availability: 'supported', verification: 'future', evidence: 'ok' }] }),
    startGate({ capabilities: [{ name: 'Cap', availability: 'supported', verification: 'passed', evidence: ' padded ' }] }),
  ];
  for (const value of invalidGates) expectCode('INVALID_ARGUMENT', () => evaluateStart(task(), value));
});

test('run event payload schemas enforce every declared scalar and blocker-list boundary', () => {
  const blockers = Array.from({ length: 100 }, (_, index) => `Finding:${index}`);
  const maximumArtifact = reduceRun(task(), verifiedRun({ artifact: { blockers } }));
  assert.equal(maximumArtifact.status, 'completed_with_findings');
  assert.deepEqual(maximumArtifact.reasons, ['BLOCKING_FINDINGS']);

  const providerEvidence = [
    runEvent(1, 'started', { gate: startGate() }),
    runEvent(2, 'provider_blocked', { evidence: 'e'.repeat(2000) }),
  ];
  assert.equal(reduceRun(task(), providerEvidence).status, 'provider_blocked');

  const invalidEvents = [
    { ...runEvent(2, 'agent_end'), sequence: 0 },
    runEvent(2, 'assistant_end', { provider: '', model: 'model-a', stopReason: 'stop' }),
    runEvent(2, 'assistant_end', { provider: 'provider-a', model: 'm'.repeat(301), stopReason: 'stop' }),
    runEvent(2, 'assistant_end', { provider: 'provider-a', model: 'model-a', stopReason: 'future' }),
    runEvent(2, 'tool_start', { toolCallId: 'Tool:A', parentToolCallId: 1 }),
    runEvent(2, 'tool_end', { toolCallId: 'Tool:A', isError: 0 }),
    runEvent(2, 'settled', { aborted: false, queuedCount: 10001 }),
    runEvent(2, 'process_exit', { exitCode: 256, signal: null, timedOut: false }),
    runEvent(2, 'process_exit', { exitCode: 0, signal: ' padded ', timedOut: false }),
    runEvent(2, 'process_exit', { exitCode: 0, signal: null, timedOut: 0 }),
    runEvent(2, 'artifact', artifactFields({ ready: 1 })),
    runEvent(2, 'artifact', artifactFields({ blockers: [...blockers, 'Finding:100'] })),
    runEvent(2, 'artifact', artifactFields({ blockers: ['Same', 'Same'] })),
    runEvent(2, 'provider_blocked', { evidence: 'e'.repeat(2001) }),
  ];
  for (const event of invalidEvents) {
    expectCode('INVALID_ARGUMENT', () => reduceRun(task(), [runEvent(1, 'started', { gate: startGate() }), event]));
  }
});

test('compaction event payload schemas enforce context, sample, capability and ID boundaries', () => {
  const maximum = reduceCompaction([context(1, {
    provider: 'p'.repeat(300),
    model: 'm'.repeat(300),
    window: Number.MAX_SAFE_INTEGER,
    capability: { availability: 'supported', verification: 'passed', evidence: 'e'.repeat(2000) },
  })]);
  assert.equal(maximum.threshold, 4503599627370496);

  const invalidEvents = [
    { ...context(1), sequence: 0 },
    context(1, { epoch: '1bad' }),
    context(1, { provider: '' }),
    context(1, { model: 'm'.repeat(301) }),
    context(1, { window: 0 }),
    context(1, { capability: { availability: 'future', verification: 'passed', evidence: 'ok' } }),
    context(1, { capability: { availability: 'supported', verification: 'future', evidence: 'ok' } }),
    context(1, { capability: { availability: 'supported', verification: 'passed', evidence: ' padded ' } }),
    sample(1, { tokens: -1 }),
    sample(1, { tokens: Number.MAX_SAFE_INTEGER + 1 }),
    sample(1, { kind: 'future' }),
    sample(1, { boundary: 'future' }),
    { eventId: 'C:1', sequence: 1, type: 'begin', epoch: 'Epoch:A', requestId: '1bad' },
    { eventId: 'C:1', sequence: 1, type: 'finished', epoch: 'Epoch:A', requestId: 'C:2', outcome: 'future', recordId: null },
  ];
  for (const event of invalidEvents) expectCode('INVALID_ARGUMENT', () => reduceCompaction([event]));
});
