import assert from 'node:assert/strict';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;
const NOW = 1_730_000_000_000;
const REASON_CODES = new Set([
  'max',
  'cpu',
  'memory',
  'disk',
  'interface',
  'cooldown',
  'unknown',
]);

let capacityModulePromise;

async function capacityApi() {
  capacityModulePromise ??= import('../src/capacity.js');
  const module = await capacityModulePromise;
  assert.equal(typeof module.readMachine, 'function');
  assert.equal(typeof module.decideSlots, 'function');
  assert.equal(typeof module.recordResult, 'function');
  return module;
}

function generousMachine() {
  return {
    cpus: 32,
    load1: 0,
    memoryTotal: 128 * GiB,
    memoryAvailable: 64 * GiB,
    diskAvailable: 100 * GiB,
  };
}

function generousLimits() {
  return {
    max: 20,
    memoryPerTask: GiB,
    memoryReserve: 2 * GiB,
    diskReserve: 2 * GiB,
    loadPerCpu: 1,
  };
}

function uniqueCandidates(count, prefix = 'task') {
  return Array.from({ length: count }, (_, index) => ({
    name: `${prefix}-${index}`,
    interface: `command:${prefix}-${index}`,
  }));
}

function sameInterfaceCandidates(count, interfaceName, prefix = 'task') {
  return Array.from({ length: count }, (_, index) => ({
    name: `${prefix}-${index}`,
    interface: interfaceName,
  }));
}

function decisionInput(overrides = {}) {
  return {
    machine: generousMachine(),
    running: [],
    limits: generousLimits(),
    interfaces: {},
    candidates: uniqueCandidates(10),
    now: NOW,
    ...overrides,
  };
}

function assertDecisionShape(result) {
  assert.ok(result && typeof result === 'object' && !Array.isArray(result));
  assert.deepEqual(Object.keys(result).sort(), ['reasons', 'slots', 'start']);
  assert.ok(Array.isArray(result.start));
  assert.ok(result.start.every((name) => typeof name === 'string'));
  assert.equal(new Set(result.start).size, result.start.length);
  assert.ok(Number.isInteger(result.slots) && result.slots >= 0);
  assert.ok(Array.isArray(result.reasons));
  for (const reason of result.reasons) {
    assert.ok(reason && typeof reason === 'object' && !Array.isArray(reason));
    assert.deepEqual(Object.keys(reason).sort(), ['code', 'detail', 'interface']);
    assert.ok(REASON_CODES.has(reason.code), `unexpected reason code: ${reason.code}`);
    assert.ok(reason.interface === null || typeof reason.interface === 'string');
  }
  return result;
}

function assertStarts(result, expected, expectedSlots) {
  assertDecisionShape(result);
  assert.deepEqual(result.start, expected);
  if (expectedSlots !== undefined) assert.equal(result.slots, expectedSlots);
  return result;
}

function assertHasReason(result, code, interfaceName) {
  assert.ok(
    result.reasons.some((reason) =>
      reason.code === code &&
      (interfaceName === undefined || reason.interface === interfaceName)),
    `missing ${code}${interfaceName === undefined ? '' : ` for ${interfaceName}`} reason`,
  );
}

function recordSuccess(recordResult, state, interfaceName, finishedAt) {
  return recordResult(state, {
    interface: interfaceName,
    ok: true,
    reason: null,
    finishedAt,
  });
}

function recordFailure(recordResult, state, interfaceName, reason, finishedAt) {
  return recordResult(state, {
    interface: interfaceName,
    ok: false,
    reason,
    finishedAt,
  });
}

function recordSuccesses(recordResult, state, interfaceName, count, startAt = NOW) {
  let next = state;
  for (let index = 0; index < count; index += 1) {
    next = recordSuccess(recordResult, next, interfaceName, startAt + index);
  }
  return next;
}

function decideForInterface(decideSlots, interfaces, interfaceName, {
  count = 20,
  now = NOW + 1_000_000,
} = {}) {
  return decideSlots(decisionInput({
    interfaces,
    candidates: sameInterfaceCandidates(count, interfaceName),
    now,
  }));
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Reflect.ownKeys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

async function expectInvalid(operation) {
  await assert.rejects(
    async () => operation(),
    (error) => error?.code === 'INVALID_ARGUMENT',
  );
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function randomInteger(random, upperExclusive) {
  return Math.floor(random() * upperExclusive);
}

test('readMachine reports plausible host and filesystem capacity on this machine', async () => {
  const { readMachine } = await capacityApi();
  const machine = await readMachine({ path: ROOT });

  assert.ok(machine && typeof machine === 'object' && !Array.isArray(machine));
  assert.deepEqual(Object.keys(machine).sort(), [
    'cpus',
    'diskAvailable',
    'load1',
    'memoryAvailable',
    'memoryTotal',
  ]);
  assert.ok(Number.isInteger(machine.cpus) && machine.cpus >= 1);
  assert.ok(machine.cpus <= availableParallelism());
  if (process.platform === 'win32') {
    assert.equal(machine.load1, null);
  } else {
    assert.ok(Number.isFinite(machine.load1) && machine.load1 >= 0);
  }
  assert.ok(Number.isSafeInteger(machine.memoryTotal) && machine.memoryTotal > 0);
  assert.ok(Number.isSafeInteger(machine.memoryAvailable) && machine.memoryAvailable >= 0);
  assert.ok(machine.memoryAvailable <= machine.memoryTotal);
  assert.ok(Number.isSafeInteger(machine.diskAvailable) && machine.diskAvailable > 0);
});

test('max is an independent limit and unspecified limit fields use their defaults', async () => {
  const { decideSlots } = await capacityApi();
  const candidates = uniqueCandidates(6, 'max');
  const result = assertStarts(decideSlots(decisionInput({
    limits: { max: 3 },
    candidates,
  })), candidates.slice(0, 3).map(({ name }) => name), 3);
  assertHasReason(result, 'max');
});

test('CPU is an independent floor-based limit at and just beyond a boundary', async () => {
  const { decideSlots } = await capacityApi();
  const candidates = uniqueCandidates(6, 'cpu');
  const base = decisionInput({
    machine: {
      ...generousMachine(),
      cpus: 4,
      load1: 1,
    },
    limits: { max: 10, loadPerCpu: 0.75 },
    candidates,
  });

  const exact = assertStarts(
    decideSlots(base),
    candidates.slice(0, 2).map(({ name }) => name),
    2,
  );
  assertHasReason(exact, 'cpu');

  const beyond = assertStarts(
    decideSlots({ ...base, machine: { ...base.machine, load1: 1.01 } }),
    candidates.slice(0, 1).map(({ name }) => name),
    1,
  );
  assertHasReason(beyond, 'cpu');
});

test('memory is an independent limit at an exact task boundary and one byte below it', async () => {
  const { decideSlots } = await capacityApi();
  const candidates = uniqueCandidates(6, 'memory');
  const base = decisionInput({
    machine: {
      ...generousMachine(),
      memoryAvailable: 5 * GiB,
    },
    limits: { max: 10, loadPerCpu: 1 },
    candidates,
  });

  const exact = assertStarts(
    decideSlots(base),
    candidates.slice(0, 3).map(({ name }) => name),
    3,
  );
  assertHasReason(exact, 'memory');

  const below = assertStarts(
    decideSlots({
      ...base,
      machine: { ...base.machine, memoryAvailable: 5 * GiB - 1 },
    }),
    candidates.slice(0, 2).map(({ name }) => name),
    2,
  );
  assertHasReason(below, 'memory');
});

test('disk reserve is inclusive at the boundary and blocks one byte below it', async () => {
  const { decideSlots } = await capacityApi();
  const candidates = uniqueCandidates(3, 'disk');
  const base = decisionInput({
    machine: { ...generousMachine(), diskAvailable: 2 * GiB },
    limits: { max: 2, loadPerCpu: 1 },
    candidates,
  });

  assertStarts(
    decideSlots(base),
    candidates.slice(0, 2).map(({ name }) => name),
    2,
  );
  const below = assertStarts(decideSlots({
    ...base,
    machine: { ...base.machine, diskAvailable: 2 * GiB - 1 },
  }), [], 0);
  assertHasReason(below, 'disk');
});

test('the initial per-interface limit is two even when every machine limit has room', async () => {
  const { decideSlots } = await capacityApi();
  const interfaceName = 'pi:initial-limit';
  const candidates = sameInterfaceCandidates(5, interfaceName, 'interface');
  const result = assertStarts(
    decideSlots(decisionInput({ candidates })),
    candidates.slice(0, 2).map(({ name }) => name),
  );
  assertHasReason(result, 'interface', interfaceName);
});

test('max, CPU, and memory combine by their tied hand-computed minimum', async () => {
  const { decideSlots } = await capacityApi();
  const candidates = uniqueCandidates(6, 'combined');
  const result = assertStarts(decideSlots(decisionInput({
    machine: {
      cpus: 8,
      load1: 2,
      memoryTotal: 16 * GiB,
      memoryAvailable: 6 * GiB,
      diskAvailable: 2 * GiB,
    },
    running: [{
      name: 'already-running',
      interface: 'command:already-running',
      startedAt: NOW - 30_001,
    }],
    limits: {
      max: 5,
      memoryPerTask: GiB,
      memoryReserve: 2 * GiB,
      diskReserve: 2 * GiB,
      loadPerCpu: 0.75,
    },
    candidates,
  })), candidates.slice(0, 4).map(({ name }) => name), 4);

  assertHasReason(result, 'max');
  assertHasReason(result, 'cpu');
  assertHasReason(result, 'memory');
});

test('tasks younger than 30 seconds reserve CPU and memory while exactly 30 seconds does not', async () => {
  const { decideSlots } = await capacityApi();
  const running = [
    {
      name: 'recent',
      interface: 'command:recent',
      startedAt: NOW - 29_999,
    },
    {
      name: 'boundary',
      interface: 'command:boundary',
      startedAt: NOW - 30_000,
    },
  ];
  const candidates = uniqueCandidates(6, 'recent-candidate');

  const cpuLimited = assertStarts(decideSlots(decisionInput({
    machine: {
      ...generousMachine(),
      cpus: 8,
      load1: 2,
    },
    running,
    limits: { ...generousLimits(), loadPerCpu: 0.75 },
    candidates,
  })), candidates.slice(0, 3).map(({ name }) => name), 3);
  assertHasReason(cpuLimited, 'cpu');

  const memoryLimited = assertStarts(decideSlots(decisionInput({
    machine: {
      ...generousMachine(),
      memoryAvailable: 6 * GiB,
    },
    running,
    candidates,
  })), candidates.slice(0, 3).map(({ name }) => name), 3);
  assertHasReason(memoryLimited, 'memory');
});

test('unknown machine metrics cap total machine concurrency at two', async () => {
  const { decideSlots } = await capacityApi();
  const machine = {
    cpus: null,
    load1: null,
    memoryTotal: null,
    memoryAvailable: null,
    diskAvailable: null,
  };
  const candidates = uniqueCandidates(5, 'unknown');

  const noneRunning = assertStarts(decideSlots(decisionInput({
    machine,
    candidates,
  })), candidates.slice(0, 2).map(({ name }) => name), 2);
  assertHasReason(noneRunning, 'unknown');

  const oneRunning = assertStarts(decideSlots(decisionInput({
    machine,
    running: [{
      name: 'unknown-running-0',
      interface: 'command:unknown-running-0',
      startedAt: NOW - 60_000,
    }],
    candidates,
  })), candidates.slice(0, 1).map(({ name }) => name), 1);
  assertHasReason(oneRunning, 'unknown');

  const twoRunning = assertStarts(decideSlots(decisionInput({
    machine,
    running: [0, 1].map((index) => ({
      name: `unknown-running-${index}`,
      interface: `command:unknown-running-${index}`,
      startedAt: NOW - 60_000,
    })),
    candidates,
  })), [], 0);
  assertHasReason(twoRunning, 'unknown');
});

test('at-least-one overrides busy CPU and memory but not low disk or interface cooldown', async () => {
  const { decideSlots, recordResult } = await capacityApi();
  const overloadedMachine = {
    cpus: 4,
    load1: 10,
    memoryTotal: 8 * GiB,
    memoryAvailable: GiB,
    diskAvailable: 10 * GiB,
  };
  const candidates = uniqueCandidates(3, 'at-least-one');

  const forced = assertStarts(decideSlots(decisionInput({
    machine: overloadedMachine,
    limits: { max: 8 },
    candidates,
  })), [candidates[0].name], 1);
  assertHasReason(forced, 'cpu');
  assertHasReason(forced, 'memory');

  const lowDisk = assertStarts(decideSlots(decisionInput({
    machine: { ...overloadedMachine, diskAvailable: 2 * GiB - 1 },
    limits: { max: 8 },
    candidates,
  })), [], 0);
  assertHasReason(lowDisk, 'disk');

  const cooledInterface = 'pi:cooled';
  const cooledState = recordFailure(
    recordResult,
    {},
    cooledInterface,
    'model_error',
    NOW,
  );
  const cooledCandidates = sameInterfaceCandidates(2, cooledInterface, 'cooled');
  const cooling = assertStarts(decideSlots(decisionInput({
    machine: overloadedMachine,
    limits: { max: 8 },
    interfaces: cooledState,
    candidates: cooledCandidates,
    now: NOW + 59_999,
  })), []);
  assertHasReason(cooling, 'cooldown', cooledInterface);

  const openAfterSkippedCooldown = assertStarts(decideSlots(decisionInput({
    machine: overloadedMachine,
    limits: { max: 8 },
    interfaces: cooledState,
    candidates: [
      cooledCandidates[0],
      { name: 'open-after-cooled', interface: 'command:open' },
    ],
    now: NOW + 59_999,
  })), ['open-after-cooled']);
  assertHasReason(openAfterSkippedCooldown, 'cooldown', cooledInterface);

  assertStarts(decideSlots(decisionInput({
    machine: overloadedMachine,
    limits: { max: 8 },
    interfaces: cooledState,
    candidates: cooledCandidates,
    now: NOW + 60_000,
  })), [cooledCandidates[0].name], 1);
});

test('candidates on a full interface are skipped without blocking later interfaces', async () => {
  const { decideSlots } = await capacityApi();
  const running = [0, 1].map((index) => ({
    name: `full-running-${index}`,
    interface: 'pi:full',
    startedAt: NOW - 60_000,
  }));
  const candidates = [
    { name: 'full-first', interface: 'pi:full' },
    { name: 'open-first', interface: 'pi:open' },
    { name: 'full-second', interface: 'pi:full' },
    { name: 'open-second', interface: 'pi:open' },
    { name: 'other-open', interface: 'command:other' },
  ];

  const result = assertStarts(decideSlots(decisionInput({
    running,
    candidates,
  })), ['open-first', 'open-second', 'other-open']);
  assertHasReason(result, 'interface', 'pi:full');
});

test('consecutive successes grow an interface from two to three and eventually cap it at sixteen', async () => {
  const { decideSlots, recordResult } = await capacityApi();
  const interfaceName = 'pi:growth';

  const afterOne = recordSuccess(recordResult, {}, interfaceName, NOW);
  assertStarts(
    decideForInterface(decideSlots, afterOne, interfaceName, { count: 3 }),
    ['task-0', 'task-1'],
  );

  const afterTwo = recordSuccess(recordResult, afterOne, interfaceName, NOW + 1);
  assertStarts(
    decideForInterface(decideSlots, afterTwo, interfaceName, { count: 4 }),
    ['task-0', 'task-1', 'task-2'],
  );

  const atSixteen = recordSuccesses(recordResult, {}, interfaceName, 119, NOW + 100);
  assertStarts(
    decideForInterface(decideSlots, atSixteen, interfaceName),
    Array.from({ length: 16 }, (_, index) => `task-${index}`),
  );

  const stillSixteen = recordSuccesses(
    recordResult,
    atSixteen,
    interfaceName,
    32,
    NOW + 10_000,
  );
  assertStarts(
    decideForInterface(decideSlots, stillSixteen, interfaceName, { now: NOW + 20_000 }),
    Array.from({ length: 16 }, (_, index) => `task-${index}`),
  );
});

test('model_error halves an even interface limit repeatedly but never below one', async () => {
  const { decideSlots, recordResult } = await capacityApi();
  const interfaceName = 'pi:halving';
  let state = recordSuccesses(recordResult, {}, interfaceName, 27, NOW);
  assertStarts(
    decideForInterface(decideSlots, state, interfaceName, { count: 9, now: NOW + 100 }),
    Array.from({ length: 8 }, (_, index) => `task-${index}`),
  );

  state = recordFailure(recordResult, state, interfaceName, 'model_error', NOW + 1_000);
  assertStarts(
    decideForInterface(decideSlots, state, interfaceName, {
      count: 8,
      now: NOW + 61_000,
    }),
    Array.from({ length: 4 }, (_, index) => `task-${index}`),
  );

  state = recordFailure(recordResult, state, interfaceName, 'model_error', NOW + 1_001);
  state = recordFailure(recordResult, state, interfaceName, 'model_error', NOW + 1_002);
  assertStarts(
    decideForInterface(decideSlots, state, interfaceName, {
      count: 4,
      now: NOW + 241_002,
    }),
    ['task-0'],
  );
});

test('model_error cooldown doubles to fifteen minutes and a success resets the next cooldown to one minute', async () => {
  const { decideSlots, recordResult } = await capacityApi();
  const interfaceName = 'pi:backoff';
  let state = {};
  for (let index = 0; index < 6; index += 1) {
    state = recordFailure(
      recordResult,
      state,
      interfaceName,
      'model_error',
      NOW + index,
    );
  }

  const beforeMaximumExpiry = assertStarts(
    decideForInterface(decideSlots, state, interfaceName, {
      count: 2,
      now: NOW + 5 + 900_000 - 1,
    }),
    [],
  );
  assertHasReason(beforeMaximumExpiry, 'cooldown', interfaceName);
  assertStarts(
    decideForInterface(decideSlots, state, interfaceName, {
      count: 2,
      now: NOW + 5 + 900_000,
    }),
    ['task-0'],
  );

  let reset = recordFailure(recordResult, {}, interfaceName, 'model_error', NOW);
  reset = recordFailure(recordResult, reset, interfaceName, 'model_error', NOW + 1);
  reset = recordSuccess(recordResult, reset, interfaceName, NOW + 2);
  reset = recordFailure(recordResult, reset, interfaceName, 'model_error', NOW + 3);

  const beforeResetExpiry = assertStarts(
    decideForInterface(decideSlots, reset, interfaceName, {
      count: 2,
      now: NOW + 3 + 60_000 - 1,
    }),
    [],
  );
  assertHasReason(beforeResetExpiry, 'cooldown', interfaceName);
  assertStarts(
    decideForInterface(decideSlots, reset, interfaceName, {
      count: 2,
      now: NOW + 3 + 60_000,
    }),
    ['task-0'],
  );
});

test('ordinary failures leave interface state unchanged and do not break consecutive successes', async () => {
  const { decideSlots, recordResult } = await capacityApi();
  const interfaceName = 'command:ordinary-failure';

  assert.deepEqual(
    recordFailure(recordResult, {}, interfaceName, 'exit_nonzero', NOW),
    {},
  );

  let state = recordSuccess(recordResult, {}, interfaceName, NOW + 1);
  const beforeFailure = structuredClone(state);
  state = recordFailure(
    recordResult,
    state,
    interfaceName,
    'exit_nonzero',
    NOW + 2,
  );
  assert.deepEqual(state, beforeFailure);

  state = recordSuccess(recordResult, state, interfaceName, NOW + 3);
  assertStarts(
    decideForInterface(decideSlots, state, interfaceName, { count: 4, now: NOW + 4 }),
    ['task-0', 'task-1', 'task-2'],
  );

  const grownState = structuredClone(state);
  state = recordFailure(recordResult, state, interfaceName, 'timeout', NOW + 5);
  assert.deepEqual(state, grownState);
});

test('interface state survives JSON round trips without changing decisions or future transitions', async () => {
  const { decideSlots, recordResult } = await capacityApi();
  let state = recordSuccesses(recordResult, {}, 'pi:json-a', 5, NOW);
  state = recordFailure(recordResult, state, 'pi:json-b', 'model_error', NOW + 10);
  state = recordFailure(recordResult, state, 'command:json-c', 'exit_nonzero', NOW + 11);

  const serialized = JSON.stringify(state);
  assert.equal(typeof serialized, 'string');
  const roundTripped = JSON.parse(serialized);
  assert.deepEqual(roundTripped, state);

  const input = decisionInput({
    interfaces: state,
    candidates: [
      ...sameInterfaceCandidates(5, 'pi:json-a', 'json-a'),
      ...sameInterfaceCandidates(2, 'pi:json-b', 'json-b'),
      ...sameInterfaceCandidates(3, 'command:json-c', 'json-c'),
    ],
    now: NOW + 70_000,
  });
  assert.deepEqual(
    decideSlots(input),
    decideSlots({ ...input, interfaces: roundTripped }),
  );

  const event = {
    interface: 'pi:json-a',
    ok: true,
    reason: null,
    finishedAt: NOW + 70_001,
  };
  assert.deepEqual(
    recordResult(state, event),
    recordResult(roundTripped, event),
  );
});

test('decideSlots and recordResult leave deeply frozen inputs unchanged', async () => {
  const { decideSlots, recordResult } = await capacityApi();
  const state = recordSuccesses(recordResult, {}, 'pi:immutable', 2, NOW);
  const input = decisionInput({
    interfaces: state,
    running: [{
      name: 'immutable-running',
      interface: 'command:immutable-running',
      startedAt: NOW - 10_000,
    }],
    candidates: sameInterfaceCandidates(4, 'pi:immutable', 'immutable'),
    now: NOW + 1_000,
  });
  const inputSnapshot = structuredClone(input);
  deepFreeze(input);
  assertDecisionShape(decideSlots(input));
  assert.deepEqual(input, inputSnapshot);

  const frozenState = deepFreeze(structuredClone(state));
  const stateSnapshot = structuredClone(frozenState);
  const event = deepFreeze({
    interface: 'pi:immutable',
    ok: true,
    reason: null,
    finishedAt: NOW + 2_000,
  });
  const eventSnapshot = structuredClone(event);
  const nextState = recordResult(frozenState, event);
  assert.notStrictEqual(nextState, frozenState);
  assert.deepEqual(frozenState, stateSnapshot);
  assert.deepEqual(event, eventSnapshot);
});

test('fixed inputs are deterministic and do not depend on Date.now()', async () => {
  const { decideSlots, recordResult } = await capacityApi();
  const state = recordSuccesses(recordResult, {}, 'pi:deterministic', 2, NOW);
  const input = decisionInput({
    interfaces: state,
    candidates: sameInterfaceCandidates(5, 'pi:deterministic', 'deterministic'),
    now: NOW + 100,
  });
  const event = {
    interface: 'pi:deterministic',
    ok: false,
    reason: 'model_error',
    finishedAt: NOW + 101,
  };
  const originalNow = Date.now;
  try {
    Date.now = () => 1;
    const firstDecision = decideSlots(structuredClone(input));
    const firstState = recordResult(structuredClone(state), structuredClone(event));
    Date.now = () => 9_999_999_999_999;
    assert.deepEqual(decideSlots(structuredClone(input)), firstDecision);
    assert.deepEqual(
      recordResult(structuredClone(state), structuredClone(event)),
      firstState,
    );
  } finally {
    Date.now = originalNow;
  }
});

test('all public functions reject structurally or numerically invalid input with INVALID_ARGUMENT', async () => {
  const { readMachine, decideSlots, recordResult } = await capacityApi();
  const valid = decisionInput();
  const invalidDecisions = [
    null,
    {},
    { ...valid, now: Number.NaN },
    { ...valid, machine: { ...valid.machine, cpus: 0 } },
    { ...valid, machine: { ...valid.machine, load1: -1 } },
    { ...valid, machine: { ...valid.machine, memoryAvailable: -1 } },
    { ...valid, machine: { ...valid.machine, diskAvailable: -1 } },
    { ...valid, running: {} },
    {
      ...valid,
      running: [{ name: 'bad-running', interface: 1, startedAt: NOW }],
    },
    { ...valid, candidates: [{ name: 'bad-candidate' }] },
    { ...valid, limits: { ...valid.limits, max: -1 } },
    { ...valid, limits: { ...valid.limits, loadPerCpu: Number.POSITIVE_INFINITY } },
    { ...valid, interfaces: [] },
  ];
  for (const input of invalidDecisions) {
    await expectInvalid(() => decideSlots(input));
  }

  const invalidResults = [
    [[], { interface: 'pi:x', ok: true, reason: null, finishedAt: NOW }],
    [{}, null],
    [{}, { interface: 1, ok: true, reason: null, finishedAt: NOW }],
    [{}, { interface: 'pi:x', ok: 'yes', reason: null, finishedAt: NOW }],
    [{}, { interface: 'pi:x', ok: false, reason: {}, finishedAt: NOW }],
    [{}, { interface: 'pi:x', ok: false, reason: 'model_error', finishedAt: Infinity }],
  ];
  for (const [interfaces, result] of invalidResults) {
    await expectInvalid(() => recordResult(interfaces, result));
  }

  await expectInvalid(() => readMachine(null));
  await expectInvalid(() => readMachine({ path: 1 }));
});

test('seeded randomized decisions never exceed known limits except the no-running at-least-one rule', async () => {
  const { decideSlots } = await capacityApi();
  const random = seededRandom(0x38c0ffee);
  const interfaceNames = ['pi:a', 'pi:b', 'command:x', 'command:y'];
  const loadFactors = [0.25, 0.5, 0.75, 1];
  const ages = [0, 29_999, 30_000, 30_001, 120_000];

  for (let caseIndex = 0; caseIndex < 500; caseIndex += 1) {
    const cpus = 1 + randomInteger(random, 12);
    const loadPerCpu = loadFactors[randomInteger(random, loadFactors.length)];
    const load1 = randomInteger(random, 65) / 4;
    const memoryPerTask = (1 + randomInteger(random, 8)) * 256 * MiB;
    const memoryReserve = randomInteger(random, 9) * 256 * MiB;
    const memoryAvailable = randomInteger(random, 49) * 256 * MiB;
    const diskReserve = GiB;
    const max = 1 + randomInteger(random, 10);
    const runningCount = randomInteger(random, 8);
    const running = Array.from({ length: runningCount }, (_, index) => ({
      name: `random-running-${caseIndex}-${index}`,
      interface: interfaceNames[randomInteger(random, interfaceNames.length)],
      startedAt: NOW - ages[randomInteger(random, ages.length)],
    }));
    const candidateCount = 1 + randomInteger(random, 12);
    const candidates = Array.from({ length: candidateCount }, (_, index) => ({
      name: `random-candidate-${caseIndex}-${index}`,
      interface: interfaceNames[randomInteger(random, interfaceNames.length)],
    }));
    const limits = {
      max,
      memoryPerTask,
      memoryReserve,
      diskReserve,
      loadPerCpu,
    };
    const machine = {
      cpus,
      load1,
      memoryTotal: Math.max(memoryAvailable, 16 * GiB),
      memoryAvailable,
      diskAvailable: diskReserve + randomInteger(random, 3) * GiB,
    };
    const recentCount = running.filter(({ startedAt }) => NOW - startedAt < 30_000).length;
    const maxSlots = Math.max(0, max - running.length);
    const cpuSlots = Math.max(
      0,
      Math.floor(cpus * loadPerCpu - load1) - recentCount,
    );
    const memorySlots = Math.max(
      0,
      Math.floor((memoryAvailable - memoryReserve) / memoryPerTask) - recentCount,
    );
    const rawSlots = Math.min(maxSlots, cpuSlots, memorySlots);
    const effectiveSlots = running.length === 0 ? Math.max(1, rawSlots) : rawSlots;
    const interfaceUse = new Map();
    for (const task of running) {
      interfaceUse.set(task.interface, (interfaceUse.get(task.interface) ?? 0) + 1);
    }
    const expected = [];
    for (const candidate of candidates) {
      if (expected.length >= effectiveSlots) break;
      const used = interfaceUse.get(candidate.interface) ?? 0;
      if (used >= 2) continue;
      expected.push(candidate.name);
      interfaceUse.set(candidate.interface, used + 1);
    }

    const result = assertDecisionShape(decideSlots(decisionInput({
      machine,
      running,
      limits,
      candidates,
      now: NOW,
    })));
    assert.deepEqual(result.start, expected, `random case ${caseIndex}`);

    const forcedOne = running.length === 0 && rawSlots === 0;
    if (forcedOne) {
      assert.equal(result.start.length, 1, `random case ${caseIndex}: forced one`);
    } else {
      assert.ok(result.start.length <= maxSlots, `random case ${caseIndex}: max`);
      assert.ok(result.start.length <= cpuSlots, `random case ${caseIndex}: CPU`);
      assert.ok(result.start.length <= memorySlots, `random case ${caseIndex}: memory`);
    }

    const selectedByInterface = new Map();
    for (const name of result.start) {
      const candidate = candidates.find((entry) => entry.name === name);
      selectedByInterface.set(
        candidate.interface,
        (selectedByInterface.get(candidate.interface) ?? 0) + 1,
      );
    }
    for (const interfaceName of interfaceNames) {
      const alreadyRunning = running.filter((task) => task.interface === interfaceName).length;
      const selected = selectedByInterface.get(interfaceName) ?? 0;
      assert.ok(
        alreadyRunning + selected <= Math.max(2, alreadyRunning),
        `random case ${caseIndex}: interface ${interfaceName}`,
      );
    }
  }
});
