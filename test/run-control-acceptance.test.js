process.env.PM_SKILL_USAGE_LOG = "0";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "running-task control relies on POSIX signals; not in the Windows core scope");
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  controlStatus,
  holdControlledJob,
  resumeControlledJob,
  runControlledWorker,
} from "../src/run-control.js";
import { runJobs } from "../src/headless-jobs.js";

const LINUX_ONLY_SKIP = process.platform === "linux" ? false : "needs Linux running-task freeze; non-Linux returns CANNOT_PAUSE by design (src/process-freeze.js)";
const LINUX_PROC_SKIP = process.platform === "linux" ? false : "needs Linux /proc process start time for PID-reuse detection";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI_PATH = join(REPO_ROOT, "src", "headless-cli.js");
const IS_LINUX = process.platform === "linux";

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RUN_ID_RE = /^[0-9a-f]{32}$/;

const SNAPSHOT_KEYS = [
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
];

const RESULT_KEYS = [
  "contract",
  "version",
  "action",
  "runId",
  "controlVersion",
  "job",
  "warnings",
];

const JOB_BASE_KEYS = [
  "name",
  "round",
  "state",
  "ok",
  "reason",
  "controlVersion",
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function readProcStat(pid) {
  if (!IS_LINUX || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = raw.lastIndexOf(")");
    if (closeIdx === -1) return null;
    const fields = raw.slice(closeIdx + 2).trim().split(/\s+/);
    return {
      pid,
      state: fields[0],
      ppid: Number(fields[1]),
      pgid: Number(fields[2]),
      sid: Number(fields[3]),
      startTime: fields[19],
    };
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (IS_LINUX) {
    const stat = readProcStat(pid);
    if (!stat) return false;
    return stat.state !== "Z" && stat.state !== "X" && stat.state !== "x";
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isPidStopped(pid) {
  const stat = readProcStat(pid);
  return stat !== null && (stat.state === "T" || stat.state === "t");
}

function forceKillPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGCONT");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

async function waitFor(fn, { timeoutMs = 10000, intervalMs = 40, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  const detail = lastError ? ` (last error: ${lastError.message})` : "";
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${detail}`);
}

function createHarness(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-rc-acc-"));
  const cwd = join(root, "work");
  const outBase = join(root, "out");
  const scripts = join(root, "scripts");
  const ctrlDir = join(root, "ctrl");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(outBase, { recursive: true });
  mkdirSync(scripts, { recursive: true });

  const trackedPids = new Set();
  const trackedChildren = new Set();

  function trackPid(pid) {
    if (Number.isInteger(pid) && pid > 0) trackedPids.add(pid);
  }

  function writeScript(name, code) {
    const file = join(scripts, name);
    writeFileSync(file, code, "utf8");
    return file;
  }

  function spawnCli(args, { env = process.env, cwd: spawnCwd = REPO_ROOT } = {}) {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: spawnCwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    trackedChildren.add(child);
    if (child.pid) trackPid(child.pid);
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
    const startedAt = Date.now();
    const exitPromise = new Promise((resolveExit, rejectExit) => {
      child.on("error", rejectExit);
      child.on("close", (code, signal) => {
        trackedChildren.delete(child);
        resolveExit({
          code,
          signal,
          stdout,
          stderr,
          durationMs: Date.now() - startedAt,
        });
      });
    });
    return {
      child,
      exitPromise,
      get stdout() {
        return stdout;
      },
      get stderr() {
        return stderr;
      },
    };
  }

  async function runCli(args, opts = {}) {
    const proc = spawnCli(args, opts);
    return proc.exitPromise;
  }

  t.after(async () => {
    for (const child of trackedChildren) {
      if (child.pid) forceKillPid(child.pid);
    }
    for (const pid of trackedPids) {
      forceKillPid(pid);
    }
    await sleep(60);
    rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    cwd,
    outBase,
    scripts,
    ctrlDir,
    trackPid,
    writeScript,
    spawnCli,
    runCli,
  };
}

function parseSingleLineJson(text, label = "JSON output") {
  const trimmed = text.trim();
  assert.ok(trimmed.length > 0, `${label} must not be empty`);
  const lines = trimmed.split(/\r?\n/);
  assert.equal(lines.length, 1, `${label} must be single-line JSON, got ${lines.length} lines: ${trimmed}`);
  return JSON.parse(trimmed);
}

function parseCliError(stderr, label = "CLI error") {
  const parsed = parseSingleLineJson(stderr, label);
  assert.equal(typeof parsed.error, "object", `${label} must contain error object: ${stderr}`);
  assert.notEqual(parsed.error, null);
  assert.equal(typeof parsed.error.code, "string", `${label} error.code must be string`);
  assert.equal(typeof parsed.error.message, "string", `${label} error.message must be string`);
  return parsed.error;
}

function parseJobsStdout(stdout, label = "jobs stdout") {
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  assert.ok(lines.length >= 1, `${label} must not be empty`);
  const last = JSON.parse(lines[lines.length - 1]);
  assert.equal(typeof last.summary, "object", `${label} last line must contain summary: ${lines[lines.length - 1]}`);
  const items = lines.slice(0, -1).map((line) => JSON.parse(line));
  return { items, summary: last.summary };
}

function assertClosedKeys(obj, expectedKeys, label) {
  assert.equal(typeof obj, "object", `${label} must be an object`);
  assert.notEqual(obj, null, `${label} must not be null`);
  assert.deepEqual(
    Object.keys(obj).sort(),
    [...expectedKeys].sort(),
    `${label} keys mismatch`,
  );
}

function assertIsoUtc(value, label) {
  assert.equal(typeof value, "string", `${label} must be string`);
  assert.match(value, ISO_UTC_RE, `${label} must be ISO UTC: ${value}`);
}

function assertJobShape(job, { expectPaused = null } = {}) {
  const hasPausedAt = Object.hasOwn(job, "pausedAt");
  const expectedKeys = hasPausedAt ? [...JOB_BASE_KEYS, "pausedAt"] : JOB_BASE_KEYS;
  assertClosedKeys(job, expectedKeys, `job(${job?.name})`);
  assert.equal(typeof job.name, "string");
  assert.ok(Number.isSafeInteger(job.round) && job.round >= 1);
  assert.ok(Number.isSafeInteger(job.controlVersion) && job.controlVersion >= 1);

  if (job.state !== "running") {
    assert.equal(hasPausedAt, false, `job(${job.name}) in state ${job.state} must omit pausedAt`);
  }
  if (expectPaused === true) {
    assert.equal(hasPausedAt, true, `job(${job.name}) must include pausedAt`);
    assertIsoUtc(job.pausedAt, `job(${job.name}).pausedAt`);
  } else if (expectPaused === false) {
    assert.equal(hasPausedAt, false, `job(${job.name}) must omit pausedAt`);
  } else if (hasPausedAt) {
    assertIsoUtc(job.pausedAt, `job(${job.name}).pausedAt`);
  }

  if (job.state === "waiting" || job.state === "held" || job.state === "running") {
    assert.equal(job.ok, null);
    assert.equal(job.reason, null);
  } else if (job.state === "done") {
    assert.equal(job.ok, true);
    assert.equal(job.reason, null);
  } else if (job.state === "failed") {
    assert.equal(job.ok, false);
    assert.equal(typeof job.reason, "string");
    assert.ok(job.reason.length > 0);
  } else if (job.state === "stopped") {
    assert.equal(job.ok, false);
    assert.equal(job.reason, "stopped");
  } else if (job.state === "interrupted") {
    assert.equal(job.ok, false);
    assert.equal(job.reason, "interrupted");
  } else {
    assert.fail(`Unexpected job state: ${job.state}`);
  }
}

function assertSnapshotShape(
  snap,
  { mode, state, linuxStartTime = IS_LINUX, expectPausedJobs = null } = {},
) {
  assertClosedKeys(snap, SNAPSHOT_KEYS, "pm.run-control");
  assert.equal(snap.contract, "pm.run-control");
  assert.equal(snap.version, 1);
  assert.match(snap.runId, RUN_ID_RE);
  assert.ok(Number.isSafeInteger(snap.controlVersion) && snap.controlVersion >= 1);
  if (mode) assert.equal(snap.mode, mode);
  if (state) assert.equal(snap.state, state);

  assertClosedKeys(snap.runner, ["pid", "startTime"], "runner");
  assert.ok(Number.isSafeInteger(snap.runner.pid) && snap.runner.pid > 0);
  if (linuxStartTime) {
    assert.equal(typeof snap.runner.startTime, "string");
    assert.match(snap.runner.startTime, /^\d+$/);
  } else {
    assert.equal(snap.runner.startTime, null);
  }

  assertIsoUtc(snap.startedAt, "startedAt");
  assertIsoUtc(snap.updatedAt, "updatedAt");
  if (snap.state === "finished") {
    assertIsoUtc(snap.finishedAt, "finishedAt");
  } else {
    assert.equal(snap.finishedAt, null);
  }
  assert.ok(Number.isSafeInteger(snap.round) && snap.round >= 1);
  if (snap.mode === "run") {
    assert.equal(snap.round, 1);
  }
  assert.ok(Array.isArray(snap.warnings));
  for (const w of snap.warnings) {
    assert.equal(typeof w, "string");
  }
  assert.ok(Array.isArray(snap.jobs) && snap.jobs.length >= 1);
  for (const job of snap.jobs) {
    const expectPaused =
      expectPausedJobs === null ? null : expectPausedJobs.has(job.name);
    assertJobShape(job, { expectPaused });
  }
}

function assertActionResultShape(res, { action, expectPaused = null } = {}) {
  assertClosedKeys(res, RESULT_KEYS, "pm.run-control-result");
  assert.equal(res.contract, "pm.run-control-result");
  assert.equal(res.version, 1);
  if (action) assert.equal(res.action, action);
  assert.match(res.runId, RUN_ID_RE);
  assert.ok(Number.isSafeInteger(res.controlVersion) && res.controlVersion >= 1);
  assert.ok(Array.isArray(res.warnings));
  for (const w of res.warnings) {
    assert.equal(typeof w, "string");
  }
  assertJobShape(res.job, { expectPaused });
}

function readPidFile(file) {
  if (!existsSync(file)) return null;
  const n = Number(readFileSync(file, "utf8").trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

function readTickCount(file) {
  if (!existsSync(file)) return 0;
  const content = readFileSync(file, "utf8").trim();
  if (!content) return 0;
  return content.split("\n").length;
}

function createTickWorkerScript(h, name = "tick-worker.mjs") {
  return h.writeScript(
    name,
    `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const [pidFile, tickFile, releaseFile, label = "ok"] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid), "utf8");
let i = 0;
const timer = setInterval(() => {
  i += 1;
  appendFileSync(tickFile, i + "\\n", "utf8");
  if (releaseFile && existsSync(releaseFile)) {
    clearInterval(timer);
    process.stdout.write(label + "\\n");
    process.exit(0);
  }
}, 25);
`,
  );
}

async function waitForStatus(h, ctrlDir, predicate, opts = {}) {
  return waitFor(
    async () => {
      const r = await h.runCli(["control", "status", "--dir", ctrlDir], {
        env: opts.env || process.env,
      });
      if (r.code !== 0) return false;
      const snap = parseSingleLineJson(r.stdout, "control status");
      return predicate(snap) ? snap : false;
    },
    opts,
  );
}

// ============================================================================
// Group 1: run 生命周期
// ============================================================================

test("Group 1.1: run --control-dir hold/resume, closed JSON contracts, duplicate & post-finish INVALID_STATE", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pidFile = join(h.root, "worker.pid");
  const tickFile = join(h.root, "worker.ticks");
  const releaseFile = join(h.root, "release");
  const outFile = join(h.outBase, "run.txt");

  const proc = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outFile,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pidFile,
    tickFile,
    releaseFile,
    "hello-run",
  ]);

  const workerPid = await waitFor(() => readPidFile(pidFile), { label: "worker pid" });
  h.trackPid(workerPid);

  const runningSnap = await waitForStatus(
    h,
    h.ctrlDir,
    (s) => s.state === "running" && s.jobs[0]?.state === "running",
    { label: "run running status" },
  );
  assertSnapshotShape(runningSnap, {
    mode: "run",
    state: "running",
    expectPausedJobs: new Set(),
  });
  assert.equal(runningSnap.jobs.length, 1);
  assert.equal(runningSnap.jobs[0].name, "run");

  // Verify controlDir permissions (0o700) and control.json permissions (0o600)
  assert.equal(lstatSync(h.ctrlDir).mode & 0o777, 0o700, "controlDir must have mode 0o700");
  assert.equal(
    lstatSync(join(h.ctrlDir, "control.json")).mode & 0o777,
    0o600,
    "control.json must have mode 0o600",
  );

  // Hold (omitting --job, equivalent to "run")
  const holdRes = await h.runCli(["control", "hold", "--dir", h.ctrlDir]);
  assert.equal(holdRes.code, 0, `hold failed: ${holdRes.stderr}`);
  const holdJson = parseSingleLineJson(holdRes.stdout, "control hold");
  assertActionResultShape(holdJson, { action: "hold", expectPaused: true });
  assert.equal(holdJson.runId, runningSnap.runId);
  assert.ok(holdJson.controlVersion > runningSnap.controlVersion);
  assert.equal(holdJson.job.name, "run");
  assert.equal(holdJson.job.controlVersion, holdJson.controlVersion);

  // Snapshot matches hold result job
  const pausedSnap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "paused status",
  );
  assertSnapshotShape(pausedSnap, {
    mode: "run",
    state: "running",
    expectPausedJobs: new Set(["run"]),
  });
  assert.deepEqual(pausedSnap.jobs[0], holdJson.job);

  // Worker is genuinely frozen in T state and stops ticking
  assert.equal(isPidStopped(workerPid), true, "worker should be in T state");
  const ticksAtPause = readTickCount(tickFile);
  await sleep(180);
  assert.equal(readTickCount(tickFile), ticksAtPause, "worker must not tick while paused");

  // Duplicate hold -> INVALID_STATE
  const dupHold = await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "run"]);
  assert.equal(dupHold.code, 1);
  assert.equal(parseCliError(dupHold.stderr, "dup hold").code, "INVALID_STATE");

  // Resume (omitting --job)
  const resumeRes = await h.runCli(["control", "resume", "--dir", h.ctrlDir]);
  assert.equal(resumeRes.code, 0, `resume failed: ${resumeRes.stderr}`);
  const resumeJson = parseSingleLineJson(resumeRes.stdout, "control resume");
  assertActionResultShape(resumeJson, { action: "resume", expectPaused: false });
  assert.equal(resumeJson.runId, runningSnap.runId);
  assert.ok(resumeJson.controlVersion > holdJson.controlVersion);

  // Worker resumes ticking
  await waitFor(() => readTickCount(tickFile) > ticksAtPause + 1, {
    label: "worker ticking after resume",
  });

  // Duplicate resume while running -> INVALID_STATE
  const dupResume = await h.runCli(["control", "resume", "--dir", h.ctrlDir]);
  assert.equal(dupResume.code, 1);
  assert.equal(parseCliError(dupResume.stderr, "dup resume").code, "INVALID_STATE");

  // Allow completion
  writeFileSync(releaseFile, "go", "utf8");
  const exit = await proc.exitPromise;
  assert.equal(exit.code, 0, `run failed: ${exit.stderr}`);
  assert.equal(readFileSync(outFile, "utf8").trim(), "hello-run");
  const runOut = parseSingleLineJson(exit.stdout, "run stdout");
  assert.equal(runOut.ok, true);

  // Post-finish status & INVALID_STATE on hold/resume
  const doneSnap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "done status",
  );
  assertSnapshotShape(doneSnap, {
    mode: "run",
    state: "finished",
    expectPausedJobs: new Set(),
  });
  assert.equal(doneSnap.jobs[0].state, "done");
  assert.equal(doneSnap.jobs[0].ok, true);
  assert.equal(doneSnap.jobs[0].reason, null);
  assert.ok(doneSnap.controlVersion > resumeJson.controlVersion);

  const postHold = await h.runCli(["control", "hold", "--dir", h.ctrlDir]);
  assert.equal(postHold.code, 1);
  assert.equal(parseCliError(postHold.stderr, "post hold").code, "INVALID_STATE");

  const postResume = await h.runCli(["control", "resume", "--dir", h.ctrlDir]);
  assert.equal(postResume.code, 1);
  assert.equal(parseCliError(postResume.stderr, "post resume").code, "INVALID_STATE");
});

test("Group 1.2: pause excludes timeoutSeconds (durationMs tracks total), timeout after resume kills reparented same-session descendant", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const mainPidFile = join(h.root, "main.pid");
  const grandPidFile = join(h.root, "grand.pid");
  const outFile = join(h.outBase, "timeout.txt");

  const grandScript = h.writeScript(
    "grand.mjs",
    `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], String(process.pid), "utf8");
setInterval(() => {}, 1000);
`,
  );
  const middleScript = h.writeScript(
    "middle.mjs",
    `import { spawn } from "node:child_process";
const child = spawn(process.execPath, [process.argv[2], process.argv[3]], {
  stdio: "ignore",
});
child.unref();
process.exit(0);
`,
  );
  const mainScript = h.writeScript(
    "main.mjs",
    `import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], String(process.pid), "utf8");
spawnSync(process.execPath, [process.argv[3], process.argv[4], process.argv[5]]);
setInterval(() => {}, 1000);
`,
  );

  const proc = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outFile,
    "--timeout",
    "2",
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    mainScript,
    mainPidFile,
    middleScript,
    grandScript,
    grandPidFile,
  ]);

  const mainPid = await waitFor(() => readPidFile(mainPidFile), { label: "main pid" });
  const grandPid = await waitFor(() => readPidFile(grandPidFile), { label: "grand pid" });
  h.trackPid(mainPid);
  h.trackPid(grandPid);

  // Wait for middle process to exit so grandchild is reparented, same session
  await waitFor(() => {
    const ms = readProcStat(mainPid);
    const gs = readProcStat(grandPid);
    return ms && gs && gs.sid === ms.sid && gs.ppid !== mainPid;
  }, { label: "reparented same-session grandchild" });

  // Hold immediately
  const holdRes = await h.runCli(["control", "hold", "--dir", h.ctrlDir]);
  assert.equal(holdRes.code, 0, holdRes.stderr);

  // Sleep longer than timeoutSeconds (2s) while paused
  await sleep(2500);
  const midSnap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "status during long pause",
  );
  assert.equal(midSnap.state, "running", "must not time out while paused");
  assert.equal(midSnap.jobs[0].state, "running");
  assert.ok(midSnap.jobs[0].pausedAt, "must still be paused");

  // Resume and let remaining timeout fire
  const resumeRes = await h.runCli(["control", "resume", "--dir", h.ctrlDir]);
  assert.equal(resumeRes.code, 0, resumeRes.stderr);

  const exit = await proc.exitPromise;
  assert.equal(exit.code, 2);
  const runResult = parseSingleLineJson(exit.stdout, "timeout result");
  assert.equal(runResult.ok, false);
  assert.equal(runResult.reason, "timeout");
  assert.ok(
    runResult.durationMs >= 2400,
    `durationMs should include pause duration, got ${runResult.durationMs}`,
  );

  // Both main and reparented same-session grandchild must be terminated
  await waitFor(() => !isPidAlive(mainPid) && !isPidAlive(grandPid), {
    timeoutMs: 4000,
    label: "main and reparented grandchild dead after timeout",
  });

  const endSnap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "status after timeout",
  );
  assertSnapshotShape(endSnap, {
    mode: "run",
    state: "finished",
    expectPausedJobs: new Set(),
  });
  assert.equal(endSnap.jobs[0].state, "failed");
  assert.equal(endSnap.jobs[0].ok, false);
  assert.equal(endSnap.jobs[0].reason, "timeout");
});

test("Group 1.3a: run 1st SIGINT with paused task warns once, keeps paused, resume completes with exit 0", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pidFile = join(h.root, "w.pid");
  const tickFile = join(h.root, "w.ticks");
  const releaseFile = join(h.root, "release");
  const outFile = join(h.outBase, "sigint-resume.txt");

  const proc = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outFile,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pidFile,
    tickFile,
    releaseFile,
    "completed-after-sigint",
  ]);

  const workerPid = await waitFor(() => readPidFile(pidFile), { label: "worker pid" });
  h.trackPid(workerPid);

  assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir])).code, 0);

  // 1st SIGINT
  proc.child.kill("SIGINT");
  await waitFor(() => proc.stderr.includes("run") && proc.stderr.length > 0, {
    label: "1st SIGINT pause warning on stderr",
  });
  await sleep(250);
  assert.equal(isPidAlive(proc.child.pid), true, "runner must remain alive after 1st SIGINT");
  assert.equal(isPidStopped(workerPid), true, "worker must remain paused after 1st SIGINT");

  const warnText = proc.stderr;
  // Resume and let worker finish cleanly
  writeFileSync(releaseFile, "go", "utf8");
  const resumeRes = await h.runCli(["control", "resume", "--dir", h.ctrlDir]);
  assert.equal(resumeRes.code, 0, resumeRes.stderr);

  const exit = await proc.exitPromise;
  assert.equal(exit.code, 0, `expected exit 0 after resume, got ${exit.code}: ${exit.stderr}`);
  assert.equal(readFileSync(outFile, "utf8").trim(), "completed-after-sigint");
  assert.equal(parseSingleLineJson(exit.stdout, "run stdout").ok, true);
  // Warning was emitted once
  assert.equal(
    exit.stderr.split("\n").filter((l) => l.includes("resume")).length,
    1,
    `expected pause warning once, stderr: ${warnText}`,
  );
});

test("Group 1.3b: run 1st SIGTERM without paused task aborts immediately with exit 2", async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pidFile = join(h.root, "w.pid");
  const tickFile = join(h.root, "w.ticks");
  const outFile = join(h.outBase, "sigterm-unpaused.txt");

  const proc = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outFile,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pidFile,
    tickFile,
  ]);

  const workerPid = await waitFor(() => readPidFile(pidFile), { label: "worker pid" });
  h.trackPid(workerPid);

  proc.child.kill("SIGTERM");
  const exit = await proc.exitPromise;
  assert.equal(exit.code, 2);
  await waitFor(() => !isPidAlive(workerPid), { label: "worker dead on 1st SIGTERM" });

  const snap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "status after 1st SIGTERM",
  );
  assertSnapshotShape(snap, { mode: "run", state: "finished", expectPausedJobs: new Set() });
  assert.equal(snap.jobs[0].state, "stopped");
  assert.equal(snap.jobs[0].ok, false);
  assert.equal(snap.jobs[0].reason, "stopped");
});

test("Group 1.3c: run 2nd SIGINT resumes and kills paused task + same-session descendant, records stopped, exits 2", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const mainPidFile = join(h.root, "main.pid");
  const grandPidFile = join(h.root, "grand.pid");
  const outFile = join(h.outBase, "double-sigint.txt");

  const grandScript = h.writeScript(
    "grand.mjs",
    `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], String(process.pid), "utf8");
setInterval(() => {}, 1000);
`,
  );
  const middleScript = h.writeScript(
    "middle.mjs",
    `import { spawn } from "node:child_process";
const c = spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: "ignore" });
c.unref();
process.exit(0);
`,
  );
  const mainScript = h.writeScript(
    "main.mjs",
    `import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], String(process.pid), "utf8");
spawnSync(process.execPath, [process.argv[3], process.argv[4], process.argv[5]]);
setInterval(() => {}, 1000);
`,
  );

  const proc = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outFile,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    mainScript,
    mainPidFile,
    middleScript,
    grandScript,
    grandPidFile,
  ]);

  const mainPid = await waitFor(() => readPidFile(mainPidFile), { label: "main pid" });
  const grandPid = await waitFor(() => readPidFile(grandPidFile), { label: "grand pid" });
  h.trackPid(mainPid);
  h.trackPid(grandPid);

  await waitFor(() => {
    const ms = readProcStat(mainPid);
    const gs = readProcStat(grandPid);
    return ms && gs && gs.sid === ms.sid && gs.ppid !== mainPid;
  }, { label: "reparented grandchild" });

  assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir])).code, 0);

  // 1st SIGINT -> warning only
  proc.child.kill("SIGINT");
  await waitFor(() => proc.stderr.length > 0, { label: "1st SIGINT warning" });
  assert.equal(isPidStopped(mainPid), true);

  // 2nd SIGINT -> resume & kill all
  proc.child.kill("SIGINT");
  const exit = await proc.exitPromise;
  assert.equal(exit.code, 2);

  await waitFor(() => !isPidAlive(mainPid) && !isPidAlive(grandPid), {
    timeoutMs: 5000,
    label: "paused tree killed on 2nd SIGINT",
  });
  assert.equal(isPidStopped(mainPid), false);
  assert.equal(isPidStopped(grandPid), false);

  const snap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "status after 2nd SIGINT",
  );
  assertSnapshotShape(snap, { mode: "run", state: "finished", expectPausedJobs: new Set() });
  assert.equal(snap.jobs[0].state, "stopped");
  assert.equal(snap.jobs[0].ok, false);
  assert.equal(snap.jobs[0].reason, "stopped");
});

test("Group 1.4a: runner SIGKILL while paused auto-SIGCONTs worker (does not kill), control status reports interrupted read-only", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const pidFile = join(h.root, "w.pid");
  const tickFile = join(h.root, "w.ticks");
  const doneFile = join(h.root, "w.done");
  const outFile = join(h.outBase, "sigkill-paused.txt");

  const workerScript = h.writeScript(
    "self-finish.mjs",
    `import { appendFileSync, writeFileSync } from "node:fs";
const [pidFile, tickFile, doneFile] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid), "utf8");
let count = 0;
const timer = setInterval(() => {
  count += 1;
  appendFileSync(tickFile, count + "\\n", "utf8");
  if (count >= 15) {
    clearInterval(timer);
    writeFileSync(doneFile, "natural-exit", "utf8");
    process.exit(0);
  }
}, 40);
`,
  );

  const proc = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outFile,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pidFile,
    tickFile,
    doneFile,
  ]);

  const workerPid = await waitFor(() => readPidFile(pidFile), { label: "worker pid" });
  h.trackPid(workerPid);

  assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir])).code, 0);
  assert.equal(isPidStopped(workerPid), true);

  // SIGKILL the runner
  proc.child.kill("SIGKILL");
  await proc.exitPromise;

  // Detached IPC host must SIGCONT worker so it finishes naturally (not killed, not left in T state)
  await waitFor(() => existsSync(doneFile), {
    timeoutMs: 6000,
    label: "worker resumes and finishes naturally after runner SIGKILL",
  });
  assert.equal(isPidStopped(workerPid), false);

  // control status must be strictly read-only and report interrupted
  const controlJsonPath = join(h.ctrlDir, "control.json");
  const diskBefore = readFileSync(controlJsonPath, "utf8");
  const statusRes = await h.runCli(["control", "status", "--dir", h.ctrlDir]);
  assert.equal(statusRes.code, 0, statusRes.stderr);
  const diskAfter = readFileSync(controlJsonPath, "utf8");
  assert.equal(diskAfter, diskBefore, "control status must not modify control.json on disk");
  assert.equal(JSON.parse(diskBefore).state, "running", "disk snapshot should still hold running");

  const snap = parseSingleLineJson(statusRes.stdout, "interrupted status");
  assertSnapshotShape(snap, {
    mode: "run",
    state: "interrupted",
    expectPausedJobs: new Set(),
  });
  assert.equal(snap.jobs[0].state, "interrupted");
  assert.equal(snap.jobs[0].ok, false);
  assert.equal(snap.jobs[0].reason, "interrupted");
  assert.equal(Object.hasOwn(snap.jobs[0], "pausedAt"), false);

  // hold/resume after SIGKILL -> INVALID_STATE
  const hRes = await h.runCli(["control", "hold", "--dir", h.ctrlDir]);
  assert.equal(hRes.code, 1);
  assert.equal(parseCliError(hRes.stderr, "hold after kill").code, "INVALID_STATE");
});

test("Group 1.4b: runner SIGKILL during freeze-in-progress window leaves no T-state process and client exits promptly", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const pidFile = join(h.root, "w.pid");
  const helperPidFile = join(h.root, "helper.pid");
  const interfereFlag = join(h.root, "interfere.flag");
  const doneFile = join(h.root, "w.done");
  const outFile = join(h.outBase, "sigkill-midfreeze.txt");

  writeFileSync(interfereFlag, "1", "utf8");

  // Detached-session helper that immediately wakes target with SIGCONT whenever stopped,
  // keeping freezeProcessTree busy inside its 3s verification loop.
  const helperScript = h.writeScript(
    "interfere-helper.mjs",
    `import { existsSync, writeFileSync } from "node:fs";
const [targetPidStr, flagFile, myPidFile] = process.argv.slice(2);
const targetPid = Number(targetPidStr);
writeFileSync(myPidFile, String(process.pid), "utf8");
function pump() {
  if (!existsSync(flagFile)) process.exit(0);
  try { process.kill(targetPid, "SIGCONT"); } catch {}
  setImmediate(pump);
}
pump();
`,
  );

  const launcherScript = h.writeScript(
    "launch-helper.mjs",
    `import { spawn } from "node:child_process";
const c = spawn(process.execPath, process.argv.slice(2), {
  detached: true,
  stdio: "ignore",
});
c.unref();
process.exit(0);
`,
  );

  const workerScript = h.writeScript(
    "worker-midfreeze.mjs",
    `import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const [pidFile, launcher, helper, flagFile, helperPidFile, doneFile] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid), "utf8");
spawnSync(process.execPath, [launcher, helper, String(process.pid), flagFile, helperPidFile]);
let ticks = 0;
const timer = setInterval(() => {
  if (!existsSync(flagFile)) {
    ticks += 1;
    if (ticks >= 5) {
      clearInterval(timer);
      writeFileSync(doneFile, "finished-ok", "utf8");
      process.exit(0);
    }
  }
}, 40);
`,
  );

  const proc = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outFile,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pidFile,
    launcherScript,
    helperScript,
    interfereFlag,
    helperPidFile,
    doneFile,
  ]);

  const workerPid = await waitFor(() => readPidFile(pidFile), { label: "worker pid" });
  const helperPid = await waitFor(() => readPidFile(helperPidFile), { label: "helper pid" });
  h.trackPid(workerPid);
  h.trackPid(helperPid);

  // Start control hold (enters freezeProcessTree loop because helper keeps sending SIGCONT)
  const holdStart = Date.now();
  const holdPromise = h.runCli(["control", "hold", "--dir", h.ctrlDir]);
  await sleep(300);

  // SIGKILL runner while freezeProcessTree is actively in progress!
  proc.child.kill("SIGKILL");
  await proc.exitPromise;

  // Stop helper immediately so any lingering SIGSTOP would leave worker frozen if not recovered
  rmSync(interfereFlag, { force: true });

  // Hold client should detect dead runner promptly (far shorter than 10s timeout)
  const holdRes = await holdPromise;
  const holdElapsed = Date.now() - holdStart;
  assert.equal(holdRes.code, 1);
  assert.equal(parseCliError(holdRes.stderr, "hold midfreeze error").code, "INVALID_STATE");
  assert.ok(holdElapsed < 6000, `hold client should fail promptly on runner death, took ${holdElapsed}ms`);

  // Worker must recover from any SIGSTOP and finish naturally (never left in T state)
  await waitFor(() => existsSync(doneFile), {
    timeoutMs: 6000,
    label: "worker finishes naturally after mid-freeze runner SIGKILL",
  });
  assert.equal(isPidStopped(workerPid), false);
});

test("Group 1.5: worker exiting/dying while paused removes pausedAt and records terminal state", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pidFile = join(h.root, "w.pid");
  const tickFile = join(h.root, "w.ticks");
  const outFile = join(h.outBase, "vanish.txt");

  const proc = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outFile,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pidFile,
    tickFile,
  ]);

  const workerPid = await waitFor(() => readPidFile(pidFile), { label: "worker pid" });
  h.trackPid(workerPid);

  assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir])).code, 0);
  assert.equal(isPidStopped(workerPid), true);

  // Kill the worker directly while paused
  process.kill(workerPid, "SIGKILL");

  const exit = await proc.exitPromise;
  assert.equal(exit.code, 2);

  const snap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "status after paused worker vanished",
  );
  assertSnapshotShape(snap, { mode: "run", state: "finished", expectPausedJobs: new Set() });
  assert.equal(snap.jobs[0].state, "failed");
  assert.equal(snap.jobs[0].ok, false);
  assert.equal(Object.hasOwn(snap.jobs[0], "pausedAt"), false);
});

// ============================================================================
// Group 2: 暂停范围与并发隔离
// ============================================================================

test("Group 2.1: freezes new-pgid descendant & reparented same-session child, does NOT freeze detached-session daemon", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const mainPidFile = join(h.root, "main.pid");
  const pgidPidFile = join(h.root, "pgid.pid");
  const reparentPidFile = join(h.root, "reparent.pid");
  const daemonPidFile = join(h.root, "daemon.pid");

  const mainTicks = join(h.root, "main.ticks");
  const pgidTicks = join(h.root, "pgid.ticks");
  const reparentTicks = join(h.root, "reparent.ticks");
  const daemonTicks = join(h.root, "daemon.ticks");
  const releaseFile = join(h.root, "release");
  const outFile = join(h.outBase, "scope.txt");

  const ticker = h.writeScript(
    "ticker.mjs",
    `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const [pidFile, tickFile, stopFile] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid), "utf8");
let n = 0;
const t = setInterval(() => {
  n += 1;
  appendFileSync(tickFile, n + "\\n", "utf8");
  if (stopFile && existsSync(stopFile)) {
    clearInterval(t);
    process.exit(0);
  }
}, 25);
`,
  );

  const reparentMiddle = h.writeScript(
    "reparent-middle.mjs",
    `import { spawn } from "node:child_process";
const c = spawn(process.execPath, process.argv.slice(2), { stdio: "ignore" });
c.unref();
process.exit(0);
`,
  );

  const daemonMiddle = h.writeScript(
    "daemon-middle.mjs",
    `import { spawn } from "node:child_process";
const c = spawn(process.execPath, process.argv.slice(2), { detached: true, stdio: "ignore" });
c.unref();
process.exit(0);
`,
  );

  const mainScript = h.writeScript(
    "scope-main.mjs",
    `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
const [
  mainPidFile, mainTicks,
  pgidPidFile, pgidTicks,
  reparentPidFile, reparentTicks,
  daemonPidFile, daemonTicks,
  ticker, reparentMiddle, daemonMiddle, releaseFile
] = process.argv.slice(2);

writeFileSync(mainPidFile, String(process.pid), "utf8");

// 1. Separate process group (pgid != parent pgid) in SAME session via bash set -m
const pgidShell = spawn(
  "bash",
  ["-c", 'set -m; "$1" "$2" "$3" "$4" "$5" & wait', "bash", process.execPath, ticker, pgidPidFile, pgidTicks, releaseFile],
  { stdio: "ignore" },
);
const pgidClosed = new Promise((r) => pgidShell.on("close", r));

// 2. Reparented child in SAME session
spawnSync(process.execPath, [reparentMiddle, ticker, reparentPidFile, reparentTicks, releaseFile]);

// 3. Detached-session daemon (different sid AND not descendant)
spawnSync(process.execPath, [daemonMiddle, ticker, daemonPidFile, daemonTicks, releaseFile]);

let n = 0;
const timer = setInterval(() => {
  n += 1;
  appendFileSync(mainTicks, n + "\\n", "utf8");
  if (existsSync(releaseFile)) {
    clearInterval(timer);
    pgidClosed.then(() => process.exit(0));
  }
}, 25);
`,
  );

  const proc = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outFile,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    mainScript,
    mainPidFile,
    mainTicks,
    pgidPidFile,
    pgidTicks,
    reparentPidFile,
    reparentTicks,
    daemonPidFile,
    daemonTicks,
    ticker,
    reparentMiddle,
    daemonMiddle,
    releaseFile,
  ]);

  const mainPid = await waitFor(() => readPidFile(mainPidFile), { label: "main pid" });
  const pgidPid = await waitFor(() => readPidFile(pgidPidFile), { label: "pgid child pid" });
  const reparentPid = await waitFor(() => readPidFile(reparentPidFile), { label: "reparented pid" });
  const daemonPid = await waitFor(() => readPidFile(daemonPidFile), { label: "daemon pid" });
  h.trackPid(mainPid);
  h.trackPid(pgidPid);
  h.trackPid(reparentPid);
  h.trackPid(daemonPid);

  // Verify process topology before freezing
  await waitFor(() => {
    const ms = readProcStat(mainPid);
    const ps = readProcStat(pgidPid);
    const rs = readProcStat(reparentPid);
    const ds = readProcStat(daemonPid);
    return (
      ms &&
      ps &&
      rs &&
      ds &&
      ps.pgid !== ms.pgid &&
      ps.sid === ms.sid &&
      rs.ppid !== mainPid &&
      rs.sid === ms.sid &&
      ds.sid !== ms.sid
    );
  }, { label: "pgid/reparented/daemon process topology" });

  // Hold
  const holdRes = await h.runCli(["control", "hold", "--dir", h.ctrlDir]);
  assert.equal(holdRes.code, 0, holdRes.stderr);

  assert.equal(isPidStopped(mainPid), true, "main worker must be frozen");
  assert.equal(isPidStopped(pgidPid), true, "independent pgid descendant must be frozen");
  assert.equal(isPidStopped(reparentPid), true, "reparented same-session child must be frozen");
  assert.equal(isPidStopped(daemonPid), false, "detached-session daemon must NOT be frozen");

  const snapMain = readTickCount(mainTicks);
  const snapPgid = readTickCount(pgidTicks);
  const snapReparent = readTickCount(reparentTicks);
  const snapDaemon = readTickCount(daemonTicks);

  await sleep(250);

  assert.equal(readTickCount(mainTicks), snapMain, "main must stay frozen");
  assert.equal(readTickCount(pgidTicks), snapPgid, "pgid child must stay frozen");
  assert.equal(readTickCount(reparentTicks), snapReparent, "reparented child must stay frozen");
  assert.ok(
    readTickCount(daemonTicks) > snapDaemon + 2,
    "detached-session daemon must keep running during hold",
  );

  // Resume
  const resumeRes = await h.runCli(["control", "resume", "--dir", h.ctrlDir]);
  assert.equal(resumeRes.code, 0, resumeRes.stderr);

  await waitFor(
    () =>
      readTickCount(mainTicks) > snapMain + 1 &&
      readTickCount(pgidTicks) > snapPgid + 1 &&
      readTickCount(reparentTicks) > snapReparent + 1,
    { label: "all frozen processes resume ticking" },
  );

  writeFileSync(releaseFile, "done", "utf8");
  const exit = await proc.exitPromise;
  assert.equal(exit.code, 0, exit.stderr);
});

test("Group 2.2: jobs pausing one task does not stall sibling concurrent task", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pidA = join(h.root, "a.pid");
  const ticksA = join(h.root, "a.ticks");
  const relA = join(h.root, "a.rel");
  const pidB = join(h.root, "b.pid");
  const ticksB = join(h.root, "b.ticks");
  const relB = join(h.root, "b.rel");
  const jobsFile = join(h.root, "jobs.json");
  const jobsOutDir = join(h.root, "jobs-out");

  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        { name: "job-a", cwd: h.cwd, command: [process.execPath, workerScript, pidA, ticksA, relA, "A"] },
        { name: "job-b", cwd: h.cwd, command: [process.execPath, workerScript, pidB, ticksB, relB, "B"] },
      ],
    }),
  );

  const proc = h.spawnCli([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    jobsOutDir,
    "--concurrency",
    "2",
    "--control-dir",
    h.ctrlDir,
  ]);

  const aPid = await waitFor(() => readPidFile(pidA), { label: "job-a pid" });
  const bPid = await waitFor(() => readPidFile(pidB), { label: "job-b pid" });
  h.trackPid(aPid);
  h.trackPid(bPid);

  // Hold job-a only
  const holdA = await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "job-a"]);
  assert.equal(holdA.code, 0, holdA.stderr);
  assert.equal(isPidStopped(aPid), true);
  assert.equal(isPidStopped(bPid), false);

  // Release job-b and verify it completes while job-a stays paused
  writeFileSync(relB, "go", "utf8");
  const midSnap = await waitForStatus(
    h,
    h.ctrlDir,
    (s) => {
      const ja = s.jobs.find((j) => j.name === "job-a");
      const jb = s.jobs.find((j) => j.name === "job-b");
      return ja?.state === "running" && Boolean(ja.pausedAt) && jb?.state === "done";
    },
    { label: "job-b done while job-a remains paused" },
  );
  assertSnapshotShape(midSnap, {
    mode: "jobs",
    state: "running",
    expectPausedJobs: new Set(["job-a"]),
  });

  // Resume and finish job-a
  writeFileSync(relA, "go", "utf8");
  const resA = await h.runCli(["control", "resume", "--dir", h.ctrlDir, "--job", "job-a"]);
  assert.equal(resA.code, 0, resA.stderr);

  const exit = await proc.exitPromise;
  assert.equal(exit.code, 0, exit.stderr);
});

test("Group 2.3: 3-second freeze verification failure rolls back, reports CANNOT_PAUSE, and task keeps running", async (t) => {
  const h = createHarness(t);
  const pidFile = join(h.root, "w.pid");
  const tickFile = join(h.root, "w.ticks");
  const helperPidFile = join(h.root, "helper.pid");
  const flagFile = join(h.root, "antifreeze.flag");
  const releaseFile = join(h.root, "release");
  const outFile = join(h.outBase, "freeze-fail.txt");

  writeFileSync(flagFile, "1", "utf8");

  const helperScript = h.writeScript(
    "anti-freeze.mjs",
    `import { existsSync, writeFileSync } from "node:fs";
const [targetPidStr, flagFile, myPidFile] = process.argv.slice(2);
const targetPid = Number(targetPidStr);
writeFileSync(myPidFile, String(process.pid), "utf8");
function pump() {
  if (!existsSync(flagFile)) process.exit(0);
  try { process.kill(targetPid, "SIGCONT"); } catch {}
  setImmediate(pump);
}
pump();
`,
  );

  const launcherScript = h.writeScript(
    "launch-antifreeze.mjs",
    `import { spawn } from "node:child_process";
const c = spawn(process.execPath, process.argv.slice(2), { detached: true, stdio: "ignore" });
c.unref();
process.exit(0);
`,
  );

  const workerScript = h.writeScript(
    "unfreezable-worker.mjs",
    `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const [pidFile, tickFile, launcher, helper, flagFile, helperPidFile, releaseFile] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid), "utf8");
spawnSync(process.execPath, [launcher, helper, String(process.pid), flagFile, helperPidFile]);
let n = 0;
const timer = setInterval(() => {
  n += 1;
  appendFileSync(tickFile, n + "\\n", "utf8");
  if (existsSync(releaseFile)) {
    clearInterval(timer);
    process.stdout.write("still-alive\\n");
    process.exit(0);
  }
}, 25);
`,
  );

  const proc = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outFile,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pidFile,
    tickFile,
    launcherScript,
    helperScript,
    flagFile,
    helperPidFile,
    releaseFile,
  ]);

  const workerPid = await waitFor(() => readPidFile(pidFile), { label: "worker pid" });
  const helperPid = await waitFor(() => readPidFile(helperPidFile), { label: "helper pid" });
  h.trackPid(workerPid);
  h.trackPid(helperPid);

  const holdRes = await h.runCli(["control", "hold", "--dir", h.ctrlDir]);
  assert.equal(holdRes.code, 1);
  const err = parseCliError(holdRes.stderr, "freeze fail error");
  assert.equal(err.code, "CANNOT_PAUSE");

  // Stop helper; verify worker is NOT left stopped and keeps ticking
  rmSync(flagFile, { force: true });
  await sleep(100);
  assert.equal(isPidStopped(workerPid), false, "worker must be rolled back to running");

  const snap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "status after freeze rollback",
  );
  assertSnapshotShape(snap, { mode: "run", state: "running", expectPausedJobs: new Set() });
  assert.equal(snap.jobs[0].state, "running");
  assert.equal(Object.hasOwn(snap.jobs[0], "pausedAt"), false);

  const ticksAfter = readTickCount(tickFile);
  await waitFor(() => readTickCount(tickFile) > ticksAfter + 2, {
    label: "worker continues ticking after freeze failure rollback",
  });

  writeFileSync(releaseFile, "go", "utf8");
  const exit = await proc.exitPromise;
  assert.equal(exit.code, 0, exit.stderr);
  assert.equal(readFileSync(outFile, "utf8").trim(), "still-alive");
});

// ============================================================================
// Group 3: jobs 生命周期
// ============================================================================

test("Group 3.1a: unstarted waiting <-> held does not consume concurrency slot or block sibling waiting jobs", async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pid1 = join(h.root, "j1.pid");
  const ticks1 = join(h.root, "j1.ticks");
  const rel1 = join(h.root, "j1.rel");
  const jobsFile = join(h.root, "jobs.json");
  const jobsOutDir = join(h.root, "jobs-out");

  const quickScript = h.writeScript("quick.mjs", `process.stdout.write(process.argv[2] + "\\n");\n`);

  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        { name: "j1", cwd: h.cwd, command: [process.execPath, workerScript, pid1, ticks1, rel1, "j1"] },
        { name: "j2", cwd: h.cwd, command: [process.execPath, quickScript, "j2"] },
        { name: "j3", cwd: h.cwd, command: [process.execPath, quickScript, "j3"] },
      ],
    }),
  );

  const proc = h.spawnCli([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    jobsOutDir,
    "--concurrency",
    "1",
    "--control-dir",
    h.ctrlDir,
  ]);

  const j1Pid = await waitFor(() => readPidFile(pid1), { label: "j1 pid" });
  h.trackPid(j1Pid);

  // Resume on waiting j3 -> INVALID_STATE
  const badRes = await h.runCli(["control", "resume", "--dir", h.ctrlDir, "--job", "j3"]);
  assert.equal(badRes.code, 1);
  assert.equal(parseCliError(badRes.stderr, "resume waiting").code, "INVALID_STATE");

  // Hold waiting j2 -> held
  const hold2 = await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "j2"]);
  assert.equal(hold2.code, 0, hold2.stderr);
  const hold2Json = parseSingleLineJson(hold2.stdout, "hold j2");
  assertActionResultShape(hold2Json, { action: "hold", expectPaused: false });
  assert.equal(hold2Json.job.state, "held");

  // Duplicate hold on held j2 -> INVALID_STATE
  const dupHold2 = await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "j2"]);
  assert.equal(dupHold2.code, 1);
  assert.equal(parseCliError(dupHold2.stderr, "dup hold held").code, "INVALID_STATE");

  // Release j1 -> j3 must start and finish while j2 remains held
  writeFileSync(rel1, "go", "utf8");
  const snap = await waitForStatus(
    h,
    h.ctrlDir,
    (s) =>
      s.jobs.find((j) => j.name === "j1")?.state === "done" &&
      s.jobs.find((j) => j.name === "j3")?.state === "done" &&
      s.jobs.find((j) => j.name === "j2")?.state === "held",
    { label: "j3 completes while j2 is held" },
  );
  assertSnapshotShape(snap, { mode: "jobs", state: "running", expectPausedJobs: new Set() });

  // Resume j2 -> transitions held -> waiting and finishes
  const res2 = await h.runCli(["control", "resume", "--dir", h.ctrlDir, "--job", "j2"]);
  assert.equal(res2.code, 0, res2.stderr);
  const res2Json = parseSingleLineJson(res2.stdout, "resume j2");
  assertActionResultShape(res2Json, { action: "resume", expectPaused: false });
  assert.equal(res2Json.job.state, "waiting");

  const exit = await proc.exitPromise;
  assert.equal(exit.code, 0, exit.stderr);
});

test("Group 3.1b: running paused job continues occupying concurrency slot", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pid1 = join(h.root, "p1.pid");
  const ticks1 = join(h.root, "p1.ticks");
  const rel1 = join(h.root, "p1.rel");
  const p2Started = join(h.root, "p2.started");
  const p2Script = h.writeScript(
    "p2.mjs",
    `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], "started", "utf8");
process.stdout.write("p2\\n");
`,
  );
  const jobsFile = join(h.root, "jobs.json");
  const jobsOutDir = join(h.root, "jobs-out");

  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        { name: "p1", cwd: h.cwd, command: [process.execPath, workerScript, pid1, ticks1, rel1, "p1"] },
        { name: "p2", cwd: h.cwd, command: [process.execPath, p2Script, p2Started] },
      ],
    }),
  );

  const proc = h.spawnCli([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    jobsOutDir,
    "--concurrency",
    "1",
    "--control-dir",
    h.ctrlDir,
  ]);

  const p1Pid = await waitFor(() => readPidFile(pid1), { label: "p1 pid" });
  h.trackPid(p1Pid);

  assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "p1"])).code, 0);

  // Wait and verify p2 did NOT start (slot still held by paused p1)
  await sleep(500);
  assert.equal(existsSync(p2Started), false, "p2 must not start while paused p1 occupies concurrency slot");
  const snap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "slot held status",
  );
  assert.equal(snap.jobs.find((j) => j.name === "p2").state, "waiting");

  writeFileSync(rel1, "go", "utf8");
  assert.equal((await h.runCli(["control", "resume", "--dir", h.ctrlDir, "--job", "p1"])).code, 0);

  const exit = await proc.exitPromise;
  assert.equal(exit.code, 0, exit.stderr);
  assert.equal(existsSync(p2Started), true);
});

test("Group 3.2: multi-round --repeat waits for held job; --interval stays responsive without tampering terminal states, then atomically resets round", async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pidA = join(h.root, "a.pid");
  const ticksA = join(h.root, "a.ticks");
  const relA = join(h.root, "a.rel");
  const round2Flag = join(h.root, "r2.flag");
  const r2RelA = join(h.root, "r2-a.rel");
  const quickScript = h.writeScript("quick.mjs", `process.stdout.write("b-ok\\n");\n`);
  const aScript = h.writeScript(
    "round-a.mjs",
    `import { existsSync, writeFileSync } from "node:fs";
const [pidFile, relFile, r2Flag, r2RelFile] = process.argv.slice(2);
if (!existsSync(r2Flag)) {
  writeFileSync(pidFile, String(process.pid), "utf8");
  const t = setInterval(() => {
    if (existsSync(relFile)) {
      clearInterval(t);
      writeFileSync(r2Flag, "done-r1", "utf8");
      process.stdout.write("a-r1\\n");
      process.exit(0);
    }
  }, 25);
} else {
  const t = setInterval(() => {
    if (existsSync(r2RelFile)) {
      clearInterval(t);
      process.stdout.write("a-r2\\n");
      process.exit(0);
    }
  }, 25);
}
`,
  );

  const jobsFile = join(h.root, "jobs.json");
  const jobsOutDir = join(h.root, "jobs-out");
  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        { name: "job-a", cwd: h.cwd, command: [process.execPath, aScript, pidA, relA, round2Flag, r2RelA] },
        { name: "job-b", cwd: h.cwd, command: [process.execPath, quickScript] },
      ],
    }),
  );

  const proc = h.spawnCli([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    jobsOutDir,
    "--concurrency",
    "1",
    "--repeat",
    "2",
    "--interval",
    "3",
    "--control-dir",
    h.ctrlDir,
  ]);

  const aPid = await waitFor(() => readPidFile(pidA), { label: "round 1 job-a pid" });
  h.trackPid(aPid);

  // Hold job-b in round 1
  assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "job-b"])).code, 0);

  // Finish job-a in round 1
  writeFileSync(relA, "go", "utf8");
  await waitForStatus(
    h,
    h.ctrlDir,
    (s) => s.jobs.find((j) => j.name === "job-a")?.state === "done",
    { label: "job-a done in round 1" },
  );

  // Must NOT silently skip held job-b to advance to round 2
  await sleep(600);
  const heldSnap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "held blocks next round",
  );
  assert.equal(heldSnap.round, 1, "must stay on round 1 while job-b is held");
  assert.equal(heldSnap.jobs.find((j) => j.name === "job-b").state, "held");

  // Resume job-b -> round 1 finishes and enters 3-second --interval
  assert.equal((await h.runCli(["control", "resume", "--dir", h.ctrlDir, "--job", "job-b"])).code, 0);
  const intervalSnap = await waitForStatus(
    h,
    h.ctrlDir,
    (s) =>
      s.state === "running" &&
      s.round === 1 &&
      s.jobs.every((j) => j.state === "done"),
    { label: "round 1 all done entering --interval" },
  );
  assertSnapshotShape(intervalSnap, { mode: "jobs", state: "running", expectPausedJobs: new Set() });

  // During --interval: control status/hold/resume must respond promptly (<1500ms) and not tamper terminal states
  const t0 = Date.now();
  const intHold = await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "job-a"]);
  const intResume = await h.runCli(["control", "resume", "--dir", h.ctrlDir, "--job", "job-b"]);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, `control commands during --interval must respond promptly, took ${elapsed}ms`);
  assert.equal(intHold.code, 1);
  assert.equal(parseCliError(intHold.stderr, "interval hold").code, "INVALID_STATE");
  assert.equal(intResume.code, 1);
  assert.equal(parseCliError(intResume.stderr, "interval resume").code, "INVALID_STATE");

  const stillSnap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "status during interval after invalid hold/resume",
  );
  assert.equal(stillSnap.round, 1);
  assert.ok(stillSnap.jobs.every((j) => j.state === "done" && j.ok === true));

  // Verify round 2 atomically resets round to 2 and unstarted job-b to waiting (ok: null, reason: null)
  const round2StartSnap = await waitForStatus(
    h,
    h.ctrlDir,
    (s) => s.round === 2 && s.jobs.find((j) => j.name === "job-b")?.state === "waiting",
    { timeoutMs: 6000, label: "round 2 atomic reset to waiting" },
  );
  assertSnapshotShape(round2StartSnap, { mode: "jobs", state: "running", expectPausedJobs: new Set() });
  const r2JobB = round2StartSnap.jobs.find((j) => j.name === "job-b");
  assert.equal(r2JobB.round, 2);
  assert.equal(r2JobB.state, "waiting");
  assert.equal(r2JobB.ok, null);
  assert.equal(r2JobB.reason, null);

  writeFileSync(r2RelA, "go", "utf8");

  // Wait for round 2 completion
  const exit = await proc.exitPromise;
  assert.equal(exit.code, 0, exit.stderr);
  const finalSnap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "round 2 final status",
  );
  assertSnapshotShape(finalSnap, { mode: "jobs", state: "finished", expectPausedJobs: new Set() });
  assert.equal(finalSnap.round, 2);
  assert.ok(finalSnap.jobs.every((j) => j.round === 2 && j.state === "done" && j.ok === true));
  void workerScript;
  void ticksA;
});

test("Group 3.3: --stop-on-fail with paused job warns once, marks unstarted waiting/held stopped (not in results.jsonl), accepts resume", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pidPause = join(h.root, "pause.pid");
  const ticksPause = join(h.root, "pause.ticks");
  const relPause = join(h.root, "pause.rel");
  const pidFail = join(h.root, "fail.pid");
  const failTrigger = join(h.root, "fail.trigger");
  const failScript = h.writeScript(
    "fail-on-trigger.mjs",
    `import { existsSync, writeFileSync } from "node:fs";
const [pidFile, triggerFile] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid), "utf8");
const t = setInterval(() => {
  if (existsSync(triggerFile)) {
    clearInterval(t);
    process.exit(1);
  }
}, 25);
`,
  );
  const quickScript = h.writeScript("quick.mjs", `process.stdout.write("never\\n");\n`);
  const jobsFile = join(h.root, "jobs.json");
  const jobsOutDir = join(h.root, "jobs-out");

  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        { name: "slow-pause", cwd: h.cwd, command: [process.execPath, workerScript, pidPause, ticksPause, relPause, "resumed-ok"] },
        { name: "fail-job", cwd: h.cwd, command: [process.execPath, failScript, pidFail, failTrigger] },
        { name: "wait-job", cwd: h.cwd, command: [process.execPath, quickScript] },
        { name: "hold-job", cwd: h.cwd, command: [process.execPath, quickScript] },
      ],
    }),
  );

  const proc = h.spawnCli([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    jobsOutDir,
    "--concurrency",
    "2",
    "--stop-on-fail",
    "--control-dir",
    h.ctrlDir,
  ]);

  const pausePid = await waitFor(() => readPidFile(pidPause), { label: "slow-pause pid" });
  const failPid = await waitFor(() => readPidFile(pidFail), { label: "fail-job pid" });
  h.trackPid(pausePid);
  h.trackPid(failPid);

  // Hold hold-job (waiting -> held) and slow-pause (running + pausedAt)
  assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "hold-job"])).code, 0);
  assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "slow-pause"])).code, 0);

  // Trigger fail-job failure
  writeFileSync(failTrigger, "fail", "utf8");

  const afterFailSnap = await waitForStatus(
    h,
    h.ctrlDir,
    (s) =>
      s.jobs.find((j) => j.name === "fail-job")?.state === "failed" &&
      s.jobs.find((j) => j.name === "wait-job")?.state === "stopped" &&
      s.jobs.find((j) => j.name === "hold-job")?.state === "stopped",
    { label: "stop-on-fail marks waiting and held stopped" },
  );
  assertSnapshotShape(afterFailSnap, {
    mode: "jobs",
    state: "running",
    expectPausedJobs: new Set(["slow-pause"]),
  });
  await waitFor(() => proc.stderr.includes("slow-pause"), {
    label: "stderr warning mentioning paused job on stop-on-fail",
  });

  // Still accepts control resume
  writeFileSync(relPause, "go", "utf8");
  const resPause = await h.runCli(["control", "resume", "--dir", h.ctrlDir, "--job", "slow-pause"]);
  assert.equal(resPause.code, 0, resPause.stderr);

  const exit = await proc.exitPromise;
  assert.equal(exit.code, 2);

  // results.jsonl must contain ONLY started jobs (fail-job and slow-pause), NOT wait-job or hold-job
  const lines = readFileSync(join(jobsOutDir, "results.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const resultNames = lines.map((l) => l.name).sort();
  assert.deepEqual(resultNames, ["fail-job", "slow-pause"]);

  const finalSnap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "stop-on-fail final status",
  );
  assert.equal(finalSnap.state, "finished");
  assert.equal(finalSnap.jobs.find((j) => j.name === "wait-job").reason, "stopped");
  assert.equal(finalSnap.jobs.find((j) => j.name === "hold-job").reason, "stopped");
  assert.equal(finalSnap.jobs.find((j) => j.name === "slow-pause").state, "done");
});

test("Group 3.4: --max-time terminates running & paused tasks, marks waiting/held stopped (not in results.jsonl), stoppedBy max-time", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pidP = join(h.root, "p.pid");
  const ticksP = join(h.root, "p.ticks");
  const pidA = join(h.root, "a.pid");
  const ticksA = join(h.root, "a.ticks");
  const quickScript = h.writeScript("quick.mjs", `process.stdout.write("never\\n");\n`);
  const jobsFile = join(h.root, "jobs.json");
  const jobsOutDir = join(h.root, "jobs-out");

  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        { name: "run-pause", cwd: h.cwd, command: [process.execPath, workerScript, pidP, ticksP] },
        { name: "run-active", cwd: h.cwd, command: [process.execPath, workerScript, pidA, ticksA] },
        { name: "wait-job", cwd: h.cwd, command: [process.execPath, quickScript] },
        { name: "hold-job", cwd: h.cwd, command: [process.execPath, quickScript] },
      ],
    }),
  );

  const proc = h.spawnCli([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    jobsOutDir,
    "--concurrency",
    "2",
    "--max-time",
    "2",
    "--control-dir",
    h.ctrlDir,
  ]);

  const pPid = await waitFor(() => readPidFile(pidP), { label: "run-pause pid" });
  const aPid = await waitFor(() => readPidFile(pidA), { label: "run-active pid" });
  h.trackPid(pPid);
  h.trackPid(aPid);

  assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "hold-job"])).code, 0);
  assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "run-pause"])).code, 0);

  const exit = await proc.exitPromise;
  assert.equal(exit.code, 2);
  const { summary } = parseJobsStdout(exit.stdout, "max-time summary");
  assert.equal(summary.stoppedBy, "max-time");

  await waitFor(() => !isPidAlive(pPid) && !isPidAlive(aPid), {
    timeoutMs: 5000,
    label: "running and paused tasks dead after max-time",
  });
  assert.equal(isPidStopped(pPid), false);

  const finalSnap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "max-time final status",
  );
  assertSnapshotShape(finalSnap, { mode: "jobs", state: "finished", expectPausedJobs: new Set() });
  for (const job of finalSnap.jobs) {
    assert.equal(job.state, "stopped", `${job.name} should be stopped`);
    assert.equal(job.ok, false);
    assert.equal(job.reason, "stopped");
  }

  const lines = readFileSync(join(jobsOutDir, "results.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    lines.map((l) => l.name).sort(),
    ["run-active", "run-pause"],
  );
});

test("Group 3.5: jobs double Ctrl-C semantics (1st with paused resumes -> exit 2 stoppedBy signal; 1st with only held aborts; 2nd kills paused)", { skip: LINUX_ONLY_SKIP }, async (t) => {
  // Subcase A: 1st SIGINT with paused + active + waiting + held; resume finishes -> stoppedBy: "signal", exit 2
  await t.test("1st SIGINT with paused job keeps paused, lets active finish, marks unstarted stopped, resume finishes with exit 2", async (t2) => {
    const h = createHarness(t2);
    const workerScript = createTickWorkerScript(h);
    const pidP = join(h.root, "p.pid");
    const ticksP = join(h.root, "p.ticks");
    const relP = join(h.root, "p.rel");
    const pidA = join(h.root, "a.pid");
    const ticksA = join(h.root, "a.ticks");
    const relA = join(h.root, "a.rel");
    const quickScript = h.writeScript("q.mjs", `process.stdout.write("q\\n");\n`);
    const jobsFile = join(h.root, "jobs.json");
    const jobsOutDir = join(h.root, "jobs-out-a");

    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [
          { name: "p-job", cwd: h.cwd, command: [process.execPath, workerScript, pidP, ticksP, relP, "p"] },
          { name: "a-job", cwd: h.cwd, command: [process.execPath, workerScript, pidA, ticksA, relA, "a"] },
          { name: "w-job", cwd: h.cwd, command: [process.execPath, quickScript] },
          { name: "h-job", cwd: h.cwd, command: [process.execPath, quickScript] },
        ],
      }),
    );

    const proc = h.spawnCli([
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      jobsOutDir,
      "--concurrency",
      "2",
      "--control-dir",
      h.ctrlDir,
    ]);

    const pPid = await waitFor(() => readPidFile(pidP), { label: "p-job pid" });
    const aPid = await waitFor(() => readPidFile(pidA), { label: "a-job pid" });
    h.trackPid(pPid);
    h.trackPid(aPid);

    assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "h-job"])).code, 0);
    assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "p-job"])).code, 0);

    proc.child.kill("SIGINT");
    await waitFor(() => proc.stderr.includes("p-job"), { label: "1st SIGINT warning" });

    // Unstarted w-job and h-job marked stopped; a-job still runs and finishes naturally
    writeFileSync(relA, "go", "utf8");
    await waitForStatus(
      h,
      h.ctrlDir,
      (s) =>
        s.jobs.find((j) => j.name === "a-job")?.state === "done" &&
        s.jobs.find((j) => j.name === "w-job")?.state === "stopped" &&
        s.jobs.find((j) => j.name === "h-job")?.state === "stopped" &&
        Boolean(s.jobs.find((j) => j.name === "p-job")?.pausedAt),
      { label: "a-job done, unstarted stopped, p-job still paused" },
    );

    writeFileSync(relP, "go", "utf8");
    assert.equal((await h.runCli(["control", "resume", "--dir", h.ctrlDir, "--job", "p-job"])).code, 0);

    const exit = await proc.exitPromise;
    assert.equal(exit.code, 2);
    const { summary } = parseJobsStdout(exit.stdout, "jobs signal summary");
    assert.equal(summary.stoppedBy, "signal");

    const lines = readFileSync(join(jobsOutDir, "results.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      lines.map((l) => l.name).sort(),
      ["a-job", "p-job"],
    );
  });

  // Subcase B: 1st SIGINT with only held (no paused running job) aborts immediately
  await t.test("1st SIGINT with only held job (no paused running job) aborts immediately with exit 2", async (t2) => {
    const h = createHarness(t2);
    const workerScript = createTickWorkerScript(h);
    const pidA = join(h.root, "a.pid");
    const ticksA = join(h.root, "a.ticks");
    const quickScript = h.writeScript("q.mjs", `process.stdout.write("q\\n");\n`);
    const jobsFile = join(h.root, "jobs.json");
    const jobsOutDir = join(h.root, "jobs-out-b");

    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [
          { name: "a-job", cwd: h.cwd, command: [process.execPath, workerScript, pidA, ticksA] },
          { name: "h-job", cwd: h.cwd, command: [process.execPath, quickScript] },
        ],
      }),
    );

    const proc = h.spawnCli([
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      jobsOutDir,
      "--concurrency",
      "1",
      "--control-dir",
      h.ctrlDir,
    ]);

    const aPid = await waitFor(() => readPidFile(pidA), { label: "a-job pid" });
    h.trackPid(aPid);

    assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "h-job"])).code, 0);

    proc.child.kill("SIGINT");
    const exit = await proc.exitPromise;
    assert.equal(exit.code, 2);
    assert.equal(parseJobsStdout(exit.stdout, "jobs abort summary").summary.stoppedBy, "signal");
    await waitFor(() => !isPidAlive(aPid), { label: "a-job killed on 1st SIGINT" });

    const snap = parseSingleLineJson(
      (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
      "status after held-only SIGINT",
    );
    assert.ok(snap.jobs.every((j) => j.state === "stopped" && j.reason === "stopped"));
  });

  // Subcase C: 2nd SIGINT kills paused job
  await t.test("2nd SIGINT terminates paused job and exits 2", async (t2) => {
    const h = createHarness(t2);
    const workerScript = createTickWorkerScript(h);
    const pidP = join(h.root, "p.pid");
    const ticksP = join(h.root, "p.ticks");
    const jobsFile = join(h.root, "jobs.json");
    const jobsOutDir = join(h.root, "jobs-out-c");

    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [{ name: "p-job", cwd: h.cwd, command: [process.execPath, workerScript, pidP, ticksP] }],
      }),
    );

    const proc = h.spawnCli([
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      jobsOutDir,
      "--control-dir",
      h.ctrlDir,
    ]);

    const pPid = await waitFor(() => readPidFile(pidP), { label: "p-job pid" });
    h.trackPid(pPid);

    assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "p-job"])).code, 0);

    proc.child.kill("SIGINT");
    await waitFor(() => proc.stderr.includes("p-job"), { label: "1st SIGINT warning" });

    proc.child.kill("SIGINT");
    const exit = await proc.exitPromise;
    assert.equal(exit.code, 2);
    await waitFor(() => !isPidAlive(pPid), { label: "p-job killed on 2nd SIGINT" });
    assert.equal(isPidStopped(pPid), false);

    const snap = parseSingleLineJson(
      (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
      "status after 2nd SIGINT",
    );
    assert.equal(snap.jobs[0].state, "stopped");
    assert.equal(snap.jobs[0].reason, "stopped");
  });
});

test("Group 3.6: control CLI parameter validation order and unique error codes", async (t) => {
  const h = createHarness(t);

  // 1. Missing --dir -> INVALID_ARGUMENT
  const missingDir = await h.runCli(["control", "status"]);
  assert.equal(missingDir.code, 1);
  const missingDirErr = parseCliError(missingDir.stderr, "missing --dir");
  assert.equal(missingDirErr.code, "INVALID_ARGUMENT");
  assert.match(missingDirErr.message, /dir/);

  // 2. Unknown control subcommand -> exact message
  const badSub = await h.runCli(["control", "bogus", "--dir", h.ctrlDir]);
  assert.equal(badSub.code, 1);
  const badSubErr = parseCliError(badSub.stderr, "unknown control subcommand");
  assert.equal(badSubErr.code, "INVALID_ARGUMENT");
  assert.equal(badSubErr.message, "unknown control command; allowed: status, hold, resume");

  // 3. Unknown option -> INVALID_ARGUMENT
  const badOpt = await h.runCli(["control", "status", "--dir", h.ctrlDir, "--unknown-flag", "1"]);
  assert.equal(badOpt.code, 1);
  assert.equal(parseCliError(badOpt.stderr, "unknown option").code, "INVALID_ARGUMENT");

  // 4. Non-existent dir -> NOT_FOUND, strictly read-only (does not create dir)
  const noDir = await h.runCli(["control", "status", "--dir", h.ctrlDir]);
  assert.equal(noDir.code, 1);
  assert.equal(parseCliError(noDir.stderr, "non-existent dir").code, "NOT_FOUND");
  assert.equal(existsSync(h.ctrlDir), false, "control status must not create missing dir");

  // Empty dir (no control.json) -> NOT_FOUND
  const emptyDir = join(h.root, "empty-ctrl");
  mkdirSync(emptyDir);
  const noSnap = await h.runCli(["control", "status", "--dir", emptyDir]);
  assert.equal(noSnap.code, 1);
  assert.equal(parseCliError(noSnap.stderr, "no control.json").code, "NOT_FOUND");

  // Symlink --dir -> INVALID_ARGUMENT
  const symDir = join(h.root, "sym-ctrl");
  symlinkSync(emptyDir, symDir);
  const symRes = await h.runCli(["control", "status", "--dir", symDir]);
  assert.equal(symRes.code, 1);
  assert.equal(parseCliError(symRes.stderr, "symlink dir").code, "INVALID_ARGUMENT");

  // Corrupt control.json -> INVALID_STATE (checked before --job!)
  const corruptDir = join(h.root, "corrupt-ctrl");
  mkdirSync(corruptDir);
  writeFileSync(join(corruptDir, "control.json"), "{not-json", "utf8");
  const corruptRes = await h.runCli(["control", "hold", "--dir", corruptDir, "--job", "INVALID_NAME!"]);
  assert.equal(corruptRes.code, 1);
  assert.equal(parseCliError(corruptRes.stderr, "corrupt snapshot precedence").code, "INVALID_STATE");

  // Now run a live jobs session to verify mode === "jobs" --job validations
  const workerScript = createTickWorkerScript(h);
  const pidA = join(h.root, "a.pid");
  const ticksA = join(h.root, "a.ticks");
  const relA = join(h.root, "a.rel");
  const jobsFile = join(h.root, "jobs.json");
  const jobsOutDir = join(h.root, "jobs-out");
  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [{ name: "alpha", cwd: h.cwd, command: [process.execPath, workerScript, pidA, ticksA, relA, "ok"] }],
    }),
  );

  const proc = h.spawnCli([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    jobsOutDir,
    "--control-dir",
    h.ctrlDir,
  ]);
  const aPid = await waitFor(() => readPidFile(pidA), { label: "alpha pid" });
  h.trackPid(aPid);

  // mode === "jobs" omitting --job -> INVALID_ARGUMENT
  const omitJob = await h.runCli(["control", "hold", "--dir", h.ctrlDir]);
  assert.equal(omitJob.code, 1);
  const omitJobErr = parseCliError(omitJob.stderr, "jobs omit --job");
  assert.equal(omitJobErr.code, "INVALID_ARGUMENT");
  assert.match(omitJobErr.message, /job/);

  // Invalid --job names -> INVALID_ARGUMENT
  for (const badName of ["", "BadUpper", "-leading-dash", "a".repeat(65), "bad_underscore"]) {
    const r = await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", badName]);
    assert.equal(r.code, 1);
    assert.equal(
      parseCliError(r.stderr, `invalid job ${badName}`).code,
      "INVALID_ARGUMENT",
      `expected INVALID_ARGUMENT for job=${JSON.stringify(badName)}`,
    );
  }

  // Valid but non-existent --job -> NOT_FOUND
  const missingJob = await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "ghost-job"]);
  assert.equal(missingJob.code, 1);
  assert.equal(parseCliError(missingJob.stderr, "missing job").code, "NOT_FOUND");

  writeFileSync(relA, "go", "utf8");
  assert.equal((await proc.exitPromise).code, 0);

  // Precedence check: invalid --job on finished runner -> INVALID_ARGUMENT (step 3 before step 4 liveness!)
  const badJobFinished = await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "BAD!"]);
  assert.equal(badJobFinished.code, 1);
  assert.equal(parseCliError(badJobFinished.stderr, "invalid job before liveness").code, "INVALID_ARGUMENT");

  // Non-existent valid --job on finished runner -> NOT_FOUND (step 3 before step 4 liveness!)
  const missingJobFinished = await h.runCli(["control", "hold", "--dir", h.ctrlDir, "--job", "ghost-job"]);
  assert.equal(missingJobFinished.code, 1);
  assert.equal(parseCliError(missingJobFinished.stderr, "missing job before liveness").code, "NOT_FOUND");

  // Also verify mode === "run" with non-"run" --job -> NOT_FOUND
  const runCtrl = join(h.root, "run-ctrl");
  const runOut = join(h.outBase, "run-job-check.txt");
  const quickRes = await h.runCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    runOut,
    "--control-dir",
    runCtrl,
    "--",
    process.execPath,
    "-e",
    "console.log('ok')",
  ]);
  assert.equal(quickRes.code, 0);
  const wrongRunJob = await h.runCli(["control", "hold", "--dir", runCtrl, "--job", "other"]);
  assert.equal(wrongRunJob.code, 1);
  assert.equal(parseCliError(wrongRunJob.stderr, "run wrong --job").code, "NOT_FOUND");
});

// ============================================================================
// Group 4: 安全、身份与异常恢复
// ============================================================================

test("Group 4.1: symlink, bidirectional overlap, foreign file, corrupt/unsupported control.json rejected BEFORE outDir creation and --out write", async (t) => {
  const h = createHarness(t);
  const quickScript = h.writeScript("q.mjs", `process.stdout.write("hi\\n");\n`);

  // 1. Symlink controlDir
  const realTarget = join(h.root, "real-target");
  mkdirSync(realTarget);
  const symCtrl = join(h.root, "sym-ctrl");
  symlinkSync(realTarget, symCtrl);

  const runOut1 = join(h.outBase, "no-write-1.txt");
  const rSym = await h.runCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    runOut1,
    "--control-dir",
    symCtrl,
    "--",
    process.execPath,
    quickScript,
  ]);
  assert.equal(rSym.code, 1);
  assert.equal(parseCliError(rSym.stderr, "symlink ctrl").code, "INVALID_ARGUMENT");
  assert.equal(existsSync(runOut1), false, "--out must not be written when --control-dir is rejected");

  // 2. Symlink inside controlDir
  const innerSymDir = join(h.root, "inner-sym-ctrl");
  mkdirSync(innerSymDir);
  symlinkSync(quickScript, join(innerSymDir, "control.json"));
  const rInnerSym = await h.runCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    join(h.outBase, "no-write-2.txt"),
    "--control-dir",
    innerSymDir,
    "--",
    process.execPath,
    quickScript,
  ]);
  assert.equal(rInnerSym.code, 1);
  assert.equal(parseCliError(rInnerSym.stderr, "inner symlink").code, "INVALID_ARGUMENT");

  // 3. Bidirectional overlap for run: controlDir inside cwd, cwd inside controlDir, controlDir contains --out, equal to cwd
  const overlapCases = [
    { cwd: h.cwd, out: join(h.outBase, "ov1.txt"), ctrl: join(h.cwd, "sub-ctrl"), label: "ctrl inside cwd" },
    { cwd: join(h.root, "parent-ctrl", "sub-cwd"), out: join(h.outBase, "ov2.txt"), ctrl: join(h.root, "parent-ctrl"), label: "cwd inside ctrl" },
    { cwd: h.cwd, out: join(h.outBase, "ov3.txt"), ctrl: h.outBase, label: "out inside ctrl" },
    { cwd: h.cwd, out: join(h.outBase, "ov4.txt"), ctrl: h.cwd, label: "ctrl equals cwd" },
  ];
  mkdirSync(join(h.root, "parent-ctrl", "sub-cwd"), { recursive: true });
  for (const c of overlapCases) {
    const r = await h.runCli([
      "run",
      "--cwd",
      c.cwd,
      "--out",
      c.out,
      "--control-dir",
      c.ctrl,
      "--",
      process.execPath,
      quickScript,
    ]);
    assert.equal(r.code, 1, `${c.label} must fail`);
    assert.equal(parseCliError(r.stderr, c.label).code, "INVALID_ARGUMENT");
    assert.equal(existsSync(c.out), false, `${c.label} must not write --out`);
  }

  // 4. Foreign file in controlDir -> INVALID_ARGUMENT, file untouched, jobs outDir NOT created!
  const foreignDir = join(h.root, "foreign-ctrl");
  mkdirSync(foreignDir);
  const foreignFile = join(foreignDir, "alien.txt");
  writeFileSync(foreignFile, "keep-me", "utf8");

  const jobsFile = join(h.root, "jobs.json");
  writeFileSync(
    jobsFile,
    JSON.stringify({ jobs: [{ name: "j1", cwd: h.cwd, command: [process.execPath, quickScript] }] }),
  );
  const uncreatedOutDir1 = join(h.root, "never-created-out-1");
  const rForeign = await h.runCli([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    uncreatedOutDir1,
    "--control-dir",
    foreignDir,
  ]);
  assert.equal(rForeign.code, 1);
  assert.equal(parseCliError(rForeign.stderr, "foreign file").code, "INVALID_ARGUMENT");
  assert.equal(readFileSync(foreignFile, "utf8"), "keep-me", "foreign file must not be modified");
  assert.equal(existsSync(uncreatedOutDir1), false, "jobs outDir must NOT be created before controlDir validation");

  // 5. Corrupt & unsupported version control.json -> INVALID_STATE, untouched, outDir NOT created!
  for (const [tag, payload] of [
    ["corrupt", "{bad"],
    ["unsupported-ver", JSON.stringify({ contract: "pm.run-control", version: 99 })],
  ]) {
    const badDir = join(h.root, `bad-${tag}`);
    mkdirSync(badDir);
    writeFileSync(join(badDir, "control.json"), payload, "utf8");
    const uncreatedOutDir = join(h.root, `never-out-${tag}`);
    const r = await h.runCli([
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      uncreatedOutDir,
      "--control-dir",
      badDir,
    ]);
    assert.equal(r.code, 1);
    assert.equal(parseCliError(r.stderr, tag).code, "INVALID_STATE");
    assert.equal(readFileSync(join(badDir, "control.json"), "utf8"), payload);
    assert.equal(existsSync(uncreatedOutDir), false, `outDir must NOT be created for ${tag}`);
  }

  // 6. Bidirectional overlap for jobs (--out-dir & job cwd)
  const jobsOverlapOut = join(h.root, "jobs-overlap-out");
  const rJobOv1 = await h.runCli([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    jobsOverlapOut,
    "--control-dir",
    join(jobsOverlapOut, "ctrl"),
  ]);
  assert.equal(rJobOv1.code, 1);
  assert.equal(parseCliError(rJobOv1.stderr, "ctrl inside jobs out-dir").code, "INVALID_ARGUMENT");
  assert.equal(existsSync(jobsOverlapOut), false, "outDir must not be created on overlap");

  const rJobOv2 = await h.runCli([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    join(h.root, "jobs-overlap-out-2"),
    "--control-dir",
    join(h.cwd, "ctrl"),
  ]);
  assert.equal(rJobOv2.code, 1);
  assert.equal(parseCliError(rJobOv2.stderr, "ctrl inside job cwd").code, "INVALID_ARGUMENT");
  assert.equal(existsSync(join(h.root, "jobs-overlap-out-2")), false);

  // 7. Missing parent directory rejected; existing empty directory allowed & chmodded to 0o700
  const missingParentCtrl = join(h.root, "no-such-parent", "ctrl");
  const rMissingParent = await h.runCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    join(h.outBase, "no-write-parent.txt"),
    "--control-dir",
    missingParentCtrl,
    "--",
    process.execPath,
    quickScript,
  ]);
  assert.equal(rMissingParent.code, 1);
  assert.equal(parseCliError(rMissingParent.stderr, "missing parent dir").code, "INVALID_ARGUMENT");
  assert.equal(existsSync(join(h.outBase, "no-write-parent.txt")), false);

  const preEmptyCtrl = join(h.root, "pre-empty-ctrl");
  mkdirSync(preEmptyCtrl, { mode: 0o755 });
  chmodSync(preEmptyCtrl, 0o755);
  const okEmptyOut = join(h.outBase, "empty-ctrl-ok.txt");
  const rEmpty = await h.runCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    okEmptyOut,
    "--control-dir",
    preEmptyCtrl,
    "--",
    process.execPath,
    quickScript,
  ]);
  assert.equal(rEmpty.code, 0, rEmpty.stderr);
  assert.equal(lstatSync(preEmptyCtrl).mode & 0o777, 0o700, "empty existing controlDir must be reset to 0o700");

  // 8. Programmatic API closed options checks (T-086 §2.1)
  await assert.rejects(
    () =>
      runControlledWorker(
        { cwd: h.cwd, command: [process.execPath, quickScript] },
        {},
        { controlDir: join(h.root, "api-ctrl"), bogusKey: true },
      ),
    (err) => err?.code === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => holdControlledJob(preEmptyCtrl, { timeoutMs: 0 }),
    (err) => err?.code === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => resumeControlledJob(preEmptyCtrl, { timeoutMs: 60001 }),
    (err) => err?.code === "INVALID_ARGUMENT",
  );
});

test("Group 4.2: active lock conflict returns BUSY before outDir/--out creation; restart after SIGKILL rotates runId, resets controlVersion, cleans requests/responses", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pid1 = join(h.root, "w1.pid");
  const ticks1 = join(h.root, "w1.ticks");
  const out1 = join(h.outBase, "run1.txt");

  const proc1 = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    out1,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pid1,
    ticks1,
  ]);
  const w1Pid = await waitFor(() => readPidFile(pid1), { label: "w1 pid" });
  h.trackPid(w1Pid);

  // Trigger one hold/resume so requests/responses have history & controlVersion > 1
  assert.equal((await h.runCli(["control", "hold", "--dir", h.ctrlDir])).code, 0);
  assert.equal((await h.runCli(["control", "resume", "--dir", h.ctrlDir])).code, 0);

  const snap1 = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "runner 1 status",
  );
  assert.ok(snap1.controlVersion >= 3);
  const controlBeforeBusy = readFileSync(join(h.ctrlDir, "control.json"), "utf8");

  // 2nd runner (run) hits BUSY and does NOT write --out or modify control.json
  const outBusy = join(h.outBase, "busy.txt");
  const busyRun = await h.runCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outBusy,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    "-e",
    "console.log('nope')",
  ]);
  assert.equal(busyRun.code, 1);
  assert.equal(parseCliError(busyRun.stderr, "busy run").code, "BUSY");
  assert.equal(existsSync(outBusy), false, "BUSY run must not create --out");
  assert.equal(readFileSync(join(h.ctrlDir, "control.json"), "utf8"), controlBeforeBusy);

  // 2nd runner (jobs) hits BUSY BEFORE creating outDir!
  const jobsFile = join(h.root, "busy-jobs.json");
  writeFileSync(
    jobsFile,
    JSON.stringify({ jobs: [{ name: "j1", cwd: h.cwd, command: [process.execPath, "-e", "console.log(1)"] }] }),
  );
  const busyOutDir = join(h.root, "busy-jobs-out");
  const busyJobs = await h.runCli([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    busyOutDir,
    "--control-dir",
    h.ctrlDir,
  ]);
  assert.equal(busyJobs.code, 1);
  assert.equal(parseCliError(busyJobs.stderr, "busy jobs").code, "BUSY");
  assert.equal(existsSync(busyOutDir), false, "BUSY jobs must NOT create --out-dir before lock check");

  // Plant leftover files in requests/ & responses/ then SIGKILL runner 1
  const reqDir = join(h.ctrlDir, "requests");
  const resDir = join(h.ctrlDir, "responses");
  mkdirSync(reqDir, { recursive: true });
  mkdirSync(resDir, { recursive: true });
  writeFileSync(join(reqDir, "old-leftover.json"), "{}", "utf8");
  writeFileSync(join(resDir, "old-leftover.json"), "{}", "utf8");

  proc1.child.kill("SIGKILL");
  await proc1.exitPromise;
  forceKillPid(w1Pid);

  // Restart reusing ctrlDir
  const pid2 = join(h.root, "w2.pid");
  const ticks2 = join(h.root, "w2.ticks");
  const rel2 = join(h.root, "w2.rel");
  const out2 = join(h.outBase, "run2.txt");

  const proc2 = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    out2,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pid2,
    ticks2,
    rel2,
    "restarted-ok",
  ]);
  const w2Pid = await waitFor(() => readPidFile(pid2), { label: "w2 pid" });
  h.trackPid(w2Pid);

  const snap2 = await waitForStatus(
    h,
    h.ctrlDir,
    (s) => s.state === "running" && s.runId !== snap1.runId,
    { label: "restarted runner new runId" },
  );
  assert.notEqual(snap2.runId, snap1.runId, "restarted runner must rotate runId");
  assert.ok(
    snap2.controlVersion <= 2,
    `restarted runner must reset controlVersion from 1 (got ${snap2.controlVersion})`,
  );
  assert.equal(existsSync(join(reqDir, "old-leftover.json")), false, "old requests/ must be cleaned");
  assert.equal(existsSync(join(resDir, "old-leftover.json")), false, "old responses/ must be cleaned");

  writeFileSync(rel2, "go", "utf8");
  assert.equal((await proc2.exitPromise).code, 0);
});

test("Group 4.3: stale runId request returns STALE_CONTROL and does not affect new runner", async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pid1 = join(h.root, "w1.pid");
  const ticks1 = join(h.root, "w1.ticks");
  const out1 = join(h.outBase, "stale1.txt");

  const proc1 = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    out1,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pid1,
    ticks1,
  ]);
  const w1Pid = await waitFor(() => readPidFile(pid1), { label: "w1 pid" });
  h.trackPid(w1Pid);

  const snap1 = await waitForStatus(
    h,
    h.ctrlDir,
    (s) => s.state === "running" && s.jobs[0]?.state === "running",
    { label: "runner 1 running" },
  );

  // Freeze runner 1 itself so a real hold request written by holdControlledJob sits in requests/
  process.kill(proc1.child.pid, "SIGSTOP");

  const pendingHold = holdControlledJob(h.ctrlDir, { timeoutMs: 5000 }).catch((e) => e);
  const reqDir = join(h.ctrlDir, "requests");
  const captured = await waitFor(() => {
    if (!existsSync(reqDir)) return null;
    const files = readdirSync(reqDir).filter((f) => f.endsWith(".json"));
    if (files.length === 0) return null;
    const name = files[0];
    return { name, body: readFileSync(join(reqDir, name), "utf8") };
  }, { label: "real request file written by holdControlledJob" });

  // Kill runner 1 and clean up its worker
  forceKillPid(proc1.child.pid);
  await proc1.exitPromise;
  await pendingHold;
  forceKillPid(w1Pid);

  // Start runner 2 reusing ctrlDir (gets a fresh runId)
  const pid2 = join(h.root, "w2.pid");
  const ticks2 = join(h.root, "w2.ticks");
  const rel2 = join(h.root, "w2.rel");
  const out2 = join(h.outBase, "stale2.txt");

  const proc2 = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    out2,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pid2,
    ticks2,
    rel2,
    "runner2-ok",
  ]);
  const w2Pid = await waitFor(() => readPidFile(pid2), { label: "w2 pid" });
  h.trackPid(w2Pid);

  const snap2 = await waitForStatus(
    h,
    h.ctrlDir,
    (s) => s.state === "running" && s.runId !== snap1.runId,
    { label: "runner 2 active" },
  );

  // Atomically deliver the captured stale request (with runner 1's runId) to runner 2
  const tmpReq = join(reqDir, `.tmp-${captured.name}`);
  writeFileSync(tmpReq, captured.body, { mode: 0o600 });
  renameSync(tmpReq, join(reqDir, captured.name));

  // Wait for runner 2 to write response
  const resDir = join(h.ctrlDir, "responses");
  const respFile = await waitFor(() => {
    if (!existsSync(resDir)) return null;
    const files = readdirSync(resDir).filter((f) => f.endsWith(".json"));
    return files.length > 0 ? join(resDir, files[0]) : null;
  }, { label: "STALE_CONTROL response written by runner 2" });

  const resp = JSON.parse(readFileSync(respFile, "utf8"));
  const respCode = resp.code ?? resp.error?.code;
  assert.equal(respCode, "STALE_CONTROL", `expected STALE_CONTROL response, got: ${JSON.stringify(resp)}`);

  // Runner 2's job must remain unpaused and unaffected
  const afterSnap2 = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "runner 2 unaffected status",
  );
  assert.equal(afterSnap2.runId, snap2.runId);
  assert.equal(afterSnap2.jobs[0].state, "running");
  assert.equal(Object.hasOwn(afterSnap2.jobs[0], "pausedAt"), false);
  assert.equal(isPidStopped(w2Pid), false);

  writeFileSync(rel2, "go", "utf8");
  assert.equal((await proc2.exitPromise).code, 0);
});

test("Group 4.4: PID reuse (same alive PID, different startTime) detected as interrupted; hold/resume return INVALID_STATE; restart allowed", { skip: LINUX_PROC_SKIP }, async (t) => {
  const h = createHarness(t);
  const workerScript = createTickWorkerScript(h);
  const pid1 = join(h.root, "w1.pid");
  const ticks1 = join(h.root, "w1.ticks");
  const out1 = join(h.outBase, "pid-reuse.txt");

  // Spawn an unrelated live decoy process to simulate PID reuse
  const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  h.trackPid(decoy.pid);
  const decoyStat = await waitFor(() => readProcStat(decoy.pid), { label: "decoy proc stat" });

  const proc = h.spawnCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    out1,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    workerScript,
    pid1,
    ticks1,
  ]);
  const wPid = await waitFor(() => readPidFile(pid1), { label: "w1 pid" });
  h.trackPid(wPid);

  await waitForStatus(h, h.ctrlDir, (s) => s.state === "running", { label: "running" });

  // SIGKILL runner so control.json remains state: "running"
  proc.child.kill("SIGKILL");
  await proc.exitPromise;
  forceKillPid(wPid);

  // Forge PID reuse: set runner.pid to live decoy.pid with a DIFFERENT startTime
  const fakeStartTime = decoyStat.startTime === "1" ? "2" : "1";
  const controlPath = join(h.ctrlDir, "control.json");
  const rawControl = JSON.parse(readFileSync(controlPath, "utf8"));
  rawControl.runner = { pid: decoy.pid, startTime: fakeStartTime };
  writeFileSync(controlPath, JSON.stringify(rawControl) + "\n", "utf8");

  const lockPath = join(h.ctrlDir, "lock");
  if (existsSync(lockPath)) {
    const rawLock = JSON.parse(readFileSync(lockPath, "utf8"));
    rawLock.pid = decoy.pid;
    rawLock.startTime = fakeStartTime;
    writeFileSync(lockPath, JSON.stringify(rawLock) + "\n", "utf8");
  }

  // controlStatus (API & CLI) must detect PID reuse and return interrupted without modifying disk
  const beforeBytes = readFileSync(controlPath, "utf8");
  const apiStatus = controlStatus(h.ctrlDir);
  assertSnapshotShape(apiStatus, {
    mode: "run",
    state: "interrupted",
    expectPausedJobs: new Set(),
  });
  assert.equal(apiStatus.jobs[0].state, "interrupted");
  assert.equal(apiStatus.jobs[0].ok, false);
  assert.equal(apiStatus.jobs[0].reason, "interrupted");
  assert.equal(readFileSync(controlPath, "utf8"), beforeBytes);

  // hold & resume must return INVALID_STATE
  await assert.rejects(
    () => holdControlledJob(h.ctrlDir),
    (err) => err?.code === "INVALID_STATE",
  );
  await assert.rejects(
    () => resumeControlledJob(h.ctrlDir),
    (err) => err?.code === "INVALID_STATE",
  );

  // New runner reusing ctrlDir must NOT see BUSY (stale lock with reused PID)
  const out2 = join(h.outBase, "after-reuse.txt");
  const r2 = await h.runCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    out2,
    "--control-dir",
    h.ctrlDir,
    "--",
    process.execPath,
    "-e",
    "console.log('reused-ok')",
  ]);
  assert.equal(r2.code, 0, `expected restart to succeed despite PID-reused lock: ${r2.stderr}`);
  assert.equal(readFileSync(out2, "utf8").trim(), "reused-ok");

  forceKillPid(decoy.pid);
});

test("Group 4.5: partial resume failure (with pausedAt) returns CANNOT_PAUSE, preserves pausedAt & warnings[] with PID/startTime, retry resume succeeds", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const h = createHarness(t);
  const mainPidFile = join(h.root, "main.pid");
  const childPidFile = join(h.root, "child.pid");
  const releaseFile = join(h.root, "release");
  const faultFlag = join(h.root, "resume-fault.flag");
  const faultCfg = join(h.root, "resume-fault.json");
  const outFile = join(h.outBase, "partial-resume.txt");

  const preloadPath = h.writeScript(
    "kill-fault-preload.mjs",
    `import { existsSync, readFileSync } from "node:fs";
const cfgPath = process.env.PM_TEST_KILL_FAULT_FILE;
if (cfgPath) {
  const origKill = process.kill.bind(process);
  process.kill = function patchedKill(pid, signal) {
    try {
      if (existsSync(cfgPath)) {
        const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
        if (cfg.flagFile && existsSync(cfg.flagFile)) {
          const absPid = Math.abs(Number(pid));
          if (signal === "SIGCONT" && Array.isArray(cfg.blockSigcontPids) && cfg.blockSigcontPids.includes(absPid)) {
            const err = new Error("Simulated EPERM on SIGCONT");
            err.code = "EPERM";
            throw err;
          }
          if (signal === "SIGSTOP" && Array.isArray(cfg.blockSigstopPids) && cfg.blockSigstopPids.includes(absPid)) {
            const err = new Error("Simulated EPERM on SIGSTOP");
            err.code = "EPERM";
            throw err;
          }
        }
      }
    } catch (e) {
      if (e && e.code === "EPERM") throw e;
    }
    return origKill(pid, signal);
  };
}
`,
  );

  const childScript = h.writeScript(
    "child.mjs",
    `import { existsSync, writeFileSync } from "node:fs";
const [pidFile, relFile] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid), "utf8");
const t = setInterval(() => {
  if (existsSync(relFile)) {
    clearInterval(t);
    process.exit(0);
  }
}, 25);
`,
  );

  const mainScript = h.writeScript(
    "main.mjs",
    `import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const [mainPidFile, childScript, childPidFile, relFile] = process.argv.slice(2);
writeFileSync(mainPidFile, String(process.pid), "utf8");
const c = spawn(process.execPath, [childScript, childPidFile, relFile], { stdio: "ignore" });
const cClosed = new Promise((r) => c.on("close", r));
const t = setInterval(() => {
  if (existsSync(relFile)) {
    clearInterval(t);
    cClosed.then(() => {
      process.stdout.write("partial-resume-recovered\\n");
      process.exit(0);
    });
  }
}, 25);
`,
  );

  const faultEnv = {
    ...process.env,
    NODE_OPTIONS: `--import ${preloadPath}`,
    PM_TEST_KILL_FAULT_FILE: faultCfg,
  };

  const proc = h.spawnCli(
    [
      "run",
      "--cwd",
      h.cwd,
      "--out",
      outFile,
      "--control-dir",
      h.ctrlDir,
      "--",
      process.execPath,
      mainScript,
      mainPidFile,
      childScript,
      childPidFile,
      releaseFile,
    ],
    { env: faultEnv },
  );

  const mainPid = await waitFor(() => readPidFile(mainPidFile), { label: "main pid" });
  const childPid = await waitFor(() => readPidFile(childPidFile), { label: "child pid" });
  h.trackPid(mainPid);
  h.trackPid(childPid);
  const childStat = readProcStat(childPid);
  assert.ok(childStat?.startTime);

  // Hold succeeds cleanly
  const holdRes = await h.runCli(["control", "hold", "--dir", h.ctrlDir]);
  assert.equal(holdRes.code, 0, holdRes.stderr);
  const holdJson = parseSingleLineJson(holdRes.stdout, "hold ok");
  const originalPausedAt = holdJson.job.pausedAt;
  assert.ok(originalPausedAt);

  // Inject SIGCONT failure on childPid
  writeFileSync(
    faultCfg,
    JSON.stringify({ flagFile: faultFlag, blockSigcontPids: [childPid] }),
    "utf8",
  );
  writeFileSync(faultFlag, "1", "utf8");

  const failResume = await h.runCli(["control", "resume", "--dir", h.ctrlDir]);
  assert.equal(failResume.code, 1);
  assert.equal(parseCliError(failResume.stderr, "partial resume fail").code, "CANNOT_PAUSE");

  // Status must preserve original pausedAt, bump controlVersion, and include warning with childPid & startTime
  const warnSnap = parseSingleLineJson(
    (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
    "status after partial resume failure",
  );
  assertSnapshotShape(warnSnap, {
    mode: "run",
    state: "running",
    expectPausedJobs: new Set(["run"]),
  });
  assert.equal(warnSnap.jobs[0].pausedAt, originalPausedAt, "original pausedAt must be preserved");
  assert.ok(warnSnap.controlVersion > holdJson.controlVersion, "controlVersion must increment");
  assert.ok(warnSnap.warnings.length > 0, "warnings[] must be non-empty");
  assert.ok(
    warnSnap.warnings.some((w) => w.includes(String(childPid)) && w.includes(childStat.startTime)),
    `warnings[] must mention unresumed PID ${childPid} and startTime ${childStat.startTime}, got: ${JSON.stringify(warnSnap.warnings)}`,
  );
  assert.equal(isPidStopped(childPid), true, "childPid should still be stopped");

  // Remove fault flag and retry control resume -> succeeds and clears pausedAt
  rmSync(faultFlag, { force: true });
  const retryResume = await h.runCli(["control", "resume", "--dir", h.ctrlDir]);
  assert.equal(retryResume.code, 0, `retry resume failed: ${retryResume.stderr}`);
  const retryJson = parseSingleLineJson(retryResume.stdout, "retry resume ok");
  assertActionResultShape(retryJson, { action: "resume", expectPaused: false });
  assert.ok(retryJson.controlVersion > warnSnap.controlVersion);
  assert.equal(isPidStopped(childPid), false, "childPid should now be resumed");

  writeFileSync(releaseFile, "go", "utf8");
  const exit = await proc.exitPromise;
  assert.equal(exit.code, 0, exit.stderr);
  assert.equal(readFileSync(outFile, "utf8").trim(), "partial-resume-recovered");
});

test("Group 4.6: freeze failure + rollback resume failure (no pausedAt) returns CANNOT_PAUSE, omits pausedAt, records warnings[], preserves timeoutSeconds, and allows retry control resume without pausedAt", { skip: LINUX_ONLY_SKIP }, async (t) => {
  const preloadCode = `import { existsSync, readFileSync } from "node:fs";
const cfgPath = process.env.PM_TEST_KILL_FAULT_FILE;
if (cfgPath) {
  const origKill = process.kill.bind(process);
  process.kill = function patchedKill(pid, signal) {
    try {
      if (existsSync(cfgPath)) {
        const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
        if (cfg.flagFile && existsSync(cfg.flagFile)) {
          const absPid = Math.abs(Number(pid));
          if (signal === "SIGSTOP" && Array.isArray(cfg.blockSigstopPids) && cfg.blockSigstopPids.includes(absPid)) {
            const err = new Error("Simulated EPERM on SIGSTOP");
            err.code = "EPERM";
            throw err;
          }
          if (signal === "SIGCONT" && Array.isArray(cfg.blockSigcontPids) && cfg.blockSigcontPids.includes(absPid)) {
            const err = new Error("Simulated EPERM on SIGCONT");
            err.code = "EPERM";
            throw err;
          }
        }
      }
    } catch (e) {
      if (e && e.code === "EPERM") throw e;
    }
    return origKill(pid, signal);
  };
}
`;

  // Subtest A: retry control resume without pausedAt cleans up unresumed rollback handle
  await t.test("retry control resume cleans unresumed rollback handle without pausedAt", async (t2) => {
    const h = createHarness(t2);
    const preloadPath = h.writeScript("preload.mjs", preloadCode);
    const mainPidFile = join(h.root, "main.pid");
    const childAPidFile = join(h.root, "childA.pid");
    const childBPidFile = join(h.root, "childB.pid");
    const releaseFile = join(h.root, "release");
    const faultFlag = join(h.root, "fault.flag");
    const faultCfg = join(h.root, "fault.json");
    const outFile = join(h.outBase, "rollback-fail-retry.txt");

    const childScript = h.writeScript(
      "child.mjs",
      `import { existsSync, writeFileSync } from "node:fs";
const [pidFile, relFile] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid), "utf8");
const t = setInterval(() => {
  if (existsSync(relFile)) {
    clearInterval(t);
    process.exit(0);
  }
}, 25);
`,
    );

    const mainScript = h.writeScript(
      "main.mjs",
      `import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const [mainPidFile, childScript, aPidFile, bPidFile, relFile] = process.argv.slice(2);
writeFileSync(mainPidFile, String(process.pid), "utf8");
const a = spawn(process.execPath, [childScript, aPidFile, relFile], { stdio: "ignore" });
const aClosed = new Promise((r) => a.on("close", r));
// Wait briefly before spawning B so B has higher PID / comes after A in freeze pass
setTimeout(() => {
  const b = spawn(process.execPath, [childScript, bPidFile, relFile], { stdio: "ignore" });
  const bClosed = new Promise((r) => b.on("close", r));
  const t = setInterval(() => {
    if (existsSync(relFile)) {
      clearInterval(t);
      Promise.all([aClosed, bClosed]).then(() => {
        process.stdout.write("rollback-retried-ok\\n");
        process.exit(0);
      });
    }
  }, 25);
}, 60);
`,
    );

    const proc = h.spawnCli(
      [
        "run",
        "--cwd",
        h.cwd,
        "--out",
        outFile,
        "--control-dir",
        h.ctrlDir,
        "--",
        process.execPath,
        mainScript,
        mainPidFile,
        childScript,
        childAPidFile,
        childBPidFile,
        releaseFile,
      ],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import ${preloadPath}`,
          PM_TEST_KILL_FAULT_FILE: faultCfg,
        },
      },
    );

    const mainPid = await waitFor(() => readPidFile(mainPidFile), { label: "main pid" });
    const childAPid = await waitFor(() => readPidFile(childAPidFile), { label: "childA pid" });
    const childBPid = await waitFor(() => readPidFile(childBPidFile), { label: "childB pid" });
    h.trackPid(mainPid);
    h.trackPid(childAPid);
    h.trackPid(childBPid);

    const childAStat = readProcStat(childAPid);
    assert.ok(childAStat?.startTime);

    const beforeSnap = await waitForStatus(h, h.ctrlDir, (s) => s.jobs[0]?.state === "running", {
      label: "running before hold",
    });

    // Block SIGSTOP on childB (causes freeze failure after main & childA were frozen)
    // AND block SIGCONT on childA (causes rollback resume failure!)
    writeFileSync(
      faultCfg,
      JSON.stringify({
        flagFile: faultFlag,
        blockSigstopPids: [childBPid],
        blockSigcontPids: [childAPid],
      }),
      "utf8",
    );
    writeFileSync(faultFlag, "1", "utf8");

    const holdRes = await h.runCli(["control", "hold", "--dir", h.ctrlDir]);
    assert.equal(holdRes.code, 1);
    assert.equal(parseCliError(holdRes.stderr, "freeze+rollback fail").code, "CANNOT_PAUSE");

    // Must NOT write pausedAt; must increment controlVersion and record warnings[] with childAPid & startTime
    const afterFailSnap = parseSingleLineJson(
      (await h.runCli(["control", "status", "--dir", h.ctrlDir])).stdout,
      "status after freeze+rollback fail",
    );
    assertSnapshotShape(afterFailSnap, {
      mode: "run",
      state: "running",
      expectPausedJobs: new Set(),
    });
    assert.equal(Object.hasOwn(afterFailSnap.jobs[0], "pausedAt"), false, "MUST NOT write pausedAt when freeze failed");
    assert.ok(afterFailSnap.controlVersion > beforeSnap.controlVersion);
    assert.ok(
      afterFailSnap.warnings.some(
        (w) => w.includes(String(childAPid)) && w.includes(childAStat.startTime),
      ),
      `warnings[] must mention unresumed PID ${childAPid} & startTime ${childAStat.startTime}, got: ${JSON.stringify(afterFailSnap.warnings)}`,
    );
    assert.equal(isPidStopped(childAPid), true, "childA should still be frozen before retry resume");

    // Remove fault flag and call control resume EVEN THOUGH pausedAt is absent!
    rmSync(faultFlag, { force: true });
    const retryRes = await h.runCli(["control", "resume", "--dir", h.ctrlDir]);
    assert.equal(retryRes.code, 0, `retry resume without pausedAt failed: ${retryRes.stderr}`);
    const retryJson = parseSingleLineJson(retryRes.stdout, "retry resume without pausedAt");
    assertActionResultShape(retryJson, { action: "resume", expectPaused: false });
    assert.ok(retryJson.controlVersion > afterFailSnap.controlVersion);
    assert.equal(isPidStopped(childAPid), false, "childA must be resumed after retry");

    // Further resume now (handle cleared, no pausedAt) -> INVALID_STATE
    const extraResume = await h.runCli(["control", "resume", "--dir", h.ctrlDir]);
    assert.equal(extraResume.code, 1);
    assert.equal(parseCliError(extraResume.stderr, "extra resume").code, "INVALID_STATE");

    writeFileSync(releaseFile, "go", "utf8");
    const exit = await proc.exitPromise;
    assert.equal(exit.code, 0, exit.stderr);
    assert.equal(readFileSync(outFile, "utf8").trim(), "rollback-retried-ok");
  });

  // Subtest B: timeoutSeconds is NOT disarmed after freeze failure + rollback failure
  await t.test("freeze failure + rollback failure does not disarm timeoutSeconds", async (t2) => {
    const h = createHarness(t2);
    const preloadPath = h.writeScript("preload-t.mjs", preloadCode);
    const mainPidFile = join(h.root, "main.pid");
    const childAPidFile = join(h.root, "childA.pid");
    const childBPidFile = join(h.root, "childB.pid");
    const faultFlag = join(h.root, "fault.flag");
    const faultCfg = join(h.root, "fault.json");
    const outFile = join(h.outBase, "rollback-timeout.txt");

    const sleeper = h.writeScript(
      "sleep.mjs",
      `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], String(process.pid), "utf8");
setInterval(() => {}, 1000);
`,
    );
    const mainScript = h.writeScript(
      "main-t.mjs",
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const [mainPidFile, sleeper, aFile, bFile] = process.argv.slice(2);
writeFileSync(mainPidFile, String(process.pid), "utf8");
spawn(process.execPath, [sleeper, aFile], { stdio: "ignore" });
setTimeout(() => {
  spawn(process.execPath, [sleeper, bFile], { stdio: "ignore" });
}, 60);
setInterval(() => {}, 1000);
`,
    );

    const proc = h.spawnCli(
      [
        "run",
        "--cwd",
        h.cwd,
        "--out",
        outFile,
        "--timeout",
        "2",
        "--control-dir",
        h.ctrlDir,
        "--",
        process.execPath,
        mainScript,
        mainPidFile,
        sleeper,
        childAPidFile,
        childBPidFile,
      ],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import ${preloadPath}`,
          PM_TEST_KILL_FAULT_FILE: faultCfg,
        },
      },
    );

    const mainPid = await waitFor(() => readPidFile(mainPidFile), { label: "main pid" });
    const childAPid = await waitFor(() => readPidFile(childAPidFile), { label: "childA pid" });
    const childBPid = await waitFor(() => readPidFile(childBPidFile), { label: "childB pid" });
    h.trackPid(mainPid);
    h.trackPid(childAPid);
    h.trackPid(childBPid);

    writeFileSync(
      faultCfg,
      JSON.stringify({
        flagFile: faultFlag,
        blockSigstopPids: [childBPid],
        blockSigcontPids: [childAPid],
      }),
      "utf8",
    );
    writeFileSync(faultFlag, "1", "utf8");

    const holdRes = await h.runCli(["control", "hold", "--dir", h.ctrlDir]);
    assert.equal(holdRes.code, 1);
    assert.equal(parseCliError(holdRes.stderr, "freeze+rollback fail timeout case").code, "CANNOT_PAUSE");

    // Do NOT call resume; timeoutSeconds (2s) must still fire!
    rmSync(faultFlag, { force: true });
    const exit = await proc.exitPromise;
    assert.equal(exit.code, 2);
    const res = parseSingleLineJson(exit.stdout, "timeout result");
    assert.equal(res.reason, "timeout");
    await waitFor(() => !isPidAlive(mainPid) && !isPidAlive(childAPid) && !isPidAlive(childBPid), {
      timeoutMs: 4000,
      label: "all processes dead after timeout",
    });
  });
});

test("Group 4.7: simulated non-Linux platform returns CANNOT_PAUSE on running tasks (task keeps running) while jobs unstarted hold/resume works", async (t) => {
  const h = createHarness(t);
  const darwinPreload = h.writeScript(
    "fake-darwin.mjs",
    `Object.defineProperty(process, "platform", { value: "darwin", configurable: true });\n`,
  );
  const darwinEnv = {
    ...process.env,
    NODE_OPTIONS: `--import ${darwinPreload}`,
  };

  // Part A: run --control-dir on simulated darwin
  const workerScript = createTickWorkerScript(h);
  const runPidFile = join(h.root, "r.pid");
  const runTicks = join(h.root, "r.ticks");
  const runRel = join(h.root, "r.rel");
  const runCtrl = join(h.root, "run-darwin-ctrl");
  const runOut = join(h.outBase, "run-darwin.txt");

  const runProc = h.spawnCli(
    [
      "run",
      "--cwd",
      h.cwd,
      "--out",
      runOut,
      "--control-dir",
      runCtrl,
      "--",
      process.execPath,
      workerScript,
      runPidFile,
      runTicks,
      runRel,
      "darwin-run-ok",
    ],
    { env: darwinEnv },
  );

  const rPid = await waitFor(() => readPidFile(runPidFile), { label: "darwin run pid" });
  h.trackPid(rPid);

  const runSnap = await waitForStatus(
    h,
    runCtrl,
    (s) => s.state === "running" && s.jobs[0]?.state === "running",
    { env: darwinEnv, label: "darwin run status" },
  );
  assertSnapshotShape(runSnap, {
    mode: "run",
    state: "running",
    linuxStartTime: false,
    expectPausedJobs: new Set(),
  });

  const holdRun = await h.runCli(["control", "hold", "--dir", runCtrl], { env: darwinEnv });
  assert.equal(holdRun.code, 1);
  assert.equal(parseCliError(holdRun.stderr, "darwin run hold").code, "CANNOT_PAUSE");
  assert.equal(isPidStopped(rPid), false, "non-Linux worker must continue running");

  const ticksBefore = readTickCount(runTicks);
  await waitFor(() => readTickCount(runTicks) > ticksBefore + 1, { label: "darwin worker keeps ticking" });
  writeFileSync(runRel, "go", "utf8");
  assert.equal((await runProc.exitPromise).code, 0);
  assert.equal(readFileSync(runOut, "utf8").trim(), "darwin-run-ok");

  // Part B: jobs --control-dir on simulated darwin (running hold -> CANNOT_PAUSE; unstarted waiting hold/resume -> succeeds)
  const j1PidFile = join(h.root, "j1.pid");
  const j1Ticks = join(h.root, "j1.ticks");
  const j1Rel = join(h.root, "j1.rel");
  const quickScript = h.writeScript("q.mjs", `process.stdout.write("j2-ok\\n");\n`);
  const jobsFile = join(h.root, "darwin-jobs.json");
  const jobsOutDir = join(h.root, "darwin-jobs-out");
  const jobsCtrl = join(h.root, "jobs-darwin-ctrl");

  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        { name: "j1", cwd: h.cwd, command: [process.execPath, workerScript, j1PidFile, j1Ticks, j1Rel, "j1-ok"] },
        { name: "j2", cwd: h.cwd, command: [process.execPath, quickScript] },
      ],
    }),
  );

  const jobsProc = h.spawnCli(
    [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      jobsOutDir,
      "--concurrency",
      "1",
      "--control-dir",
      jobsCtrl,
    ],
    { env: darwinEnv },
  );

  const j1Pid = await waitFor(() => readPidFile(j1PidFile), { label: "darwin j1 pid" });
  h.trackPid(j1Pid);

  // Running j1 hold -> CANNOT_PAUSE
  const holdJ1 = await h.runCli(["control", "hold", "--dir", jobsCtrl, "--job", "j1"], { env: darwinEnv });
  assert.equal(holdJ1.code, 1);
  assert.equal(parseCliError(holdJ1.stderr, "darwin jobs running hold").code, "CANNOT_PAUSE");

  // Unstarted waiting j2 hold -> succeeds on non-Linux!
  const holdJ2 = await h.runCli(["control", "hold", "--dir", jobsCtrl, "--job", "j2"], { env: darwinEnv });
  assert.equal(holdJ2.code, 0, holdJ2.stderr);
  assert.equal(parseSingleLineJson(holdJ2.stdout, "darwin hold waiting j2").job.state, "held");

  // Unstarted held j2 resume -> succeeds on non-Linux!
  const resumeJ2 = await h.runCli(["control", "resume", "--dir", jobsCtrl, "--job", "j2"], { env: darwinEnv });
  assert.equal(resumeJ2.code, 0, resumeJ2.stderr);
  assert.equal(parseSingleLineJson(resumeJ2.stdout, "darwin resume held j2").job.state, "waiting");

  writeFileSync(j1Rel, "go", "utf8");
  assert.equal((await jobsProc.exitPromise).code, 0);
});

// ============================================================================
// Group 5: 零回归
// ============================================================================

test("Group 5.1: without --control-dir / controlDir, run & jobs preserve output, exit code, files and create no control artifacts", async (t) => {
  const h = createHarness(t);
  const outFile = join(h.outBase, "plain-run.txt");

  // CLI run without --control-dir
  const runRes = await h.runCli([
    "run",
    "--cwd",
    h.cwd,
    "--out",
    outFile,
    "--",
    process.execPath,
    "-e",
    "process.stdout.write('plain-run-output\\n')",
  ]);
  assert.equal(runRes.code, 0, runRes.stderr);
  const runJson = parseSingleLineJson(runRes.stdout, "plain run stdout");
  assert.equal(runJson.ok, true);
  assert.equal(runJson.reason, null);
  assert.equal(runJson.exitCode, 0);
  assert.equal(readFileSync(outFile, "utf8"), "plain-run-output\n");
  assert.equal(existsSync(h.ctrlDir), false);
  assert.deepEqual(readdirSync(h.outBase), ["plain-run.txt"]);

  // CLI jobs without --control-dir
  const jobsFile = join(h.root, "plain-jobs.json");
  const jobsOutDir = join(h.root, "plain-jobs-out");
  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        { name: "first", cwd: h.cwd, command: [process.execPath, "-e", "process.stdout.write('one\\n')"] },
        { name: "second", cwd: h.cwd, command: [process.execPath, "-e", "process.stdout.write('two\\n')"] },
      ],
    }),
  );

  const jobsRes = await h.runCli(["jobs", "--file", jobsFile, "--out-dir", jobsOutDir]);
  assert.equal(jobsRes.code, 0, jobsRes.stderr);
  const { items: jobItems, summary: jobsSummary } = parseJobsStdout(jobsRes.stdout, "plain jobs summary");
  assert.equal(jobItems.length, 2);
  assert.equal(jobsSummary.rounds, 1);
  assert.equal(jobsSummary.completed, 2);
  assert.equal(jobsSummary.failed, 0);
  assert.deepEqual(readdirSync(jobsOutDir).sort(), ["results.jsonl", "round-1"]);
  assert.equal(readFileSync(join(jobsOutDir, "round-1", "first.txt"), "utf8"), "one\n");
  assert.equal(readFileSync(join(jobsOutDir, "round-1", "second.txt"), "utf8"), "two\n");
  assert.equal(existsSync(join(jobsOutDir, "control.json")), false);
  assert.equal(existsSync(join(jobsOutDir, "lock")), false);

  // Programmatic API runJobs without controlDir
  const apiOutDir = join(h.root, "api-jobs-out");
  const apiResult = await runJobs(
    {
      jobs: [
        { name: "api-job", cwd: h.cwd, command: [process.execPath, "-e", "process.stdout.write('api\\n')"] },
      ],
    },
    { outDir: apiOutDir },
  );
  assert.deepEqual(apiResult, {
    summary: { rounds: 1, completed: 1, failed: 0, stoppedBy: "repeat" },
  });
  assert.deepEqual(readdirSync(apiOutDir).sort(), ["results.jsonl", "round-1"]);
  assert.equal(existsSync(join(apiOutDir, "control.json")), false);
});

test("Group 5.2: headless-cli.js --help matches T-086 §1.2 contract", async (t) => {
  const h = createHarness(t);
  const res = await h.runCli(["--help"]);
  assert.equal(res.code, 0, res.stderr);
  const help = parseSingleLineJson(res.stdout, "--help");

  assert.match(help.usage, /<run\|node-prompt\|jobs\|queue\|control>/);
  assert.ok(Array.isArray(help.commands.run) && help.commands.run.length >= 4);
  for (const line of help.commands.run) {
    assert.ok(
      line.includes("[--control-dir DIR]"),
      `run help line missing [--control-dir DIR]: ${line}`,
    );
  }
  assert.ok(
    help.commands.jobs.includes("[--control-dir DIR]"),
    `jobs help missing [--control-dir DIR]: ${help.commands.jobs}`,
  );
  assert.deepEqual(help.commands.control, [
    "control status --dir DIR",
    "control hold --dir DIR [--job NAME]",
    "control resume --dir DIR [--job NAME]",
  ]);
  for (const qLine of help.commands.queue) {
    assert.equal(
      qLine.includes("not run/jobs"),
      false,
      `queue help must not contain stale 'not run/jobs': ${qLine}`,
    );
  }
});
