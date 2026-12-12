process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "headless dispatch, sandbox and pause are not part of the Windows core scope");
import { run as runCli } from "../src/headless-cli.js";
import { queueStatus, runQueue } from "../src/headless-queue.js";

const GIB = 1024 ** 3;

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "pm-headless-capacity-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function commandJob(cwd, name, executable = "/tools/tool") {
  return {
    name,
    cwd,
    command: [executable],
    prompt: name,
    timeoutSeconds: 0,
    writes: [],
  };
}

function piJob(cwd, name, model = "provider/model") {
  return {
    name,
    cli: "pi",
    model,
    mode: "read-only",
    cwd,
    prompt: name,
    timeoutSeconds: 0,
    sandbox: "none",
    writes: [],
  };
}

function result(ok = true, reason = null) {
  return {
    ok,
    reason,
    text: ok ? "ok" : "",
    stderr: "",
    exitCode: ok ? 0 : 1,
    signal: null,
    durationMs: 1,
    model: null,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 0,
  };
}

function generousMachine() {
  return {
    cpus: 16,
    load1: 0,
    memoryTotal: 32 * GIB,
    memoryAvailable: 32 * GIB,
    diskAvailable: 32 * GIB,
  };
}

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(predicate(), true, "timed out waiting for condition");
}

function expectCode(code) {
  return (error) => error?.code === code;
}

test("queue CLI accepts auto with a bounded maximum and rejects max-concurrency otherwise", async () => {
  const calls = [];
  const runQueueStub = async (options) => {
    calls.push(options);
    return { status: { ok: true }, exitCode: 0 };
  };

  await runCli(
    [
      "queue",
      "start",
      "--dir",
      "/synthetic/queue",
      "--concurrency",
      "auto",
      "--max-concurrency",
      "4",
      "--exit-when-idle",
    ],
    { runQueue: runQueueStub },
  );
  assert.deepEqual(calls[0], {
    dir: "/synthetic/queue",
    jobs: null,
    concurrency: "auto",
    maxConcurrency: 4,
    exitWhenIdle: true,
    onState: null,
    signal: null,
  });

  await runCli(
    ["queue", "start", "--dir", "/synthetic/default", "--concurrency", "auto"],
    { runQueue: runQueueStub },
  );
  assert.equal(calls[1].maxConcurrency, 8);

  await assert.rejects(
    runCli(
      ["queue", "start", "--dir", "/synthetic/queue", "--max-concurrency", "2"],
      { runQueue: runQueueStub },
    ),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    runCli(
      [
        "queue",
        "start",
        "--dir",
        "/synthetic/queue",
        "--concurrency",
        "auto",
        "--max-concurrency",
        "65",
      ],
      { runQueue: runQueueStub },
    ),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    runQueue({
      dir: "/synthetic/queue",
      concurrency: 1,
      maxConcurrency: 2,
      exitWhenIdle: true,
    }),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("auto persists all selected jobs before launch, applies interface names, and numeric start removes capacity", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const started = [];
  const persistedRunning = [];
  let machineReads = 0;
  const running = runQueue(
    {
      dir,
      jobs: {
        jobs: [
          commandJob(cwd, "command-one"),
          commandJob(cwd, "command-two"),
          commandJob(cwd, "command-three"),
          piJob(cwd, "pi-one"),
        ],
      },
      concurrency: "auto",
      maxConcurrency: 4,
      exitWhenIdle: true,
    },
    {
      now: () => 1_000_000,
      readMachine: () => {
        machineReads += 1;
        return generousMachine();
      },
      runWorker: async (task) => {
        started.push(task.prompt);
        const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
        persistedRunning.push(
          state.jobs.filter((job) => job.state === "running").map((job) => job.name),
        );
        await gate;
        return result();
      },
    },
  );

  await waitUntil(() => started.length === 3);
  assert.deepEqual([...started].sort(), ["command-one", "command-two", "pi-one"]);
  assert.deepEqual(persistedRunning[0].sort(), [
    "command-one",
    "command-two",
    "pi-one",
  ]);
  release();

  const outcome = await running;
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(started, [
    "command-one",
    "command-two",
    "pi-one",
    "command-three",
  ]);
  assert.equal(machineReads, 1);
  assert.deepEqual(outcome.status.capacity.interfaces, {
    "command:tool": { limit: 3, cooldownUntil: null },
    "pi:provider": { limit: 2, cooldownUntil: null },
  });
  assert.equal(outcome.status.capacity.max, 4);
  assert.equal(
    Object.hasOwn(outcome.status.capacity.interfaces["command:tool"], "successes"),
    false,
  );

  const stored = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.deepEqual(Object.keys(stored.capacity).sort(), [
    "interfaces",
    "max",
    "reasons",
  ]);
  assert.equal(stored.capacity.interfaces["command:tool"].successes, 1);
  assert.equal(stored.capacity.interfaces["command:tool"].cooldownMs, 60_000);

  const numeric = await runQueue({ dir, concurrency: 1, exitWhenIdle: true });
  assert.equal(Object.hasOwn(numeric.status, "capacity"), false);
  assert.equal(
    Object.hasOwn(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")), "capacity"),
    false,
  );
});

test("auto starts no job after SIGTERM arrives during an asynchronous machine read", { timeout: 7000 }, async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  let signalObserved = false;
  let workerCalls = 0;
  const keepalive = setInterval(() => {}, 1000);
  try {
    const stopped = await runQueue(
      {
        dir,
        jobs: { jobs: [commandJob(cwd, "late-start")] },
        concurrency: "auto",
        maxConcurrency: 1,
        exitWhenIdle: true,
      },
      {
        async readMachine() {
          const received = once(process, "SIGTERM").then(() => {
            signalObserved = true;
          });
          let timeout;
          const watchdog = new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("SIGTERM was not observed")),
              2000,
            );
          });
          process.kill(process.pid, "SIGTERM");
          try {
            await Promise.race([received, watchdog]);
          } finally {
            clearTimeout(timeout);
          }
          return generousMachine();
        },
        async runWorker() {
          workerCalls += 1;
          return result();
        },
      },
    );

    assert.equal(signalObserved, true);
    assert.equal(workerCalls, 0);
    assert.equal(stopped.exitCode, 0);
    let state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    assert.equal(state.jobs[0].state, "queued");
    assert.equal(state.jobs[0].attempts, 0);
    assert.equal(state.jobs[0].out, null);

    const resumed = await runQueue(
      { dir, concurrency: 1, exitWhenIdle: true },
      {
        async runWorker() {
          workerCalls += 1;
          return result();
        },
      },
    );
    assert.equal(resumed.exitCode, 0);
    assert.equal(workerCalls, 1);
    state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    assert.equal(state.jobs[0].state, "done");
    assert.equal(state.jobs[0].attempts, 1);
    assert.notEqual(state.jobs[0].out, null);
  } finally {
    clearInterval(keepalive);
  }
});

test("auto keeps a cooled queue alive, rechecks it, and records result state atomically", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  let now = 2_000_000;
  const machineReadTimes = [];
  const starts = [];
  const states = [];
  let calls = 0;
  const outcome = await runQueue(
    {
      dir,
      jobs: {
        jobs: [
          commandJob(cwd, "model-error", "/bin/fake-pi"),
          commandJob(cwd, "after-cooldown", "/bin/fake-pi"),
        ],
      },
      concurrency: "auto",
      maxConcurrency: 1,
      exitWhenIdle: true,
      onState(status) {
        states.push(status);
      },
    },
    {
      now: () => now,
      readMachine: () => {
        machineReadTimes.push(now);
        return generousMachine();
      },
      sleep: async () => {
        now += 10_000;
      },
      runWorker: async (task) => {
        starts.push({ name: task.prompt, at: now });
        calls += 1;
        return calls === 1 ? result(false, "model_error") : result();
      },
    },
  );

  assert.equal(outcome.exitCode, 2);
  assert.deepEqual(starts.map((entry) => entry.name), [
    "model-error",
    "after-cooldown",
  ]);
  assert.ok(starts[1].at >= starts[0].at + 60_000);
  assert.ok(
    states.some((status) =>
      status.capacity?.reasons.some(
        (reason) =>
          reason.code === "cooldown" && reason.interface === "command:fake-pi",
      )),
  );
  for (let index = 1; index < machineReadTimes.length; index += 1) {
    assert.ok(machineReadTimes[index] - machineReadTimes[index - 1] >= 1_000);
  }

  const stored = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.equal(stored.jobs[0].state, "failed");
  assert.equal(stored.jobs[0].reason, "model_error");
  assert.equal(stored.jobs[1].state, "done");
  assert.deepEqual(stored.capacity.interfaces["command:fake-pi"], {
    limit: 2,
    successes: 0,
    cooldownUntil: null,
    cooldownMs: 60_000,
  });
});

test("machine read failure falls back to unknown capacity and malformed capacity is never overwritten", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  let active = 0;
  let maximumActive = 0;
  await runQueue(
    {
      dir,
      jobs: {
        jobs: [
          commandJob(cwd, "one", "/bin/one"),
          commandJob(cwd, "two", "/bin/two"),
          commandJob(cwd, "three", "/bin/three"),
        ],
      },
      concurrency: "auto",
      exitWhenIdle: true,
    },
    {
      readMachine() {
        throw new Error("synthetic machine read failure");
      },
      runWorker: async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return result();
      },
    },
  );
  assert.equal(maximumActive, 2);

  const path = join(dir, "state.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  state.capacity.interfaces["command:broken"] = {
    limit: 0,
    successes: 0,
    cooldownUntil: null,
    cooldownMs: 60_000,
  };
  const corrupted = JSON.stringify(state);
  writeFileSync(path, corrupted);

  assert.throws(() => queueStatus(dir), expectCode("INVALID_STATE"));
  await assert.rejects(
    runQueue({ dir, concurrency: 1, exitWhenIdle: true }),
    expectCode("INVALID_STATE"),
  );
  assert.equal(readFileSync(path, "utf8"), corrupted);
});
