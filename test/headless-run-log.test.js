import assert from "node:assert/strict";
import { request } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { run as runHeadless } from "../src/headless-cli.js";
import { runQueue } from "../src/headless-queue.js";
import { startMonitorServer } from "../src/monitor-server.js";
import { RuntimeStore } from "../src/store.js";
import { run as runUsage } from "../src/usage-cli.js";
import {
  openUsageLog,
  readRuns,
  summarizeRuns,
  usageLogPath,
} from "../src/usage-log.js";

function temporaryDirectory(t, prefix = "pm-headless-run-log-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function runtimeProject(t) {
  const root = temporaryDirectory(t, "pm-headless-run-project-");
  const project = join(root, "project");
  mkdirSync(project);
  const store = new RuntimeStore(join(project, ".pm", "project.sqlite"));
  const taskModels = Object.fromEntries(
    ["understand", "design", "plan", "write", "test", "review", "conclude", "confirm"]
      .map((kind) => [kind, {
        via: "pi",
        provider: "fake",
        model: `${kind}-model`,
        effort: kind === "write" ? "high" : "medium",
      }]),
  );
  store.propose({
    schemaVersion: 2,
    host: "pi",
    dispatchMode: "host",
    scheduler: { provider: "fake", model: "scheduler" },
    implementer: { provider: "fake", model: "implementer" },
    tester: { provider: "fake", model: "tester" },
    compaction: { threshold: 0.7, capability: "unknown" },
    taskModels,
  });
  store.confirm({ revision: 1, actor: "fixture", evidence: "approved" });
  store.close();
  return { root, project };
}

function workerResult(task, overrides = {}) {
  return {
    ok: true,
    reason: null,
    text: "worker output",
    stderr: "",
    exitCode: 0,
    signal: null,
    durationMs: 1250,
    model: task.model ?? null,
    usage: { input: 11, output: 7, cacheRead: 0, cacheWrite: 0, cost: 0.25 },
    turns: 1,
    ...overrides,
  };
}

function runArgs(project, cwd, prompt, out) {
  return [
    "run", "--kind", "write", "--project", project,
    "--cwd", cwd, "--out", out, "--mode", "write",
    "--prompt-file", prompt, "--sandbox", "none",
  ];
}

function httpJson(url, path, host) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const call = request({
      hostname: "127.0.0.1",
      port: target.port,
      path,
      headers: { Host: host ?? `127.0.0.1:${target.port}` },
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body, headers: response.headers }));
    });
    call.once("error", reject);
    call.end();
  });
}

test("run records a redacted successful dispatch without changing its result or out file", async (t) => {
  const state = temporaryDirectory(t);
  const { root, project } = runtimeProject(t);
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const prompt = join(root, "prompt.txt");
  const out = join(root, "out.txt");
  const token = `ghp_${"a".repeat(30)}`;
  writeFileSync(prompt, `implement ${token} ${"界".repeat(800)}`);

  const enabled = await runHeadless(runArgs(project, cwd, prompt, out), {
    env: { PM_SKILL_STATE_DIR: state },
    runWorker: async (task) => workerResult(task, { text: `done ${token} ${"界".repeat(800)}` }),
  });
  const enabledOut = readFileSync(out, "utf8");
  unlinkSync(out);
  const disabled = await runHeadless(runArgs(project, cwd, prompt, out), {
    env: { PM_SKILL_STATE_DIR: join(state, "disabled"), PM_SKILL_USAGE_LOG: "0" },
    runWorker: async (task) => workerResult(task, { text: `done ${token} ${"界".repeat(800)}` }),
  });

  assert.deepEqual(enabled, disabled);
  assert.equal(readFileSync(out, "utf8"), enabledOut);
  const rows = readRuns(usageLogPath({ env: { PM_SKILL_STATE_DIR: state } }));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, "run");
  assert.equal(rows[0].job_name, null);
  assert.equal(rows[0].kind, "write");
  assert.equal(rows[0].via, "pi");
  assert.equal(rows[0].model, "fake/write-model");
  assert.equal(rows[0].effort, "high");
  assert.equal(rows[0].mode, "write");
  assert.equal(rows[0].ok, 1);
  assert.equal(rows[0].duration_ms, 1250);
  assert.match(rows[0].prompt_excerpt, /\[REDACTED\]/u);
  assert.match(rows[0].output_excerpt, /\[REDACTED\]/u);
  assert.ok(Buffer.byteLength(rows[0].prompt_excerpt) <= 1024);
  assert.ok(Buffer.byteLength(rows[0].output_excerpt) <= 1024);
  assert.equal(existsSync(join(state, "disabled", "usage.sqlite")), false);
});

test("failed dispatches are logged and logging failures preserve exit status", async (t) => {
  const state = temporaryDirectory(t);
  const { root, project } = runtimeProject(t);
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const prompt = join(root, "prompt.txt");
  writeFileSync(prompt, "fail safely");
  const failed = await runHeadless(runArgs(project, cwd, prompt, join(root, "failed.txt")), {
    env: { PM_SKILL_STATE_DIR: state },
    runWorker: async (task) => workerResult(task, {
      ok: false,
      reason: "model_error",
      text: "",
      exitCode: 1,
    }),
  });
  assert.equal(failed.exitCode, 2);
  assert.equal(readRuns(usageLogPath({ env: { PM_SKILL_STATE_DIR: state } }))[0].reason, "model_error");

  const unsafe = join(root, "unsafe-state");
  mkdirSync(unsafe);
  const target = join(root, "outside");
  writeFileSync(target, "untouched");
  symlinkSync(target, join(unsafe, "usage.sqlite"));
  const warnings = [];
  const succeeded = await runHeadless(runArgs(project, cwd, prompt, join(root, "safe.txt")), {
    env: { PM_SKILL_STATE_DIR: unsafe },
    writeWarning: (line) => warnings.push(line),
    runWorker: async (task) => workerResult(task),
  });
  assert.equal(succeeded.exitCode, 0);
  assert.equal(readFileSync(target, "utf8"), "untouched");
  assert.equal(warnings.length, 1);
  assert.equal(JSON.parse(warnings[0]).warning.code, "USAGE_LOG_FAILED");
});

test("run readers, summaries, usage CLI, and old databases have stable shapes", async (t) => {
  const state = temporaryDirectory(t);
  const env = { PM_SKILL_STATE_DIR: state };
  const log = openUsageLog({ env });
  log.recordRun({
    ts: "2026-12-12T10:00:00.000Z", kind: "write", via: "pi", model: "m1",
    effort: "high", mode: "write", ok: true, duration_ms: 1000,
    input_tokens: 2, output_tokens: 3, cost: 0.5, prompt: "p", output: "o",
  });
  log.recordRun({
    ts: "2026-12-12T11:00:00.000Z", kind: "test", via: "agent", model: "m2",
    effort: "low", mode: "read-only", ok: false, reason: "failed",
    exit_code: 1, duration_ms: 3000, cost: 1.5, prompt: "p2", output: "",
    source: "queue", job_name: "queued-test",
  });
  log.close();
  const path = usageLogPath({ env });
  assert.deepEqual(readRuns(path, { kind: "write" }).map((row) => row.kind), ["write"]);
  assert.equal(readRuns(path, { since: "2026-12-12T10:30:00Z" }).length, 1);
  assert.deepEqual(readRuns(path, { source: "queue" }).map((row) => row.job_name), ["queued-test"]);
  assert.throws(() => readRuns(path, { source: "bad" }), (error) => error?.code === "INVALID_ARGUMENT");
  const summary = summarizeRuns(path);
  assert.deepEqual({ total: summary.total, ok: summary.ok, failed: summary.failed, cost: summary.cost }, {
    total: 2, ok: 1, failed: 1, cost: 2,
  });
  assert.deepEqual(summary.bySource, [
    { source: "queue", count: 1, failed: 1, cost: 1.5 },
    { source: "run", count: 1, failed: 0, cost: 0.5 },
  ]);
  assert.equal((await runUsage(["runs", "--kind", "test"], { env })).runs.length, 1);
  assert.equal((await runUsage(["runs", "--source", "queue"], { env })).runs.length, 1);
  assert.equal((await runUsage(["summary"], { env })).runs.total, 2);

  const old = join(temporaryDirectory(t), "old.sqlite");
  const db = new DatabaseSync(old);
  db.exec("CREATE TABLE legacy (id INTEGER PRIMARY KEY)");
  db.close();
  assert.deepEqual(readRuns(old), []);
  assert.deepEqual(summarizeRuns(old), {
    total: 0, ok: 0, failed: 0, cost: 0, byKind: [], bySource: [], first: null, last: null,
  });
});

test("monitor exposes run rows with validation, security headers, and safe app code", async (t) => {
  const state = temporaryDirectory(t);
  const env = { PM_SKILL_STATE_DIR: state };
  const log = openUsageLog({ env });
  log.recordRun({
    ts: new Date().toISOString(), kind: "review", via: "pi", model: "fake/review",
    effort: "high", mode: "read-only", ok: true, duration_ms: 10,
    cost: 0, prompt: "<img onerror=alert(1)>", output: "ok",
  });
  log.close();
  const roots = { claudeCode: join(state, "claude"), pi: join(state, "pi") };
  const started = await startMonitorServer({ usagePath: usageLogPath({ env }), roots });
  t.after(() => new Promise((resolve) => started.server.close(resolve)));
  const response = await httpJson(started.url, "/api/runs?kind=review&source=run&limit=1");
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).runs.length, 1);
  assert.equal((await httpJson(started.url, "/api/runs?limit=0")).status, 400);
  assert.equal((await httpJson(started.url, "/api/runs?source=bad")).status, 400);
  const port = new URL(started.url).port;
  assert.equal((await httpJson(started.url, "/api/runs", `evil:${port}`)).status, 421);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  const page = (await httpJson(started.url, "/")).body;
  assert.match(page, /source-filter/u);
  assert.match(page, /来源/u);
  const script = (await httpJson(started.url, "/app.js")).body;
  for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"]) {
    assert.equal(script.includes(banned), false, banned);
  }
});

test("jobs records one row per streamed result with snapshotted prompts", async (t) => {
  const state = temporaryDirectory(t);
  const root = temporaryDirectory(t, "pm-headless-jobs-log-");
  const cwd = join(root, "work");
  const jobsFile = join(root, "jobs.json");
  const promptFile = join(root, "prompt.txt");
  const outDir = join(root, "out");
  mkdirSync(cwd);
  writeFileSync(promptFile, "prompt from file");
  writeFileSync(jobsFile, JSON.stringify({
    jobs: [
      {
        name: "inline",
        cwd,
        command: [process.execPath, "-e", ""],
        prompt: "inline prompt",
        timeoutSeconds: 0,
      },
      {
        name: "file-job",
        cwd,
        command: [process.execPath, "-e", ""],
        promptFile,
        timeoutSeconds: 0,
      },
    ],
  }));
  const lines = [];
  const outcome = await runHeadless(
    ["jobs", "--file", jobsFile, "--out-dir", outDir, "--concurrency", "2"],
    {
      env: { PM_SKILL_STATE_DIR: state },
      writeLine: (entry) => lines.push(structuredClone(entry)),
      runWorker: async (task) => workerResult(task, task.prompt === "prompt from file"
        ? { ok: false, reason: "model_error", exitCode: 7, text: "file output" }
        : { text: "inline output" }),
    },
  );
  assert.equal(outcome.exitCode, 2);
  assert.equal(lines.length, 2);
  const rows = readRuns(usageLogPath({ env: { PM_SKILL_STATE_DIR: state } }));
  assert.equal(rows.length, 2);
  const byName = new Map(rows.map((row) => [row.job_name, row]));
  assert.equal(byName.get("inline").source, "jobs");
  assert.equal(byName.get("inline").prompt_excerpt, "inline prompt");
  assert.equal(byName.get("inline").output_excerpt, "inline output");
  assert.equal(byName.get("file-job").prompt_excerpt, "prompt from file");
  assert.equal(byName.get("file-job").reason, "model_error");
});

test("queue records completed jobs and isolates a throwing result hook", async (t) => {
  const state = temporaryDirectory(t);
  const root = temporaryDirectory(t, "pm-headless-queue-log-");
  const cwd = join(root, "work");
  const dir = join(root, "queue");
  const jobsFile = join(root, "jobs.json");
  mkdirSync(cwd);
  writeFileSync(jobsFile, JSON.stringify({
    jobs: ["one", "two"].map((name) => ({
      name,
      cwd,
      command: [process.execPath, "-e", ""],
      prompt: `${name} prompt`,
      timeoutSeconds: 0,
      writes: [],
    })),
  }));
  const outcome = await runHeadless(
    ["queue", "start", "--dir", dir, "--file", jobsFile, "--concurrency", "2", "--exit-when-idle"],
    {
      env: { PM_SKILL_STATE_DIR: state },
      writeLine: () => {},
      runWorker: async (task) => workerResult(task, {
        text: `${task.prompt} output`,
        durationMs: task.prompt.startsWith("one") ? 21 : 22,
        model: "fake/queue",
        usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, cost: 0.75 },
      }),
    },
  );
  assert.equal(outcome.exitCode, 0);
  const rows = readRuns(usageLogPath({ env: { PM_SKILL_STATE_DIR: state } }), { source: "queue" });
  assert.equal(rows.length, 2);
  assert.deepEqual(new Set(rows.map((row) => row.job_name)), new Set(["one", "two"]));
  assert.equal(rows[0].model, "fake/queue");
  assert.equal(rows[0].input_tokens, 3);
  assert.match(rows[0].prompt_excerpt, / prompt$/u);

  const isolatedDir = join(root, "isolated-queue");
  const isolated = await runQueue(
    {
      dir: isolatedDir,
      jobs: {
        jobs: [{
          name: "safe",
          cwd,
          command: [process.execPath, "-e", ""],
          prompt: "safe prompt",
          timeoutSeconds: 0,
          writes: [],
        }],
      },
      exitWhenIdle: true,
      onJobResult: async () => { throw new Error("log failed"); },
    },
    { runWorker: async (task) => workerResult(task, { text: "safe output" }) },
  );
  assert.equal(isolated.exitCode, 0);
  assert.equal(isolated.status.jobs[0].state, "done");
});

test("T-103 databases migrate on write-open while unmigrated read-only access remains compatible", (t) => {
  const state = temporaryDirectory(t);
  const env = { PM_SKILL_STATE_DIR: state };
  const path = usageLogPath({ env });
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE pm_usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO pm_usage_meta VALUES ('schema_version', '1');
    CREATE TABLE headless_runs (
      id INTEGER PRIMARY KEY, ts TEXT NOT NULL, kind TEXT, via TEXT, model TEXT,
      effort TEXT, mode TEXT, node TEXT, project TEXT, ok INTEGER NOT NULL,
      reason TEXT, exit_code INTEGER, signal TEXT, duration_ms INTEGER NOT NULL,
      input_tokens INTEGER, output_tokens INTEGER, cost REAL,
      prompt_excerpt TEXT NOT NULL, output_excerpt TEXT NOT NULL
    );
    INSERT INTO headless_runs (
      ts, ok, duration_ms, prompt_excerpt, output_excerpt
    ) VALUES ('2026-12-12T00:00:00.000Z', 1, 1, 'old prompt', 'old output');
  `);
  db.close();
  const log = openUsageLog({ env });
  log.close();
  const migrated = new DatabaseSync(path, { readOnly: true });
  const columns = migrated.prepare("PRAGMA table_info(headless_runs)").all().map((row) => row.name);
  migrated.close();
  assert.equal(columns.includes("source"), true);
  assert.equal(columns.includes("job_name"), true);
  assert.equal(readRuns(path)[0].source, null);

  const unmigrated = join(temporaryDirectory(t), "unmigrated.sqlite");
  const old = new DatabaseSync(unmigrated);
  old.exec(`
    CREATE TABLE headless_runs (
      id INTEGER PRIMARY KEY, ts TEXT NOT NULL, kind TEXT, via TEXT, model TEXT,
      effort TEXT, mode TEXT, node TEXT, project TEXT, ok INTEGER NOT NULL,
      reason TEXT, exit_code INTEGER, signal TEXT, duration_ms INTEGER NOT NULL,
      input_tokens INTEGER, output_tokens INTEGER, cost REAL,
      prompt_excerpt TEXT NOT NULL, output_excerpt TEXT NOT NULL
    );
    INSERT INTO headless_runs (
      ts, ok, duration_ms, prompt_excerpt, output_excerpt
    ) VALUES ('2026-12-12T00:00:00.000Z', 1, 1, 'p', 'o');
  `);
  old.close();
  assert.deepEqual(
    { source: readRuns(unmigrated)[0].source, job_name: readRuns(unmigrated)[0].job_name },
    { source: null, job_name: null },
  );
  assert.deepEqual(summarizeRuns(unmigrated).bySource, [
    { source: null, count: 1, failed: 0, cost: 0 },
  ]);
});

test("the logged prompt is the one the dispatch consumed, even if the worker rewrites or deletes the file", async (t) => {
  for (const action of ["rewrite", "delete"]) {
    const state = temporaryDirectory(t);
    const { root, project } = runtimeProject(t);
    const cwd = join(root, "work");
    mkdirSync(cwd);
    const prompt = join(root, "prompt.txt");
    const out = join(root, "out.txt");
    writeFileSync(prompt, "original prompt A");
    const warnings = [];
    await runHeadless(runArgs(project, cwd, prompt, out), {
      env: { PM_SKILL_STATE_DIR: state },
      writeWarning: (line) => warnings.push(line),
      runWorker: async (task) => {
        if (action === "rewrite") writeFileSync(prompt, "replaced prompt B");
        else unlinkSync(prompt);
        return workerResult(task);
      },
    });
    assert.deepEqual(warnings, [], action);
    const rows = readRuns(usageLogPath({ env: { PM_SKILL_STATE_DIR: state } }));
    assert.equal(rows.length, 1, action);
    assert.equal(rows[0].prompt_excerpt, "original prompt A", action);
  }
});

test("the CLI prints the dispatch result before logging, so a locked usage DB cannot delay it", async (t) => {
  const { spawn } = await import("node:child_process");
  const { closeSync, openSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const cli = fileURLToPath(new URL("../src/headless-cli.js", import.meta.url));
  const state = temporaryDirectory(t);
  const root = temporaryDirectory(t, "pm-headless-run-log-lock-");
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const script = join(root, "worker.mjs");
  writeFileSync(script, "process.stdout.write('worker done');\n");
  const env = { PM_SKILL_STATE_DIR: state };
  openUsageLog({ env }).close();
  // stdout and stderr share one file, so its lines are in the order the CLI wrote them,
  // however slowly this process reacts. No wall-clock threshold anywhere.
  const transcript = join(root, "transcript.txt");
  const fd = openSync(transcript, "w");
  let holder = null;
  let code;
  try {
    // The lock is held for the whole run, so logging always fails after its 2 s busy wait.
    holder = new DatabaseSync(usageLogPath({ env }));
    holder.exec("BEGIN IMMEDIATE");
    const child = spawn(process.execPath, [
      cli, "run", "--cwd", cwd, "--out", join(root, "out.txt"), "--", process.execPath, script,
    ], { env: { ...process.env, PM_SKILL_USAGE_LOG: "", ...env }, stdio: ["ignore", fd, fd] });
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status) => resolve(status));
    });
  } finally {
    closeSync(fd);
    if (holder !== null) {
      try {
        holder.exec("ROLLBACK");
      } catch {
        // BEGIN may not have started; closing still releases the connection.
      }
      holder.close();
    }
  }
  assert.equal(code, 0);
  const lines = readFileSync(transcript, "utf8").split("\n").filter((line) => line.length > 0);
  const resultIndex = lines.findIndex((line) => line.startsWith("{") && JSON.parse(line).ok === true);
  const warningIndex = lines.findIndex((line) => line.includes("USAGE_LOG_FAILED"));
  assert.ok(resultIndex >= 0, `no result line: ${lines.join(" | ")}`);
  assert.ok(warningIndex >= 0, `logging should fail while the DB stays locked: ${lines.join(" | ")}`);
  assert.ok(resultIndex < warningIndex, `the result must come before the logging warning: ${lines.join(" | ")}`);
  assert.equal(readRuns(usageLogPath({ env })).length, 0);
});

test("empty run summaries always include bySource and never share arrays", async (t) => {
  const { summarizeRuns } = await import("../src/usage-log.js");
  const state = temporaryDirectory(t);
  const env = { PM_SKILL_STATE_DIR: state };
  openUsageLog({ env }).close();
  const path = usageLogPath({ env });
  const first = summarizeRuns(path);
  assert.deepEqual(first.bySource, []);
  first.byKind.push({ kind: "polluted" });
  first.bySource.push({ source: "polluted" });
  const second = summarizeRuns(path);
  assert.deepEqual(second.byKind, []);
  assert.deepEqual(second.bySource, []);
  const usage = await runUsage(["summary"], { env: { PM_SKILL_STATE_DIR: join(state, "missing") } });
  assert.deepEqual(usage.runs.bySource, []);
});

test("a hanging onJobResult hook does not stall queue scheduling or exit", { timeout: 20_000 }, async (t) => {
  const root = temporaryDirectory(t, "pm-headless-queue-hang-");
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const calls = [];
  const started = Date.now();
  const outcome = await runQueue(
    {
      dir: join(root, "queue"),
      jobs: {
        jobs: ["first", "second"].map((name) => ({
          name,
          cwd,
          command: [process.execPath, "-e", ""],
          prompt: `${name} prompt`,
          timeoutSeconds: 0,
          writes: [],
        })),
      },
      concurrency: 2,
      exitWhenIdle: true,
      onJobResult: (record) => {
        calls.push(record.name);
        return new Promise(() => {});
      },
    },
    { runWorker: async (task) => workerResult(task, { text: "ok" }) },
  );
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(outcome.status.jobs.map((job) => job.state), ["done", "done"]);
  assert.deepEqual(new Set(calls), new Set(["first", "second"]));
  assert.ok(Date.now() - started < 15_000, "the runner returned despite hung hooks");
});

test("adding a run column that another process already added is harmless", async (t) => {
  const { addColumnIfMissing } = await import("../src/usage-log.js");
  const state = temporaryDirectory(t);
  const env = { PM_SKILL_STATE_DIR: state };
  openUsageLog({ env }).close();
  const db = new DatabaseSync(usageLogPath({ env }));
  // Close before the temp-dir cleanup runs: Windows cannot delete an open database file.
  try {
    // The column exists (as if a concurrent writer migrated first); the ALTER path must not throw.
    assert.doesNotThrow(() => addColumnIfMissing(db, "headless_runs", "source", "TEXT", { assumeMissing: true }));
    assert.throws(() => addColumnIfMissing(db, "headless_runs", "bad name", "TEXT"), /column/u);
  } finally {
    db.close();
  }
});
