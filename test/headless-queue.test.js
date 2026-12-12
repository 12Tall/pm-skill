process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  addQueueJobs,
  decideQueueJob,
  holdQueueJob,
  queueStatus,
  retryQueueJob,
  runQueue,
  validateQueueJobs,
} from "../src/headless-queue.js";
import { findConflicts } from "../src/task-conflict.js";

const headlessCli = fileURLToPath(new URL("../src/headless-cli.js", import.meta.url));

function temporaryDirectory(t, prefix = "pm-headless-queue-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function commandJob(cwd, name, overrides = {}) {
  return {
    name,
    cwd,
    command: [process.execPath, "-e", ""],
    timeoutSeconds: 0,
    ...overrides,
  };
}

function workerResult(text = "ok", overrides = {}) {
  return {
    ok: true,
    reason: null,
    text,
    stderr: "",
    exitCode: 0,
    signal: null,
    durationMs: 1,
    model: null,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 0,
    ...overrides,
  };
}

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

function spawnNode(args) {
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return {
    child,
    result: new Promise((resolve) => {
      child.once("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
    }),
  };
}

test("findConflicts resolves symlinks by path segment and distinguishes declared scopes", (t) => {
  const base = temporaryDirectory(t);
  const work = join(base, "work");
  const other = join(base, "other");
  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(other);
  symlinkSync(work, join(base, "linked-work"));
  symlinkSync(join(base, "future"), join(work, "future-link"));

  assert.deepEqual(
    findConflicts(
      { name: "new", cwd: work, command: ["tool"], writes: ["src/file.js"] },
      [
        {
          name: "declared",
          cwd: other,
          command: ["tool"],
          writes: ["../linked-work/src"],
        },
        { name: "unknown", cwd: work, command: ["tool"] },
        {
          name: "reader",
          cwd: work,
          cli: "pi",
          model: "fake/model",
          mode: "read-only",
        },
      ],
    ),
    [
      {
        job: "declared",
        paths: [join(realpathSync(work), "src", "file.js")],
        declared: true,
      },
      {
        job: "unknown",
        paths: [join(realpathSync(work), "src", "file.js")],
        declared: false,
      },
    ],
  );
  assert.deepEqual(
    findConflicts(
      {
        name: "future-new",
        cwd: work,
        command: ["tool"],
        writes: ["future-link/file.js"],
      },
      [
        {
          name: "future-old",
          cwd: base,
          command: ["tool"],
          writes: ["future"],
        },
      ],
    ),
    [
      {
        job: "future-old",
        paths: [join(base, "future", "file.js")],
        declared: true,
      },
    ],
  );
  assert.throws(
    () =>
      findConflicts(
        {
          name: "reader",
          cwd: work,
          cli: "pi",
          model: "fake/model",
          mode: "read-only",
          writes: ["src"],
        },
        [],
      ),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("validateQueueJobs keeps writes queue-only and rejects a queue directory inside a write scope", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  mkdirSync(cwd);
  const checked = validateQueueJobs(
    { jobs: [commandJob(cwd, "one", { writes: [] })] },
    { baseDir: base },
  );
  assert.deepEqual(checked.jobs[0].writes, []);

  await assert.rejects(
    runQueue({
      dir: join(cwd, "queue"),
      jobs: checked,
      exitWhenIdle: true,
    }),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("runQueue serializes same-batch conflicts, stores no prompt body, and writes private outputs", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);
  const order = [];
  const prompts = [];

  const outcome = await runQueue(
    {
      dir,
      jobs: {
        jobs: [
          commandJob(cwd, "first", { prompt: "private prompt", writes: ["shared"] }),
          commandJob(cwd, "second", { writes: ["shared"] }),
        ],
      },
      concurrency: 2,
      exitWhenIdle: true,
    },
    {
      runWorker: async (task) => {
        order.push(task.prompt === "private prompt" ? "first" : "second");
        prompts.push(task.prompt);
        return workerResult(order.at(-1));
      },
    },
  );

  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(order, ["first", "second"]);
  assert.deepEqual(prompts, ["private prompt", null]);
  assert.deepEqual(outcome.status.jobs.map((job) => job.after), [[], ["first"]]);
  const stateText = readFileSync(join(dir, "state.json"), "utf8");
  assert.equal(stateText.includes("private prompt"), false);
  assertPosixMode(statSync(join(dir, "state.json")).mode, 0o600);
  assertPosixMode(statSync(join(dir, "out", "first-1.txt")).mode, 0o600);
  const promptFiles = Object.values(
    JSON.parse(stateText).jobs.reduce((result, job) => {
      if (job.task.promptFile) result[job.name] = job.task.promptFile;
      return result;
    }, {}),
  );
  assert.equal(promptFiles.length, 1);
  assertPosixMode(statSync(promptFiles[0]).mode, 0o600);
});

test("retry followed by after reverses prior ordering without creating a dependency cycle", async (t) => {
  const base = temporaryDirectory(t, "pm-headless-retry-order-");
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);
  const stop = new AbortController();
  const shared = (name) => commandJob(cwd, name, {
    prompt: name,
    writes: ["shared.txt"],
  });

  await runQueue(
    {
      dir,
      jobs: [shared("a"), shared("b")],
      concurrency: "auto",
      maxConcurrency: 1,
      exitWhenIdle: true,
      signal: stop.signal,
      onState(status) {
        if (status.jobs.some((job) => job.name === "a" && job.state === "failed")) {
          stop.abort();
        }
      },
    },
    {
      readMachine: async () => ({
        cpus: 64,
        load1: 0,
        memoryTotal: 128 * 1024 ** 3,
        memoryAvailable: 64 * 1024 ** 3,
        diskAvailable: 100 * 1024 ** 3,
      }),
      runWorker: async () => workerResult("failed", {
        ok: false,
        reason: "exit_nonzero",
        exitCode: 1,
      }),
    },
  );

  await retryQueueJob(dir, "a");
  const decided = await decideQueueJob(dir, "a", "after");
  const a = decided.jobs.find((job) => job.name === "a");
  const b = decided.jobs.find((job) => job.name === "b");
  assert.equal(a.state, "queued");
  assert.equal(b.state, "queued");
  assert.deepEqual(a.after, ["b"]);
  assert.deepEqual(b.after, []);

  const order = [];
  const completed = await runQueue(
    { dir, concurrency: 1, exitWhenIdle: true },
    {
      runWorker: async (task) => {
        order.push(task.prompt);
        return workerResult(task.prompt);
      },
    },
  );
  assert.equal(completed.exitCode, 0);
  assert.deepEqual(order, ["b", "a"]);
});

test("an inserted conflict holds only waiting work and first orders it after the new job", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);
  let releaseBlocker;
  let blockerStarted;
  const blockerReady = new Promise((resolve) => {
    blockerStarted = resolve;
  });
  const blockerGate = new Promise((resolve) => {
    releaseBlocker = resolve;
  });
  const order = [];
  let blockerSignal = null;

  const running = runQueue(
    {
      dir,
      jobs: {
        jobs: [
          commandJob(cwd, "blocker", { writes: ["blocker"] }),
          commandJob(cwd, "waiting", { writes: ["shared"] }),
        ],
      },
      concurrency: 1,
      exitWhenIdle: true,
    },
    {
      runWorker: async (task, { signal }) => {
        const name = task.command[2] === "" && order.length === 0 ? "blocker" : null;
        if (name === "blocker") {
          blockerSignal = signal;
          order.push("blocker");
          blockerStarted();
          await blockerGate;
          return workerResult("blocker");
        }
        const selected = task.prompt === "new" ? "new" : "waiting";
        order.push(selected);
        return workerResult(selected);
      },
    },
  );
  await blockerReady;
  await assert.rejects(holdQueueJob(dir, "blocker"), expectCode("CANNOT_PAUSE"));
  assert.equal(blockerSignal.aborted, false);

  const added = await addQueueJobs(
    dir,
    {
      jobs: [
        commandJob(cwd, "new", {
          prompt: "new",
          writes: ["shared"],
        }),
      ],
    },
    { baseDir: base },
  );
  assert.equal(added.jobs.find((job) => job.name === "blocker").state, "running");
  assert.equal(added.jobs.find((job) => job.name === "waiting").state, "held");
  assert.equal(added.jobs.find((job) => job.name === "waiting").reason, "new");
  assert.equal(added.jobs.find((job) => job.name === "new").state, "needs_decision");
  assert.equal(blockerSignal.aborted, false);

  const decided = await decideQueueJob(dir, "new", "first");
  assert.equal(decided.jobs.find((job) => job.name === "new").state, "queued");
  assert.deepEqual(decided.jobs.find((job) => job.name === "waiting").after, ["new"]);
  assert.equal(blockerSignal.aborted, false);
  releaseBlocker();
  const outcome = await running;
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(order, ["blocker", "new", "waiting"]);
});

test("the first runner signal never reaches a running task", { timeout: 10000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX signal semantics are required by the queue contract");
    return;
  }
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  const worker = join(base, "worker.mjs");
  const jobsFile = join(base, "jobs.json");
  const ready = join(base, "ready");
  const signalled = join(base, "signalled");
  mkdirSync(cwd);
  writeFileSync(
    worker,
    [
      'import { appendFileSync, writeFileSync } from "node:fs";',
      "const [ready, signalled] = process.argv.slice(2);",
      "process.on('SIGINT', () => appendFileSync(signalled, 'SIGINT\\n'));",
      "process.on('SIGTERM', () => appendFileSync(signalled, 'SIGTERM\\n'));",
      "writeFileSync(ready, 'ready');",
      "setTimeout(() => { process.stdout.write('natural'); process.exit(0); }, 500);",
      "",
    ].join("\n"),
  );
  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        {
          name: "natural",
          cwd,
          command: [process.execPath, worker, ready, signalled],
          timeoutSeconds: 0,
          writes: [],
        },
      ],
    }),
  );

  const running = spawnNode([
    headlessCli,
    "queue",
    "start",
    "--dir",
    dir,
    "--file",
    jobsFile,
    "--exit-when-idle",
  ]);
  t.after(() => {
    try {
      running.child.kill("SIGKILL");
    } catch {}
  });
  assert.equal(await waitUntil(() => existsSync(ready)), true);
  running.child.kill("SIGTERM");
  const result = await running.result;
  assert.deepEqual({ status: result.status, signal: result.signal }, { status: 0, signal: null });
  assert.equal(result.stderr, "");
  assert.equal(existsSync(signalled), false);
  assert.equal(readFileSync(join(dir, "out", "natural-1.txt"), "utf8"), "natural");
  const lines = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.at(-1).runner.active, false);
  assert.equal(lines.at(-1).jobs[0].state, "done");
  assert.equal(queueStatus(dir).jobs[0].state, "done");
});

test("an onState failure drains already-running tasks without aborting them", { timeout: 10000 }, async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  let releaseFirst;
  let releaseSecond;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const secondGate = new Promise((resolve) => {
    releaseSecond = resolve;
  });
  let firstStarted;
  const firstReady = new Promise((resolve) => {
    firstStarted = resolve;
  });
  const started = new Set();
  const signals = new Map();
  const sinkError = new Error("state sink failed");
  let settled = false;

  const running = runQueue(
    {
      dir,
      jobs: {
        jobs: [
          commandJob(cwd, "first", { prompt: "first", writes: [] }),
          commandJob(cwd, "second", { prompt: "second", writes: [] }),
        ],
      },
      concurrency: 2,
      exitWhenIdle: true,
      onState(status) {
        if (status.jobs.filter((job) => job.state === "running").length === 2) {
          throw sinkError;
        }
      },
    },
    {
      runWorker: async (task, { signal }) => {
        const name = task.prompt;
        started.add(name);
        signals.set(name, signal);
        if (name === "first") firstStarted();
        await (name === "first" ? firstGate : secondGate);
        return workerResult(name);
      },
    },
  ).finally(() => {
    settled = true;
  });

  await firstReady;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const abortedBeforeRelease = signals.get("first").aborted;
  const settledBeforeRelease = settled;
  releaseFirst();
  releaseSecond();

  await assert.rejects(running, (error) => error === sinkError);
  assert.equal(abortedBeforeRelease, false);
  assert.equal(settledBeforeRelease, false);
  assert.deepEqual([...started].sort(), ["first", "second"]);
  assert.equal(signals.get("first").aborted, false);
  assert.equal(signals.get("second").aborted, false);
  assert.deepEqual(queueStatus(dir).jobs.map((job) => job.state), ["done", "done"]);
});

test("a state write failure while a task runs waits for its natural completion", { timeout: 10000 }, async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let firstStarted;
  const firstReady = new Promise((resolve) => {
    firstStarted = resolve;
  });
  let firstSignal = null;
  let firstFinished = false;
  let secondStarted = 0;
  let stateBlocked = false;
  let settled = false;

  const running = runQueue(
    {
      dir,
      jobs: {
        jobs: [
          commandJob(cwd, "first", { prompt: "first", writes: [] }),
          commandJob(cwd, "second", { prompt: "second", writes: [] }),
        ],
      },
      concurrency: 2,
      exitWhenIdle: true,
      onState(status) {
        if (
          !stateBlocked &&
          status.jobs.filter((job) => job.state === "running").length === 1
        ) {
          stateBlocked = true;
          const path = join(dir, "state.json");
          rmSync(path, { force: true });
          mkdirSync(path);
        }
      },
    },
    {
      runWorker: async (task, { signal }) => {
        if (task.prompt === "second") {
          secondStarted += 1;
          return workerResult("second");
        }
        firstSignal = signal;
        firstStarted();
        await firstGate;
        firstFinished = true;
        return workerResult("first");
      },
    },
  ).finally(() => {
    settled = true;
  });

  await firstReady;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const abortedBeforeRelease = firstSignal.aborted;
  const settledBeforeRelease = settled;
  releaseFirst();

  await assert.rejects(running, (error) => typeof error?.code === "string");
  assert.equal(abortedBeforeRelease, false);
  assert.equal(settledBeforeRelease, false);
  assert.equal(firstSignal.aborted, false);
  assert.equal(firstFinished, true);
  assert.equal(secondStarted, 0);
  assert.equal(readFileSync(join(dir, "out", "first-1.txt"), "utf8"), "first");
});

test("queue start recovers running work even when the runner lock is already absent", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  await runQueue({ dir, exitWhenIdle: true });
  await addQueueJobs(
    dir,
    { jobs: [commandJob(cwd, "orphaned", { writes: [] })] },
    { baseDir: base },
  );
  const statePath = join(dir, "state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.jobs[0].state = "running";
  state.jobs[0].startedAt = new Date().toISOString();
  writeFileSync(statePath, JSON.stringify(state));
  assert.equal(existsSync(join(dir, "runner.lock")), false);

  let workerCalls = 0;
  const outcome = await runQueue(
    { dir, exitWhenIdle: true },
    {
      runWorker: async () => {
        workerCalls += 1;
        return workerResult();
      },
    },
  );

  const orphaned = outcome.status.jobs.find((job) => job.name === "orphaned");
  assert.equal(workerCalls, 0);
  assert.equal(outcome.exitCode, 3);
  assert.equal(orphaned.state, "interrupted");
  assert.equal(orphaned.reason, "runner_lost");
  assert.equal(orphaned.ok, false);
});

test("dangling saved dependencies are INVALID_STATE and never overwrite queue state", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  await runQueue({ dir, exitWhenIdle: true });
  await addQueueJobs(
    dir,
    { jobs: [commandJob(cwd, "work", { writes: [] })] },
    { baseDir: base },
  );
  const path = join(dir, "state.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  state.jobs[0].after = ["missing-job"];
  writeFileSync(path, JSON.stringify(state));
  const before = readFileSync(path);

  let status = "ACCEPTED";
  try {
    queueStatus(dir);
  } catch (error) {
    status = error.code;
  }

  let start = "ACCEPTED";
  let workerCalls = 0;
  try {
    await runQueue(
      { dir, concurrency: "auto", exitWhenIdle: true },
      {
        async runWorker() {
          workerCalls += 1;
          throw new Error("worker must not start");
        },
      },
    );
  } catch (error) {
    start = error.code;
  }

  assert.deepEqual(
    {
      status,
      start,
      unchanged: before.equals(readFileSync(path)),
      workerCalls,
    },
    {
      status: "INVALID_STATE",
      start: "INVALID_STATE",
      unchanged: true,
      workerCalls: 0,
    },
  );
});

test("a direct queue modification recovers running work when no runner lock exists", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  await runQueue({ dir, exitWhenIdle: true });
  await addQueueJobs(
    dir,
    { jobs: [commandJob(cwd, "orphaned", { writes: [] })] },
    { baseDir: base },
  );
  const statePath = join(dir, "state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.jobs[0].state = "running";
  state.jobs[0].startedAt = new Date().toISOString();
  writeFileSync(statePath, JSON.stringify(state));
  assert.equal(existsSync(join(dir, "runner.lock")), false);

  const updated = await addQueueJobs(
    dir,
    { jobs: [commandJob(cwd, "new-work", { writes: [] })] },
    { baseDir: base },
  );

  const orphaned = updated.jobs.find((job) => job.name === "orphaned");
  assert.equal(orphaned.state, "interrupted");
  assert.equal(orphaned.reason, "runner_lost");
  assert.equal(orphaned.ok, false);
  assert.equal(updated.jobs.find((job) => job.name === "new-work").state, "queued");
});

test("a runner can consume a request before the producer finishes publishing it", { timeout: 15000 }, async (t) => {
  const base = realpathSync(temporaryDirectory(t, "pm-headless-request-publish-"));
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);
  const queueModule = new URL("../src/headless-queue.js", import.meta.url).href;
  const source = `
    import { runQueue } from ${JSON.stringify(queueModule)};
    const stop = new AbortController();
    process.on("message", () => stop.abort());
    let announced = false;
    await runQueue({
      dir: ${JSON.stringify(dir)},
      concurrency: "auto",
      signal: stop.signal,
      onState() {
        if (!announced) {
          announced = true;
          process.send("ready");
        }
      }
    }, {
      readMachine: async () => ({
        cpus: 64, load1: 0,
        memoryTotal: 128 * 1024 ** 3,
        memoryAvailable: 64 * 1024 ** 3,
        diskAvailable: 100 * 1024 ** 3
      }),
      runWorker: async () => ({
        ok: true, reason: null, text: "ok", stderr: "", exitCode: 0
      })
    });
    process.disconnect();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", source], {
    cwd,
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const closed = once(child, "close");
  const ready = once(child, "message");
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const originalChmodSync = fs.chmodSync;

  try {
    await ready;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    fs.chmodSync = (path, mode) => {
      if (
        typeof path === "string" &&
        path.startsWith(join(dir, "requests") + "/") &&
        path.endsWith(".json")
      ) {
        const response = join(dir, "responses", basename(path));
        const deadline = Date.now() + 3000;
        while (!existsSync(response) && Date.now() < deadline) {
          Atomics.wait(sleeper, 0, 0, 10);
        }
      }
      return originalChmodSync(path, mode);
    };
    syncBuiltinESMExports();

    const result = await addQueueJobs(
      dir,
      { jobs: [commandJob(cwd, "added", { writes: [] })] },
      { baseDir: cwd },
    ).then(
      (value) => ({ code: "OK", value }),
      (error) => ({ code: error.code, value: null }),
    );
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    assert.equal(result.code, "OK");
    assert.deepEqual(state.jobs.map((job) => job.name), ["added"]);
    assert.equal(readdirSync(join(dir, "responses")).length, 0);
  } finally {
    fs.chmodSync = originalChmodSync;
    syncBuiltinESMExports();
    if (child.connected) child.send("stop");
    await closed;
    clearTimeout(watchdog);
  }
});

test("a saved runner request succeeds even when its state notification fails", { timeout: 10000 }, async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  mkdirSync(cwd);

  let releaseBlocker;
  const blockerGate = new Promise((resolve) => {
    releaseBlocker = resolve;
  });
  let blockerStarted;
  const blockerReady = new Promise((resolve) => {
    blockerStarted = resolve;
  });
  const sinkError = new Error("request state notification failed");
  let newWorkStarted = 0;

  const running = runQueue(
    {
      dir,
      jobs: {
        jobs: [commandJob(cwd, "blocker", { prompt: "blocker", writes: [] })],
      },
      concurrency: 1,
      exitWhenIdle: true,
      onState(status) {
        if (status.jobs.some((job) => job.name === "new-work")) throw sinkError;
      },
    },
    {
      runWorker: async (task) => {
        if (task.prompt === "blocker") {
          blockerStarted();
          await blockerGate;
          return workerResult("blocker");
        }
        newWorkStarted += 1;
        return workerResult("new-work");
      },
    },
  );
  t.after(() => releaseBlocker());
  await blockerReady;

  const request = await addQueueJobs(
    dir,
    { jobs: [commandJob(cwd, "new-work", { prompt: "new-work", writes: [] })] },
    { baseDir: base },
  ).then(
    (value) => ({ value, error: null }),
    (error) => ({ value: null, error }),
  );
  releaseBlocker();
  await assert.rejects(running, (error) => error === sinkError);

  assert.equal(request.error, null);
  assert.equal(request.value.jobs.find((job) => job.name === "new-work").state, "queued");
  assert.equal(newWorkStarted, 0);
  assert.deepEqual(queueStatus(dir).jobs.map((job) => job.state), ["done", "queued"]);
});

test("queue start ignores a closed stdout pipe and continues dispatching", { timeout: 10000 }, async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const dir = join(base, "queue");
  const worker = join(base, "worker.mjs");
  const jobsFile = join(base, "jobs.json");
  const firstStarted = join(base, "first-started");
  const firstRelease = join(base, "first-release");
  const firstFinished = join(base, "first-finished");
  const secondStarted = join(base, "second-started");
  const secondFinished = join(base, "second-finished");
  mkdirSync(cwd);
  writeFileSync(
    worker,
    [
      'import { existsSync, writeFileSync } from "node:fs";',
      "const [started, release, finished, text] = process.argv.slice(2);",
      "writeFileSync(started, 'started');",
      "while (release !== '-' && !existsSync(release)) {",
      "  await new Promise((resolve) => setTimeout(resolve, 10));",
      "}",
      "writeFileSync(finished, 'finished');",
      "process.stdout.write(text);",
      "",
    ].join("\n"),
  );
  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        {
          name: "first",
          cwd,
          command: [
            process.execPath,
            worker,
            firstStarted,
            firstRelease,
            firstFinished,
            "first-output",
          ],
          timeoutSeconds: 0,
          writes: [],
        },
        {
          name: "second",
          cwd,
          command: [
            process.execPath,
            worker,
            secondStarted,
            "-",
            secondFinished,
            "second-output",
          ],
          timeoutSeconds: 0,
          writes: [],
        },
      ],
    }),
  );

  const running = spawnNode([
    headlessCli,
    "queue",
    "start",
    "--dir",
    dir,
    "--file",
    jobsFile,
    "--concurrency",
    "1",
    "--exit-when-idle",
  ]);
  t.after(() => {
    try {
      running.child.kill("SIGKILL");
    } catch {}
  });
  assert.equal(await waitUntil(() => existsSync(firstStarted)), true);
  const stdoutClosed = new Promise((resolve) => running.child.stdout.once("close", resolve));
  running.child.stdout.destroy();
  await stdoutClosed;
  writeFileSync(firstRelease, "release");

  const result = await running.result;
  assert.deepEqual({ status: result.status, signal: result.signal }, { status: 0, signal: null });
  assert.equal(result.stderr, "");
  assert.equal(existsSync(firstFinished), true);
  assert.equal(existsSync(secondStarted), true);
  assert.equal(existsSync(secondFinished), true);
  assert.equal(readFileSync(join(dir, "out", "first-1.txt"), "utf8"), "first-output");
  assert.equal(readFileSync(join(dir, "out", "second-1.txt"), "utf8"), "second-output");
  assert.deepEqual(queueStatus(dir).jobs.map((job) => job.state), ["done", "done"]);
});
