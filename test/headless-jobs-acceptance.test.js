process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "headless dispatch, sandbox and pause are not part of the Windows core scope");
import { validateJobs } from "../src/headless-jobs.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const headlessCli = fileURLToPath(
  new URL("../src/headless-cli.js", import.meta.url),
);

function temporaryDirectory(t, prefix = "pm-headless-jobs-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function runNode(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 15000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function spawnNode(script, args, options = {}) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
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
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error(`child process exceeded ${options.timeout ?? 15000}ms`));
    }, options.timeout ?? 15000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ status: code, signal, stdout, stderr });
    });
  });
  return { child, result };
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function parseJsonLines(text) {
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function parseError(stderr) {
  const lines = parseJsonLines(stderr);
  assert.equal(lines.length, 1);
  return lines[0].error;
}

function listFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).sort();
}

async function waitUntil(predicate, timeoutMs, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      try {
        const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(" ");
        if (fields[2] === "Z") return false;
      } catch {}
    }
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

function assertPrivateFile(path) {
  assert.equal(statSync(path).mode & 0o777, 0o600, path);
}

function readResults(outDir) {
  const path = join(outDir, "results.jsonl");
  const results = parseJsonLines(readFileSync(path, "utf8"));
  assertPrivateFile(path);
  return results;
}

function resultsFileContains(path, predicate) {
  if (!existsSync(path)) return false;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      if (predicate(JSON.parse(line))) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function assertJobResultShape(value) {
  const stdoutFields = Object.hasOwn(value, "stdoutBytes")
    ? ["stdoutBytes", "stdoutTruncated"]
    : [];
  assert.deepEqual(Object.keys(value).sort(), [
    "durationMs",
    "exitCode",
    "model",
    "name",
    "ok",
    "out",
    "reason",
    "round",
    "signal",
    ...stdoutFields,
    "usage",
  ].sort());
  if (stdoutFields.length > 0) {
    assert.equal(Number.isSafeInteger(value.stdoutBytes) && value.stdoutBytes >= 0, true);
    assert.equal(typeof value.stdoutTruncated, "boolean");
  }
  assert.equal(Number.isInteger(value.round) && value.round >= 1, true);
  assert.equal(typeof value.name, "string");
  assert.equal(typeof value.ok, "boolean");
  assert.equal(typeof value.durationMs, "number");
  assert.equal(Object.hasOwn(value, "text"), false);
}

function splitStdout(stdout) {
  const lines = parseJsonLines(stdout);
  assert.ok(lines.length >= 1);
  const final = lines.at(-1);
  assert.deepEqual(Object.keys(final), ["summary"]);
  const results = lines.slice(0, -1);
  for (const result of results) assertJobResultShape(result);
  return { results, summary: final.summary };
}

function writeProcessTreeScripts(directory, prefix) {
  const grandchild = join(directory, `${prefix}-grandchild.mjs`);
  const parent = join(directory, `${prefix}-parent.mjs`);
  writeFileSync(
    grandchild,
    `
      import { writeFileSync } from "node:fs";
      writeFileSync(process.argv[2], String(process.pid));
      setInterval(() => {}, 1000);
    `,
  );
  writeFileSync(
    parent,
    `
      import { spawn } from "node:child_process";
      import { existsSync, writeFileSync } from "node:fs";
      const child = spawn(process.execPath, [process.argv[2], process.argv[3]], {
        stdio: "ignore",
      });
      const deadline = Date.now() + 3000;
      while (!existsSync(process.argv[3]) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      writeFileSync(process.argv[4], JSON.stringify({
        parent: process.pid,
        grandchild: child.pid,
      }));
      process.stdout.write("started");
      setInterval(() => {}, 1000);
    `,
  );
  return { parent, grandchild };
}

test("validateJobs is closed and the CLI validates every job before any process starts", (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const promptFile = join(directory, "prompt.txt");
  const marker = join(directory, "must-not-run");
  const script = join(directory, "marker.mjs");
  const validJobsFile = join(directory, "valid-jobs.json");
  mkdirSync(work);
  writeFileSync(promptFile, "prompt");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");`,
  );

  const validJob = {
    name: "valid-job",
    command: [process.execPath, script],
    cwd: "work",
    promptFile: "prompt.txt",
    timeoutSeconds: 0,
  };
  assert.doesNotThrow(() =>
    validateJobs({ jobs: [validJob] }, { baseDir: directory }),
  );
  assert.doesNotThrow(() =>
    validateJobs(
      {
        jobs: [
          {
            name: "pi-job",
            cli: "pi",
            model: "provider/model",
            mode: "read-only",
            sandbox: "none",
            cwd: "work",
            promptFile: "prompt.txt",
            timeoutSeconds: 0,
          },
        ],
      },
      { baseDir: directory },
    ),
  );

  const invalidValues = [
    {},
    { jobs: [] },
    { jobs: [validJob], extra: true },
    { jobs: [{ ...validJob, name: "UPPER" }] },
    { jobs: [validJob, { ...validJob }] },
    { jobs: [{ ...validJob, prompt: "also present" }] },
    { jobs: [{ ...validJob, cli: "pi" }] },
    { jobs: [{ ...validJob, unknown: true }] },
  ];
  for (const value of invalidValues) {
    assert.throws(
      () => validateJobs(value, { baseDir: directory }),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }

  writeJson(validJobsFile, { jobs: [validJob] });
  const invalidJobsFile = join(directory, "invalid-jobs.json");
  writeJson(invalidJobsFile, {
    jobs: [
      {
        name: "first-would-run",
        command: [process.execPath, script],
        cwd: "work",
      },
      {
        name: "invalid-mixed-shape",
        command: [process.execPath, script],
        cwd: "work",
        model: "provider/model",
      },
    ],
  });

  const invalidOut = join(directory, "invalid-out");
  const invalid = runNode(headlessCli, [
    "jobs",
    "--file",
    invalidJobsFile,
    "--out-dir",
    invalidOut,
  ]);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.equal(parseError(invalid.stderr).code, "INVALID_ARGUMENT");
  assert.equal(existsSync(marker), false);

  const parserErrors = [
    ["jobs", "--file", validJobsFile, "--out-dir", join(directory, "out-a"), "--concurrency", "0"],
    ["jobs", "--file", validJobsFile, "--out-dir", join(directory, "out-b"), "--repeat", "-1"],
    ["jobs", "--file", validJobsFile, "--out-dir", join(directory, "out-c"), "--unknown"],
    ["jobs", "--file", validJobsFile, "--file", validJobsFile, "--out-dir", join(directory, "out-d")],
    ["jobs", "--file", validJobsFile, "--out-dir"],
    ["jobs", "--file", validJobsFile, "--out-dir", join(work, "inside")],
  ];
  for (const args of parserErrors) {
    const result = runNode(headlessCli, args);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(parseError(result.stderr).code, "INVALID_ARGUMENT");
    assert.equal(existsSync(marker), false);
  }

  const existingOut = join(directory, "existing-out");
  mkdirSync(existingOut);
  const existing = runNode(headlessCli, [
    "jobs",
    "--file",
    validJobsFile,
    "--out-dir",
    existingOut,
  ]);
  assert.equal(existing.status, 1);
  assert.equal(parseError(existing.stderr).code, "INVALID_ARGUMENT");
  assert.equal(existsSync(marker), false);
});

test("jobs concurrency overlaps work and never exceeds the configured bound", { timeout: 15000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const state = join(directory, "state");
  const active = join(state, "active");
  const started = join(state, "started");
  const release = join(state, "release");
  const done = join(state, "done");
  const overflow = join(state, "overflow");
  const script = join(directory, "bounded.mjs");
  const jobsFile = join(directory, "jobs.json");
  const outDir = join(directory, "out");
  for (const path of [work, active, started, release, done]) {
    mkdirSync(path, { recursive: true });
  }
  writeFileSync(
    script,
    `
      import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      const [state, name] = process.argv.slice(2);
      const active = join(state, "active");
      writeFileSync(join(active, name), String(process.pid));
      writeFileSync(join(state, "started", name), "started");
      if (readdirSync(active).length > 2) writeFileSync(join(state, "overflow"), "overflow");
      while (!existsSync(join(state, "release", name))) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      rmSync(join(active, name), { force: true });
      writeFileSync(join(state, "done", name), "done");
      process.stdout.write(name);
    `,
  );
  const names = ["job-a", "job-b", "job-c"];
  writeJson(jobsFile, {
    jobs: names.map((name) => ({
      name,
      command: [process.execPath, script, state, name],
      cwd: work,
      timeoutSeconds: 5,
    })),
  });

  const running = spawnNode(
    headlessCli,
    ["jobs", "--file", jobsFile, "--out-dir", outDir, "--concurrency", "2"],
    { timeout: 12000 },
  );
  t.after(() => {
    try {
      running.child.kill("SIGKILL");
    } catch {}
  });

  assert.equal(
    await waitUntil(() => listFiles(active).length >= 2, 3000),
    true,
    "two jobs must be active together",
  );
  assert.equal(listFiles(active).length, 2);
  assert.equal(listFiles(started).length, 2);
  await waitUntil(() => existsSync(overflow) || listFiles(started).length > 2, 500);
  assert.equal(existsSync(overflow), false);
  assert.equal(listFiles(started).length, 2, "a third job must remain queued");

  const firstReleased = listFiles(active)[0];
  writeFileSync(join(release, firstReleased), "release");
  assert.equal(
    await waitUntil(
      () =>
        existsSync(join(done, firstReleased)) &&
        listFiles(started).length === 3 &&
        listFiles(active).length === 2,
      3000,
    ),
    true,
    "the queued job must start while the other original job is still active",
  );
  assert.equal(existsSync(overflow), false);
  for (const name of names) writeFileSync(join(release, name), "release");

  const result = await running.result;
  assert.equal(result.status, 0, result.stderr);
  const { results, summary } = splitStdout(result.stdout);
  assert.equal(results.length, 3);
  assert.deepEqual(summary, {
    rounds: 1,
    completed: 3,
    failed: 0,
    stoppedBy: "repeat",
  });
  assert.deepEqual(listFiles(active), []);
  assert.equal(existsSync(overflow), false);
  assertPosixMode(statSync(outDir).mode, 0o700);

  const persisted = readResults(outDir);
  assert.deepEqual(persisted, results);
  for (const name of names) {
    const output = join(outDir, "round-1", `${name}.txt`);
    assert.equal(readFileSync(output, "utf8"), name);
    assertPrivateFile(output);
    const record = results.find((entry) => entry.name === name);
    assert.equal(record.round, 1);
    assert.equal(record.ok, true);
    assert.equal(record.reason, null);
    assert.equal(record.out, output);
  }
});

test("repeat runs complete rounds and interval delays the next round", { timeout: 15000 }, (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const script = join(directory, "repeat.mjs");
  const countFile = join(directory, "count.txt");
  const timesFile = join(directory, "times.txt");
  const jobsFile = join(directory, "jobs.json");
  const outDir = join(directory, "out");
  mkdirSync(work);
  writeFileSync(countFile, "0");
  writeFileSync(timesFile, "");
  writeFileSync(
    script,
    `
      import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
      const count = Number(readFileSync(process.argv[2], "utf8")) + 1;
      writeFileSync(process.argv[2], String(count));
      appendFileSync(process.argv[3], process.hrtime.bigint().toString() + "\\n");
      process.stdout.write("run-" + count);
    `,
  );
  writeJson(jobsFile, {
    jobs: [
      {
        name: "repeat-job",
        command: [process.execPath, script, countFile, timesFile],
        cwd: work,
        timeoutSeconds: 5,
      },
    ],
  });

  const result = runNode(
    headlessCli,
    [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--repeat",
      "2",
      "--interval",
      "1",
    ],
    { timeout: 12000 },
  );
  assert.equal(result.status, 0, result.stderr);
  const { results, summary } = splitStdout(result.stdout);
  assert.equal(readFileSync(countFile, "utf8"), "2");
  const times = readFileSync(timesFile, "utf8")
    .trim()
    .split("\n")
    .map((value) => BigInt(value));
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 900_000_000n, "the one-second interval must be observable");
  assert.deepEqual(summary, {
    rounds: 2,
    completed: 2,
    failed: 0,
    stoppedBy: "repeat",
  });
  assert.equal(results.length, 2);
  assert.equal(readFileSync(join(outDir, "round-1", "repeat-job.txt"), "utf8"), "run-1");
  assert.equal(readFileSync(join(outDir, "round-2", "repeat-job.txt"), "utf8"), "run-2");
  assert.deepEqual(readResults(outDir), results);
});

test("max-time can stop repeat zero between rounds without manufacturing a task failure", { timeout: 10000 }, (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const script = join(directory, "quick.mjs");
  const jobsFile = join(directory, "jobs.json");
  const outDir = join(directory, "out");
  mkdirSync(work);
  writeFileSync(script, 'process.stdout.write("quick");\n');
  writeJson(jobsFile, {
    jobs: [
      {
        name: "quick-job",
        command: [process.execPath, script],
        cwd: work,
        timeoutSeconds: 5,
      },
    ],
  });

  const result = runNode(
    headlessCli,
    [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--repeat",
      "0",
      "--interval",
      "10",
      "--max-time",
      "2",
    ],
    { timeout: 8000 },
  );
  assert.equal(result.status, 0, result.stderr);
  const { results, summary } = splitStdout(result.stdout);
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.deepEqual(summary, {
    rounds: 1,
    completed: 1,
    failed: 0,
    stoppedBy: "max-time",
  });
  assert.deepEqual(readResults(outDir), results);
});

test("promptFile is resolved relative to the jobs file, reread each round, and can become unreadable", (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const script = join(directory, "prompt.mjs");
  const promptFile = join(directory, "prompt.txt");
  const countFile = join(directory, "count.txt");
  const jobsFile = join(directory, "jobs.json");
  const outDir = join(directory, "out");
  mkdirSync(work);
  writeFileSync(promptFile, "first prompt");
  writeFileSync(countFile, "0");
  writeFileSync(
    script,
    `
      import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
      let stdin = "";
      for await (const chunk of process.stdin) stdin += chunk;
      const count = Number(readFileSync(process.argv[2], "utf8")) + 1;
      writeFileSync(process.argv[2], String(count));
      if (count === 1) writeFileSync(process.argv[3], "second prompt");
      if (count === 2) unlinkSync(process.argv[3]);
      process.stdout.write(stdin);
    `,
  );
  writeJson(jobsFile, {
    jobs: [
      {
        name: "prompt-job",
        command: [process.execPath, script, countFile, promptFile],
        cwd: "work",
        promptFile: "prompt.txt",
        timeoutSeconds: 5,
      },
    ],
  });

  const result = runNode(headlessCli, [
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    outDir,
    "--repeat",
    "3",
  ]);
  assert.equal(result.status, 2, result.stderr);
  const { results, summary } = splitStdout(result.stdout);
  assert.equal(readFileSync(countFile, "utf8"), "2");
  assert.deepEqual(summary, {
    rounds: 3,
    completed: 2,
    failed: 1,
    stoppedBy: "repeat",
  });
  assert.deepEqual(
    results.map(({ round, ok, reason }) => ({ round, ok, reason })),
    [
      { round: 1, ok: true, reason: null },
      { round: 2, ok: true, reason: null },
      { round: 3, ok: false, reason: "prompt_unreadable" },
    ],
  );
  assert.equal(readFileSync(join(outDir, "round-1", "prompt-job.txt"), "utf8"), "first prompt");
  assert.equal(readFileSync(join(outDir, "round-2", "prompt-job.txt"), "utf8"), "second prompt");
  assert.equal(readFileSync(join(outDir, "round-3", "prompt-job.txt"), "utf8"), "");
  for (let round = 1; round <= 3; round += 1) {
    assertPrivateFile(join(outDir, `round-${round}`, "prompt-job.txt"));
  }
  assert.deepEqual(readResults(outDir), results);
});

test("stop-on-fail starts no new jobs while allowing already-running jobs to finish", { timeout: 15000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const script = join(directory, "stop-on-fail.mjs");
  const heldReady = join(directory, "held-ready");
  const heldRelease = join(directory, "held-release");
  const lateMarker = join(directory, "late-started");
  const jobsFile = join(directory, "jobs.json");
  const outDir = join(directory, "out");
  mkdirSync(work);
  writeFileSync(
    script,
    `
      import { existsSync, writeFileSync } from "node:fs";
      const [mode, ready, release, late] = process.argv.slice(2);
      if (mode === "held") {
        writeFileSync(ready, "ready");
        while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 10));
        process.stdout.write("held completed");
      } else if (mode === "fail") {
        while (!existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 10));
        process.stdout.write("failed output");
        process.exitCode = 7;
      } else {
        writeFileSync(late, "started");
        process.stdout.write("late output");
      }
    `,
  );
  writeJson(jobsFile, {
    jobs: [
      {
        name: "fail-first",
        command: [process.execPath, script, "fail", heldReady, heldRelease, lateMarker],
        cwd: work,
        timeoutSeconds: 5,
      },
      {
        name: "already-running",
        command: [process.execPath, script, "held", heldReady, heldRelease, lateMarker],
        cwd: work,
        timeoutSeconds: 5,
      },
      {
        name: "must-not-start",
        command: [process.execPath, script, "late", heldReady, heldRelease, lateMarker],
        cwd: work,
        timeoutSeconds: 5,
      },
    ],
  });

  const running = spawnNode(
    headlessCli,
    [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--concurrency",
      "2",
      "--stop-on-fail",
    ],
    { timeout: 12000 },
  );
  t.after(() => {
    try {
      running.child.kill("SIGKILL");
    } catch {}
  });
  assert.equal(await waitUntil(() => existsSync(heldReady), 3000), true);
  assert.equal(
    await waitUntil(
      () =>
        resultsFileContains(
          join(outDir, "results.jsonl"),
          (entry) => entry.name === "fail-first",
        ),
      3000,
    ),
    true,
  );
  assert.equal(existsSync(lateMarker), false);
  writeFileSync(heldRelease, "release");

  const result = await running.result;
  assert.equal(result.status, 2, result.stderr);
  const { results, summary } = splitStdout(result.stdout);
  assert.deepEqual(
    results.map(({ name, ok, reason }) => ({ name, ok, reason })).sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: "already-running", ok: true, reason: null },
      { name: "fail-first", ok: false, reason: "exit_nonzero" },
    ],
  );
  assert.deepEqual(summary, {
    rounds: 0,
    completed: 1,
    failed: 1,
    stoppedBy: "fail",
  });
  assert.equal(existsSync(lateMarker), false);
  assert.equal(existsSync(join(outDir, "round-1", "must-not-start.txt")), false);
  assert.equal(readFileSync(join(outDir, "round-1", "fail-first.txt"), "utf8"), "failed output");
  assert.equal(readFileSync(join(outDir, "round-1", "already-running.txt"), "utf8"), "held completed");
  assert.deepEqual(readResults(outDir), results);
});

test("repeat zero is stopped by max-time, records the stopped job, and leaves no child processes", { timeout: 15000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group signalling is required by this contract");
    return;
  }
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const pidFile = join(directory, "pids.json");
  const grandchildReady = join(directory, "grandchild-ready");
  const jobsFile = join(directory, "jobs.json");
  const outDir = join(directory, "out");
  mkdirSync(work);
  const scripts = writeProcessTreeScripts(directory, "max-time");
  writeJson(jobsFile, {
    jobs: [
      {
        name: "long-job",
        command: [process.execPath, scripts.parent, scripts.grandchild, grandchildReady, pidFile],
        cwd: work,
        timeoutSeconds: 0,
      },
    ],
  });

  const result = runNode(
    headlessCli,
    [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--repeat",
      "0",
      "--max-time",
      "1",
    ],
    { timeout: 12000 },
  );
  assert.equal(result.status, 2, result.stderr);
  assert.equal(existsSync(pidFile), true);
  const pids = JSON.parse(readFileSync(pidFile, "utf8"));
  t.after(() => {
    for (const pid of [pids.parent, pids.grandchild]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  });
  const { results, summary } = splitStdout(result.stdout);
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].reason, "stopped");
  assert.deepEqual(summary, {
    rounds: 0,
    completed: 0,
    failed: 1,
    stoppedBy: "max-time",
  });
  assert.equal(readFileSync(join(outDir, "round-1", "long-job.txt"), "utf8"), "started");
  assert.deepEqual(readResults(outDir), results);
  assert.equal(
    await waitUntil(
      () => !processExists(pids.parent) && !processExists(pids.grandchild),
      3000,
    ),
    true,
    "max-time must leave no command descendants",
  );
});

test("repeat zero handles SIGINT by writing results and summary before exit with no leftover children", { timeout: 15000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX signal and process-group semantics are required by this contract");
    return;
  }
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const pidFile = join(directory, "pids.json");
  const grandchildReady = join(directory, "grandchild-ready");
  const jobsFile = join(directory, "jobs.json");
  const outDir = join(directory, "out");
  mkdirSync(work);
  const scripts = writeProcessTreeScripts(directory, "signal");
  writeJson(jobsFile, {
    jobs: [
      {
        name: "signal-job",
        command: [process.execPath, scripts.parent, scripts.grandchild, grandchildReady, pidFile],
        cwd: work,
        timeoutSeconds: 0,
      },
    ],
  });

  const running = spawnNode(
    headlessCli,
    ["jobs", "--file", jobsFile, "--out-dir", outDir, "--repeat", "0"],
    { timeout: 12000 },
  );
  t.after(() => {
    try {
      running.child.kill("SIGKILL");
    } catch {}
  });
  assert.equal(await waitUntil(() => existsSync(pidFile), 3000), true);
  const pids = JSON.parse(readFileSync(pidFile, "utf8"));
  t.after(() => {
    for (const pid of [pids.parent, pids.grandchild]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  });
  running.child.kill("SIGINT");
  const result = await running.result;
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.signal, null);
  const { results, summary } = splitStdout(result.stdout);
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].reason, "stopped");
  assert.deepEqual(summary, {
    rounds: 0,
    completed: 0,
    failed: 1,
    stoppedBy: "signal",
  });
  assert.deepEqual(readResults(outDir), results);
  assert.equal(
    await waitUntil(
      () => !processExists(pids.parent) && !processExists(pids.grandchild),
      3000,
    ),
    true,
    "SIGINT must leave no command descendants",
  );
});
