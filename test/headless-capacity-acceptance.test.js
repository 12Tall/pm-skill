process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { queueStatus, runQueue } from "../src/headless-queue.js";
import { run as runHeadlessCli } from "../src/headless-cli.js";

const GiB = 1024 ** 3;
const BASE_TIME = 1_730_000_000_000;

function temporaryDirectory(t, prefix = "pm-headless-capacity-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function readState(dir) {
  return JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function commandJob(cwd, name, options = {}) {
  const executable = options.executable ?? join(cwd, "bin", `${name}-tool`);
  return {
    name,
    command: [executable, name],
    cwd,
    prompt: name,
    timeoutSeconds: 0,
    writes: options.writes ?? [],
  };
}

function piJob(cwd, name, model) {
  return {
    name,
    cli: "pi",
    model,
    mode: "read-only",
    cwd,
    prompt: name,
    timeoutSeconds: 0,
    sandbox: "none",
  };
}

function workerResult(text, overrides = {}) {
  const ok = overrides.ok ?? true;
  return {
    ok,
    reason: ok ? null : overrides.reason ?? "exit_nonzero",
    text,
    stderr: overrides.stderr ?? "",
    exitCode: ok ? 0 : overrides.exitCode ?? 1,
    signal: null,
    durationMs: 1,
    model: overrides.model ?? null,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 0,
  };
}

function generousMachine() {
  return {
    cpus: 64,
    load1: 0,
    memoryTotal: 128 * GiB,
    memoryAvailable: 64 * GiB,
    diskAvailable: 100 * GiB,
  };
}

function lowDiskMachine() {
  return {
    ...generousMachine(),
    diskAvailable: GiB,
  };
}

function twoSlotMachine() {
  return {
    ...generousMachine(),
    cpus: 4,
    load1: 1,
  };
}

function busyMachine() {
  return {
    ...generousMachine(),
    cpus: 1,
    load1: 100,
  };
}

function deferred() {
  let resolvePromise;
  const promise = new Promise((resolveValue) => {
    resolvePromise = resolveValue;
  });
  return { promise, resolve: resolvePromise };
}

async function waitUntil(predicate, description, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  assert.ok(predicate(), `timed out waiting for ${description}`);
}

function observePromise(promise) {
  const observation = { settled: false, value: null, error: null, completion: null };
  observation.completion = promise.then(
    (value) => {
      observation.settled = true;
      observation.value = value;
    },
    (error) => {
      observation.settled = true;
      observation.error = error;
    },
  );
  return observation;
}

async function waitUntilOrThrow(observation, predicate, description) {
  await waitUntil(
    () => observation.error !== null || predicate(),
    description,
  );
  if (observation.error !== null) throw observation.error;
}

async function observedValue(observation) {
  await observation.completion;
  if (observation.error !== null) throw observation.error;
  return observation.value;
}

function assertCapacityReasonShape(reasons) {
  assert.ok(Array.isArray(reasons));
  for (const reason of reasons) {
    assert.deepEqual(Object.keys(reason).sort(), ["code", "detail", "interface"]);
    assert.equal(typeof reason.code, "string");
    assert.ok(reason.interface === null || typeof reason.interface === "string");
    assert.equal(typeof reason.detail, "string");
  }
}

test("CLI auto mode starts an idle queue without a machine injection and honors max-concurrency", { timeout: 6000 }, async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  const jobsFile = join(base, "jobs.json");
  mkdirSync(cwd);
  writeJson(jobsFile, { jobs: [commandJob(cwd, "idle-one")] });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  t.after(() => clearTimeout(timer));
  let workerCalls = 0;
  const lines = [];
  const outcome = await runHeadlessCli(
    [
      "queue",
      "start",
      "--dir",
      dir,
      "--file",
      jobsFile,
      "--concurrency",
      "auto",
      "--max-concurrency",
      "12",
      "--exit-when-idle",
    ],
    {
      signal: controller.signal,
      writeLine(entry) {
        lines.push(structuredClone(entry));
      },
      async runWorker(task) {
        workerCalls += 1;
        return workerResult(task.prompt);
      },
    },
  );
  clearTimeout(timer);

  assert.equal(outcome.exitCode, 0);
  assert.equal(workerCalls, 1);
  assert.ok(lines.length >= 2);
  assert.ok(lines.every((entry) => entry.capacity?.max === 12));
  assert.equal(outcome.result.capacity.max, 12);
  assert.equal(outcome.result.jobs[0].state, "done");

  const state = readState(dir);
  assert.equal(state.capacity.max, 12);
  assertCapacityReasonShape(state.capacity.reasons);
});

test("max-concurrency is restricted to auto mode and numeric queue starts keep their contract", async (t) => {
  const base = temporaryDirectory(t);
  const dir = join(base, "queue");
  const invalidArguments = [
    ["queue", "start", "--dir", dir, "--max-concurrency", "2"],
    ["queue", "start", "--dir", dir, "--concurrency", "2", "--max-concurrency", "2"],
    ["queue", "start", "--dir", dir, "--concurrency", "auto", "--max-concurrency", "0"],
    ["queue", "start", "--dir", dir, "--concurrency", "auto", "--max-concurrency", "65"],
    ["queue", "start", "--dir", dir, "--concurrency", "auto", "--max-concurrency", "1.5"],
  ];
  for (const argv of invalidArguments) {
    await assert.rejects(runHeadlessCli(argv, {}), expectCode("INVALID_ARGUMENT"));
  }

  let received = null;
  const legacyStatus = { legacy: true };
  const numeric = await runHeadlessCli(
    ["queue", "start", "--dir", dir, "--concurrency", "3", "--exit-when-idle"],
    {
      async runQueue(options) {
        received = options;
        return { status: legacyStatus, exitCode: 0 };
      },
    },
  );
  assert.equal(received.concurrency, 3);
  assert.equal(Object.hasOwn(received, "maxConcurrency"), false);
  assert.strictEqual(numeric.result, legacyStatus);
  assert.equal(numeric.exitCode, 0);
});

test("an injected generous machine starts nonconflicting work in queue order without relaxing conflicts", { timeout: 6000 }, async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  const firstGate = deferred();
  const unrelatedGate = deferred();
  t.after(() => {
    firstGate.resolve();
    unrelatedGate.resolve();
  });
  const started = [];
  const launchSnapshots = [];
  const machinePaths = [];

  const running = observePromise(runQueue(
    {
      dir,
      jobs: {
        jobs: [
          commandJob(cwd, "first", { writes: ["shared"] }),
          commandJob(cwd, "second", { writes: ["shared"] }),
          commandJob(cwd, "unrelated", { writes: ["other"] }),
        ],
      },
      concurrency: "auto",
      maxConcurrency: 3,
      exitWhenIdle: true,
    },
    {
      readMachine({ path }) {
        machinePaths.push(path);
        return generousMachine();
      },
      async runWorker(task) {
        const name = task.command[1];
        const snapshot = Object.fromEntries(
          readState(dir).jobs.map((job) => [job.name, job.state]),
        );
        launchSnapshots.push(snapshot);
        started.push(name);
        if (name === "first") await firstGate.promise;
        if (name === "unrelated") await unrelatedGate.promise;
        return workerResult(name);
      },
    },
  ));

  await waitUntilOrThrow(running, () => started.length === 2, "the first two eligible jobs");
  assert.deepEqual(started, ["first", "unrelated"]);
  assert.equal(launchSnapshots[0].first, "running");
  assert.equal(launchSnapshots[0].unrelated, "running");
  assert.equal(launchSnapshots[0].second, "queued");
  assert.ok(launchSnapshots.every((snapshot, index) => snapshot[started[index]] === "running"));
  assert.ok(machinePaths.length >= 1);
  assert.ok(machinePaths.every((path) => path === resolve(dir)));

  firstGate.resolve();
  await waitUntilOrThrow(running, () => started.includes("second"), "the dependent conflicting job");
  assert.deepEqual(started, ["first", "unrelated", "second"]);
  unrelatedGate.resolve();

  const outcome = await observedValue(running);
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(outcome.status.jobs.map((job) => job.state), ["done", "done", "done"]);
  assert.deepEqual(outcome.status.jobs.map((job) => job.after), [[], ["first"], []]);
});

test("a capacity-limited queue samples at most once per second and retries within five seconds", { timeout: 6000 }, async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  let now = BASE_TIME;
  let sleepCalls = 0;
  const readTimes = [];
  const readPaths = [];
  const outcome = await runQueue(
    {
      dir,
      jobs: { jobs: [commandJob(cwd, "after-disk-recovers")] },
      concurrency: "auto",
      maxConcurrency: 2,
      exitWhenIdle: true,
    },
    {
      now: () => now,
      async sleep(milliseconds) {
        sleepCalls += 1;
        if (sleepCalls > 10_000) throw new Error("capacity scheduler did not retry");
        now += Math.max(1, milliseconds);
      },
      readMachine({ path }) {
        readPaths.push(path);
        readTimes.push(now);
        return readTimes.length === 1 ? lowDiskMachine() : generousMachine();
      },
      async runWorker(task) {
        return workerResult(task.prompt);
      },
    },
  );

  assert.equal(outcome.status.jobs[0].state, "done");
  assert.ok(readTimes.length >= 2);
  const retryDelay = readTimes[1] - readTimes[0];
  assert.ok(retryDelay >= 1_000, `machine was reread after only ${retryDelay}ms`);
  assert.ok(retryDelay <= 5_000, `machine was not reread for ${retryDelay}ms`);
  for (let index = 1; index < readTimes.length; index += 1) {
    const interval = readTimes[index] - readTimes[index - 1];
    assert.ok(interval >= 1_000, `machine readings were only ${interval}ms apart`);
  }
  assert.ok(readPaths.every((path) => path === resolve(dir)));
});

test("a machine read failure is treated as unknown capacity instead of stopping the queue", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);
  let workerCalls = 0;
  let readCalls = 0;

  const outcome = await runQueue(
    {
      dir,
      jobs: { jobs: [commandJob(cwd, "unknown-machine")] },
      concurrency: "auto",
      maxConcurrency: 8,
      exitWhenIdle: true,
    },
    {
      readMachine() {
        readCalls += 1;
        throw new Error("synthetic machine read failure");
      },
      async runWorker(task) {
        workerCalls += 1;
        return workerResult(task.prompt);
      },
    },
  );

  assert.ok(readCalls >= 1);
  assert.equal(workerCalls, 1);
  assert.equal(outcome.status.jobs[0].state, "done");
  assert.ok(outcome.status.capacity.reasons.some((reason) => reason.code === "unknown"));
});

test("a newly busy machine blocks new starts without stopping running work", { timeout: 6000 }, async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  const firstGate = deferred();
  const secondGate = deferred();
  t.after(() => {
    firstGate.resolve();
    secondGate.resolve();
  });
  let now = BASE_TIME;
  let phase = "initial";
  const reads = [];
  const started = [];
  const signals = new Map();

  const running = observePromise(runQueue(
    {
      dir,
      jobs: {
        jobs: [
          commandJob(cwd, "busy-first"),
          commandJob(cwd, "busy-second"),
          commandJob(cwd, "busy-third"),
        ],
      },
      concurrency: "auto",
      maxConcurrency: 3,
      exitWhenIdle: true,
    },
    {
      now: () => now,
      sleep: (milliseconds) =>
        new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(5, milliseconds))),
      readMachine() {
        reads.push({ now, phase });
        return phase === "initial" ? twoSlotMachine() : busyMachine();
      },
      async runWorker(task, { signal }) {
        const name = task.command[1];
        started.push(name);
        signals.set(name, signal);
        if (name === "busy-first") await firstGate.promise;
        if (name === "busy-second") await secondGate.promise;
        return workerResult(name);
      },
    },
  ));

  await waitUntilOrThrow(running, () => started.length === 2, "two initial jobs");
  assert.deepEqual(started, ["busy-first", "busy-second"]);

  phase = "busy";
  now += 1_000;
  firstGate.resolve();
  await waitUntilOrThrow(
    running,
    () => reads.some((entry) => entry.phase === "busy"),
    "a fresh busy-machine reading",
  );
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
  assert.deepEqual(started, ["busy-first", "busy-second"]);
  assert.equal(signals.get("busy-second").aborted, false);

  secondGate.resolve();
  await waitUntilOrThrow(
    running,
    () => started.includes("busy-third"),
    "idle fallback after busy work finishes",
  );
  const outcome = await observedValue(running);
  assert.equal(outcome.exitCode, 0);
  assert.equal(signals.get("busy-second").aborted, false);
  assert.deepEqual(outcome.status.jobs.map((job) => job.state), ["done", "done", "done"]);
});

test("model_error is saved with its cooldown atomically and idle waiting resumes after expiry", { timeout: 6000 }, async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);
  const executable = join(cwd, "bin", "shared-tool");
  const interfaceName = `command:${basename(executable)}`;
  let now = BASE_TIME;
  let sleepCalls = 0;
  const starts = [];
  let failureSnapshot = null;

  const outcome = await runQueue(
    {
      dir,
      jobs: {
        jobs: [
          commandJob(cwd, "fails-once", { executable }),
          commandJob(cwd, "after-cooldown", { executable }),
        ],
      },
      concurrency: "auto",
      maxConcurrency: 1,
      exitWhenIdle: true,
      onState(status) {
        if (
          failureSnapshot === null &&
          status.jobs.find((job) => job.name === "fails-once")?.state === "failed"
        ) {
          failureSnapshot = readState(dir);
        }
      },
    },
    {
      now: () => now,
      async sleep(milliseconds) {
        sleepCalls += 1;
        if (sleepCalls > 1_000) throw new Error("cooldown did not expire");
        now += Math.max(1_000, milliseconds);
      },
      readMachine: () => generousMachine(),
      async runWorker(task) {
        starts.push({ name: task.command[1], at: now });
        if (task.command[1] === "fails-once") {
          return workerResult("failed", { ok: false, reason: "model_error" });
        }
        return workerResult("recovered");
      },
    },
  );

  assert.ok(failureSnapshot);
  const failedJob = failureSnapshot.jobs.find((job) => job.name === "fails-once");
  const waitingJob = failureSnapshot.jobs.find((job) => job.name === "after-cooldown");
  const cooled = failureSnapshot.capacity.interfaces[interfaceName];
  assert.equal(failedJob.state, "failed");
  assert.equal(failedJob.result.reason, "model_error");
  assert.equal(waitingJob.state, "queued");
  assert.equal(cooled.limit, 1);
  assert.equal(cooled.cooldownUntil, Date.parse(failedJob.finishedAt) + 60_000);
  assert.deepEqual(starts.map((entry) => entry.name), ["fails-once", "after-cooldown"]);
  assert.ok(starts[1].at >= cooled.cooldownUntil);
  assert.equal(outcome.exitCode, 2);
  assert.deepEqual(outcome.status.jobs.map((job) => job.state), ["failed", "done"]);
  assert.deepEqual(outcome.status.capacity.interfaces[interfaceName], {
    limit: 2,
    cooldownUntil: null,
  });
});

test("capacity state carries interface history across auto starts and numeric mode removes it", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  const legacy = await runQueue({ dir, concurrency: 1, exitWhenIdle: true });
  assert.equal(Object.hasOwn(legacy.status, "capacity"), false);
  assert.equal(Object.hasOwn(readState(dir), "capacity"), false);

  const executable = join(cwd, "bin", "custom-command");
  const commandInterface = `command:${basename(executable)}`;
  const piInterface = "pi:provider-x";
  const autoEvents = [];
  await runQueue(
    {
      dir,
      jobs: {
        jobs: [
          commandJob(cwd, "command-one", { executable }),
          piJob(cwd, "pi-one", "provider-x/model-y"),
        ],
      },
      concurrency: "auto",
      exitWhenIdle: true,
      onState(status) {
        autoEvents.push(structuredClone(status));
      },
    },
    {
      readMachine: () => generousMachine(),
      async runWorker(task) {
        return workerResult(task.prompt);
      },
    },
  );

  let state = readState(dir);
  assert.deepEqual(Object.keys(state.capacity).sort(), ["interfaces", "max", "reasons"]);
  assert.equal(state.capacity.max, 8);
  assert.deepEqual(Object.keys(state.capacity.interfaces).sort(), [
    commandInterface,
    piInterface,
  ]);
  assert.deepEqual(
    Object.keys(state.capacity.interfaces[commandInterface]).sort(),
    ["cooldownMs", "cooldownUntil", "limit", "successes"],
  );
  assertCapacityReasonShape(state.capacity.reasons);
  assert.ok(autoEvents.length >= 3);
  assert.ok(autoEvents.every((status) => status.capacity?.max === 8));

  let status = queueStatus(dir);
  assert.deepEqual(Object.keys(status.capacity).sort(), ["interfaces", "max", "reasons"]);
  assert.deepEqual(status.capacity.interfaces[commandInterface], {
    limit: 2,
    cooldownUntil: null,
  });
  assert.deepEqual(status.capacity.interfaces[piInterface], {
    limit: 2,
    cooldownUntil: null,
  });
  assertCapacityReasonShape(status.capacity.reasons);

  const cliStatus = await runHeadlessCli(["queue", "status", "--dir", dir]);
  assert.deepEqual(cliStatus.result.capacity, status.capacity);

  await runQueue(
    {
      dir,
      jobs: { jobs: [commandJob(cwd, "command-two", { executable })] },
      concurrency: "auto",
      maxConcurrency: 4,
      exitWhenIdle: true,
    },
    {
      readMachine: () => generousMachine(),
      async runWorker(task) {
        return workerResult(task.prompt);
      },
    },
  );
  state = readState(dir);
  assert.equal(state.capacity.max, 4);
  assert.equal(state.capacity.interfaces[commandInterface].limit, 3);
  assert.equal(state.capacity.interfaces[commandInterface].successes, 0);
  assert.equal(state.capacity.interfaces[piInterface].successes, 1);

  const numericEvents = [];
  await runQueue({
    dir,
    concurrency: 1,
    exitWhenIdle: true,
    onState(statusValue) {
      numericEvents.push(structuredClone(statusValue));
    },
  });
  assert.ok(numericEvents.length >= 2);
  assert.ok(numericEvents.every((entry) => !Object.hasOwn(entry, "capacity")));
  assert.equal(Object.hasOwn(readState(dir), "capacity"), false);
  status = queueStatus(dir);
  assert.deepEqual(Object.keys(status).sort(), ["dir", "jobs", "needsDecision", "runner"]);
});

test("a damaged capacity field is INVALID_STATE and is never overwritten", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  await runQueue(
    {
      dir,
      jobs: { jobs: [commandJob(cwd, "seed-capacity")] },
      concurrency: "auto",
      maxConcurrency: 2,
      exitWhenIdle: true,
    },
    {
      readMachine: () => generousMachine(),
      async runWorker(task) {
        return workerResult(task.prompt);
      },
    },
  );

  const statePath = join(dir, "state.json");
  const damaged = readState(dir);
  damaged.capacity.interfaces = [];
  const damagedText = JSON.stringify(damaged);
  writeFileSync(statePath, damagedText);

  assert.throws(() => queueStatus(dir), expectCode("INVALID_STATE"));
  assert.equal(readFileSync(statePath, "utf8"), damagedText);
  await assert.rejects(
    runQueue({ dir, concurrency: 1, exitWhenIdle: true }),
    expectCode("INVALID_STATE"),
  );
  assert.equal(readFileSync(statePath, "utf8"), damagedText);
});
