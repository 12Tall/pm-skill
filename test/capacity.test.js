import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  decideSlots,
  readMachine,
  recordResult,
} from "../src/capacity.js";

const GIB = 1024 ** 3;

function expectInvalid(operation) {
  assert.throws(operation, (error) => error?.code === "INVALID_ARGUMENT");
}

function knownMachine(overrides = {}) {
  return {
    cpus: 64,
    load1: 0,
    memoryTotal: 64 * GIB,
    memoryAvailable: 64 * GIB,
    diskAvailable: 64 * GIB,
    ...overrides,
  };
}

function decide(overrides = {}) {
  return decideSlots({
    machine: knownMachine(),
    running: [],
    limits: {},
    interfaces: {},
    candidates: [],
    now: 1_000_000,
    ...overrides,
  });
}

function result(interfaceName, overrides = {}) {
  return {
    interface: interfaceName,
    ok: true,
    reason: null,
    finishedAt: 1_000_000,
    ...overrides,
  };
}

function codes(value) {
  return value.reasons.map((reason) => reason.code);
}

test("readMachine returns the closed machine shape and nulls an unavailable disk path", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pm-capacity-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const machine = readMachine({ path: directory });
  assert.deepEqual(Object.keys(machine), [
    "cpus",
    "load1",
    "memoryTotal",
    "memoryAvailable",
    "diskAvailable",
  ]);
  assert.ok(machine.cpus === null || machine.cpus > 0);
  assert.ok(machine.load1 === null || machine.load1 >= 0);
  for (const key of ["memoryTotal", "memoryAvailable", "diskAvailable"]) {
    assert.ok(machine[key] === null || Number.isSafeInteger(machine[key]));
    assert.ok(machine[key] === null || machine[key] >= 0);
  }

  const missing = readMachine({ path: join(directory, "missing") });
  assert.equal(missing.diskAvailable, null);
  expectInvalid(() => readMachine({}));
  expectInvalid(() => readMachine({ path: directory, extra: true }));
  expectInvalid(() => readMachine({ path: "" }));
});

test("default limits preserve queue order and enforce the initial per-interface limit", () => {
  const outcome = decide({
    candidates: [
      { name: "one", interface: "pi:provider" },
      { name: "two", interface: "pi:provider" },
      { name: "three", interface: "pi:provider" },
      { name: "four", interface: "pi:provider" },
    ],
  });

  assert.deepEqual(outcome.start, ["one", "two"]);
  assert.equal(outcome.slots, 2);
  assert.deepEqual(codes(outcome), ["max", "interface"]);
  assert.deepEqual(outcome.reasons.map((entry) => Object.keys(entry)), [
    ["code", "interface", "detail"],
    ["code", "interface", "detail"],
  ]);
  assert.equal(outcome.reasons[0].interface, null);
  assert.equal(outcome.reasons[1].interface, "pi:provider");
});

test("a full interface is skipped while later candidates on other interfaces start", () => {
  const now = 1_000_000;
  const outcome = decide({
    now,
    running: [
      { name: "running-a", interface: "pi:a", startedAt: now - 60_000 },
      { name: "running-b", interface: "pi:a", startedAt: now - 60_000 },
    ],
    candidates: [
      { name: "blocked-a", interface: "pi:a" },
      { name: "start-b", interface: "pi:b" },
      { name: "also-blocked-a", interface: "pi:a" },
      { name: "start-c", interface: "command:worker" },
    ],
  });

  assert.deepEqual(outcome.start, ["start-b", "start-c"]);
  assert.equal(outcome.slots, 2);
  assert.equal(outcome.reasons.filter((entry) => entry.code === "interface").length, 1);
  assert.equal(
    outcome.reasons.find((entry) => entry.code === "interface")?.interface,
    "pi:a",
  );
});

test("recent starts reserve CPU and memory for strictly less than thirty seconds", () => {
  const now = 1_000_000;
  const candidates = [
    { name: "one", interface: "pi:one" },
    { name: "two", interface: "pi:two" },
    { name: "three", interface: "pi:three" },
  ];
  const machine = knownMachine({
    cpus: 4,
    load1: 1,
    memoryTotal: 10 * GIB,
    memoryAvailable: 10 * GIB,
  });

  const recent = decide({
    machine,
    now,
    running: [
      { name: "running", interface: "pi:running", startedAt: now - 29_999 },
    ],
    candidates,
  });
  assert.deepEqual(recent.start, ["one"]);
  assert.deepEqual(codes(recent), ["cpu"]);

  const aged = decide({
    machine,
    now,
    running: [
      { name: "running", interface: "pi:running", startedAt: now - 30_000 },
    ],
    candidates,
  });
  assert.deepEqual(aged.start, ["one", "two"]);
  assert.deepEqual(codes(aged), ["cpu"]);
});

test("unknown machine metrics cap total tasks at two", () => {
  const now = 1_000_000;
  const outcome = decide({
    machine: {
      cpus: null,
      load1: null,
      memoryTotal: null,
      memoryAvailable: null,
      diskAvailable: null,
    },
    now,
    running: [
      { name: "running", interface: "pi:running", startedAt: now - 60_000 },
    ],
    candidates: [
      { name: "one", interface: "pi:one" },
      { name: "two", interface: "pi:two" },
    ],
  });

  assert.deepEqual(outcome.start, ["one"]);
  assert.equal(outcome.slots, 1);
  assert.deepEqual(codes(outcome), ["unknown"]);
});

test("an idle queue starts one despite CPU or memory pressure, but not below disk reserve", () => {
  const pressuredMachine = knownMachine({
    cpus: 1,
    load1: 5,
    memoryAvailable: 2 * GIB,
  });
  const candidate = [{ name: "one", interface: "pi:one" }];

  const allowed = decide({ machine: pressuredMachine, candidates: candidate });
  assert.deepEqual(allowed.start, ["one"]);
  assert.deepEqual(codes(allowed), ["cpu", "memory"]);

  const blocked = decide({
    machine: { ...pressuredMachine, diskAvailable: 2 * GIB - 1 },
    candidates: candidate,
  });
  assert.deepEqual(blocked.start, []);
  assert.equal(blocked.slots, 0);
  assert.deepEqual(codes(blocked), ["cpu", "memory", "disk"]);
});

test("cooling interfaces are skipped without blocking a later interface", () => {
  const interfaces = recordResult(
    {},
    result("pi:cooling", {
      ok: false,
      reason: "model_error",
      finishedAt: 1_000_000,
    }),
  );
  const outcome = decide({
    interfaces,
    now: 1_000_001,
    candidates: [
      { name: "cooling", interface: "pi:cooling" },
      { name: "ready", interface: "pi:ready" },
    ],
  });

  assert.deepEqual(outcome.start, ["ready"]);
  assert.equal(outcome.slots, 1);
  assert.equal(
    outcome.reasons.find((entry) => entry.code === "cooldown")?.interface,
    "pi:cooling",
  );
});

test("successes grow an interface limit at its current threshold without mutating input", () => {
  const initial = {};
  const once = recordResult(initial, result("pi:provider"));
  assert.deepEqual(initial, {});
  assert.deepEqual(once, {
    "pi:provider": {
      limit: 2,
      successes: 1,
      cooldownUntil: null,
      cooldownMs: 60_000,
    },
  });

  const twice = recordResult(once, result("pi:provider", { finishedAt: 1_000_001 }));
  assert.deepEqual(once["pi:provider"], {
    limit: 2,
    successes: 1,
    cooldownUntil: null,
    cooldownMs: 60_000,
  });
  assert.deepEqual(twice["pi:provider"], {
    limit: 3,
    successes: 0,
    cooldownUntil: null,
    cooldownMs: 60_000,
  });
  assert.notStrictEqual(twice, once);
  assert.notStrictEqual(twice["pi:provider"], once["pi:provider"]);
});

test("model errors halve limits and exponentially back off, while success resets cooldown", () => {
  const initial = {
    "pi:provider": {
      limit: 8,
      successes: 3,
      cooldownUntil: null,
      cooldownMs: 60_000,
    },
  };
  const first = recordResult(
    initial,
    result("pi:provider", {
      ok: false,
      reason: "model_error",
      finishedAt: 1_000,
    }),
  );
  assert.deepEqual(first["pi:provider"], {
    limit: 4,
    successes: 0,
    cooldownUntil: 61_000,
    cooldownMs: 60_000,
  });

  const second = recordResult(
    first,
    result("pi:provider", {
      ok: false,
      reason: "model_error",
      finishedAt: 2_000,
    }),
  );
  assert.deepEqual(second["pi:provider"], {
    limit: 2,
    successes: 0,
    cooldownUntil: 122_000,
    cooldownMs: 120_000,
  });

  let capped = second;
  for (let index = 0; index < 5; index += 1) {
    capped = recordResult(
      capped,
      result("pi:provider", {
        ok: false,
        reason: "model_error",
        finishedAt: 10_000 + index,
      }),
    );
  }
  assert.equal(capped["pi:provider"].limit, 1);
  assert.equal(capped["pi:provider"].cooldownMs, 900_000);

  const recovered = recordResult(
    capped,
    result("pi:provider", { finishedAt: 2_000_000 }),
  );
  assert.deepEqual(recovered["pi:provider"], {
    limit: 2,
    successes: 0,
    cooldownUntil: null,
    cooldownMs: 60_000,
  });
});

test("non-model failures preserve JSON-round-trippable state", () => {
  const state = recordResult({}, result("command:worker"));
  const restored = JSON.parse(JSON.stringify(state));
  const unchanged = recordResult(
    restored,
    result("command:worker", {
      ok: false,
      reason: "exit_nonzero",
      finishedAt: 1_000_001,
    }),
  );

  assert.deepEqual(unchanged, state);
  assert.notStrictEqual(unchanged, restored);
  assert.notStrictEqual(unchanged["command:worker"], restored["command:worker"]);
  assert.doesNotThrow(() =>
    decide({
      interfaces: unchanged,
      candidates: [{ name: "next", interface: "command:worker" }],
    }),
  );
});

test("null-prototype data and prototype-sensitive interface names work without invoking accessors", () => {
  const interfaces = recordResult(Object.create(null), result("__proto__"));
  assert.equal(Object.hasOwn(interfaces, "__proto__"), true);

  const running = [];
  const candidates = [{ name: "next", interface: "__proto__" }];
  Object.setPrototypeOf(running, null);
  Object.setPrototypeOf(candidates, null);
  const input = Object.assign(Object.create(null), {
    machine: Object.freeze(knownMachine()),
    running,
    limits: Object.freeze({}),
    interfaces: Object.freeze(interfaces),
    candidates,
    now: 1_000_000,
  });
  assert.deepEqual(decideSlots(input).start, ["next"]);

  let getterCalls = 0;
  const inaccessible = knownMachine();
  Object.defineProperty(inaccessible, "cpus", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 64;
    },
  });
  expectInvalid(() => decide({ machine: inaccessible }));
  assert.equal(getterCalls, 0);
});

test("capacity inputs are closed, dense, and reject malformed state or result fields", () => {
  expectInvalid(() => decide({ unexpected: true }));
  expectInvalid(() => decide({ machine: { ...knownMachine(), extra: true } }));
  expectInvalid(() => decide({ limits: { max: null } }));

  const sparse = [];
  sparse.length = 1;
  expectInvalid(() => decide({ candidates: sparse }));
  expectInvalid(() =>
    decide({
      interfaces: {
        "pi:provider": {
          limit: 2,
          successes: 0,
          cooldownUntil: null,
          cooldownMs: 60_000,
          extra: true,
        },
      },
    }),
  );
  expectInvalid(() => recordResult({}, { ...result("pi:provider"), extra: true }));
  expectInvalid(() => recordResult({}, result("pi:provider", { reason: "success" })));
  expectInvalid(() =>
    recordResult({}, result("pi:provider", { ok: false, reason: null })),
  );
});
