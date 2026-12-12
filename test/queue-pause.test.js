process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import cp, { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  holdQueueJob,
  queueStatus as inspectQueueStatus,
  resumeQueueJob,
  runQueue,
} from "../src/headless-queue.js";
import { runWorker } from "../src/headless.js";
import {
  freezeProcessTree,
  readProcessIdentity,
  resumeProcessTree,
} from "../src/process-freeze.js";

const LINUX_ONLY_SKIP = process.platform === "linux" ? false : "needs Linux running-task freeze; non-Linux returns CANNOT_PAUSE by design (src/process-freeze.js)";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const headlessCli = fileURLToPath(
  new URL("../src/headless-cli.js", import.meta.url),
);

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "pm-queue-pause-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function runNode(args, env, timeout = 10000) {
  return spawnSync(process.execPath, [headlessCli, ...args], {
    cwd: repositoryRoot,
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function spawnNode(args, env, timeout = 20000) {
  const child = spawn(process.execPath, [headlessCli, ...args], {
    cwd: repositoryRoot,
    env,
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
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`queue runner exceeded ${timeout}ms`));
    }, timeout);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
  return { child, result, stderr: () => stderr };
}

function parseLine(text) {
  const lines = text.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, text);
  return JSON.parse(lines[0]);
}

function parseError(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const error = parseLine(result.stderr).error;
  assert.equal(error.code, code);
  assert.equal(typeof error.message, "string");
  return error;
}

function status(queueDir, env) {
  const result = runNode(["queue", "status", "--dir", queueDir], env);
  assert.equal(result.status, 0, result.stderr);
  return parseLine(result.stdout);
}

function statusJob(queueStatus, name) {
  const job = queueStatus.jobs.find((entry) => entry.name === name);
  assert.ok(job, `missing queue job ${name}`);
  return job;
}

async function waitUntil(predicate, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

function processInfo(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = text.lastIndexOf(")");
    const fields = text.slice(close + 2).trim().split(/\s+/);
    return {
      state: fields[0],
      ppid: Number(fields[1]),
      group: Number(fields[2]),
    };
  } catch {
    return null;
  }
}

function fileSize(path) {
  return existsSync(path) ? statSync(path).size : 0;
}

function fakeSandboxFixture(t, { timeoutSeconds = 0, sandbox = "bwrap" } = {}) {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  const queueDir = join(root, "queue");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const release = join(root, "release");
  const heartbeat = join(root, "heartbeat.log");
  const pids = join(root, "pids.json");
  const childScript = join(root, "sandbox-child.mjs");
  const sandboxScript = join(root, "sandbox-root.mjs");
  const jobsFile = join(root, "jobs.json");
  mkdirSync(work);
  mkdirSync(bin);
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(work, "shared.txt"), "shared");
  writeFileSync(join(work, "other.txt"), "other");
  writeFileSync(
    childScript,
    `
      import { appendFileSync } from "node:fs";
      const heartbeat = process.argv[2];
      const timer = setInterval(() => appendFileSync(heartbeat, "c"), 20);
      process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
    `,
  );
  writeFileSync(
    sandboxScript,
    `#!${process.execPath}\n` +
      `if (process.argv[2] === "--help") { process.stdout.write(["--mode", "--model", "--thinking", "--tools", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-approve"].map((flag) => "  " + flag + "  description").join("\\n") + "\\n"); process.exit(0); }\n` +
      `import { spawn } from "node:child_process";\n` +
      `import { appendFileSync, existsSync, writeFileSync } from "node:fs";\n` +
      `const child = spawn(process.execPath, [${JSON.stringify(childScript)}, process.env.PAUSE_HEARTBEAT], { detached: true, stdio: "ignore" });\n` +
      `writeFileSync(process.env.PAUSE_PIDS, JSON.stringify({ root: process.pid, child: child.pid }));\n` +
      `const timer = setInterval(() => appendFileSync(process.env.PAUSE_HEARTBEAT, "r"), 20);\n` +
      `while (!existsSync(process.env.PAUSE_RELEASE)) await new Promise((resolve) => setTimeout(resolve, 20));\n` +
      `clearInterval(timer);\n` +
      `try { process.kill(child.pid, "SIGTERM"); } catch {}\n` +
      `const records = [\n` +
      `  { type: "agent_start" },\n` +
      `  { type: "message_end", message: { role: "assistant", provider: "fake", model: "model", stopReason: "stop", content: [{ type: "text", text: "done" }], usage: {} } },\n` +
      `  { type: "agent_settled", aborted: false },\n` +
      `];\n` +
      `process.stdout.write(records.map(JSON.stringify).join("\\n") + "\\n");\n`,
  );
  chmodSync(sandboxScript, 0o755);
  for (const name of ["bwrap", "pi"]) {
    const path = join(bin, name);
    writeFileSync(path, readFileSync(sandboxScript));
    chmodSync(path, 0o755);
  }
  writeJson(jobsFile, {
    jobs: [
      {
        name: "pausable",
        cli: "pi",
        model: "fake/model",
        mode: "write",
        sandbox,
        cwd: work,
        prompt: "synthetic pause task",
        timeoutSeconds,
        writes: ["shared.txt"],
      },
    ],
  });
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    PAUSE_RELEASE: release,
    PAUSE_HEARTBEAT: heartbeat,
    PAUSE_PIDS: pids,
  };
  return {
    root,
    work,
    queueDir,
    release,
    heartbeat,
    pids,
    jobsFile,
    env,
  };
}

function startFixtureRunner(t, fixture) {
  const running = spawnNode(
    [
      "queue",
      "start",
      "--dir",
      fixture.queueDir,
      "--file",
      fixture.jobsFile,
      "--exit-when-idle",
    ],
    fixture.env,
  );
  t.after(() => {
    try {
      running.child.kill("SIGKILL");
    } catch {}
    if (existsSync(fixture.pids)) {
      const pids = JSON.parse(readFileSync(fixture.pids, "utf8"));
      for (const pid of Object.values(pids)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  });
  return running;
}

async function waitForFixtureStart(fixture, running) {
  assert.equal(
    await waitUntil(() => existsSync(fixture.pids) && fileSize(fixture.heartbeat) > 0),
    true,
    `worker did not start; stderr=${running.stderr()}`,
  );
  return JSON.parse(readFileSync(fixture.pids, "utf8"));
}

test("hold after sandbox exit rejects a recycled PID without signaling it", {
  skip: process.platform !== "linux",
}, async () => {
  const saved = {
    spawn: cp.spawn,
    read: fs.readFileSync,
    list: fs.readdirSync,
    kill: process.kill,
  };
  const pid = 61001;
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const signals = [];
  let birth = "100";
  let state = "S";
  let control = null;
  let worker = null;

  function stat() {
    const fields = Array(20).fill("0");
    fields[0] = state;
    fields[1] = "1";
    fields[19] = birth;
    return `${pid} (synthetic) ${fields.join(" ")}`;
  }

  try {
    cp.spawn = () => child;
    fs.readdirSync = (path, ...args) =>
      String(path) === "/proc" ? [String(pid)] : saved.list(path, ...args);
    fs.readFileSync = (path, ...args) =>
      String(path) === `/proc/${pid}/stat` ? stat() : saved.read(path, ...args);
    process.kill = (target, signal) => {
      assert.equal(target, pid);
      signals.push(`${signal}@${birth}`);
      state = signal === "SIGSTOP" ? "T" : "S";
      return true;
    };
    syncBuiltinESMExports();

    worker = runWorker({
      cli: "pi",
      model: "fake/model",
      mode: "read-only",
      sandbox: "bwrap",
      cwd: "/tmp",
      prompt: "synthetic",
      timeoutSeconds: 0,
    }, {
      launch: () => ({ command: "not-executed", args: [] }),
      onControl: (value) => {
        control = value;
      },
    });
    assert.notEqual(control, null);

    child.exitCode = 0;
    child.emit("exit", 0, null);
    birth = "200";
    state = "S";

    await assert.rejects(
      control.pause(),
      (error) => error?.code === "CANNOT_PAUSE",
    );
    assert.deepEqual(signals, []);
  } finally {
    child.emit("close", 0, null);
    await worker;
    cp.spawn = saved.spawn;
    fs.readFileSync = saved.read;
    fs.readdirSync = saved.list;
    process.kill = saved.kill;
    syncBuiltinESMExports();
    child.stdout.destroy();
    child.stderr.destroy();
  }
});

test("process inspection errors cannot hide a running descendant from freeze verification", {
  skip: process.platform !== "linux",
}, async () => {
  const saved = {
    read: fs.readFileSync,
    list: fs.readdirSync,
    kill: process.kill,
  };
  const nodes = new Map([
    [41001, { ppid: 1, state: "R" }],
    [41002, { ppid: 41001, state: "R" }],
  ]);
  let handle = null;
  let caught = null;

  try {
    fs.readdirSync = () => [...nodes.keys()].map(String);
    fs.readFileSync = (path) => {
      const pid = Number(String(path).split("/")[2]);
      if (pid === 41002) {
        throw Object.assign(new Error("synthetic stat read failure"), {
          code: "EIO",
        });
      }
      const node = nodes.get(pid);
      const fields = Array(20).fill("0");
      fields[0] = node.state;
      fields[1] = String(node.ppid);
      fields[19] = "100";
      return `${pid} (fixture) ${fields.join(" ")}`;
    };
    process.kill = (pid, signal) => {
      nodes.get(pid).state = signal === "SIGSTOP" ? "T" : "R";
      return true;
    };
    syncBuiltinESMExports();

    try {
      handle = await freezeProcessTree({ pid: 41001, startTime: "100" });
    } catch (error) {
      caught = error;
    }
    assert.equal(caught?.code, "CANNOT_PAUSE");
    assert.equal(nodes.get(41001).state, "R");
    assert.equal(nodes.get(41002).state, "R");
  } finally {
    if (handle !== null) resumeProcessTree(handle);
    fs.readFileSync = saved.read;
    fs.readdirSync = saved.list;
    process.kill = saved.kill;
    syncBuiltinESMExports();
  }
});

test("freeze verification that crosses the deadline rolls back instead of succeeding", {
  skip: process.platform !== "linux",
}, async () => {
  const saved = {
    read: fs.readFileSync,
    list: fs.readdirSync,
    kill: process.kill,
    now: Object.getOwnPropertyDescriptor(performance, "now"),
  };
  let clock = 0;
  let scans = 0;
  let state = "R";
  let handle = null;
  let caught = null;

  try {
    Object.defineProperty(performance, "now", {
      configurable: true,
      value: () => clock,
    });
    fs.readdirSync = () => {
      if (++scans === 4) clock = 3001;
      return ["42001"];
    };
    fs.readFileSync = () => {
      const fields = Array(20).fill("0");
      fields[0] = state;
      fields[1] = "1";
      fields[19] = "100";
      return `42001 (fixture) ${fields.join(" ")}`;
    };
    process.kill = (_pid, signal) => {
      state = signal === "SIGSTOP" ? "T" : "R";
      return true;
    };
    syncBuiltinESMExports();

    try {
      handle = await freezeProcessTree({ pid: 42001, startTime: "100" });
    } catch (error) {
      caught = error;
    }
    assert.equal(caught?.code, "CANNOT_PAUSE");
    assert.equal(clock, 3001);
    assert.equal(state, "R");
  } finally {
    if (handle !== null) resumeProcessTree(handle);
    fs.readFileSync = saved.read;
    fs.readdirSync = saved.list;
    process.kill = saved.kill;
    if (saved.now) Object.defineProperty(performance, "now", saved.now);
    else delete performance.now;
    syncBuiltinESMExports();
  }
});

test("claimed running-task holds return their actual result instead of BUSY", {
  skip: process.platform !== "linux",
  timeout: 20000,
}, async (t) => {
  const root = temporaryDirectory(t);
  const cwd = join(root, "work");
  const queueDir = join(root, "queue");
  mkdirSync(cwd);

  const names = ["a", "b", "c", "d"];
  const finish = [];
  let completedPauses = 0;
  const running = runQueue({
    dir: queueDir,
    concurrency: 4,
    exitWhenIdle: true,
    jobs: names.map((name) => ({
      name,
      cli: "pi",
      model: "fake/model",
      mode: "read-only",
      sandbox: "bwrap",
      cwd,
      prompt: name,
      timeoutSeconds: 0,
      writes: [],
    })),
  }, {
    runWorker(_task, { onControl }) {
      return new Promise((resolve) => {
        finish.push(() => resolve({ ok: true, text: "done" }));
        onControl({
          async pause() {
            await new Promise((pauseResolve) => setTimeout(pauseResolve, 2800));
            completedPauses += 1;
          },
          async resume() {},
        });
      });
    },
  });

  try {
    assert.equal(await waitUntil(() => finish.length === names.length), true);
    const replies = await Promise.allSettled(
      names.map((name) => holdQueueJob(queueDir, name)),
    );
    assert.equal(
      await waitUntil(() => completedPauses === names.length, 4000),
      true,
    );
    assert.deepEqual(
      replies.map((reply) => reply.status),
      names.map(() => "fulfilled"),
    );
  } finally {
    for (const complete of finish) complete();
    await running;
  }
});

test("a runner failure still accepts manual resume when automatic resume fails", { skip: LINUX_ONLY_SKIP, 
  timeout: 20000,
}, async (t) => {
  const root = temporaryDirectory(t);
  const cwd = join(root, "work");
  const queueDir = join(root, "queue");
  mkdirSync(cwd);

  let readyResolve;
  let resumeResolve;
  let release;
  let workerSignal;
  let resumeCalls = 0;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });
  const resumeAttempted = new Promise((resolve) => {
    resumeResolve = resolve;
  });
  const running = runQueue({
    dir: queueDir,
    exitWhenIdle: true,
    jobs: [{
      name: "task",
      cli: "pi",
      model: "fake/model",
      mode: "read-only",
      sandbox: "bwrap",
      cwd,
      prompt: "synthetic",
      timeoutSeconds: 0,
      writes: [],
    }],
    onState(queueState) {
      if (queueState.jobs.some((job) => job.pausedAt)) {
        throw new Error("synthetic observer failure");
      }
    },
  }, {
    runWorker(_task, { signal, onControl }) {
      workerSignal = signal;
      return new Promise((resolve) => {
        release = () => resolve({
          ok: !signal.aborted,
          reason: signal.aborted ? "stopped" : null,
          text: "",
        });
        signal.addEventListener("abort", release, { once: true });
        onControl({
          async pause() {},
          async resume() {
            resumeCalls += 1;
            resumeResolve();
            if (resumeCalls === 1) {
              throw Object.assign(new Error("synthetic resume failure"), {
                code: "CANNOT_PAUSE",
              });
            }
          },
        });
        readyResolve();
      });
    },
  }).catch((error) => error);

  try {
    await ready;
    await holdQueueJob(queueDir, "task");
    await resumeAttempted;
    process.emit("SIGINT");
    await resumeQueueJob(queueDir, "task");
    assert.equal(resumeCalls, 2);
    assert.equal(
      Object.hasOwn(inspectQueueStatus(queueDir).jobs[0], "pausedAt"),
      false,
    );
    assert.equal(workerSignal.aborted, false);
    release();
    const failure = await running;
    assert.equal(failure.message, "synthetic observer failure");
    assert.equal(inspectQueueStatus(queueDir).jobs[0].state, "done");
  } finally {
    release?.();
    await running;
  }
});

test("an incomplete freeze rolls back every process stopped by the attempt", {
  skip: process.platform !== "linux",
  timeout: 5000,
}, async (t) => {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { detached: true, stdio: "ignore" },
  );
  t.after(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  });
  assert.equal(
    await waitUntil(() => readProcessIdentity(child.pid) !== null),
    true,
  );
  const identity = readProcessIdentity(child.pid);
  await assert.rejects(
    freezeProcessTree(identity, { timeoutMs: 1, pollMs: 1 }),
    (error) => error?.code === "CANNOT_PAUSE",
  );
  assert.equal(
    await waitUntil(() => processInfo(child.pid)?.state !== "T"),
    true,
  );
});

test("running pi+bwrap hold freezes the full descendant tree, excludes paused time, and still occupies conflicts", { skip: LINUX_ONLY_SKIP, timeout: 20000 }, async (t) => {
  const fixture = fakeSandboxFixture(t, { timeoutSeconds: 1 });
  const running = startFixtureRunner(t, fixture);
  const pids = await waitForFixtureStart(fixture, running);
  await new Promise((resolve) => setTimeout(resolve, 150));

  const held = runNode(
    ["queue", "hold", "--dir", fixture.queueDir, "--job", "pausable"],
    fixture.env,
  );
  assert.equal(held.status, 0, held.stderr);
  const heldStatus = parseLine(held.stdout);
  const heldJob = statusJob(heldStatus, "pausable");
  assert.equal(heldJob.state, "running");
  assert.match(heldJob.pausedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
  assert.equal(processInfo(pids.root).state, "T");
  assert.equal(processInfo(pids.child).state, "T");
  assert.notEqual(processInfo(pids.root).group, processInfo(pids.child).group);

  const frozenSize = fileSize(fixture.heartbeat);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(fileSize(fixture.heartbeat), frozenSize);
  parseError(
    runNode(
      ["queue", "hold", "--dir", fixture.queueDir, "--job", "pausable"],
      fixture.env,
    ),
    "INVALID_STATE",
  );

  const urgentFile = join(fixture.root, "urgent.json");
  writeJson(urgentFile, {
    jobs: [
      {
        name: "urgent",
        command: [process.execPath, "-e", ""],
        cwd: fixture.work,
        timeoutSeconds: 0,
        writes: ["shared.txt"],
      },
      {
        name: "compatible",
        command: [process.execPath, "-e", ""],
        cwd: fixture.work,
        timeoutSeconds: 0,
        writes: ["other.txt"],
      },
    ],
  });
  const added = runNode(
    ["queue", "add", "--dir", fixture.queueDir, "--file", urgentFile],
    fixture.env,
  );
  assert.equal(added.status, 0, added.stderr);
  const addedStatus = parseLine(added.stdout);
  assert.equal(statusJob(addedStatus, "urgent").state, "needs_decision");
  assert.equal(statusJob(addedStatus, "compatible").state, "queued");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    statusJob(status(fixture.queueDir, fixture.env), "compatible").state,
    "queued",
  );
  parseError(
    runNode(
      [
        "queue",
        "decide",
        "--dir",
        fixture.queueDir,
        "--job",
        "urgent",
        "--action",
        "first",
      ],
      fixture.env,
    ),
    "CANNOT_PAUSE",
  );
  assert.equal(
    runNode(
      [
        "queue",
        "decide",
        "--dir",
        fixture.queueDir,
        "--job",
        "urgent",
        "--action",
        "drop",
      ],
      fixture.env,
    ).status,
    0,
  );

  const resumed = runNode(
    ["queue", "resume", "--dir", fixture.queueDir, "--job", "pausable"],
    fixture.env,
  );
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(Object.hasOwn(statusJob(parseLine(resumed.stdout), "pausable"), "pausedAt"), false);
  assert.equal(
    await waitUntil(() => fileSize(fixture.heartbeat) > frozenSize),
    true,
  );
  writeFileSync(fixture.release, "release");
  const result = await running.result;
  assert.equal(result.status, 0, result.stderr);
  const final = status(fixture.queueDir, fixture.env);
  assert.equal(statusJob(final, "pausable").state, "done");
  assert.equal(statusJob(final, "compatible").state, "done");
  assert.equal(Object.hasOwn(statusJob(final, "pausable"), "pausedAt"), false);
  const saved = JSON.parse(readFileSync(join(fixture.queueDir, "state.json"), "utf8"));
  assert.ok(saved.jobs[0].result.durationMs >= 1200);
});

test("running pi+none hold freezes and resumes the full descendant tree", { skip: LINUX_ONLY_SKIP, timeout: 12000 }, async (t) => {
  const fixture = fakeSandboxFixture(t, { sandbox: "none" });
  const running = startFixtureRunner(t, fixture);
  const pids = await waitForFixtureStart(fixture, running);

  const held = runNode(
    ["queue", "hold", "--dir", fixture.queueDir, "--job", "pausable"],
    fixture.env,
  );
  assert.equal(held.status, 0, held.stderr);
  assert.equal(
    Object.hasOwn(statusJob(parseLine(held.stdout), "pausable"), "pausedAt"),
    true,
  );
  assert.equal(processInfo(pids.root).state, "T");
  assert.equal(processInfo(pids.child).state, "T");

  const frozenSize = fileSize(fixture.heartbeat);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fileSize(fixture.heartbeat), frozenSize);

  const resumed = runNode(
    ["queue", "resume", "--dir", fixture.queueDir, "--job", "pausable"],
    fixture.env,
  );
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(
    Object.hasOwn(statusJob(parseLine(resumed.stdout), "pausable"), "pausedAt"),
    false,
  );
  assert.equal(
    await waitUntil(() => fileSize(fixture.heartbeat) > frozenSize),
    true,
  );
  writeFileSync(fixture.release, "release");
  assert.equal((await running.result).status, 0);
});

test("first signal warns once for paused jobs and second signal resumes then terminates them", { skip: LINUX_ONLY_SKIP, timeout: 20000 }, async (t) => {
  const fixture = fakeSandboxFixture(t);
  const running = startFixtureRunner(t, fixture);
  const pids = await waitForFixtureStart(fixture, running);
  assert.equal(
    runNode(
      ["queue", "hold", "--dir", fixture.queueDir, "--job", "pausable"],
      fixture.env,
    ).status,
    0,
  );

  assert.equal(running.child.kill("SIGTERM"), true);
  assert.equal(
    await waitUntil(() => running.stderr().includes("pausable") && running.stderr().includes("resume or press Ctrl-C again")),
    true,
  );
  assert.equal(running.child.exitCode, null);
  assert.equal(Object.hasOwn(statusJob(status(fixture.queueDir, fixture.env), "pausable"), "pausedAt"), true);

  assert.equal(running.child.kill("SIGTERM"), true);
  const result = await running.result;
  assert.equal(result.status, 2, result.stderr);
  assert.equal(
    result.stderr.split("resume or press Ctrl-C again").length - 1,
    1,
  );
  const job = statusJob(status(fixture.queueDir, fixture.env), "pausable");
  assert.equal(job.state, "failed");
  assert.equal(job.reason, "stopped");
  assert.equal(Object.hasOwn(job, "pausedAt"), false);
  assert.equal(
    await waitUntil(() => processInfo(pids.root) === null && processInfo(pids.child) === null),
    true,
  );
});

test("a killed queue runner is detected by the monitor, which resumes the sandbox before restart marks it interrupted", { skip: LINUX_ONLY_SKIP, timeout: 20000 }, async (t) => {
  const fixture = fakeSandboxFixture(t);
  const running = startFixtureRunner(t, fixture);
  const pids = await waitForFixtureStart(fixture, running);
  assert.equal(
    runNode(
      ["queue", "hold", "--dir", fixture.queueDir, "--job", "pausable"],
      fixture.env,
    ).status,
    0,
  );
  const frozenSize = fileSize(fixture.heartbeat);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(fileSize(fixture.heartbeat), frozenSize);

  running.child.kill("SIGKILL");
  const killed = await running.result;
  assert.equal(killed.signal, "SIGKILL");
  assert.equal(
    await waitUntil(() => fileSize(fixture.heartbeat) > frozenSize),
    true,
    "monitor did not resume the sandbox after runner death",
  );
  assert.notEqual(processInfo(pids.root), null);
  assert.notEqual(processInfo(pids.child), null);

  const restarted = runNode(
    ["queue", "start", "--dir", fixture.queueDir, "--exit-when-idle"],
    fixture.env,
  );
  assert.equal(restarted.status, 3, restarted.stderr);
  const job = statusJob(status(fixture.queueDir, fixture.env), "pausable");
  assert.equal(job.state, "interrupted");
  assert.equal(job.reason, "runner_lost");
  assert.equal(Object.hasOwn(job, "pausedAt"), false);

  writeFileSync(fixture.release, "release");
  assert.equal(
    await waitUntil(() => processInfo(pids.root) === null && processInfo(pids.child) === null),
    true,
  );
});
