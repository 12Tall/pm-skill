process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "headless dispatch, sandbox and pause are not part of the Windows core scope");
import { fileURLToPath } from "node:url";
import { run as runCli } from "../src/headless-cli.js";
import { runJobs, validateJobs } from "../src/headless-jobs.js";

const headlessCli = fileURLToPath(new URL("../src/headless-cli.js", import.meta.url));

function temporaryDirectory(t, prefix = "pm-headless-jobs-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function job(cwd, name, overrides = {}) {
  return {
    name,
    command: [process.execPath, name],
    cwd,
    timeoutSeconds: 0,
    ...overrides,
  };
}

function workerResult(overrides = {}) {
  return {
    ok: true,
    reason: null,
    text: "ok",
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

function stoppedResult() {
  return workerResult({
    ok: false,
    reason: "stopped",
    text: "partial",
    exitCode: null,
    signal: "SIGTERM",
  });
}

function lines(path) {
  const text = readFileSync(path, "utf8");
  return text.length === 0
    ? []
    : text.trimEnd().split("\n").map((line) => JSON.parse(line));
}

async function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

test("validateJobs resolves relative paths, supports promptFile, and rejects the whole invalid batch", (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const promptFile = join(base, "prompt.txt");
  mkdirSync(cwd);
  writeFileSync(promptFile, "first prompt");

  const checked = validateJobs(
    {
      jobs: [
        {
          name: "one",
          command: [process.execPath, "worker.mjs", "{prompt}"],
          cwd: "work",
          promptFile: "prompt.txt",
        },
      ],
    },
    { baseDir: base },
  );
  assert.deepEqual(checked, {
    jobs: [
      {
        name: "one",
        command: [process.execPath, "worker.mjs", "{prompt}"],
        cwd,
        timeoutSeconds: 1800,
        promptFile,
      },
    ],
  });

  assert.throws(
    () =>
      validateJobs(
        { jobs: [job(cwd, "duplicate"), job(cwd, "duplicate")] },
        { baseDir: base },
      ),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.throws(
    () =>
      validateJobs(
        { jobs: [{ ...job(cwd, "one"), unexpected: true }] },
        { baseDir: base },
      ),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("runJobs repeats complete rounds, rereads prompt files, and streams private outputs", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const promptFile = join(base, "prompt.txt");
  const outDir = join(base, "out");
  mkdirSync(cwd);
  writeFileSync(promptFile, "round one");
  const jobs = validateJobs(
    {
      jobs: [
        {
          name: "reader",
          command: [process.execPath, "worker.mjs"],
          cwd,
          promptFile,
        },
      ],
    },
    { baseDir: base },
  );
  const observed = [];
  let sleepCalls = 0;
  const report = await runJobs(
    jobs,
    {
      outDir,
      repeat: 2,
      intervalSeconds: 1,
      onResult: (entry) => observed.push(entry),
    },
    {
      now: () => 0,
      sleep: async () => {
        sleepCalls += 1;
        writeFileSync(promptFile, "round two");
      },
      runWorker: async (task) => workerResult({ text: task.prompt }),
    },
  );

  assert.deepEqual(report, {
    summary: { rounds: 2, completed: 2, failed: 0, stoppedBy: "repeat" },
  });
  assert.equal(readFileSync(join(outDir, "round-1", "reader.txt"), "utf8"), "round one");
  assert.equal(readFileSync(join(outDir, "round-2", "reader.txt"), "utf8"), "round two");
  assertPosixMode(statSync(outDir).mode, 0o700);
  assertPosixMode(statSync(join(outDir, "results.jsonl")).mode, 0o600);
  assertPosixMode(statSync(join(outDir, "round-1", "reader.txt")).mode, 0o600);
  assert.equal(lines(join(outDir, "results.jsonl")).length, 2);
  assert.equal(observed.length, 2);
  assert.equal(sleepCalls, 1);
});

test("runJobs writes a private tailed stderr sidecar without changing result fields", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const outDir = join(base, "out");
  mkdirSync(cwd);
  const jobs = validateJobs(
    { jobs: [job(cwd, "failed")] },
    { baseDir: base },
  );
  const stderr = `discarded-prefix-${"e".repeat(4500)}`;
  const report = await runJobs(
    jobs,
    { outDir },
    {
      runWorker: async () =>
        workerResult({
          ok: false,
          reason: "exit_nonzero",
          text: "partial output",
          stderr,
          exitCode: 7,
        }),
    },
  );

  assert.deepEqual(report.summary, {
    rounds: 1,
    completed: 0,
    failed: 1,
    stoppedBy: "repeat",
  });
  const stderrOut = join(outDir, "round-1", "failed.stderr.txt");
  assert.equal(readFileSync(stderrOut, "utf8"), stderr.slice(-4000));
  assertPosixMode(statSync(stderrOut).mode, 0o600);
  const [entry] = lines(join(outDir, "results.jsonl"));
  assert.equal(Object.hasOwn(entry, "stderr"), false);
  assert.equal(entry.reason, "exit_nonzero");
});

test("jobs passes a linked worktree common Git directory into the shared sandbox launch", { timeout: 10000 }, (t) => {
  if (process.platform === "win32") {
    t.skip("the headless sandbox contract is Linux-specific");
    return;
  }
  const base = temporaryDirectory(t);
  const bin = join(base, "bin");
  const cwd = join(base, "work");
  const common = join(base, "git-common");
  const jobsFile = join(base, "jobs.json");
  const outDir = join(base, "out");
  const recordedArgs = join(base, "bwrap-args.json");
  mkdirSync(bin);
  mkdirSync(cwd);
  mkdirSync(common);
  writeFileSync(join(cwd, ".git"), "gitdir: synthetic\n");

  const git = join(bin, "git");
  writeFileSync(
    git,
    `#!${process.execPath}\nprocess.stdout.write(process.env.FAKE_COMMON_GIT + "\\n");\n`,
  );
  chmodSync(git, 0o755);
  const pi = join(bin, "pi");
  writeFileSync(
    pi,
    `#!${process.execPath}\nif (process.argv[2] === "--help") { process.stdout.write("  --mode  description\\n  --model  description\\n  --thinking  description\\n  --tools  description\\n  --no-session  description\\n  --no-extensions  description\\n  --no-skills  description\\n  --no-prompt-templates  description\\n  --no-mcp  description\\n  --no-approve  description\\n"); process.exit(0); }\n`,
    { mode: 0o755 },
  );
  chmodSync(pi, 0o755);
  const bwrap = join(bin, "bwrap");
  writeFileSync(
    bwrap,
    `#!${process.execPath}\n` +
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync(process.env.FAKE_BWRAP_ARGS, JSON.stringify(process.argv.slice(2)));',
        'const records = [',
        '  { type: "agent_start" },',
        '  { type: "message_end", message: { role: "assistant", provider: "fake", model: "model", stopReason: "stop", content: [{ type: "text", text: "sandboxed" }], usage: {} } },',
        '  { type: "agent_settled", aborted: false },',
        '];',
        'process.stdout.write(records.map(JSON.stringify).join("\\n") + "\\n");',
        '',
      ].join("\n"),
  );
  chmodSync(bwrap, 0o755);
  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        {
          name: "sandboxed",
          cli: "pi",
          model: "fake/model",
          mode: "read-only",
          sandbox: "bwrap",
          cwd,
          prompt: "inspect",
          timeoutSeconds: 5,
        },
      ],
    }),
  );

  const result = spawnSync(
    process.execPath,
    [headlessCli, "jobs", "--file", jobsFile, "--out-dir", outDir],
    {
      encoding: "utf8",
      timeout: 8000,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        FAKE_COMMON_GIT: common,
        FAKE_BWRAP_ARGS: recordedArgs,
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const argv = JSON.parse(readFileSync(recordedArgs, "utf8"));
  const resolvedCommon = realpathSync(common);
  assert.equal(
    argv.some(
      (value, index) =>
        value === "--ro-bind" &&
        argv[index + 1] === resolvedCommon &&
        argv[index + 2] === resolvedCommon,
    ),
    true,
  );
  assert.equal(
    readFileSync(join(outDir, "round-1", "sandboxed.txt"), "utf8"),
    "sandboxed",
  );
});

test("runJobs enforces concurrency without serializing a round", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  mkdirSync(cwd);
  const jobs = validateJobs(
    { jobs: [job(cwd, "one"), job(cwd, "two"), job(cwd, "three"), job(cwd, "four")] },
    { baseDir: base },
  );
  let active = 0;
  let maximum = 0;
  const report = await runJobs(
    jobs,
    { outDir: join(base, "out"), concurrency: 2 },
    {
      runWorker: async () => {
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return workerResult();
      },
    },
  );
  assert.equal(maximum, 2);
  assert.deepEqual(report.summary, {
    rounds: 1,
    completed: 4,
    failed: 0,
    stoppedBy: "repeat",
  });
});

test("runJobs stop-on-fail starts no replacement but lets active work finish", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const outDir = join(base, "out");
  mkdirSync(cwd);
  const jobs = validateJobs(
    { jobs: [job(cwd, "first"), job(cwd, "second"), job(cwd, "never-started")] },
    { baseDir: base },
  );
  const started = [];
  const report = await runJobs(
    jobs,
    { outDir, concurrency: 2, stopOnFail: true },
    {
      runWorker: async (task) => {
        const name = task.command[1];
        started.push(name);
        await new Promise((resolve) => setTimeout(resolve, name === "first" ? 5 : 25));
        return name === "first"
          ? workerResult({ ok: false, reason: "exit_nonzero", exitCode: 2, text: "failed" })
          : workerResult({ text: "finished" });
      },
    },
  );

  assert.deepEqual(started.sort(), ["first", "second"]);
  assert.deepEqual(report.summary, {
    rounds: 0,
    completed: 1,
    failed: 1,
    stoppedBy: "fail",
  });
  const results = lines(join(outDir, "results.jsonl"));
  assert.equal(results.length, 2);
  assert.equal(readFileSync(join(outDir, "round-1", "first.txt"), "utf8"), "failed");
  assert.equal(readFileSync(join(outDir, "round-1", "second.txt"), "utf8"), "finished");
});

test("runJobs max-time stops active tasks and reaching it alone is not a failure", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  mkdirSync(cwd);
  const jobs = validateJobs(
    { jobs: [job(cwd, "one"), job(cwd, "two"), job(cwd, "three")] },
    { baseDir: base },
  );
  const started = [];
  const report = await runJobs(
    jobs,
    { outDir: join(base, "active-out"), concurrency: 2, maxTimeSeconds: 10 },
    {
      now: () => 0,
      sleep: async (_milliseconds, { signal }) => {
        await new Promise((resolve) => setImmediate(resolve));
        if (signal.aborted) {
          const error = new Error("stopped");
          error.name = "AbortError";
          throw error;
        }
      },
      runWorker: (task, { signal }) => {
        started.push(task.command[1]);
        return new Promise((resolve) => {
          const stop = () => resolve(stoppedResult());
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        });
      },
    },
  );
  assert.deepEqual(started.sort(), ["one", "two"]);
  assert.deepEqual(report.summary, {
    rounds: 0,
    completed: 0,
    failed: 2,
    stoppedBy: "max-time",
  });

  const immediate = await runJobs(
    jobs,
    { outDir: join(base, "immediate-out"), maxTimeSeconds: 0 },
    { now: () => 0 },
  );
  assert.deepEqual(immediate.summary, {
    rounds: 0,
    completed: 0,
    failed: 0,
    stoppedBy: "max-time",
  });
});

test("runJobs handles SIGTERM by stopping active tasks and writing their results", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  mkdirSync(cwd);
  const jobs = validateJobs(
    { jobs: [job(cwd, "one"), job(cwd, "two"), job(cwd, "three")] },
    { baseDir: base },
  );
  let started = 0;
  const report = await runJobs(
    jobs,
    { outDir: join(base, "out"), concurrency: 2 },
    {
      runWorker: (_task, { signal }) => {
        started += 1;
        if (started === 2) setImmediate(() => process.emit("SIGTERM"));
        return new Promise((resolve) => {
          const stop = () => resolve(stoppedResult());
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        });
      },
    },
  );
  assert.equal(started, 2);
  assert.deepEqual(report.summary, {
    rounds: 0,
    completed: 0,
    failed: 2,
    stoppedBy: "signal",
  });
});

test("jobs CLI handles real SIGTERM and emits stopped result before its summary", { timeout: 10000 }, async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  const worker = join(base, "worker.mjs");
  const ready = join(base, "ready");
  const jobsFile = join(base, "jobs.json");
  const outDir = join(base, "out");
  mkdirSync(cwd);
  writeFileSync(
    worker,
    [
      'import { writeFileSync } from "node:fs";',
      "await new Promise((resolve, reject) => {",
      "  process.stdout.write('partial', (error) => error ? reject(error) : resolve());",
      "});",
      "writeFileSync(process.argv[2], 'ready');",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        {
          name: "waiting",
          command: [process.execPath, worker, ready],
          cwd,
          timeoutSeconds: 0,
        },
      ],
    }),
  );

  const child = spawn(
    process.execPath,
    [headlessCli, "jobs", "--file", jobsFile, "--out-dir", outDir],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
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
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  assert.equal(await waitUntil(() => existsSync(ready), 3000), true);
  child.kill("SIGTERM");
  const exit = await closed;
  assert.deepEqual(exit, { code: 2, signal: null });
  assert.equal(stderr, "");
  const output = stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(output.length, 2);
  assert.equal(output[0].name, "waiting");
  assert.equal(output[0].reason, "stopped");
  assert.equal(output[1].summary.stoppedBy, "signal");
  assert.equal(output[1].summary.failed, 1);
  assert.equal(readFileSync(output[0].out, "utf8"), "partial");
});

test("prompt read failures are per-job failures and the jobs CLI streams results then summary", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  mkdirSync(cwd);
  const missingJobs = validateJobs(
    {
      jobs: [
        {
          name: "missing",
          command: [process.execPath, "worker.mjs"],
          cwd,
          promptFile: join(base, "missing.txt"),
        },
      ],
    },
    { baseDir: base },
  );
  let workerCalls = 0;
  const missing = await runJobs(
    missingJobs,
    { outDir: join(base, "missing-out") },
    {
      runWorker: async () => {
        workerCalls += 1;
        return workerResult();
      },
    },
  );
  assert.equal(workerCalls, 0);
  assert.equal(missing.summary.failed, 1);
  assert.equal(lines(join(base, "missing-out", "results.jsonl"))[0].reason, "prompt_unreadable");
  assert.equal(readFileSync(join(base, "missing-out", "round-1", "missing.txt"), "utf8"), "");

  const jobsFile = join(base, "jobs.json");
  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        {
          name: "cli",
          command: [process.execPath, "-e", "process.stdout.write('cli output')"],
          cwd: "work",
        },
      ],
    }),
  );
  const streamed = [];
  const outcome = await runCli(
    ["jobs", "--file", jobsFile, "--out-dir", join(base, "cli-out")],
    { writeLine: (entry) => streamed.push(entry) },
  );
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(outcome.result.summary, {
    rounds: 1,
    completed: 1,
    failed: 0,
    stoppedBy: "repeat",
  });
  assert.equal(streamed.length, 1);
  assert.equal(readFileSync(streamed[0].out, "utf8"), "cli output");
});
