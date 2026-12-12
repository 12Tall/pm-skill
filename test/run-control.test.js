process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { onCleanup } from "./cleanup.js";
import { spawn, spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "running-task control relies on POSIX signals; not in the Windows core scope");
import { fileURLToPath, pathToFileURL } from "node:url";
import { runJobs, validateJobs } from "../src/headless-jobs.js";
import {
  agentPromptIndexOf,
  markAgentPromptIndex,
  runWorker,
  validateTask,
} from "../src/headless.js";
import {
  freezeProcessTree,
  readProcessIdentity,
  resumeProcessTree,
} from "../src/process-freeze.js";
import {
  assertControlDirPaths,
  controlStatus,
  createRunController,
  holdControlledJob,
  resumeControlledJob,
  runControlledWorker,
} from "../src/run-control.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const headlessCli = fileURLToPath(
  new URL("../src/headless-cli.js", import.meta.url),
);

const TOP_LEVEL_KEYS = [
  "contract",
  "version",
  "runId",
  "controlVersion",
  "mode",
  "state",
  "runner",
  "startedAt",
  "updatedAt",
  "finishedAt",
  "round",
  "warnings",
  "jobs",
].sort();

const RESULT_KEYS = [
  "contract",
  "version",
  "action",
  "runId",
  "controlVersion",
  "job",
  "warnings",
].sort();

const JOB_KEYS_BASE = [
  "name",
  "round",
  "state",
  "ok",
  "reason",
  "controlVersion",
].sort();

const JOB_KEYS_PAUSED = [
  "name",
  "round",
  "state",
  "pausedAt",
  "ok",
  "reason",
  "controlVersion",
].sort();

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitUntil(predicate, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(20);
  }
  return predicate();
}

function temporaryDirectory(t, prefix = "pm-run-control-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  onCleanup(t, () => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function stopProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return;
  try {
    process.kill(pid, "SIGCONT");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

function trackPid(t, getPid) {
  onCleanup(t, () => {
    const pid = typeof getPid === "function" ? getPid() : getPid;
    stopProcess(pid);
  });
}

function processInfo(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = text.lastIndexOf(")");
    const fields = text.slice(close + 2).trim().split(/\s+/);
    return {
      state: fields[0],
      ppid: Number(fields[1]),
      processGroupId: Number(fields[2]),
      sessionId: Number(fields[3]),
      startTime: fields[19],
    };
  } catch {
    return null;
  }
}

function processRunning(pid) {
  const info = processInfo(pid);
  return info !== null && !["Z", "X", "x"].includes(info.state);
}

function heartbeatSize(path) {
  return existsSync(path) ? statSync(path).size : 0;
}

function writeHeartbeatLeaf(path) {
  writeFileSync(
    path,
    [
      'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
      "const [heartbeat, release, pidFile = '', finalOutput = ''] = process.argv.slice(2);",
      "if (pidFile) writeFileSync(pidFile, String(process.pid));",
      "const timer = setInterval(() => appendFileSync(heartbeat, '.'), 20);",
      "while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 15));",
      "clearInterval(timer);",
      "if (finalOutput) process.stdout.write(finalOutput);",
      "",
    ].join("\n"),
  );
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [headlessCli, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: options.timeout ?? 15000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function spawnCli(t, args, options = {}) {
  const child = spawn(process.execPath, [headlessCli, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: options.env ?? process.env,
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
    const timeoutMs = options.timeout ?? 25000;
    const timer = setTimeout(() => {
      stopProcess(child.pid);
      reject(new Error(`cli runner exceeded ${timeoutMs}ms: ${stderr}`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
  onCleanup(t, async () => {
    stopProcess(child.pid);
    try {
      await result;
    } catch {}
  });
  return {
    child,
    result,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

function singleJsonLine(text) {
  const lines = text.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, text);
  return JSON.parse(lines[0]);
}

function lastJsonLine(text) {
  const lines = text.trim().split("\n").filter(Boolean);
  assert.ok(lines.length >= 1, text);
  return JSON.parse(lines[lines.length - 1]);
}

function parseError(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const error = singleJsonLine(result.stderr).error;
  assert.equal(error.code, code);
  assert.equal(typeof error.message, "string");
  return error;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function assertClosedKeys(value, expectedKeys) {
  assert.deepEqual(Object.keys(value).sort(), expectedKeys);
}

function assertIsoUtc(value) {
  assert.equal(typeof value, "string");
  assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
}

function assertJobEnvelope(job, { paused = false } = {}) {
  assertClosedKeys(job, paused ? JOB_KEYS_PAUSED : JOB_KEYS_BASE);
  if (paused) assertIsoUtc(job.pausedAt);
}

function assertStatusEnvelope(status) {
  assertClosedKeys(status, TOP_LEVEL_KEYS);
  assert.equal(status.contract, "pm.run-control");
  assert.equal(status.version, 1);
  assert.match(status.runId, /^[0-9a-f]{32}$/);
  assert.ok(Number.isSafeInteger(status.controlVersion) && status.controlVersion >= 1);
  assert.ok(Array.isArray(status.warnings));
  assert.ok(Array.isArray(status.jobs) && status.jobs.length > 0);
  assertClosedKeys(status.runner, ["pid", "startTime"].sort());
  assertIsoUtc(status.startedAt);
  assertIsoUtc(status.updatedAt);
}

function assertControlResultEnvelope(envelope, action) {
  assertClosedKeys(envelope, RESULT_KEYS);
  assert.equal(envelope.contract, "pm.run-control-result");
  assert.equal(envelope.version, 1);
  assert.equal(envelope.action, action);
  assert.match(envelope.runId, /^[0-9a-f]{32}$/);
  assert.ok(Number.isSafeInteger(envelope.controlVersion) && envelope.controlVersion >= 1);
  assert.ok(Array.isArray(envelope.warnings));
}

function controlJob(dir, name = "run") {
  const status = controlStatus(dir);
  const job = status.jobs.find((entry) => entry.name === name);
  assert.ok(job, `missing job ${name} in control status`);
  return { status, job };
}

function readJsonLines(path) {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  return text.trim().length === 0
    ? []
    : text.trim().split("\n").map((line) => JSON.parse(line));
}

// =============================================================================
// 1. run lifecycle & API/CLI contracts
// =============================================================================

test("agentPromptIndexOf reads marked agent prompt indices without exposing internal map", (t) => {
  const work = temporaryDirectory(t);
  const task = validateTask({
    command: [process.execPath, "-e", "{prompt}"],
    cwd: work,
    prompt: "hello",
    timeoutSeconds: 0,
  });
  assert.equal(agentPromptIndexOf(task), undefined);
  markAgentPromptIndex(task, 2);
  assert.equal(agentPromptIndexOf(task), 2);
  assert.equal(agentPromptIndexOf(null), undefined);
  assert.equal(agentPromptIndexOf({}), undefined);
});

test("API closed-key checks and control validation order enforce exact error codes", async (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  const controlDir = join(root, "ctrl");
  const missingDir = join(root, "missing-ctrl");
  mkdirSync(work);
  const task = {
    command: [process.execPath, "-e", ""],
    cwd: work,
    timeoutSeconds: 0,
  };

  await assert.rejects(
    () => runControlledWorker(task, { extra: true }, { controlDir }),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () => runControlledWorker(task, { launch: () => ({ command: "x", args: [] }) }, { controlDir }),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () => runControlledWorker(task, {}, { controlDir, extra: true }),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () => runControlledWorker(task, {}, Object.create({ controlDir })),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () => runControlledWorker(task, {}, [controlDir]),
    expectCode("INVALID_ARGUMENT"),
  );

  assert.throws(
    () => createRunController({ controlDir, mode: "run", jobNames: ["run"], extra: true }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.throws(
    () => createRunController({ controlDir, mode: "invalid", jobNames: ["run"] }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.throws(
    () => createRunController({ controlDir, mode: "run", jobNames: [] }),
    expectCode("INVALID_ARGUMENT"),
  );

  await assert.rejects(
    () => holdControlledJob(controlDir, { extra: true }),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () => resumeControlledJob(controlDir, { extra: true }),
    expectCode("INVALID_ARGUMENT"),
  );
  for (const badTimeout of [0, -1, 60001, 1.5, "1000", null]) {
    await assert.rejects(
      () => holdControlledJob(missingDir, { timeoutMs: badTimeout }),
      expectCode("INVALID_ARGUMENT"),
    );
    await assert.rejects(
      () => resumeControlledJob(missingDir, { timeoutMs: badTimeout }),
      expectCode("INVALID_ARGUMENT"),
    );
  }

  // Validation order: missing dir -> NOT_FOUND before --job syntax check
  assert.throws(() => controlStatus(missingDir), expectCode("NOT_FOUND"));
  await assert.rejects(
    () => holdControlledJob(missingDir, { job: "INVALID JOB!" }),
    expectCode("NOT_FOUND"),
  );

  // Validation order: corrupt control.json -> INVALID_STATE before --job validation
  const corruptDir = join(root, "corrupt-ctrl");
  mkdirSync(corruptDir);
  writeFileSync(join(corruptDir, "control.json"), "{broken");
  assert.throws(() => controlStatus(corruptDir), expectCode("INVALID_STATE"));
  await assert.rejects(
    () => holdControlledJob(corruptDir, { job: "INVALID JOB!" }),
    expectCode("INVALID_STATE"),
  );

  // Validation order: valid finished control.json -> --job syntax before NOT_FOUND before INVALID_STATE
  const finishedDir = join(root, "finished-ctrl");
  mkdirSync(finishedDir);
  writeFileSync(
    join(finishedDir, "control.json"),
    JSON.stringify({
      contract: "pm.run-control",
      version: 1,
      runId: "0123456789abcdef0123456789abcdef",
      controlVersion: 2,
      mode: "jobs",
      state: "finished",
      runner: { pid: process.pid, startTime: process.platform === "linux" ? "1" : null },
      startedAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:01.000Z",
      finishedAt: "2026-12-10T00:00:01.000Z",
      round: 1,
      warnings: [],
      jobs: [
        {
          name: "alpha",
          round: 1,
          state: "done",
          ok: true,
          reason: null,
          controlVersion: 2,
        },
      ],
    }),
  );
  await assert.rejects(
    () => holdControlledJob(finishedDir),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () => holdControlledJob(finishedDir, { job: "" }),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () => holdControlledJob(finishedDir, { job: "BAD_NAME" }),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () => holdControlledJob(finishedDir, { job: "missing" }),
    expectCode("NOT_FOUND"),
  );
  await assert.rejects(
    () => holdControlledJob(finishedDir, { job: "alpha" }),
    expectCode("INVALID_STATE"),
  );
  await assert.rejects(
    () => resumeControlledJob(finishedDir, { job: "alpha" }),
    expectCode("INVALID_STATE"),
  );

  // CLI validation errors
  parseError(runCli(["control"]), "INVALID_ARGUMENT");
  const badSub = runCli(["control", "bogus", "--dir", missingDir]);
  const badSubErr = parseError(badSub, "INVALID_ARGUMENT");
  assert.match(badSubErr.message, /status.*hold.*resume/);
  const missingDirCli = runCli(["control", "status"]);
  assert.match(parseError(missingDirCli, "INVALID_ARGUMENT").message, /--dir/);
  parseError(runCli(["control", "status", "--dir", missingDir]), "NOT_FOUND");
  parseError(runCli(["control", "hold", "--dir", finishedDir]), "INVALID_ARGUMENT");
});

test(
  "run --control-dir pauses/resumes, rejects duplicate hold/resume, excludes paused time from timeoutSeconds, and includes total durationMs",
  { skip: process.platform !== "linux", timeout: 25000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const controlDir = join(root, "ctrl");
    const out = join(root, "out.txt");
    const leaf = join(root, "heartbeat.mjs");
    const heartbeat = join(root, "heartbeat.log");
    const release = join(root, "release");
    const pidFile = join(root, "pid.txt");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);

    const runner = spawnCli(t, [
      "run",
      "--cwd",
      work,
      "--out",
      out,
      "--control-dir",
      controlDir,
      "--timeout",
      "2",
      "--",
      process.execPath,
      leaf,
      heartbeat,
      release,
      pidFile,
      "done-output",
    ]);
    trackPid(t, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null));

    assert.equal(
      await waitUntil(() => existsSync(pidFile) && heartbeatSize(heartbeat) > 0),
      true,
      runner.stderr(),
    );
    const workerPid = Number(readFileSync(pidFile, "utf8"));

    const initialStatusCli = runCli(["control", "status", "--dir", controlDir]);
    assert.equal(initialStatusCli.status, 0, initialStatusCli.stderr);
    const initialStatus = singleJsonLine(initialStatusCli.stdout);
    assertStatusEnvelope(initialStatus);
    assert.equal(initialStatus.mode, "run");
    assert.equal(initialStatus.state, "running");
    assert.equal(initialStatus.finishedAt, null);
    assert.equal(initialStatus.round, 1);
    assert.equal(initialStatus.jobs[0].name, "run");
    assert.equal(initialStatus.jobs[0].state, "running");
    assertJobEnvelope(initialStatus.jobs[0], { paused: false });

    const holdCli = runCli(["control", "hold", "--dir", controlDir]);
    assert.equal(holdCli.status, 0, holdCli.stderr);
    const heldResult = singleJsonLine(holdCli.stdout);
    assertControlResultEnvelope(heldResult, "hold");
    assert.equal(heldResult.job.name, "run");
    assert.equal(heldResult.job.state, "running");
    assertJobEnvelope(heldResult.job, { paused: true });
    assert.equal(processInfo(workerPid)?.state, "T");

    // Duplicate hold -> INVALID_STATE
    parseError(runCli(["control", "hold", "--dir", controlDir]), "INVALID_STATE");

    const frozenSize = heartbeatSize(heartbeat);
    // Sleep 2.2s (> timeout 2s) while paused; timeoutSeconds must NOT fire while paused
    await delay(2200);
    assert.equal(heartbeatSize(heartbeat), frozenSize);
    assert.equal(runner.child.exitCode, null);

    const resumeCli = runCli(["control", "resume", "--dir", controlDir]);
    assert.equal(resumeCli.status, 0, resumeCli.stderr);
    const resumedResult = singleJsonLine(resumeCli.stdout);
    assertControlResultEnvelope(resumedResult, "resume");
    assert.equal(resumedResult.job.state, "running");
    assertJobEnvelope(resumedResult.job, { paused: false });

    // Duplicate resume -> INVALID_STATE
    parseError(runCli(["control", "resume", "--dir", controlDir]), "INVALID_STATE");

    assert.equal(
      await waitUntil(() => heartbeatSize(heartbeat) > frozenSize),
      true,
    );
    writeFileSync(release, "go");

    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
    const runOutput = singleJsonLine(outcome.stdout);
    assert.equal(runOutput.ok, true);
    assert.ok(runOutput.durationMs >= 2200, `durationMs=${runOutput.durationMs}`);
    assert.equal(readFileSync(out, "utf8"), "done-output");

    const finalStatus = controlStatus(controlDir);
    assertStatusEnvelope(finalStatus);
    assert.equal(finalStatus.state, "finished");
    assertIsoUtc(finalStatus.finishedAt);
    assert.equal(finalStatus.jobs[0].state, "done");
    assert.equal(finalStatus.jobs[0].ok, true);
    assert.equal(finalStatus.jobs[0].reason, null);
    assertJobEnvelope(finalStatus.jobs[0], { paused: false });
  },
);

test(
  "run --control-dir timeout after resume terminates same-session reparented descendants",
  { skip: process.platform !== "linux", timeout: 20000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const controlDir = join(root, "ctrl");
    const out = join(root, "out.txt");
    const pidsFile = join(root, "pids.json");
    const leaf = join(root, "leaf.mjs");
    const launcher = join(root, "launcher.mjs");
    mkdirSync(work);
    writeFileSync(leaf, "setInterval(() => {}, 1000);\n");
    writeFileSync(
      launcher,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        "const [leaf, pidsFile] = process.argv.slice(2);",
        "const child = spawn(process.execPath, [leaf], { stdio: ['ignore', 'inherit', 'inherit'] });",
        "writeFileSync(pidsFile, JSON.stringify({ root: process.pid, child: child.pid }));",
        "process.exit(0);",
      ].join("\n"),
    );

    const runner = spawnCli(t, [
      "run",
      "--cwd",
      work,
      "--out",
      out,
      "--control-dir",
      controlDir,
      "--timeout",
      "1",
      "--",
      process.execPath,
      launcher,
      leaf,
      pidsFile,
    ]);
    let pids = null;
    trackPid(t, () => pids?.root);
    trackPid(t, () => pids?.child);

    assert.equal(await waitUntil(() => existsSync(pidsFile)), true, runner.stderr());
    pids = JSON.parse(readFileSync(pidsFile, "utf8"));
    assert.equal(await waitUntil(() => !processRunning(pids.root)), true);

    const held = await holdControlledJob(controlDir);
    assert.equal(processInfo(pids.child)?.state, "T");
    assert.ok(held.job.pausedAt);
    await delay(200);
    await resumeControlledJob(controlDir);

    const outcome = await runner.result;
    assert.equal(outcome.status, 2, outcome.stderr);
    const payload = singleJsonLine(outcome.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.reason, "timeout");
    assert.equal(await waitUntil(() => !processRunning(pids.child)), true);
  },
);

test(
  "2x Ctrl-C on run --control-dir: 1st signal with paused task warns once and allows resume -> exit 0; without paused task exits 2; 2nd signal kills paused task -> exit 2",
  { skip: process.platform !== "linux", timeout: 30000 },
  async (t) => {
    // Case A: 1st signal while paused -> warn once, resume -> ok: true, exit 0
    {
      const root = temporaryDirectory(t, "pm-rc-sig1-resume-");
      const work = join(root, "work");
      const controlDir = join(root, "ctrl");
      const out = join(root, "out.txt");
      const leaf = join(root, "heartbeat.mjs");
      const heartbeat = join(root, "heartbeat.log");
      const release = join(root, "release");
      const pidFile = join(root, "pid.txt");
      mkdirSync(work);
      writeHeartbeatLeaf(leaf);

      const runner = spawnCli(t, [
        "run",
        "--cwd",
        work,
        "--out",
        out,
        "--control-dir",
        controlDir,
        "--",
        process.execPath,
        leaf,
        heartbeat,
        release,
        pidFile,
        "resumed-ok",
      ]);
      trackPid(t, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null));

      assert.equal(
        await waitUntil(() => existsSync(pidFile) && heartbeatSize(heartbeat) > 0),
        true,
        runner.stderr(),
      );
      await holdControlledJob(controlDir);

      assert.equal(runner.child.kill("SIGINT"), true);
      assert.equal(
        await waitUntil(
          () => runner.stderr().includes("run") && /resume/i.test(runner.stderr()),
        ),
        true,
        runner.stderr(),
      );
      assert.equal(runner.child.exitCode, null);
      assert.ok(controlJob(controlDir, "run").job.pausedAt);

      await resumeControlledJob(controlDir);
      writeFileSync(release, "done");
      const outcome = await runner.result;
      assert.equal(outcome.status, 0, outcome.stderr);
      assert.equal(singleJsonLine(outcome.stdout).ok, true);
      assert.equal(readFileSync(out, "utf8"), "resumed-ok");
      assert.equal(controlJob(controlDir, "run").job.state, "done");
    }

    // Case B: 1st signal without paused task -> immediate stop, exit 2
    {
      const root = temporaryDirectory(t, "pm-rc-sig1-unpaused-");
      const work = join(root, "work");
      const controlDir = join(root, "ctrl");
      const out = join(root, "out.txt");
      const leaf = join(root, "heartbeat.mjs");
      const heartbeat = join(root, "heartbeat.log");
      const release = join(root, "release");
      const pidFile = join(root, "pid.txt");
      mkdirSync(work);
      writeHeartbeatLeaf(leaf);

      const runner = spawnCli(t, [
        "run",
        "--cwd",
        work,
        "--out",
        out,
        "--control-dir",
        controlDir,
        "--",
        process.execPath,
        leaf,
        heartbeat,
        release,
        pidFile,
      ]);
      trackPid(t, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null));

      assert.equal(
        await waitUntil(() => existsSync(pidFile) && heartbeatSize(heartbeat) > 0),
        true,
        runner.stderr(),
      );
      const pid = Number(readFileSync(pidFile, "utf8"));

      assert.equal(runner.child.kill("SIGTERM"), true);
      const outcome = await runner.result;
      assert.equal(outcome.status, 2, outcome.stderr);
      const payload = singleJsonLine(outcome.stdout);
      assert.equal(payload.ok, false);
      assert.equal(payload.reason, "stopped");
      assert.equal(existsSync(out), false);
      assert.equal(await waitUntil(() => !processRunning(pid)), true);

      const status = controlStatus(controlDir);
      assert.equal(status.state, "finished");
      assert.equal(status.jobs[0].state, "stopped");
      assert.equal(status.jobs[0].ok, false);
      assert.equal(status.jobs[0].reason, "stopped");
    }

    // Case C: 2nd signal while paused -> warn once, then resume+terminate paused task, exit 2
    {
      const root = temporaryDirectory(t, "pm-rc-sig2-");
      const work = join(root, "work");
      const controlDir = join(root, "ctrl");
      const out = join(root, "out.txt");
      const leaf = join(root, "heartbeat.mjs");
      const heartbeat = join(root, "heartbeat.log");
      const release = join(root, "release");
      const pidFile = join(root, "pid.txt");
      mkdirSync(work);
      writeHeartbeatLeaf(leaf);

      const runner = spawnCli(t, [
        "run",
        "--cwd",
        work,
        "--out",
        out,
        "--control-dir",
        controlDir,
        "--",
        process.execPath,
        leaf,
        heartbeat,
        release,
        pidFile,
      ]);
      trackPid(t, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null));

      assert.equal(
        await waitUntil(() => existsSync(pidFile) && heartbeatSize(heartbeat) > 0),
        true,
        runner.stderr(),
      );
      const pid = Number(readFileSync(pidFile, "utf8"));
      await holdControlledJob(controlDir);
      assert.equal(processInfo(pid)?.state, "T");

      assert.equal(runner.child.kill("SIGINT"), true);
      assert.equal(
        await waitUntil(
          () => runner.stderr().includes("run") && /Ctrl-C/i.test(runner.stderr()),
        ),
        true,
        runner.stderr(),
      );
      // Duplicate 1st? No, 2nd signal terminates!
      assert.equal(runner.child.kill("SIGINT"), true);
      const outcome = await runner.result;
      assert.equal(outcome.status, 2, outcome.stderr);
      assert.equal(
        outcome.stderr.split(/Ctrl-C/i).length - 1,
        1,
        outcome.stderr,
      );
      assert.equal(await waitUntil(() => !processRunning(pid)), true);

      const status = controlStatus(controlDir);
      assert.equal(status.state, "finished");
      assert.equal(status.jobs[0].state, "stopped");
      assert.equal(status.jobs[0].ok, false);
      assert.equal(status.jobs[0].reason, "stopped");
      assert.equal(Object.hasOwn(status.jobs[0], "pausedAt"), false);
    }
  },
);

test(
  "runner SIGKILL (while paused and during active freeze window) triggers detached IPC worker SIGCONT without force-kill and controlStatus reports interrupted",
  { skip: process.platform !== "linux", timeout: 25000 },
  async (t) => {
    // Part 1: SIGKILL while paused
    {
      const root = temporaryDirectory(t, "pm-rc-sigkill-paused-");
      const work = join(root, "work");
      const controlDir = join(root, "ctrl");
      const out = join(root, "out.txt");
      const leaf = join(root, "heartbeat.mjs");
      const heartbeat = join(root, "heartbeat.log");
      const release = join(root, "release");
      const pidFile = join(root, "pid.txt");
      mkdirSync(work);
      writeHeartbeatLeaf(leaf);

      const runner = spawnCli(t, [
        "run",
        "--cwd",
        work,
        "--out",
        out,
        "--control-dir",
        controlDir,
        "--",
        process.execPath,
        leaf,
        heartbeat,
        release,
        pidFile,
      ]);
      trackPid(t, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null));

      assert.equal(
        await waitUntil(() => existsSync(pidFile) && heartbeatSize(heartbeat) > 0),
        true,
        runner.stderr(),
      );
      const workerPid = Number(readFileSync(pidFile, "utf8"));
      await holdControlledJob(controlDir);
      assert.equal(processInfo(workerPid)?.state, "T");

      const frozenSize = heartbeatSize(heartbeat);
      await delay(100);
      assert.equal(heartbeatSize(heartbeat), frozenSize);

      runner.child.kill("SIGKILL");
      const killed = await runner.result;
      assert.equal(killed.signal, "SIGKILL");

      assert.equal(
        await waitUntil(() => heartbeatSize(heartbeat) > frozenSize),
        true,
        "detached worker did not resume task after runner SIGKILL",
      );
      assert.equal(processRunning(workerPid), true);
      assert.notEqual(processInfo(workerPid)?.state, "T");

      const status = controlStatus(controlDir);
      assertStatusEnvelope(status);
      assert.equal(status.state, "interrupted");
      assert.equal(status.jobs[0].state, "interrupted");
      assert.equal(status.jobs[0].ok, false);
      assert.equal(status.jobs[0].reason, "interrupted");
      assert.equal(Object.hasOwn(status.jobs[0], "pausedAt"), false);

      await assert.rejects(
        () => holdControlledJob(controlDir),
        expectCode("INVALID_STATE"),
      );

      writeFileSync(release, "done");
      assert.equal(await waitUntil(() => !processRunning(workerPid)), true);
    }

    // Part 2: SIGKILL during an active freeze window (forking children to keep freezeProcessTree busy)
    {
      const root = temporaryDirectory(t, "pm-rc-sigkill-window-");
      const work = join(root, "work");
      const controlDir = join(root, "ctrl");
      const out = join(root, "out.txt");
      const spawner = join(root, "spawner.mjs");
      const release = join(root, "release");
      const pidFile = join(root, "pid.txt");
      mkdirSync(work);
      writeFileSync(
        spawner,
        [
          'import { spawnSync } from "node:child_process";',
          'import { existsSync, writeFileSync } from "node:fs";',
          "const [release, pidFile] = process.argv.slice(2);",
          "writeFileSync(pidFile, String(process.pid));",
          "while (!existsSync(release)) {",
          "  spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });",
          "}",
        ].join("\n"),
      );

      const runner = spawnCli(t, [
        "run",
        "--cwd",
        work,
        "--out",
        out,
        "--control-dir",
        controlDir,
        "--",
        process.execPath,
        spawner,
        release,
        pidFile,
      ]);
      trackPid(t, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null));

      assert.equal(await waitUntil(() => existsSync(pidFile)), true, runner.stderr());
      const workerPid = Number(readFileSync(pidFile, "utf8"));

      // Trigger hold in background, then SIGKILL the runner shortly after while freezeProcessTree is mid-scan
      const holdPromise = holdControlledJob(controlDir).catch((error) => error);
      await delay(80);
      runner.child.kill("SIGKILL");
      const killed = await runner.result;
      assert.equal(killed.signal, "SIGKILL");
      await holdPromise;

      // Wait briefly for detached worker disconnect handler to finish any active freeze and resume
      assert.equal(
        await waitUntil(() => {
          const info = processInfo(workerPid);
          return info !== null && info.state !== "T" && info.state !== "t";
        }),
        true,
        "task remained in T state after SIGKILL during freeze window",
      );

      writeFileSync(release, "done");
      assert.equal(await waitUntil(() => !processRunning(workerPid)), true);
    }
  },
);

test(
  "task process exiting while paused removes pausedAt and records terminal state",
  { skip: process.platform !== "linux", timeout: 15000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const controlDir = join(root, "ctrl");
    const out = join(root, "out.txt");
    const leaf = join(root, "heartbeat.mjs");
    const heartbeat = join(root, "heartbeat.log");
    const release = join(root, "release");
    const pidFile = join(root, "pid.txt");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);

    const runner = spawnCli(t, [
      "run",
      "--cwd",
      work,
      "--out",
      out,
      "--control-dir",
      controlDir,
      "--",
      process.execPath,
      leaf,
      heartbeat,
      release,
      pidFile,
    ]);
    trackPid(t, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null));

    assert.equal(
      await waitUntil(() => existsSync(pidFile) && heartbeatSize(heartbeat) > 0),
      true,
      runner.stderr(),
    );
    const workerPid = Number(readFileSync(pidFile, "utf8"));

    await holdControlledJob(controlDir);
    assert.ok(controlJob(controlDir, "run").job.pausedAt);

    // SIGKILL the paused task process directly so it disappears while paused
    process.kill(workerPid, "SIGKILL");

    const outcome = await runner.result;
    assert.equal(outcome.status, 2, outcome.stderr);

    const status = controlStatus(controlDir);
    assert.equal(status.state, "finished");
    assert.equal(status.jobs[0].state, "failed");
    assert.equal(status.jobs[0].ok, false);
    assert.equal(Object.hasOwn(status.jobs[0], "pausedAt"), false);
  },
);

test("run --control-dir propagates SANDBOX_UNAVAILABLE and CLI_UNAVAILABLE (exit 1, finalizes control.json)", {
  timeout: 15000,
}, async (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  const prompt = join(root, "prompt.txt");
  const emptyBin = join(root, "empty-bin");
  mkdirSync(work);
  mkdirSync(emptyBin);
  writeFileSync(prompt, "hello");

  // SANDBOX_UNAVAILABLE (no bwrap in PATH)
  {
    const controlDir = join(root, "ctrl-bwrap");
    const out = join(root, "out-bwrap.txt");
    const result = runCli(
      [
        "run",
        "--cwd",
        work,
        "--out",
        out,
        "--control-dir",
        controlDir,
        "--cli",
        "pi",
        "--model",
        "fake/model",
        "--mode",
        "read-only",
        "--sandbox",
        "bwrap",
        "--prompt-file",
        prompt,
      ],
      { env: { ...process.env, PATH: emptyBin } },
    );
    parseError(result, "SANDBOX_UNAVAILABLE");
    assert.equal(existsSync(out), false);
    const status = controlStatus(controlDir);
    assert.equal(status.state, "finished");
    assertIsoUtc(status.finishedAt);
    assert.equal(status.jobs[0].state, "failed");
    assert.equal(status.jobs[0].ok, false);
    assert.equal(status.jobs[0].reason, "sandbox_unavailable");
    assert.equal(existsSync(join(controlDir, "lock")), false);
  }

  // CLI_UNAVAILABLE (no pi in PATH)
  {
    const controlDir = join(root, "ctrl-pi");
    const out = join(root, "out-pi.txt");
    const result = runCli(
      [
        "run",
        "--cwd",
        work,
        "--out",
        out,
        "--control-dir",
        controlDir,
        "--cli",
        "pi",
        "--model",
        "fake/model",
        "--mode",
        "read-only",
        "--sandbox",
        "none",
        "--prompt-file",
        prompt,
      ],
      { env: { ...process.env, PATH: emptyBin } },
    );
    parseError(result, "CLI_UNAVAILABLE");
    assert.equal(existsSync(out), false);
    const status = controlStatus(controlDir);
    assert.equal(status.state, "finished");
    assertIsoUtc(status.finishedAt);
    assert.equal(status.jobs[0].state, "failed");
    assert.equal(status.jobs[0].ok, false);
    assert.equal(status.jobs[0].reason, "cli_unavailable");
    assert.equal(existsSync(join(controlDir, "lock")), false);
  }
});

// =============================================================================
// 2. Pause scope & concurrency isolation
// =============================================================================

test(
  "pause freezes separate-pgid and reparented same-session descendants without touching detached-session daemons",
  { skip: process.platform !== "linux", timeout: 25000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const controlDir = join(root, "ctrl");
    const out = join(root, "out.txt");
    const leaf = join(root, "heartbeat.mjs");
    const pgidScript = join(root, "pgid.sh");
    const launcher = join(root, "launcher.mjs");
    const pidsFile = join(root, "pids.json");
    const reparentHeartbeat = join(root, "reparent.log");
    const pgidHeartbeat = join(root, "pgid.log");
    const daemonHeartbeat = join(root, "daemon.log");
    const reparentRelease = join(root, "reparent.release");
    const pgidRelease = join(root, "pgid.release");
    const daemonRelease = join(root, "daemon.release");
    const reparentPidFile = join(root, "reparent.pid");
    const pgidPidFile = join(root, "pgid.pid");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);

    // bash -mc puts background job in a new process group inside the SAME session
    writeFileSync(
      pgidScript,
      [
        "set -m",
        `${JSON.stringify(process.execPath)} ${JSON.stringify(leaf)} ${JSON.stringify(pgidHeartbeat)} ${JSON.stringify(pgidRelease)} ${JSON.stringify(pgidPidFile)} &`,
        "wait",
      ].join("\n"),
    );

    writeFileSync(
      launcher,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        "const [leaf, pgidScript, pidsFile, rHb, rRel, rPid, dHb, dRel] = process.argv.slice(2);",
        "const reparented = spawn(process.execPath, [leaf, rHb, rRel, rPid], { stdio: ['ignore', 'inherit', 'inherit'] });",
        "const pgidHolder = spawn('bash', ['-mc', `source ${pgidScript}`], { stdio: ['ignore', 'inherit', 'inherit'] });",
        "const daemon = spawn(process.execPath, [leaf, dHb, dRel], { detached: true, stdio: 'ignore' });",
        "daemon.unref();",
        "writeFileSync(pidsFile, JSON.stringify({ root: process.pid, reparented: reparented.pid, pgidHolder: pgidHolder.pid, daemon: daemon.pid }));",
        "setTimeout(() => process.exit(0), 100);",
      ].join("\n"),
    );

    const runner = spawnCli(t, [
      "run",
      "--cwd",
      work,
      "--out",
      out,
      "--control-dir",
      controlDir,
      "--",
      process.execPath,
      launcher,
      leaf,
      pgidScript,
      pidsFile,
      reparentHeartbeat,
      reparentRelease,
      reparentPidFile,
      daemonHeartbeat,
      daemonRelease,
    ]);
    let pids = null;
    let pgidChildPid = null;
    onCleanup(t, () => {
      for (const rel of [reparentRelease, pgidRelease, daemonRelease]) {
        try {
          writeFileSync(rel, "done");
        } catch {}
      }
      for (const p of [pids?.root, pids?.reparented, pids?.pgidHolder, pgidChildPid, pids?.daemon]) {
        stopProcess(p);
      }
    });

    assert.equal(
      await waitUntil(
        () =>
          existsSync(pidsFile) &&
          existsSync(pgidPidFile) &&
          heartbeatSize(reparentHeartbeat) > 0 &&
          heartbeatSize(pgidHeartbeat) > 0 &&
          heartbeatSize(daemonHeartbeat) > 0,
      ),
      true,
      runner.stderr(),
    );
    pids = JSON.parse(readFileSync(pidsFile, "utf8"));
    pgidChildPid = Number(readFileSync(pgidPidFile, "utf8"));
    assert.equal(await waitUntil(() => !processRunning(pids.root)), true);

    const repInfo = processInfo(pids.reparented);
    const pgidInfo = processInfo(pgidChildPid);
    const daemonInfo = processInfo(pids.daemon);
    assert.ok(repInfo && pgidInfo && daemonInfo);
    assert.equal(repInfo.sessionId, pids.root);
    assert.equal(pgidInfo.sessionId, pids.root);
    assert.notEqual(pgidInfo.processGroupId, pids.root);
    assert.equal(daemonInfo.sessionId, pids.daemon);

    await holdControlledJob(controlDir);
    assert.equal(processInfo(pids.reparented)?.state, "T");
    assert.equal(processInfo(pgidChildPid)?.state, "T");
    assert.notEqual(processInfo(pids.daemon)?.state, "T");

    const rFrozen = heartbeatSize(reparentHeartbeat);
    const pFrozen = heartbeatSize(pgidHeartbeat);
    const dLive = heartbeatSize(daemonHeartbeat);
    await delay(250);
    assert.equal(heartbeatSize(reparentHeartbeat), rFrozen);
    assert.equal(heartbeatSize(pgidHeartbeat), pFrozen);
    assert.ok(heartbeatSize(daemonHeartbeat) > dLive);

    await resumeControlledJob(controlDir);
    assert.equal(
      await waitUntil(
        () =>
          heartbeatSize(reparentHeartbeat) > rFrozen &&
          heartbeatSize(pgidHeartbeat) > pFrozen,
      ),
      true,
    );

    writeFileSync(reparentRelease, "done");
    writeFileSync(pgidRelease, "done");
    writeFileSync(daemonRelease, "done");
    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
  },
);

test(
  "jobs pausing one job does not freeze or block concurrent jobs",
  { skip: process.platform !== "linux", timeout: 20000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const outDir = join(root, "out");
    const controlDir = join(root, "ctrl");
    const jobsFile = join(root, "jobs.json");
    const leaf = join(root, "heartbeat.mjs");
    const hbA = join(root, "a.log");
    const hbB = join(root, "b.log");
    const relA = join(root, "a.release");
    const relB = join(root, "b.release");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);
    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [
          { name: "alpha", command: [process.execPath, leaf, hbA, relA, "", "a-done"], cwd: work, timeoutSeconds: 0 },
          { name: "beta", command: [process.execPath, leaf, hbB, relB, "", "b-done"], cwd: work, timeoutSeconds: 0 },
        ],
      }),
    );

    const runner = spawnCli(t, [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--concurrency",
      "2",
      "--control-dir",
      controlDir,
    ]);
    onCleanup(t, () => {
      try { writeFileSync(relA, "done"); } catch {}
      try { writeFileSync(relB, "done"); } catch {}
    });

    assert.equal(
      await waitUntil(() => heartbeatSize(hbA) > 0 && heartbeatSize(hbB) > 0),
      true,
      runner.stderr(),
    );
    const held = await holdControlledJob(controlDir, { job: "alpha" });
    assert.equal(held.job.name, "alpha");
    assert.ok(held.job.pausedAt);

    const frozenA = heartbeatSize(hbA);
    const liveB = heartbeatSize(hbB);
    await delay(250);
    assert.equal(heartbeatSize(hbA), frozenA);
    assert.ok(heartbeatSize(hbB) > liveB);

    // beta can finish while alpha stays paused
    writeFileSync(relB, "done");
    assert.equal(
      await waitUntil(() => controlJob(controlDir, "beta").job.state === "done"),
      true,
    );
    assert.equal(heartbeatSize(hbA), frozenA);
    assert.ok(controlJob(controlDir, "alpha").job.pausedAt);

    await resumeControlledJob(controlDir, { job: "alpha" });
    writeFileSync(relA, "done");
    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
  },
);

test(
  "3s freeze verification failure rolls back, returns CANNOT_PAUSE, and lets the task keep running",
  { skip: process.platform !== "linux", timeout: 20000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const controlDir = join(root, "ctrl");
    const out = join(root, "out.txt");
    const preload = join(root, "freeze-fail-preload.mjs");
    const leaf = join(root, "heartbeat.mjs");
    const heartbeat = join(root, "heartbeat.log");
    const release = join(root, "release");
    const pidFile = join(root, "pid.txt");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);
    writeFileSync(
      preload,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        'const savedRead = fs.readFileSync;',
        `const pidFile = ${JSON.stringify(pidFile)};`,
        'fs.readFileSync = (path, ...args) => {',
        '  const text = savedRead(path, ...args);',
        '  try {',
        '    const target = savedRead(pidFile, "utf8").trim();',
        '    if (target && String(path) === `/proc/${target}/stat`) {',
        '      const s = typeof text === "string" ? text : text.toString("utf8");',
        '      const close = s.lastIndexOf(")");',
        '      if (close !== -1) {',
        '        const fields = s.slice(close + 2).trim().split(/\\s+/);',
        '        fields[0] = "S";',
        '        return `${s.slice(0, close + 2)}${fields.join(" ")}`;',
        '      }',
        '    }',
        '  } catch {}',
        '  return text;',
        '};',
        'syncBuiltinESMExports();',
      ].join("\n"),
    );

    const runner = spawnCli(
      t,
      [
        "run",
        "--cwd",
        work,
        "--out",
        out,
        "--control-dir",
        controlDir,
        "--",
        process.execPath,
        leaf,
        heartbeat,
        release,
        pidFile,
        "churn-ok",
      ],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
        },
      },
    );
    trackPid(t, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null));
    onCleanup(t, () => {
      try { writeFileSync(release, "done"); } catch {}
    });

    assert.equal(
      await waitUntil(() => existsSync(pidFile) && heartbeatSize(heartbeat) > 0),
      true,
      runner.stderr(),
    );
    await assert.rejects(
      () => holdControlledJob(controlDir),
      expectCode("CANNOT_PAUSE"),
    );

    const job = controlJob(controlDir, "run").job;
    assert.equal(job.state, "running");
    assert.equal(Object.hasOwn(job, "pausedAt"), false);

    const afterFail = heartbeatSize(heartbeat);
    assert.equal(
      await waitUntil(() => heartbeatSize(heartbeat) > afterFail),
      true,
      "task did not keep running after 3s freeze verification rollback",
    );

    writeFileSync(release, "done");
    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
    assert.equal(readFileSync(out, "utf8"), "churn-ok");
  },
);

// =============================================================================
// 3. jobs lifecycle
// =============================================================================

test(
  "jobs unstarted waiting <-> held works without occupying concurrency slot or blocking other waiting jobs",
  { timeout: 15000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const outDir = join(root, "out");
    const controlDir = join(root, "ctrl");
    const jobsFile = join(root, "jobs.json");
    const leaf = join(root, "heartbeat.mjs");
    const hb1 = join(root, "1.log");
    const rel1 = join(root, "1.release");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);
    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [
          { name: "first", command: [process.execPath, leaf, hb1, rel1], cwd: work, timeoutSeconds: 0 },
          { name: "second", command: [process.execPath, "-e", "process.stdout.write('two')"], cwd: work, timeoutSeconds: 0 },
          { name: "third", command: [process.execPath, "-e", "process.stdout.write('three')"], cwd: work, timeoutSeconds: 0 },
        ],
      }),
    );

    const runner = spawnCli(t, [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--concurrency",
      "1",
      "--control-dir",
      controlDir,
    ]);
    onCleanup(t, () => {
      try { writeFileSync(rel1, "done"); } catch {}
    });

    assert.equal(await waitUntil(() => heartbeatSize(hb1) > 0), true, runner.stderr());
    const held = await holdControlledJob(controlDir, { job: "second" });
    assert.equal(held.job.state, "held");
    assertJobEnvelope(held.job, { paused: false });
    await assert.rejects(
      () => holdControlledJob(controlDir, { job: "second" }),
      expectCode("INVALID_STATE"),
    );

    // Finish first -> third (waiting) must start and finish while second stays held
    writeFileSync(rel1, "done");
    assert.equal(
      await waitUntil(() => controlJob(controlDir, "third").job.state === "done"),
      true,
    );
    assert.equal(controlJob(controlDir, "second").job.state, "held");
    await delay(100);
    assert.equal(runner.child.exitCode, null);

    const resumed = await resumeControlledJob(controlDir, { job: "second" });
    assert.ok(["waiting", "running", "done"].includes(resumed.job.state));

    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
    const status = controlStatus(controlDir);
    assert.equal(status.state, "finished");
    assert.deepEqual(
      status.jobs.map((j) => j.state),
      ["done", "done", "done"],
    );
  },
);

test(
  "jobs paused running job continues occupying its concurrency slot",
  { skip: process.platform !== "linux", timeout: 15000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const outDir = join(root, "out");
    const controlDir = join(root, "ctrl");
    const jobsFile = join(root, "jobs.json");
    const leaf = join(root, "heartbeat.mjs");
    const hb1 = join(root, "1.log");
    const rel1 = join(root, "1.release");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);
    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [
          { name: "first", command: [process.execPath, leaf, hb1, rel1], cwd: work, timeoutSeconds: 0 },
          { name: "second", command: [process.execPath, "-e", "process.stdout.write('two')"], cwd: work, timeoutSeconds: 0 },
        ],
      }),
    );

    const runner = spawnCli(t, [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--concurrency",
      "1",
      "--control-dir",
      controlDir,
    ]);
    onCleanup(t, () => {
      try { writeFileSync(rel1, "done"); } catch {}
    });

    assert.equal(await waitUntil(() => heartbeatSize(hb1) > 0), true, runner.stderr());
    await holdControlledJob(controlDir, { job: "first" });
    await delay(250);
    assert.equal(controlJob(controlDir, "second").job.state, "waiting");

    await resumeControlledJob(controlDir, { job: "first" });
    writeFileSync(rel1, "done");
    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
  },
);

test(
  "jobs --repeat with held job does not silently skip the round",
  { timeout: 15000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const outDir = join(root, "out");
    const controlDir = join(root, "ctrl");
    const jobsFile = join(root, "jobs.json");
    const leaf = join(root, "heartbeat.mjs");
    const hb1 = join(root, "1.log");
    const rel1 = join(root, "1.release");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);
    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [
          { name: "alpha", command: [process.execPath, leaf, hb1, rel1], cwd: work, timeoutSeconds: 0 },
          { name: "beta", command: [process.execPath, "-e", "process.stdout.write('b')"], cwd: work, timeoutSeconds: 0 },
        ],
      }),
    );

    const runner = spawnCli(t, [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--concurrency",
      "1",
      "--repeat",
      "2",
      "--control-dir",
      controlDir,
    ]);
    onCleanup(t, () => {
      try { writeFileSync(rel1, "done"); } catch {}
    });

    assert.equal(await waitUntil(() => heartbeatSize(hb1) > 0), true, runner.stderr());
    await holdControlledJob(controlDir, { job: "beta" });
    writeFileSync(rel1, "done");

    assert.equal(
      await waitUntil(() => controlJob(controlDir, "alpha").job.state === "done"),
      true,
    );
    await delay(200);
    const midStatus = controlStatus(controlDir);
    assert.equal(midStatus.round, 1);
    assert.equal(midStatus.state, "running");
    assert.equal(midStatus.jobs[1].state, "held");

    await resumeControlledJob(controlDir, { job: "beta" });
    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
    const summary = lastJsonLine(outcome.stdout).summary;
    assert.equal(summary.rounds, 2);
    assert.equal(summary.completed, 4);
  },
);

test(
  "jobs --interval answers control status/hold/resume promptly without mutating terminal states and resets atomically on next round",
  { timeout: 15000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const outDir = join(root, "out");
    const controlDir = join(root, "ctrl");
    const jobsFile = join(root, "jobs.json");
    const leaf = join(root, "round2-gate.mjs");
    const release = join(root, "release");
    const round2Started = join(root, "r2.started");
    mkdirSync(work);
    writeFileSync(
      leaf,
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        "const [release, r2Flag] = process.argv.slice(2);",
        "if (existsSync(release)) {",
        "  writeFileSync(r2Flag, '1');",
        "  while (existsSync(release)) await new Promise((r) => setTimeout(r, 15));",
        "}",
        "process.stdout.write('ok');",
      ].join("\n"),
    );
    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [{ name: "task", command: [process.execPath, leaf, release, round2Started], cwd: work, timeoutSeconds: 0 }],
      }),
    );

    const runner = spawnCli(t, [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--repeat",
      "2",
      "--interval",
      "1.5",
      "--control-dir",
      controlDir,
    ]);
    onCleanup(t, () => {
      try { rmSync(release, { force: true }); } catch {}
    });

    assert.equal(
      await waitUntil(() => {
        try {
          return controlJob(controlDir, "task").job.state === "done";
        } catch {
          return false;
        }
      }),
      true,
      runner.stderr(),
    );
    // During --interval wait: status, hold, resume respond quickly (< 2s) and reject hold/resume with INVALID_STATE
    const statusDuringInterval = controlStatus(controlDir);
    assert.equal(statusDuringInterval.round, 1);
    assert.equal(statusDuringInterval.state, "running");
    assert.equal(statusDuringInterval.jobs[0].state, "done");

    const startedAt = Date.now();
    await assert.rejects(
      () => holdControlledJob(controlDir, { job: "task", timeoutMs: 3000 }),
      expectCode("INVALID_STATE"),
    );
    await assert.rejects(
      () => resumeControlledJob(controlDir, { job: "task", timeoutMs: 3000 }),
      expectCode("INVALID_STATE"),
    );
    assert.ok(Date.now() - startedAt < 1400, "control request blocked until interval ended");

    writeFileSync(release, "hold-r2");
    assert.equal(await waitUntil(() => existsSync(round2Started)), true);
    const r2Status = controlStatus(controlDir);
    assert.equal(r2Status.round, 2);
    assert.equal(r2Status.jobs[0].round, 2);
    assert.equal(r2Status.jobs[0].state, "running");
    assert.equal(r2Status.jobs[0].ok, null);
    assert.equal(r2Status.jobs[0].reason, null);

    rmSync(release, { force: true });
    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
    assert.equal(lastJsonLine(outcome.stdout).summary.rounds, 2);
  },
);

test(
  "jobs --stop-on-fail with paused task warns once, marks unstarted waiting/held as stopped without results.jsonl, and accepts control resume",
  { skip: process.platform !== "linux", timeout: 20000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const outDir = join(root, "out");
    const controlDir = join(root, "ctrl");
    const jobsFile = join(root, "jobs.json");
    const leaf = join(root, "heartbeat.mjs");
    const hbPause = join(root, "pause.log");
    const relPause = join(root, "pause.release");
    const relFail = join(root, "fail.release");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);
    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [
          { name: "paused-job", command: [process.execPath, leaf, hbPause, relPause], cwd: work, timeoutSeconds: 0 },
          { name: "failing-job", command: [process.execPath, "-e", `import { existsSync } from "node:fs"; while (!existsSync(${JSON.stringify(relFail)})) await new Promise(r => setTimeout(r, 15)); process.exit(1);`], cwd: work, timeoutSeconds: 0 },
          { name: "waiting-job", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
          { name: "held-job", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
        ],
      }),
    );

    const runner = spawnCli(t, [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--concurrency",
      "2",
      "--stop-on-fail",
      "--control-dir",
      controlDir,
    ]);
    onCleanup(t, () => {
      try { writeFileSync(relPause, "done"); } catch {}
      try { writeFileSync(relFail, "done"); } catch {}
    });

    assert.equal(await waitUntil(() => heartbeatSize(hbPause) > 0), true, runner.stderr());
    await holdControlledJob(controlDir, { job: "held-job" });
    await holdControlledJob(controlDir, { job: "paused-job" });

    writeFileSync(relFail, "fail-now");
    assert.equal(
      await waitUntil(
        () =>
          runner.stderr().includes("paused-job") &&
          controlJob(controlDir, "waiting-job").job.state === "stopped",
      ),
      true,
      runner.stderr(),
    );
    assert.equal(controlJob(controlDir, "held-job").job.state, "stopped");
    assert.equal(controlJob(controlDir, "held-job").job.ok, false);
    assert.equal(controlJob(controlDir, "held-job").job.reason, "stopped");
    assert.equal(runner.child.exitCode, null);

    await resumeControlledJob(controlDir, { job: "paused-job" });
    writeFileSync(relPause, "done");

    const outcome = await runner.result;
    assert.equal(outcome.status, 2, outcome.stderr);
    assert.equal(outcome.stderr.split("paused-job").length - 1, 1, outcome.stderr);

    const summary = lastJsonLine(outcome.stdout).summary;
    assert.equal(summary.stoppedBy, "fail");
    const recordedNames = readJsonLines(join(outDir, "results.jsonl")).map((r) => r.name);
    assert.equal(recordedNames.includes("waiting-job"), false);
    assert.equal(recordedNames.includes("held-job"), false);
    assert.equal(recordedNames.includes("paused-job"), true);
    assert.equal(recordedNames.includes("failing-job"), true);
  },
);

test(
  "jobs --max-time expiry resumes and terminates running/paused tasks and marks waiting/held as stopped without results.jsonl",
  { skip: process.platform !== "linux", timeout: 15000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const outDir = join(root, "out");
    const controlDir = join(root, "ctrl");
    const jobsFile = join(root, "jobs.json");
    const leaf = join(root, "heartbeat.mjs");
    const hb = join(root, "hb.log");
    const rel = join(root, "hb.release");
    const pidFile = join(root, "hb.pid");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);
    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [
          { name: "active", command: [process.execPath, leaf, hb, rel, pidFile], cwd: work, timeoutSeconds: 0 },
          { name: "waiting-job", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
          { name: "held-job", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
        ],
      }),
    );

    const runner = spawnCli(t, [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--concurrency",
      "1",
      "--max-time",
      "0.8",
      "--control-dir",
      controlDir,
    ]);
    trackPid(t, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null));
    onCleanup(t, () => {
      try { writeFileSync(rel, "done"); } catch {}
    });

    assert.equal(
      await waitUntil(() => existsSync(pidFile) && heartbeatSize(hb) > 0),
      true,
      runner.stderr(),
    );
    const activePid = Number(readFileSync(pidFile, "utf8"));
    await holdControlledJob(controlDir, { job: "held-job" });
    await holdControlledJob(controlDir, { job: "active" });

    const outcome = await runner.result;
    assert.equal(outcome.status, 2, outcome.stderr);
    const summary = lastJsonLine(outcome.stdout).summary;
    assert.equal(summary.stoppedBy, "max-time");
    assert.equal(await waitUntil(() => !processRunning(activePid)), true);

    const status = controlStatus(controlDir);
    assert.equal(status.state, "finished");
    for (const job of status.jobs) {
      assert.equal(job.state, "stopped");
      assert.equal(job.ok, false);
      assert.equal(job.reason, "stopped");
      assert.equal(Object.hasOwn(job, "pausedAt"), false);
    }
    const recordedNames = readJsonLines(join(outDir, "results.jsonl")).map((r) => r.name);
    assert.equal(recordedNames.includes("waiting-job"), false);
    assert.equal(recordedNames.includes("held-job"), false);
  },
);

// =============================================================================
// 4. Security, identity & error recovery
// =============================================================================

test("security validation rejects symlinks, pathContains overlaps, and foreign files BEFORE creating outDir or out", async (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  const realTarget = join(root, "real-target");
  mkdirSync(work);
  mkdirSync(realTarget);

  // Symlink as controlDir itself
  const symCtrl = join(root, "sym-ctrl");
  symlinkSync(realTarget, symCtrl);
  assert.throws(() => assertControlDirPaths(symCtrl, []), expectCode("INVALID_ARGUMENT"));

  // Missing parent dir
  assert.throws(
    () => assertControlDirPaths(join(root, "nonexistent", "ctrl"), []),
    expectCode("INVALID_ARGUMENT"),
  );

  // Symlink parent dir IS allowed (normalized via realpathSync)
  const symParent = join(root, "sym-parent");
  symlinkSync(realTarget, symParent);
  assert.doesNotThrow(() => assertControlDirPaths(join(symParent, "ctrl"), [work]));

  // Bidirectional pathContains overlaps with cwd, out, outDir
  assert.throws(() => assertControlDirPaths(work, [work]), expectCode("INVALID_ARGUMENT"));
  assert.throws(
    () => assertControlDirPaths(join(work, "nested"), [work]),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.throws(
    () => assertControlDirPaths(root, [work]),
    expectCode("INVALID_ARGUMENT"),
  );

  // Symlink inside controlDir (control.json, requests/*, responses/*)
  for (const [label, setup] of [
    ["symlink-control-json", (dir) => symlinkSync(join(root, "missing"), join(dir, "control.json"))],
    ["symlink-requests-dir", (dir) => symlinkSync(realTarget, join(dir, "requests"))],
    ["symlink-request-file", (dir) => {
      mkdirSync(join(dir, "requests"));
      symlinkSync(join(root, "missing"), join(dir, "requests", "a.json"));
    }],
    ["symlink-response-file", (dir) => {
      mkdirSync(join(dir, "responses"));
      symlinkSync(join(root, "missing"), join(dir, "responses", "a.json"));
    }],
    ["foreign-file", (dir) => writeFileSync(join(dir, "foreign.txt"), "x")],
    ["foreign-request", (dir) => {
      mkdirSync(join(dir, "requests"));
      writeFileSync(join(dir, "requests", "bad!file.json"), "{}");
    }],
  ]) {
    const badDir = join(root, `bad-${label}`);
    mkdirSync(badDir);
    setup(badDir);
    const outFile = join(root, `out-${label}.txt`);
    const outDir = join(root, `outdir-${label}`);
    const jobsFile = join(root, `jobs-${label}.json`);
    writeFileSync(
      jobsFile,
      JSON.stringify({ jobs: [{ name: "a", command: [process.execPath, "-e", ""], cwd: work }] }),
    );

    const runRes = runCli([
      "run",
      "--cwd",
      work,
      "--out",
      outFile,
      "--control-dir",
      badDir,
      "--",
      process.execPath,
      "-e",
      "",
    ]);
    parseError(runRes, "INVALID_ARGUMENT");
    assert.equal(existsSync(outFile), false, `${label} created outFile`);

    const jobsRes = runCli([
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--control-dir",
      badDir,
    ]);
    parseError(jobsRes, "INVALID_ARGUMENT");
    assert.equal(existsSync(outDir), false, `${label} created outDir`);
  }

  // control status rejects symlinks inside controlDir as INVALID_ARGUMENT
  const statusSymDir = join(root, "status-sym");
  mkdirSync(statusSymDir);
  symlinkSync(join(root, "missing"), join(statusSymDir, "control.json"));
  assert.throws(() => controlStatus(statusSymDir), expectCode("INVALID_ARGUMENT"));
});

test(
  "active lock causes BUSY before outDir/out creation; SIGKILLed runner reuse generates new runId and clears requests/responses",
  { timeout: 20000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const controlDir = join(root, "ctrl");
    const out1 = join(root, "out1.txt");
    const out2 = join(root, "out2.txt");
    const outDir2 = join(root, "outdir2");
    const jobsFile = join(root, "jobs.json");
    const leaf = join(root, "heartbeat.mjs");
    const hb = join(root, "hb.log");
    const rel = join(root, "hb.release");
    const pidFile = join(root, "hb.pid");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);
    writeFileSync(
      jobsFile,
      JSON.stringify({ jobs: [{ name: "a", command: [process.execPath, "-e", ""], cwd: work }] }),
    );

    const runner1 = spawnCli(t, [
      "run",
      "--cwd",
      work,
      "--out",
      out1,
      "--control-dir",
      controlDir,
      "--",
      process.execPath,
      leaf,
      hb,
      rel,
      pidFile,
    ]);
    trackPid(t, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null));

    assert.equal(
      await waitUntil(() => existsSync(pidFile) && heartbeatSize(hb) > 0),
      true,
      runner1.stderr(),
    );
    const firstRunId = controlStatus(controlDir).runId;

    // Second runner hits BUSY and does not create out2 / outDir2
    parseError(
      runCli([
        "run",
        "--cwd",
        work,
        "--out",
        out2,
        "--control-dir",
        controlDir,
        "--",
        process.execPath,
        "-e",
        "",
      ]),
      "BUSY",
    );
    assert.equal(existsSync(out2), false);

    parseError(
      runCli(["jobs", "--file", jobsFile, "--out-dir", outDir2, "--control-dir", controlDir]),
      "BUSY",
    );
    assert.equal(existsSync(outDir2), false);

    // SIGKILL runner1, seed leftover requests/responses, then reuse controlDir
    runner1.child.kill("SIGKILL");
    await runner1.result;
    writeFileSync(rel, "done");
    const wPid = Number(readFileSync(pidFile, "utf8"));
    assert.equal(await waitUntil(() => !processRunning(wPid)), true);

    mkdirSync(join(controlDir, "requests"), { recursive: true });
    mkdirSync(join(controlDir, "responses"), { recursive: true });
    writeFileSync(join(controlDir, "requests", "old.json"), "{}");
    writeFileSync(join(controlDir, "responses", "old.json"), "{}");

    const out3 = join(root, "out3.txt");
    const reused = runCli([
      "run",
      "--cwd",
      work,
      "--out",
      out3,
      "--control-dir",
      controlDir,
      "--",
      process.execPath,
      "-e",
      "process.stdout.write('reused')",
    ]);
    assert.equal(reused.status, 0, reused.stderr);
    const secondStatus = controlStatus(controlDir);
    assert.notEqual(secondStatus.runId, firstRunId);
    assert.deepEqual(readdirSync(join(controlDir, "requests")), []);
    assert.deepEqual(readdirSync(join(controlDir, "responses")), []);
  },
);

test(
  "stale runId request returns STALE_CONTROL without affecting active runner",
  { timeout: 15000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const controlDir = join(root, "ctrl");
    const out = join(root, "out.txt");
    const leaf = join(root, "heartbeat.mjs");
    const hb = join(root, "hb.log");
    const rel = join(root, "hb.release");
    const pidFile = join(root, "hb.pid");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);

    const runner = spawnCli(t, [
      "run",
      "--cwd",
      work,
      "--out",
      out,
      "--control-dir",
      controlDir,
      "--",
      process.execPath,
      leaf,
      hb,
      rel,
      pidFile,
    ]);
    trackPid(t, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null));
    onCleanup(t, () => {
      try { writeFileSync(rel, "done"); } catch {}
    });

    assert.equal(
      await waitUntil(() => existsSync(pidFile) && heartbeatSize(hb) > 0),
      true,
      runner.stderr(),
    );

    const reqId = "stale-req-1";
    writeFileSync(
      join(controlDir, "requests", `${reqId}.json`),
      JSON.stringify({
        contract: "pm.run-control-request",
        version: 1,
        id: reqId,
        runId: "ffffffffffffffffffffffffffffffff",
        action: "hold",
        job: "run",
      }),
    );

    const respPath = join(controlDir, "responses", `${reqId}.json`);
    assert.equal(await waitUntil(() => existsSync(respPath)), true);
    const resp = JSON.parse(readFileSync(respPath, "utf8"));
    assert.equal(resp.ok, false);
    assert.equal(resp.error.code, "STALE_CONTROL");
    assert.equal(Object.hasOwn(controlJob(controlDir, "run").job, "pausedAt"), false);

    writeFileSync(rel, "done");
    assert.equal((await runner.result).status, 0);
  },
);

test(
  "PID reuse and zombie/dead stat states are detected as interrupted / INVALID_STATE",
  { skip: process.platform !== "linux", timeout: 10000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const controlDir = join(root, "ctrl");
    mkdirSync(controlDir);

    const myIdentity = readProcessIdentity(process.pid);
    assert.ok(myIdentity);
    const wrongStartTime = String(BigInt(myIdentity.startTime) + 999n);

    writeFileSync(
      join(controlDir, "control.json"),
      JSON.stringify({
        contract: "pm.run-control",
        version: 1,
        runId: "0123456789abcdef0123456789abcdef",
        controlVersion: 2,
        mode: "run",
        state: "running",
        runner: { pid: process.pid, startTime: wrongStartTime },
        startedAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:01.000Z",
        finishedAt: null,
        round: 1,
        warnings: [],
        jobs: [
          {
            name: "run",
            round: 1,
            state: "running",
            pausedAt: "2026-12-10T00:00:01.000Z",
            ok: null,
            reason: null,
            controlVersion: 2,
          },
        ],
      }),
    );

    // Same live PID but different startTime -> interrupted, pausedAt omitted
    const reusedView = controlStatus(controlDir);
    assert.equal(reusedView.state, "interrupted");
    assert.equal(reusedView.jobs[0].state, "interrupted");
    assert.equal(reusedView.jobs[0].ok, false);
    assert.equal(reusedView.jobs[0].reason, "interrupted");
    assert.equal(Object.hasOwn(reusedView.jobs[0], "pausedAt"), false);
    await assert.rejects(
      () => holdControlledJob(controlDir),
      expectCode("INVALID_STATE"),
    );

    // Matching PID and startTime, but /proc/<pid>/stat state is Z / X / x -> interrupted
    writeFileSync(
      join(controlDir, "control.json"),
      JSON.stringify({
        contract: "pm.run-control",
        version: 1,
        runId: "0123456789abcdef0123456789abcdef",
        controlVersion: 2,
        mode: "run",
        state: "running",
        runner: { pid: process.pid, startTime: myIdentity.startTime },
        startedAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:01.000Z",
        finishedAt: null,
        round: 1,
        warnings: [],
        jobs: [
          {
            name: "run",
            round: 1,
            state: "running",
            ok: null,
            reason: null,
            controlVersion: 2,
          },
        ],
      }),
    );

    const savedReadFileSync = fs.readFileSync;
    try {
      for (const procState of ["Z", "X", "x"]) {
        fs.readFileSync = (path, ...args) => {
          if (String(path) === `/proc/${process.pid}/stat`) {
            const fields = Array(20).fill("0");
            fields[0] = procState;
            fields[1] = "1";
            fields[2] = String(myIdentity.sessionId);
            fields[3] = String(myIdentity.sessionId);
            fields[19] = myIdentity.startTime;
            return `${process.pid} (node) ${fields.join(" ")}`;
          }
          return savedReadFileSync(path, ...args);
        };
        syncBuiltinESMExports();
        const zombieView = controlStatus(controlDir);
        assert.equal(zombieView.state, "interrupted", `state=${procState}`);
        assert.equal(zombieView.jobs[0].state, "interrupted");
        await assert.rejects(
          () => holdControlledJob(controlDir),
          expectCode("INVALID_STATE"),
        );
      }
    } finally {
      fs.readFileSync = savedReadFileSync;
      syncBuiltinESMExports();
    }
  },
);

test(
  "process-freeze attaches unresumed and unresumedHandle on partial resume failure and freeze+rollback failure",
  { skip: process.platform !== "linux", timeout: 5000 },
  async () => {
    const saved = {
      readFileSync: fs.readFileSync,
      readdirSync: fs.readdirSync,
      kill: process.kill,
    };

    try {
      // Case 1: resumeProcessTree partial failure
      const rows = new Map([
        [63001, { ppid: 1, sid: 63001, state: "T", birth: "100" }],
        [63002, { ppid: 63001, sid: 63001, state: "T", birth: "101" }],
      ]);
      fs.readdirSync = (p, ...args) =>
        String(p) === "/proc" ? [...rows.keys()].map(String) : saved.readdirSync(p, ...args);
      fs.readFileSync = (p, ...args) => {
        const match = /^\/proc\/(\d+)\/stat$/.exec(String(p));
        if (!match) return saved.readFileSync(p, ...args);
        const pid = Number(match[1]);
        const row = rows.get(pid);
        if (!row) throw Object.assign(new Error("gone"), { code: "ENOENT" });
        const fields = Array(20).fill("0");
        fields[0] = row.state;
        fields[1] = String(row.ppid);
        fields[2] = String(row.sid);
        fields[3] = String(row.sid);
        fields[19] = row.birth;
        return `${pid} (synthetic) ${fields.join(" ")}`;
      };
      process.kill = (pid, signal) => {
        if (pid === 63002 && signal === "SIGCONT") {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        }
        const row = rows.get(pid);
        if (row) row.state = signal === "SIGSTOP" ? "T" : "S";
        return true;
      };
      syncBuiltinESMExports();

      let resumeErr;
      try {
        resumeProcessTree({
          root: { pid: 63001, startTime: "100", sessionId: 63001 },
          processes: [
            { pid: 63001, startTime: "100", sessionId: 63001, depth: 0 },
            { pid: 63002, startTime: "101", sessionId: 63001, depth: 1 },
          ],
          stoppedByUs: [
            { pid: 63001, startTime: "100", sessionId: 63001, depth: 0 },
            { pid: 63002, startTime: "101", sessionId: 63001, depth: 1 },
          ],
        });
      } catch (error) {
        resumeErr = error;
      }
      assert.equal(resumeErr?.code, "CANNOT_PAUSE");
      assert.deepEqual(resumeErr.unresumed, [{ pid: 63002, startTime: "101" }]);
      assert.ok(resumeErr.unresumedHandle);
      assert.deepEqual(
        resumeErr.unresumedHandle.processes.map((e) => e.pid),
        [63002],
      );

      // Case 2: freezeProcessTree fails verification and rollback SIGCONT also fails
      rows.set(63001, { ppid: 1, sid: 63001, state: "S", birth: "100" });
      rows.set(63002, { ppid: 63001, sid: 63001, state: "S", birth: "101" });
      process.kill = (pid, signal) => {
        if (pid === 63001 && signal === "SIGCONT") {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        }
        if (pid === 63002 && signal === "SIGSTOP") {
          // Keep 63002 in S so freeze verification fails at timeoutMs=1
          return true;
        }
        const row = rows.get(pid);
        if (row) row.state = signal === "SIGSTOP" ? "T" : "S";
        return true;
      };
      syncBuiltinESMExports();

      let freezeErr;
      try {
        await freezeProcessTree(
          { pid: 63001, startTime: "100", sessionId: 63001 },
          { timeoutMs: 1, pollMs: 1 },
        );
      } catch (error) {
        freezeErr = error;
      }
      assert.equal(freezeErr?.code, "CANNOT_PAUSE");
      assert.deepEqual(freezeErr.unresumed, [{ pid: 63001, startTime: "100" }]);
      assert.ok(freezeErr.unresumedHandle);
      assert.deepEqual(
        freezeErr.unresumedHandle.processes.map((e) => e.pid),
        [63001],
      );
    } finally {
      fs.readFileSync = saved.readFileSync;
      fs.readdirSync = saved.readdirSync;
      process.kill = saved.kill;
      syncBuiltinESMExports();
    }
  },
);

test(
  "partial resume failure retains pausedAt & warnings and retries cleanly; freeze+rollback failure omits pausedAt, keeps timeout, retains warning, and retries via control resume",
  { skip: process.platform !== "linux", timeout: 20000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const outDir = join(root, "out");
    const controlDir = join(root, "ctrl");
    mkdirSync(work);

    const jobs = validateJobs(
      {
        jobs: [
          { name: "job-a", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
          { name: "job-b", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
        ],
      },
      { baseDir: work },
    );

    const releases = new Map();
    const states = new Map([
      ["job-a", { failFreeze: false, failResume: true }],
      ["job-b", { failFreeze: true, failResume: true }],
    ]);

    const running = runJobs(
      jobs,
      { outDir, concurrency: 2, controlDir },
      {
        runWorker(task, { onControl }) {
          const isA = task.cwd === work && !releases.has("job-a");
          const name = isA ? "job-a" : "job-b";
          return new Promise((resolve) => {
            releases.set(name, () => resolve({ ok: true, reason: null, text: name }));
            onControl({
              async pause() {
                if (states.get(name).failFreeze) {
                  throw Object.assign(new Error("freeze+rollback failed"), {
                    code: "CANNOT_PAUSE",
                    unresumed: [{ pid: 70002, startTime: "222" }],
                  });
                }
              },
              async resume() {
                if (states.get(name).failResume) {
                  throw Object.assign(new Error("partial resume failed"), {
                    code: "CANNOT_PAUSE",
                    unresumed: [{ pid: name === "job-a" ? 70001 : 70002, startTime: name === "job-a" ? "111" : "222" }],
                  });
                }
              },
              async stop() {
                releases.get(name)?.();
              },
            });
          });
        },
      },
    );
    onCleanup(t, async () => {
      for (const rel of releases.values()) rel();
      await running.catch(() => {});
    });

    assert.equal(await waitUntil(() => releases.size === 2), true);

    // Pause job-a successfully
    const heldA = await holdControlledJob(controlDir, { job: "job-a" });
    assert.ok(heldA.job.pausedAt);

    // Partial resume failure on job-a -> CANNOT_PAUSE, keeps pausedAt, adds PID/startTime warning
    await assert.rejects(
      () => resumeControlledJob(controlDir, { job: "job-a" }),
      expectCode("CANNOT_PAUSE"),
    );
    const statusAfterPartialResume = controlStatus(controlDir);
    const jobAAfterFail = statusAfterPartialResume.jobs.find((j) => j.name === "job-a");
    assert.ok(jobAAfterFail.pausedAt);
    assert.ok(
      statusAfterPartialResume.warnings.some((w) => w.includes("70001") && w.includes("111")),
    );

    // Freeze + rollback failure on job-b -> CANNOT_PAUSE, NO pausedAt, adds PID/startTime warning
    await assert.rejects(
      () => holdControlledJob(controlDir, { job: "job-b" }),
      expectCode("CANNOT_PAUSE"),
    );
    const statusAfterRollbackFail = controlStatus(controlDir);
    const jobBAfterFail = statusAfterRollbackFail.jobs.find((j) => j.name === "job-b");
    assert.equal(Object.hasOwn(jobBAfterFail, "pausedAt"), false);
    assert.ok(
      statusAfterRollbackFail.warnings.some((w) => w.includes("70002") && w.includes("222")),
    );

    // Clear job-a resume failure -> control resume clears ONLY job-a warning, keeps job-b warning!
    states.get("job-a").failResume = false;
    const resumedA = await resumeControlledJob(controlDir, { job: "job-a" });
    assert.equal(Object.hasOwn(resumedA.job, "pausedAt"), false);
    assert.equal(resumedA.warnings.some((w) => w.includes("70001")), false);
    assert.equal(resumedA.warnings.some((w) => w.includes("70002")), true);

    // Clear job-b resume failure -> control resume retries rollback cleanup even without pausedAt
    states.get("job-b").failResume = false;
    const resumedB = await resumeControlledJob(controlDir, { job: "job-b" });
    assert.equal(Object.hasOwn(resumedB.job, "pausedAt"), false);
    assert.deepEqual(resumedB.warnings, []);

    for (const rel of releases.values()) rel();
    const final = await running;
    assert.equal(final.summary.completed, 2);
  },
);

test(
  "real runWorker rollbackHandle retains unresumed handle without disarming timeoutSeconds and retries via resume",
  { skip: process.platform !== "linux", timeout: 15000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const leaf = join(root, "heartbeat.mjs");
    const hb = join(root, "hb.log");
    const rel = join(root, "hb.release");
    const pidFile = join(root, "hb.pid");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);

    const saved = {
      readFileSync: fs.readFileSync,
      readdirSync: fs.readdirSync,
      kill: process.kill,
    };

    let control = null;
    let workerPid = null;
    const worker = runWorker(
      { command: [process.execPath, leaf, hb, rel, pidFile], cwd: work, timeoutSeconds: 1 },
      {
        onControl(value) {
          if (value !== null) control = value;
        },
      },
    );
    onCleanup(t, async () => {
      fs.readFileSync = saved.readFileSync;
      fs.readdirSync = saved.readdirSync;
      process.kill = saved.kill;
      syncBuiltinESMExports();
      try { writeFileSync(rel, "done"); } catch {}
      stopProcess(workerPid);
      await worker.catch(() => {});
    });

    assert.equal(
      await waitUntil(() => control !== null && existsSync(pidFile) && heartbeatSize(hb) > 0),
      true,
    );
    workerPid = Number(readFileSync(pidFile, "utf8"));
    const identity = readProcessIdentity(workerPid);

    // Inject freeze verification failure + rollback EPERM on SIGCONT
    let blockSigcont = true;
    fs.readdirSync = (p, ...args) =>
      String(p) === "/proc" ? [String(workerPid)] : saved.readdirSync(p, ...args);
    fs.readFileSync = (p, ...args) => {
      if (String(p) === `/proc/${workerPid}/stat`) {
        const fields = Array(20).fill("0");
        fields[0] = "S"; // Always report S so freezeProcessTree fails 3s verification (or fast if we let real /proc run? Wait: real timeout is 3s!)
        fields[1] = "1";
        fields[2] = String(identity.sessionId);
        fields[3] = String(identity.sessionId);
        fields[19] = identity.startTime;
        return `${workerPid} (node) ${fields.join(" ")}`;
      }
      return saved.readFileSync(p, ...args);
    };
    process.kill = (pid, signal) => {
      if (pid === workerPid && signal === "SIGCONT" && blockSigcont) {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }
      return saved.kill(pid, signal);
    };
    syncBuiltinESMExports();

    // Pause fails (~3s) and rollback fails -> timeoutSeconds (1s) must NOT have been disarmed,
    // wait: if timeout is 1s and pause takes 3s, timeout will fire during the 3s pause!
    // Use timeoutSeconds: 5 in a separate check? Actually here timeout=1s fires after 1s, proving timeout was NOT disarmed!
    let pauseErr;
    try {
      await control.pause();
    } catch (error) {
      pauseErr = error;
    }
    assert.equal(pauseErr?.code, "CANNOT_PAUSE");

    fs.readFileSync = saved.readFileSync;
    fs.readdirSync = saved.readdirSync;
    blockSigcont = false;
    syncBuiltinESMExports();

    await control.resume();
    const res = await worker;
    assert.equal(res.reason, "timeout");
  },
);

test(
  "snapshot writeJsonAtomic failure triggers rollback for pause() and resume(), including desync healing",
  { timeout: 15000 },
  async (t) => {
    const root = temporaryDirectory(t);
    const work = join(root, "work");
    const outDir = join(root, "out");
    const controlDir = join(root, "ctrl");
    mkdirSync(work);

    const jobs = validateJobs(
      { jobs: [{ name: "task", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 }] },
      { baseDir: work },
    );

    let releaseWorker = null;
    let isPaused = false;
    let failNextPause = false;
    let failNextResume = false;
    const warnings = [];
    const savedRenameSync = fs.renameSync;

    const running = runJobs(
      jobs,
      {
        outDir,
        controlDir,
        onPauseWarning(msg) {
          warnings.push(msg);
        },
      },
      {
        runWorker(_task, { onControl }) {
          return new Promise((resolve) => {
            releaseWorker = () => resolve({ ok: true, reason: null, text: "ok" });
            onControl({
              async pause() {
                if (failNextPause) {
                  throw Object.assign(new Error("rollback pause failed"), { code: "CANNOT_PAUSE" });
                }
                isPaused = true;
              },
              async resume() {
                if (failNextResume) {
                  throw Object.assign(new Error("rollback resume failed"), {
                    code: "CANNOT_PAUSE",
                    unresumed: [{ pid: 88888, startTime: "888" }],
                  });
                }
                isPaused = false;
              },
              async stop() {
                releaseWorker?.();
              },
            });
          });
        },
      },
    );

    onCleanup(t, async () => {
      fs.renameSync = savedRenameSync;
      syncBuiltinESMExports();
      releaseWorker?.();
      await running.catch(() => {});
    });

    assert.equal(await waitUntil(() => releaseWorker !== null), true);

    const failControlRenameOnce = () => {
      let failed = false;
      fs.renameSync = (from, to) => {
        if (!failed && String(to).endsWith("control.json")) {
          failed = true;
          throw Object.assign(new Error("EIO"), { code: "EIO" });
        }
        return savedRenameSync(from, to);
      };
      syncBuiltinESMExports();
    };

    // 1. pause() succeeds, writeJsonAtomic fails, rollback resume() succeeds -> CANNOT_PAUSE, no pausedAt, not paused
    failControlRenameOnce();
    await assert.rejects(() => holdControlledJob(controlDir, { job: "task" }), expectCode("CANNOT_PAUSE"));
    assert.equal(isPaused, false);
    assert.equal(Object.hasOwn(controlJob(controlDir, "task").job, "pausedAt"), false);

    // 2. pause() succeeds, writeJsonAtomic fails, rollback resume() ALSO fails -> CANNOT_PAUSE, no pausedAt, warning recorded
    failNextResume = true;
    failControlRenameOnce();
    await assert.rejects(() => holdControlledJob(controlDir, { job: "task" }), expectCode("CANNOT_PAUSE"));
    assert.equal(Object.hasOwn(controlJob(controlDir, "task").job, "pausedAt"), false);
    assert.ok(controlStatus(controlDir).warnings.some((w) => w.includes("88888")));
    failNextResume = false;
    await resumeControlledJob(controlDir, { job: "task" });
    assert.deepEqual(controlStatus(controlDir).warnings, []);

    // 3. Real pause succeeds, then resume() succeeds, writeJsonAtomic fails, rollback pause() succeeds -> CANNOT_PAUSE, pausedAt kept
    await holdControlledJob(controlDir, { job: "task" });
    assert.equal(isPaused, true);
    failControlRenameOnce();
    await assert.rejects(() => resumeControlledJob(controlDir, { job: "task" }), expectCode("CANNOT_PAUSE"));
    assert.equal(isPaused, true);
    assert.ok(controlJob(controlDir, "task").job.pausedAt);

    // 4. resume() succeeds, writeJsonAtomic fails, rollback pause() ALSO fails -> desync warning, stale pausedAt kept, healing resume clears it
    failNextPause = true;
    failControlRenameOnce();
    await assert.rejects(() => resumeControlledJob(controlDir, { job: "task" }), expectCode("CANNOT_PAUSE"));
    assert.equal(isPaused, false);
    const desyncStatus = controlStatus(controlDir);
    assert.ok(desyncStatus.jobs[0].pausedAt);
    assert.ok(desyncStatus.warnings.some((w) => /stale pausedAt|desync|resumed/i.test(w)));

    failNextPause = false;
    const healed = await resumeControlledJob(controlDir, { job: "task" });
    assert.equal(Object.hasOwn(healed.job, "pausedAt"), false);
    assert.deepEqual(healed.warnings, []);

    releaseWorker();
    assert.equal((await running).summary.completed, 1);
  },
);

test("non-Linux process.platform rejects running hold with CANNOT_PAUSE while keeping task alive, and allows unstarted jobs hold/resume", {
  timeout: 20000,
}, async (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  const outDir = join(root, "out");
  const controlDir = join(root, "ctrl");
  const jobsFile = join(root, "jobs.json");
  const preload = join(root, "non-linux.mjs");
  const leaf = join(root, "heartbeat.mjs");
  const hb = join(root, "hb.log");
  const rel = join(root, "hb.release");
  mkdirSync(work);
  writeHeartbeatLeaf(leaf);
  writeFileSync(
    preload,
    'Object.defineProperty(process, "platform", { value: "darwin", configurable: true });\n',
  );
  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        { name: "first", command: [process.execPath, leaf, hb, rel, "", "one"], cwd: work, timeoutSeconds: 0 },
        { name: "second", command: [process.execPath, "-e", "process.stdout.write('two')"], cwd: work, timeoutSeconds: 0 },
      ],
    }),
  );

  const env = {
    ...process.env,
    NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
  };
  const runner = spawnCli(
    t,
    [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--concurrency",
      "1",
      "--control-dir",
      controlDir,
    ],
    { env },
  );
  onCleanup(t, () => {
    try { writeFileSync(rel, "done"); } catch {}
  });

  assert.equal(await waitUntil(() => heartbeatSize(hb) > 0), true, runner.stderr());

  // Running hold on non-Linux -> CANNOT_PAUSE, task keeps running
  parseError(
    runCli(["control", "hold", "--dir", controlDir, "--job", "first"], { env }),
    "CANNOT_PAUSE",
  );
  const before = heartbeatSize(hb);
  assert.equal(await waitUntil(() => heartbeatSize(hb) > before), true);

  // Unstarted waiting -> held -> waiting works on non-Linux
  const heldSecond = runCli(["control", "hold", "--dir", controlDir, "--job", "second"], { env });
  assert.equal(heldSecond.status, 0, heldSecond.stderr);
  assert.equal(singleJsonLine(heldSecond.stdout).job.state, "held");

  const resumedSecond = runCli(["control", "resume", "--dir", controlDir, "--job", "second"], { env });
  assert.equal(resumedSecond.status, 0, resumedSecond.stderr);
  assert.equal(singleJsonLine(resumedSecond.stdout).job.state, "waiting");

  writeFileSync(rel, "done");
  const outcome = await runner.result;
  assert.equal(outcome.status, 0, outcome.stderr);
  assert.equal(lastJsonLine(outcome.stdout).summary.completed, 2);
});

// =============================================================================
// 5. Zero regression without --control-dir / controlDir
// =============================================================================

test("zero regression: run and jobs without --control-dir / controlDir create no control artifacts and preserve exact outputs", async (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  const out = join(root, "run-out.txt");
  const outDir = join(root, "jobs-out");
  const jobsFile = join(root, "jobs.json");
  mkdirSync(work);
  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [{ name: "echo", command: [process.execPath, "-e", "process.stdout.write('hi')"], cwd: work, timeoutSeconds: 0 }],
    }),
  );

  const beforeEntries = new Set(readdirSync(root));

  const runRes = runCli([
    "run",
    "--cwd",
    work,
    "--out",
    out,
    "--",
    process.execPath,
    "-e",
    "process.stdout.write('legacy-run')",
  ]);
  assert.equal(runRes.status, 0, runRes.stderr);
  assert.equal(runRes.stderr, "");
  assert.equal(singleJsonLine(runRes.stdout).ok, true);
  assert.equal(readFileSync(out, "utf8"), "legacy-run");

  const jobsRes = runCli(["jobs", "--file", jobsFile, "--out-dir", outDir]);
  assert.equal(jobsRes.status, 0, jobsRes.stderr);
  assert.equal(jobsRes.stderr, "");
  assert.deepEqual(lastJsonLine(jobsRes.stdout).summary, {
    rounds: 1,
    completed: 1,
    failed: 0,
    stoppedBy: "repeat",
  });

  const apiJobsOut = join(root, "jobs-api-out");
  const apiRes = await runJobs(
    { jobs: [{ name: "echo", command: [process.execPath, "-e", "process.stdout.write('api')"], cwd: work, timeoutSeconds: 0 }] },
    { outDir: apiJobsOut },
  );
  assert.deepEqual(apiRes.summary, {
    rounds: 1,
    completed: 1,
    failed: 0,
    stoppedBy: "repeat",
  });

  const created = readdirSync(root).filter((name) => !beforeEntries.has(name));
  assert.deepEqual(created.sort(), ["jobs-api-out", "jobs-out", "run-out.txt"]);
});

test("RC-01: concurrent runners racing on empty, reused, or new controlDir yield exactly one winner and BUSY for loser", { timeout: 20000 }, async (t) => {
  const root = temporaryDirectory(t);
  const workerScript = join(root, "race-runner.mjs");
  const runControlUrl = pathToFileURL(
    fileURLToPath(new URL("../src/run-control.js", import.meta.url)),
  ).href;
  writeFileSync(
    workerScript,
    [
      `import { existsSync } from "node:fs";`,
      `import { createRunController } from ${JSON.stringify(runControlUrl)};`,
      `const [dir, gate] = process.argv.slice(2);`,
      `while (!existsSync(gate)) await new Promise((r) => setTimeout(r, 2));`,
      `try {`,
      `  const ctrl = createRunController({ controlDir: dir, mode: "run", jobNames: ["run"] });`,
      `  await new Promise((r) => setTimeout(r, 250));`,
      `  await ctrl.finalize();`,
      `  process.stdout.write(JSON.stringify({ won: true, runId: ctrl.runId }));`,
      `} catch (error) {`,
      `  process.stdout.write(JSON.stringify({ won: false, code: error?.code ?? error?.message }));`,
      `}`,
      "",
    ].join("\n"),
  );

  async function runRace(dir) {
    const gate = join(root, `gate-${Math.random().toString(16).slice(2)}`);
    const spawnOne = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [workerScript, dir, gate], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.once("error", reject);
        child.once("close", (status) => {
          if (status !== 0) reject(new Error(`race worker exited ${status}: ${err}`));
          else resolve(JSON.parse(out));
        });
      });
    const p1 = spawnOne();
    const p2 = spawnOne();
    await delay(80);
    writeFileSync(gate, "go");
    const [r1, r2] = await Promise.all([p1, p2]);
    const winners = [r1, r2].filter((r) => r.won);
    const losers = [r1, r2].filter((r) => !r.won);
    assert.equal(winners.length, 1, JSON.stringify({ r1, r2 }));
    assert.equal(losers.length, 1, JSON.stringify({ r1, r2 }));
    assert.equal(losers[0].code, "BUSY", JSON.stringify({ r1, r2 }));
  }

  for (let i = 0; i < 3; i += 1) {
    const emptyDir = join(root, `race-empty-${i}`);
    mkdirSync(emptyDir);
    await runRace(emptyDir);
    await runRace(emptyDir); // reuse after finished
    await runRace(join(root, `race-new-${i}`));
  }
});

test("RC-02: markJobRunning returns transition boolean and jobs never launches a job held concurrently during launch loop", async (t) => {
  const root = temporaryDirectory(t);
  const ctrlDir1 = join(root, "ctrl1");
  const ctrl = createRunController({
    controlDir: ctrlDir1,
    mode: "jobs",
    jobNames: ["a", "b"],
  });
  onCleanup(t, () => ctrl.finalize());
  assert.equal(await ctrl.markJobRunning("a"), true);
  assert.equal(await ctrl.markJobRunning("a"), false);
  const held = await holdControlledJob(ctrlDir1, { job: "b" });
  assert.equal(held.job.state, "held");
  assert.equal(await ctrl.markJobRunning("b"), false);

  const work = join(root, "work");
  const outDir = join(root, "out");
  const ctrlDir2 = join(root, "ctrl2");
  mkdirSync(work);
  const launchedNames = [];
  let releaseA;
  let releaseB;
  const aStarted = new Promise((resolve) => {
    releaseA = resolve;
  });
  let finishA;
  let finishB;
  const ac = new AbortController();
  const runPromise = runJobs(
    {
      jobs: [
        { name: "a", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
        { name: "b", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
        { name: "c", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
      ],
    },
    { outDir, controlDir: ctrlDir2, concurrency: 2, repeat: 1, signal: ac.signal },
    {
      runWorker: async (task, opts) => {
        const name = launchedNames.length === 0 ? "a" : launchedNames.length === 1 ? "b" : "c";
        launchedNames.push(name);
        if (name === "a") {
          opts.onControl?.({
            async pause() {
              await delay(180);
            },
            async resume() {},
            async stop() {},
          });
          releaseA();
          await new Promise((resolve) => {
            finishA = resolve;
          });
          return { ok: true, text: "a", reason: null, exitCode: 0, signal: null, stderr: "", durationMs: 10 };
        }
        if (name === "b") {
          await new Promise((resolve) => {
            finishB = resolve;
          });
          return { ok: true, text: "b", reason: null, exitCode: 0, signal: null, stderr: "", durationMs: 10 };
        }
        return { ok: true, text: "c", reason: null, exitCode: 0, signal: null, stderr: "", durationMs: 10 };
      },
    },
  );
  onCleanup(t, async () => {
    finishA?.();
    finishB?.();
    ac.abort();
    await runPromise.catch(() => {});
  });

  await aStarted;
  await waitUntil(() => typeof finishB === "function");
  const holdA = holdControlledJob(ctrlDir2, { job: "a" });
  const holdC = holdControlledJob(ctrlDir2, { job: "c" });
  await delay(50);
  finishB();
  const [resA, resC] = await Promise.all([holdA, holdC]);
  assert.equal(resA.job.state, "running");
  assert.equal(resC.job.state, "held");
  await delay(80);
  assert.deepEqual(launchedNames, ["a", "b"]);
  assert.equal(
    controlStatus(ctrlDir2).jobs.find((j) => j.name === "c").state,
    "held",
  );
  await resumeControlledJob(ctrlDir2, { job: "a" });
  finishA();
  await resumeControlledJob(ctrlDir2, { job: "c" });
  const outcome = await runPromise;
  assert.equal(outcome.summary.completed, 3);
  assert.deepEqual(launchedNames, ["a", "b", "c"]);
});

test("RC-03: jobs --max-time 0 and pre-aborted signal mark unstarted jobs as stopped in control.json", async (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  mkdirSync(work);
  const jobsSpec = {
    jobs: [
      { name: "j1", command: [process.execPath, "-e", "process.stdout.write('1')"], cwd: work, timeoutSeconds: 0 },
      { name: "j2", command: [process.execPath, "-e", "process.stdout.write('2')"], cwd: work, timeoutSeconds: 0 },
    ],
  };

  const ctrlMax0 = join(root, "ctrl-max0");
  const outMax0 = join(root, "out-max0");
  const max0Res = await runJobs(jobsSpec, {
    outDir: outMax0,
    controlDir: ctrlMax0,
    maxTimeSeconds: 0,
  });
  assert.equal(max0Res.summary.stoppedBy, "max-time");
  const snapMax0 = controlStatus(ctrlMax0);
  assert.equal(snapMax0.state, "finished");
  for (const job of snapMax0.jobs) {
    assert.equal(job.state, "stopped");
    assert.equal(job.ok, false);
    assert.equal(job.reason, "stopped");
  }

  const ctrlAborted = join(root, "ctrl-aborted");
  const outAborted = join(root, "out-aborted");
  const abortedRes = await runJobs(jobsSpec, {
    outDir: outAborted,
    controlDir: ctrlAborted,
    signal: AbortSignal.abort(),
  });
  assert.equal(abortedRes.summary.stoppedBy, "signal");
  const snapAborted = controlStatus(ctrlAborted);
  assert.equal(snapAborted.state, "finished");
  for (const job of snapAborted.jobs) {
    assert.equal(job.state, "stopped");
    assert.equal(job.ok, false);
    assert.equal(job.reason, "stopped");
  }
});

test("RC-04: valid .tmp files do not mask BUSY on active lock and are cleaned on SIGKILL reuse", async (t) => {
  const root = temporaryDirectory(t);
  const ctrlDir = join(root, "ctrl");
  const tmpName = ".control.json.99999.11111111-1111-1111-1111-111111111111.tmp";

  const active = createRunController({
    controlDir: ctrlDir,
    mode: "run",
    jobNames: ["run"],
  });
  writeFileSync(join(ctrlDir, tmpName), "{}");
  assert.throws(
    () =>
      createRunController({
        controlDir: ctrlDir,
        mode: "run",
        jobNames: ["run"],
      }),
    expectCode("BUSY"),
  );
  await active.finalize();

  // Leftover .tmp after runner finished/SIGKILL must allow reuse and be cleaned
  writeFileSync(join(ctrlDir, tmpName), "{}");
  const reused = createRunController({
    controlDir: ctrlDir,
    mode: "run",
    jobNames: ["run"],
  });
  onCleanup(t, () => reused.finalize());
  assert.equal(existsSync(join(ctrlDir, tmpName)), false);
});

test("RC-05: desyncJobs clears when rollback pause succeeds, and unresumedJobs retry handles snapshot write failure", async (t) => {
  const root = temporaryDirectory(t);
  const ctrlDir = join(root, "ctrl");
  const ctrl = createRunController({
    controlDir: ctrlDir,
    mode: "run",
    jobNames: ["run"],
  });
  onCleanup(t, () => ctrl.finalize());

  let pauseShouldFail = false;
  let resumeShouldFail = false;
  let failControlRename = false;
  ctrl.setControl("run", {
    async pause() {
      if (pauseShouldFail) {
        const err = new Error("rollback pause failed");
        err.code = "CANNOT_PAUSE";
        throw err;
      }
    },
    async resume() {
      if (resumeShouldFail) {
        const err = new Error("resume failed");
        err.code = "CANNOT_PAUSE";
        err.unresumed = [{ pid: 77777, startTime: "12345" }];
        throw err;
      }
    },
    async stop() {},
  });

  const origRename = fs.renameSync;
  fs.renameSync = (...args) => {
    if (failControlRename && String(args[1]).endsWith("/control.json")) {
      const err = new Error("simulated EIO");
      err.code = "EIO";
      throw err;
    }
    return origRename(...args);
  };
  syncBuiltinESMExports();
  onCleanup(t, () => {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  });

  await holdControlledJob(ctrlDir);
  // 1) resume snapshot write fails + rollback pause fails -> desyncJobs added
  failControlRename = true;
  pauseShouldFail = true;
  await assert.rejects(() => resumeControlledJob(ctrlDir), expectCode("CANNOT_PAUSE"));
  // 2) retry resume: snapshot write still fails, but rollback pause SUCCEEDS -> must clear desyncJobs
  pauseShouldFail = false;
  await assert.rejects(() => resumeControlledJob(ctrlDir), expectCode("CANNOT_PAUSE"));
  // 3) disk recovers, but underlying resume FAILS -> must NOT swallow error or clear pausedAt
  failControlRename = false;
  resumeShouldFail = true;
  await assert.rejects(() => resumeControlledJob(ctrlDir), expectCode("CANNOT_PAUSE"));
  assert.equal(Object.hasOwn(controlStatus(ctrlDir).jobs[0], "pausedAt"), true);
  // 4) resume succeeds
  resumeShouldFail = false;
  const okRes = await resumeControlledJob(ctrlDir);
  assert.equal(Object.hasOwn(okRes.job, "pausedAt"), false);

  // Part 2: unresumedJobs retry write failure returns CANNOT_PAUSE and stays retryable
  const ctrlDir2 = join(root, "ctrl2");
  const ctrl2 = createRunController({
    controlDir: ctrlDir2,
    mode: "run",
    jobNames: ["run"],
  });
  onCleanup(t, () => ctrl2.finalize());
  ctrl2.setControl("run", {
    async pause() {
      const err = new Error("freeze + rollback failed");
      err.code = "CANNOT_PAUSE";
      err.unresumed = [{ pid: 88888, startTime: "67890" }];
      throw err;
    },
    async resume() {},
    async stop() {},
  });
  await assert.rejects(() => holdControlledJob(ctrlDir2), expectCode("CANNOT_PAUSE"));
  failControlRename = true;
  await assert.rejects(() => resumeControlledJob(ctrlDir2), expectCode("CANNOT_PAUSE"));
  failControlRename = false;
  const healed = await resumeControlledJob(ctrlDir2);
  assert.deepEqual(healed.warnings, []);
});

test("RC-06: runControlledWorker honors killGraceMs > 7000 without premature hosted-worker SIGKILL", { timeout: 20000 }, async (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  const ctrlDir = join(root, "ctrl");
  const marker = join(root, "still-alive-7300.txt");
  const childPidFile = join(root, "child.pid");
  const script = join(root, "ignore-sigterm.mjs");
  mkdirSync(work);
  writeFileSync(
    script,
    [
      'import { writeFileSync } from "node:fs";',
      "const [pidFile, markerFile] = process.argv.slice(2);",
      "writeFileSync(pidFile, String(process.pid));",
      'process.on("SIGTERM", () => {',
      '  setTimeout(() => writeFileSync(markerFile, "alive-past-7s"), 7300);',
      "});",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  const ac = new AbortController();
  const promise = runControlledWorker(
    { command: [process.execPath, script, childPidFile, marker], cwd: work, timeoutSeconds: 0 },
    { killGraceMs: 8500, signal: ac.signal },
    { controlDir: ctrlDir },
  );
  assert.equal(await waitUntil(() => existsSync(childPidFile)), true);
  const childPid = Number(readFileSync(childPidFile, "utf8"));
  trackPid(t, childPid);
  ac.abort();
  const res = await promise;
  assert.equal(res.reason, "stopped");
  assert.equal(existsSync(marker), true, "hosted worker killed child before 7.3s despite killGraceMs=8500");
  assert.equal(await waitUntil(() => !processRunning(childPid)), true);
});

test("RC-07: controlStatus on ordinary non-empty directory without control.json returns NOT_FOUND", (t) => {
  const root = temporaryDirectory(t);
  const plainDir = join(root, "plain-non-empty");
  mkdirSync(plainDir);
  writeFileSync(join(plainDir, "readme.txt"), "hello");
  assert.throws(() => controlStatus(plainDir), expectCode("NOT_FOUND"));
  parseError(runCli(["control", "status", "--dir", plainDir]), "NOT_FOUND");
});

test("RC-08: finalize() rejects queued control requests with INVALID_STATE even if control.json write fails", async (t) => {
  const root = temporaryDirectory(t);
  const ctrlDir = join(root, "ctrl");
  const ctrl = createRunController({
    controlDir: ctrlDir,
    mode: "run",
    jobNames: ["run"],
  });
  let pauseCalled = false;
  ctrl.setControl("run", {
    async pause() {
      pauseCalled = true;
    },
    async resume() {},
    async stop() {},
  });

  const reqId = "req-rc08";
  writeFileSync(
    join(ctrlDir, "requests", `${reqId}.json`),
    JSON.stringify({
      contract: "pm.run-control-request",
      version: 1,
      id: reqId,
      runId: ctrl.runId,
      action: "hold",
      job: "run",
    }),
  );

  const origRename = fs.renameSync;
  fs.renameSync = (...args) => {
    if (String(args[1]).endsWith("/control.json")) {
      const err = new Error("simulated finalize EIO");
      err.code = "EIO";
      throw err;
    }
    return origRename(...args);
  };
  syncBuiltinESMExports();
  try {
    await ctrl.finalize();
  } finally {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  }

  assert.equal(pauseCalled, false);
  const response = JSON.parse(readFileSync(join(ctrlDir, "responses", `${reqId}.json`), "utf8"));
  assert.equal(response.ok, false);
  assert.equal(response.error.code, "INVALID_STATE");
});

test("RC-09: runWorker finally still resumes rollbackHandle if resuming frozenHandle throws", { skip: process.platform !== "linux", timeout: 15000 }, async (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  const leaf = join(root, "leaf.mjs");
  const parentScript = join(root, "parent.mjs");
  const pidsFile = join(root, "pids.json");
  const hb1 = join(root, "c1.log");
  const hb2 = join(root, "c2.log");
  const rel1 = join(root, "c1.rel");
  const rel2 = join(root, "c2.rel");
  const relP = join(root, "p.rel");
  mkdirSync(work);
  writeHeartbeatLeaf(leaf);
  writeFileSync(
    parentScript,
    [
      'import { spawn } from "node:child_process";',
      'import { existsSync, writeFileSync } from "node:fs";',
      "const [leaf, hb1, rel1, hb2, rel2, relP, pidsFile] = process.argv.slice(2);",
      "const c1 = spawn(process.execPath, [leaf, hb1, rel1], { stdio: 'ignore' });",
      "const c2 = spawn(process.execPath, [leaf, hb2, rel2], { stdio: 'ignore' });",
      "writeFileSync(pidsFile, JSON.stringify({ parent: process.pid, c1: c1.pid, c2: c2.pid }));",
      "while (!existsSync(relP)) await new Promise((r) => setTimeout(r, 15));",
      "",
    ].join("\n"),
  );

  let control = null;
  const workerPromise = runWorker(
    {
      command: [process.execPath, parentScript, leaf, hb1, rel1, hb2, rel2, relP, pidsFile],
      cwd: work,
      timeoutSeconds: 0,
    },
    {
      onControl(ctrl) {
        if (ctrl !== null) control = ctrl;
      },
    },
  );

  assert.equal(
    await waitUntil(() => existsSync(pidsFile) && control !== null && heartbeatSize(hb1) > 0 && heartbeatSize(hb2) > 0),
    true,
  );
  const pids = JSON.parse(readFileSync(pidsFile, "utf8"));
  onCleanup(t, () => {
    for (const f of [rel1, rel2, relP]) {
      try { writeFileSync(f, "done"); } catch {}
    }
    stopProcess(pids.c1);
    stopProcess(pids.c2);
    stopProcess(pids.parent);
  });

  const origKill = process.kill;
  let phase = "freeze-fail";
  let c1FinallyContCalls = 0;
  process.kill = (pid, sig) => {
    if (phase === "freeze-fail") {
      if (pid === pids.c2 && sig === "SIGSTOP") {
        const e = new Error("simulated c2 stop fail");
        e.code = "EPERM";
        throw e;
      }
      if (pid === pids.c1 && sig === "SIGCONT") {
        const e = new Error("simulated c1 rollback fail");
        e.code = "EPERM";
        throw e;
      }
    }
    if (phase === "finally" && pid === pids.c1 && sig === "SIGCONT") {
      c1FinallyContCalls += 1;
      if (c1FinallyContCalls === 1) {
        const e = new Error("simulated frozenHandle resume fail on first pass");
        e.code = "EPERM";
        throw e;
      }
    }
    return origKill.call(process, pid, sig);
  };
  onCleanup(t, () => {
    process.kill = origKill;
  });

  // 1) Freeze fails on c2 and rollback fails on c1 -> rollbackHandle retains c1 (stopped)
  await assert.rejects(() => control.pause(), expectCode("CANNOT_PAUSE"));
  // SIGSTOP 异步送达：等待 /proc 状态变为 T，避免繁忙机器上的竞争
  assert.equal(await waitUntil(() => processInfo(pids.c1)?.state === "T"), true);

  // 2) Second pause succeeds -> frozenHandle populated while rollbackHandle STILL holds c1
  phase = "none";
  await control.pause();

  // 3) Kill parent so runWorker enters finally while both handles are active;
  //    first SIGCONT on c1 (from frozenHandle) throws, second SIGCONT (from rollbackHandle) must still run!
  phase = "finally";
  origKill.call(process, pids.parent, "SIGKILL");
  await workerPromise;
  process.kill = origKill;

  assert.equal(c1FinallyContCalls, 2);
  assert.equal(await waitUntil(() => processInfo(pids.c1)?.state !== "T"), true);
});

test("RC-10: SKILL.md markdown tables have consistent column counts", () => {
  const lines = readFileSync(join(repositoryRoot, "SKILL.md"), "utf8").split("\n");
  let expectedCols = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line.startsWith("|")) {
      expectedCols = null;
      continue;
    }
    const cols = line.replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).length;
    if (expectedCols === null) expectedCols = cols;
    else assert.equal(cols, expectedCols, `SKILL.md line ${i + 1} has ${cols} columns, expected ${expectedCols}`);
  }
});

test("R2-01: clearStaleTempFiles does not unlink a live competing process's .lock.<pid>.<uuid>.tmp file", async (t) => {
  const root = temporaryDirectory(t);
  const ctrlDir = join(root, "ctrl");
  mkdirSync(ctrlDir, { mode: 0o700 });
  const peer = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  trackPid(t, peer.pid);
  const liveTmp = join(
    ctrlDir,
    `.lock.${peer.pid}.22222222-2222-2222-2222-222222222222.tmp`,
  );
  const deadTmp = join(
    ctrlDir,
    ".lock.999999.33333333-3333-3333-3333-333333333333.tmp",
  );
  writeFileSync(liveTmp, "{}");
  writeFileSync(deadTmp, "{}");

  const ctrl = createRunController({
    controlDir: ctrlDir,
    mode: "run",
    jobNames: ["run"],
  });
  onCleanup(t, () => ctrl.finalize());
  assert.equal(existsSync(liveTmp), true, "live peer's .tmp lock file was deleted");
  assert.equal(existsSync(deadTmp), false, "dead peer's stale .tmp file was not cleaned");
});

test("R2-02: jobs launch loop breaks immediately on stoppedBy instead of transiently marking later waiting jobs running", async (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  const outDir = join(root, "out");
  const ctrlDir = join(root, "ctrl");
  mkdirSync(work);
  const ac = new AbortController();
  let observedSecondJobRunning = false;
  let markCount = 0;

  const origRename = fs.renameSync;
  fs.renameSync = (...args) => {
    const res = origRename(...args);
    const dest = String(args[1]);
    if (dest === join(ctrlDir, "control.json")) {
      const snap = JSON.parse(readFileSync(dest, "utf8"));
      const j1 = snap.jobs.find((j) => j.name === "j1");
      const j2 = snap.jobs.find((j) => j.name === "j2");
      if (j1?.state === "running" && markCount === 0) {
        markCount += 1;
        ac.abort();
      }
      if (j2?.state === "running") {
        observedSecondJobRunning = true;
      }
    }
    return res;
  };
  syncBuiltinESMExports();
  onCleanup(t, () => {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  });

  const outcome = await runJobs(
    {
      jobs: [
        { name: "j1", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
        { name: "j2", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
        { name: "j3", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
      ],
    },
    { outDir, controlDir: ctrlDir, concurrency: 3, repeat: 1, signal: ac.signal },
    {
      runWorker: async () => ({
        ok: true,
        text: "ok",
        reason: null,
        exitCode: 0,
        signal: null,
        stderr: "",
        durationMs: 1,
      }),
    },
  );
  assert.equal(outcome.summary.stoppedBy, "signal");
  assert.equal(observedSecondJobRunning, false, "j2 was transiently marked running after stoppedBy was set");
});

test("R2-03: desyncJobs retry with null control and snapshot write failure preserves desync warning instead of claiming rollback succeeded", async (t) => {
  const root = temporaryDirectory(t);
  const ctrlDir = join(root, "ctrl");
  const warnings = [];
  const ctrl = createRunController({
    controlDir: ctrlDir,
    mode: "run",
    jobNames: ["run"],
    onPauseWarning: (msg) => warnings.push(msg),
  });
  onCleanup(t, () => ctrl.finalize());

  let failControlRename = false;
  ctrl.setControl("run", {
    async pause() {
      if (failControlRename) {
        const err = new Error("rollback pause failed");
        err.code = "CANNOT_PAUSE";
        throw err;
      }
    },
    async resume() {},
    async stop() {},
  });

  const origRename = fs.renameSync;
  fs.renameSync = (...args) => {
    if (failControlRename && String(args[1]).endsWith("/control.json")) {
      const err = new Error("simulated EIO");
      err.code = "EIO";
      throw err;
    }
    return origRename(...args);
  };
  syncBuiltinESMExports();
  onCleanup(t, () => {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  });

  await holdControlledJob(ctrlDir);
  failControlRename = true;
  await assert.rejects(() => resumeControlledJob(ctrlDir), expectCode("CANNOT_PAUSE"));

  // Now worker control detaches (onControl(null)) while disk is still failing
  ctrl.setControl("run", null);
  warnings.length = 0;
  let caught = null;
  try {
    await resumeControlledJob(ctrlDir);
  } catch (error) {
    caught = error;
  }
  assert.equal(caught?.code, "CANNOT_PAUSE");
  assert.match(caught?.message ?? "", /rollback failed/i);
  assert.ok(warnings.some((w) => /stale pausedAt/i.test(w)));
});

test("R3-01: jobs launch loop breaks on stoppedBy even when previous markJobRunning returned false", async (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  const outDir = join(root, "out");
  const ctrlDir = join(root, "ctrl");
  mkdirSync(work);
  const ac = new AbortController();
  let observedJ3Running = false;
  let releaseA;
  const aStarted = new Promise((resolve) => {
    releaseA = resolve;
  });
  let finishA;
  let finishB;

  const origRename = fs.renameSync;
  let j2HeldTriggeredAbort = false;
  fs.renameSync = (...args) => {
    const res = origRename(...args);
    const dest = String(args[1]);
    if (dest === join(ctrlDir, "control.json")) {
      const snap = JSON.parse(readFileSync(dest, "utf8"));
      const j2 = snap.jobs.find((j) => j.name === "j2");
      const j3 = snap.jobs.find((j) => j.name === "j3");
      if (j2?.state === "held" && !j2HeldTriggeredAbort) {
        j2HeldTriggeredAbort = true;
        ac.abort();
      }
      if (j3?.state === "running") {
        observedJ3Running = true;
      }
    }
    return res;
  };
  syncBuiltinESMExports();
  onCleanup(t, () => {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  });

  let holdPromises = null;
  const runPromise = runJobs(
    {
      jobs: [
        { name: "a", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
        { name: "b", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
        { name: "j2", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
        { name: "j3", command: [process.execPath, "-e", ""], cwd: work, timeoutSeconds: 0 },
      ],
    },
    {
      outDir,
      controlDir: ctrlDir,
      concurrency: 2,
      repeat: 1,
      signal: ac.signal,
      onResult: async (res) => {
        if (res.name === "b") {
          const holdA = holdControlledJob(ctrlDir, { job: "a" });
          const holdJ2 = holdControlledJob(ctrlDir, { job: "j2" });
          holdPromises = Promise.all([holdA, holdJ2]);
          await delay(50);
        }
      },
    },
    {
      runWorker: async (task, opts) => {
        if (!finishA) {
          opts.onControl?.({
            async pause() {
              await delay(180);
            },
            async resume() {},
            async stop() {},
          });
          releaseA();
          await new Promise((resolve) => {
            finishA = resolve;
          });
          return { ok: true, text: "a", reason: null, exitCode: 0, signal: null, stderr: "", durationMs: 5 };
        }
        if (!finishB) {
          await new Promise((resolve) => {
            finishB = resolve;
          });
          return { ok: true, text: "b", reason: null, exitCode: 0, signal: null, stderr: "", durationMs: 5 };
        }
        return { ok: true, text: "other", reason: null, exitCode: 0, signal: null, stderr: "", durationMs: 5 };
      },
    },
  );
  onCleanup(t, async () => {
    finishA?.();
    finishB?.();
    ac.abort();
    await runPromise.catch(() => {});
  });

  await aStarted;
  await waitUntil(() => typeof finishB === "function");
  finishB();
  await waitUntil(() => holdPromises !== null);
  await holdPromises;
  await resumeControlledJob(ctrlDir, { job: "a" });
  finishA();
  const outcome = await runPromise;
  assert.equal(outcome.summary.stoppedBy, "signal");
  assert.equal(observedJ3Running, false, "j3 was transiently marked running after !transitioned and stoppedBy !== null");
});
