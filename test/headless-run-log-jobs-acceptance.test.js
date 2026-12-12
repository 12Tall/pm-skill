import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const USAGE_CLI = join(ROOT, "src", "usage-cli.js");

function temporaryDirectory(t, prefix = "pm-headless-run-log-jobs-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function envFor(state, extra = {}) {
  return { ...process.env, PM_SKILL_STATE_DIR: state, ...extra };
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function workerResult(overrides = {}) {
  return {
    ok: true,
    reason: null,
    text: "worker output",
    stderr: "",
    exitCode: 0,
    signal: null,
    durationMs: 125,
    model: "provider/model",
    kind: "test",
    effort: "medium",
    usage: { input: 7, output: 5, cacheRead: 3, cacheWrite: 1, cost: 0.25 },
    turns: 1,
    ...overrides,
  };
}

function piJob(cwd, name, prompt) {
  return {
    name,
    cli: "pi",
    model: "provider/model",
    effort: "medium",
    mode: "read-only",
    sandbox: "none",
    cwd,
    prompt,
    timeoutSeconds: 0,
  };
}

async function modules() {
  const [headless, queue, usage] = await Promise.all([
    import("../src/headless-cli.js"),
    import("../src/headless-queue.js"),
    import("../src/usage-log.js"),
  ]);
  assert.equal(typeof headless.run, "function");
  assert.equal(typeof queue.runQueue, "function");
  assert.equal(typeof usage.openUsageLog, "function");
  assert.equal(typeof usage.readRuns, "function");
  assert.equal(typeof usage.summarizeRuns, "function");
  return { headless, queue, usage };
}

function httpCall(url, path) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const call = request({
      hostname: "127.0.0.1",
      port: target.port,
      path,
      headers: { Host: `127.0.0.1:${target.port}` },
    }, (response) => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body }));
    });
    call.once("error", reject);
    call.end();
  });
}

async function startMonitor(t, usagePath, root) {
  const monitor = await import("../src/monitor-server.js");
  assert.equal(typeof monitor.startMonitorServer, "function");
  const started = await monitor.startMonitorServer({
    usagePath,
    roots: { claudeCode: join(root, "claude"), pi: join(root, "pi") },
  });
  t.after(() => new Promise((resolve, reject) => {
    started.server.close((error) => error ? reject(error) : resolve());
  }));
  return started;
}

function runEntry(overrides = {}) {
  return {
    ts: "2026-12-12T12:00:00.000Z",
    kind: "test",
    via: "pi",
    model: "provider/model",
    effort: "medium",
    mode: "read-only",
    node: null,
    project: null,
    ok: true,
    reason: null,
    exit_code: 0,
    signal: null,
    duration_ms: 125,
    input_tokens: 7,
    output_tokens: 5,
    cost: 0.25,
    prompt: "prompt",
    output: "output",
    ...overrides,
  };
}

test("J1 jobs logs one row per result with job names and snapshotted prompts", async (t) => {
  const root = temporaryDirectory(t);
  const cwd = join(root, "work");
  const state = join(root, "state");
  const jobsFile = join(root, "jobs.json");
  const promptFile = join(root, "prompt.txt");
  const outDir = join(root, "out");
  mkdirSync(cwd);
  writeFileSync(promptFile, "prompt from file");
  writeJson(jobsFile, {
    jobs: [
      piJob(cwd, "inline-job", "inline prompt"),
      { ...piJob(cwd, "file-job", undefined), promptFile },
    ],
  });
  const { headless, usage } = await modules();
  const lines = [];
  let workerCalls = 0;
  const outcome = await headless.run(
    ["jobs", "--file", jobsFile, "--out-dir", outDir, "--concurrency", "1"],
    {
      env: envFor(state),
      writeLine: (entry) => lines.push(structuredClone(entry)),
      runWorker: async () => {
        workerCalls += 1;
        if (workerCalls === 1) {
          writeFileSync(promptFile, "changed after jobs started");
          return workerResult({ text: "ok output" });
        }
        return workerResult({ ok: false, reason: "model_error", exitCode: 9, text: "failed output" });
      },
    },
  );
  assert.equal(outcome.exitCode, 2);
  assert.equal(lines.length, 2);
  const rows = usage.readRuns(usage.usageLogPath({ env: envFor(state) }), { source: "jobs" });
  assert.equal(rows.length, 2);
  const byName = Object.fromEntries(rows.map((row) => [row.job_name, row]));
  assert.equal(byName["inline-job"].source, "jobs");
  assert.equal(byName["inline-job"].prompt_excerpt, "inline prompt");
  assert.equal(byName["inline-job"].output_excerpt, "ok output");
  assert.equal(byName["inline-job"].mode, "read-only");
  assert.equal(byName["file-job"].prompt_excerpt, "prompt from file");
  assert.equal(byName["file-job"].ok, 0);
  assert.equal(byName["file-job"].reason, "model_error");
});

test("J2 jobs stream entries and exit code are identical when usage logging is disabled", async (t) => {
  const root = temporaryDirectory(t);
  const cwd = join(root, "work");
  const state = join(root, "state");
  const jobsFile = join(root, "jobs.json");
  const outDir = join(root, "out");
  mkdirSync(cwd);
  writeJson(jobsFile, { jobs: [piJob(cwd, "same-job", "same prompt")] });
  const { headless } = await modules();
  const args = ["jobs", "--file", jobsFile, "--out-dir", outDir];
  const execute = async (env) => {
    const lines = [];
    const outcome = await headless.run(args, {
      env,
      writeLine: (entry) => lines.push(structuredClone(entry)),
      runWorker: async () => workerResult(),
    });
    return { exitCode: outcome.exitCode, lines };
  };
  const disabled = await execute(envFor(state, { PM_SKILL_USAGE_LOG: "0" }));
  rmSync(outDir, { recursive: true, force: true });
  const enabled = await execute(envFor(state));
  assert.deepEqual(enabled, disabled);
});

test("J3 queue CLI logs finished jobs with worker model, usage, duration, and prompt", async (t) => {
  const root = temporaryDirectory(t);
  const cwd = join(root, "work");
  const state = join(root, "state");
  const queueDir = join(root, "queue");
  const jobsFile = join(root, "queue-jobs.json");
  mkdirSync(cwd);
  writeJson(jobsFile, {
    jobs: [piJob(cwd, "queue-a", "queue prompt a"), piJob(cwd, "queue-b", "queue prompt b")],
  });
  const { headless, usage } = await modules();
  const states = [];
  const outcome = await headless.run([
    "queue", "start", "--dir", queueDir, "--file", jobsFile,
    "--concurrency", "2", "--exit-when-idle",
  ], {
    env: envFor(state),
    writeLine: (entry) => states.push(structuredClone(entry)),
    runWorker: async (task) => workerResult({
      text: `output:${task.prompt}`,
      durationMs: task.prompt.endsWith("a") ? 301 : 302,
      model: task.prompt.endsWith("a") ? "provider/a" : "provider/b",
      usage: { input: 10, output: 4, cacheRead: 2, cacheWrite: 1, cost: 0.5 },
    }),
  });
  assert.equal(outcome.exitCode, 0);
  assert.ok(states.length > 0);
  const rows = usage.readRuns(usage.usageLogPath({ env: envFor(state) }), { source: "queue" });
  assert.equal(rows.length, 2);
  const byName = Object.fromEntries(rows.map((row) => [row.job_name, row]));
  assert.equal(byName["queue-a"].model, "provider/a");
  assert.equal(byName["queue-a"].duration_ms, 301);
  assert.equal(byName["queue-a"].input_tokens, 10);
  assert.equal(byName["queue-a"].output_tokens, 4);
  assert.equal(byName["queue-a"].cost, 0.5);
  assert.equal(byName["queue-a"].prompt_excerpt, "queue prompt a");
  assert.equal(byName["queue-b"].source, "queue");
});

test("J4 a throwing queue onJobResult hook cannot change state output or exit code", async (t) => {
  const root = temporaryDirectory(t);
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const { queue } = await modules();
  const execute = async (dir, onJobResult) => {
    const states = [];
    const entries = [];
    const outcome = await queue.runQueue({
      dir,
      jobs: { jobs: [piJob(cwd, "hook-job", "hook prompt")] },
      exitWhenIdle: true,
      onState(status) {
        states.push(status.jobs.map(({ name, state, reason, ok }) => ({ name, state, reason, ok })));
      },
      onJobResult: async (entry) => {
        entries.push(structuredClone(entry));
        return onJobResult(entry);
      },
    }, { runWorker: async () => workerResult() });
    return { outcome, states, entries };
  };
  const baseline = await execute(join(root, "baseline"), async () => {});
  const throwing = await execute(join(root, "throwing"), async () => {
    throw new Error("sink failed");
  });
  assert.equal(throwing.outcome.exitCode, baseline.outcome.exitCode);
  assert.deepEqual(throwing.states, baseline.states);
  assert.equal(throwing.entries.length, 1);
  assert.equal(throwing.entries[0].name, "hook-job");
  assert.equal(throwing.entries[0].prompt, "hook prompt");
  assert.equal(throwing.entries[0].out, "worker output");
  assert.equal(throwing.outcome.status.jobs[0].state, "done");
  assert.equal(throwing.outcome.status.jobs[0].ok, true);
});

test("J5 T-103 databases migrate on open while read-only readers remain non-mutating", async (t) => {
  const root = temporaryDirectory(t);
  const { usage } = await modules();
  const { prepareSqliteCli } = await import("../src/sqlite-cli.js");
  const { DatabaseSync } = prepareSqliteCli();
  const createOld = (path) => {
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
      INSERT INTO headless_runs VALUES (
        1, '2026-12-12T00:00:00.000Z', 'test', 'pi', 'old/model', 'low',
        'read-only', NULL, NULL, 1, NULL, 0, NULL, 10, 1, 2, 0.1, 'old prompt', 'old output'
      );
    `);
    db.close();
  };

  const state = join(root, "state");
  mkdirSync(state);
  const path = join(state, "usage.sqlite");
  createOld(path);
  const log = usage.openUsageLog({ env: envFor(state) });
  log.close();
  const migrated = new DatabaseSync(path, { readOnly: true });
  const columns = migrated.prepare("PRAGMA table_info(headless_runs)").all().map((row) => row.name);
  migrated.close();
  assert.equal(columns.includes("source"), true);
  assert.equal(columns.includes("job_name"), true);
  assert.equal(usage.readRuns(path)[0].source, null);
  assert.equal(usage.readRuns(path)[0].job_name, null);

  const readonlyPath = join(root, "unmigrated.sqlite");
  createOld(readonlyPath);
  assert.equal(usage.readRuns(readonlyPath)[0].source, null);
  assert.equal(usage.summarizeRuns(readonlyPath).total, 1);
  const untouched = new DatabaseSync(readonlyPath, { readOnly: true });
  const untouchedColumns = untouched.prepare("PRAGMA table_info(headless_runs)").all().map((row) => row.name);
  untouched.close();
  assert.equal(untouchedColumns.includes("source"), false);
  assert.equal(untouchedColumns.includes("job_name"), false);
});

test("J6 source filtering, bySource summaries, defaults, and validation", async (t) => {
  const state = temporaryDirectory(t);
  const { usage } = await modules();
  const log = usage.openUsageLog({ env: envFor(state) });
  log.recordRun(runEntry({ ts: "2026-12-12T10:00:00.000Z" }));
  log.recordRun(runEntry({ ts: "2026-12-12T11:00:00.000Z", source: "jobs", job_name: "job-a", ok: false, cost: 1 }));
  log.recordRun(runEntry({ ts: "2026-12-12T12:00:00.000Z", source: "queue", job_name: "job-b", cost: 2 }));
  log.close();
  const path = usage.usageLogPath({ env: envFor(state) });
  assert.deepEqual(usage.readRuns(path, { source: "jobs" }).map((row) => row.job_name), ["job-a"]);
  assert.equal(usage.readRuns(path, { source: "run" })[0].source, "run");
  assert.deepEqual(
    usage.summarizeRuns(path).bySource.toSorted((left, right) => String(left.source).localeCompare(String(right.source))),
    [
      { source: "jobs", count: 1, failed: 1, cost: 1 },
      { source: "queue", count: 1, failed: 0, cost: 2 },
      { source: "run", count: 1, failed: 0, cost: 0.25 },
    ],
  );
  assert.throws(() => usage.readRuns(path, { source: "other" }), (error) => error?.code === "INVALID_ARGUMENT");
});

test("J7 usage CLI and monitor API accept source filters and reject bad sources", async (t) => {
  const state = temporaryDirectory(t);
  const { usage } = await modules();
  const log = usage.openUsageLog({ env: envFor(state) });
  log.recordRun(runEntry({ source: "jobs", job_name: "job-a" }));
  log.recordRun(runEntry({ source: "queue", job_name: "job-b", ts: "2026-12-12T13:00:00.000Z" }));
  log.close();
  const cli = spawnSync(process.execPath, [USAGE_CLI, "runs", "--source", "queue"], {
    cwd: ROOT,
    env: envFor(state),
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).runs.map((row) => row.job_name), ["job-b"]);
  const badCli = spawnSync(process.execPath, [USAGE_CLI, "runs", "--source", "bad"], {
    cwd: ROOT,
    env: envFor(state),
    encoding: "utf8",
  });
  assert.equal(badCli.status, 1);
  assert.equal(JSON.parse(badCli.stderr).error.code, "INVALID_ARGUMENT");

  const started = await startMonitor(t, usage.usageLogPath({ env: envFor(state) }), state);
  const response = await httpCall(started.url, "/api/runs?source=jobs");
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body).runs.map((row) => row.job_name), ["job-a"]);
  assert.equal((await httpCall(started.url, "/api/runs?source=bad")).status, 400);
});

test("J8 monitor page adds the source filter and column without unsafe DOM APIs", async (t) => {
  const root = temporaryDirectory(t);
  const started = await startMonitor(t, join(root, "missing.sqlite"), root);
  const page = await httpCall(started.url, "/");
  const script = await httpCall(started.url, "/app.js");
  assert.match(page.body, /来源/u);
  assert.match(page.body, /id=["']source-filter["']/u);
  for (const source of ["run", "jobs", "queue"]) {
    assert.match(`${page.body}\n${script.body}`, new RegExp(`value=["']${source}["']|["']${source}["']`, "u"));
  }
  for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"]) {
    assert.equal(script.body.includes(banned), false, banned);
  }
});

test("J9 single run dispatches are explicitly recorded with source run", async (t) => {
  const root = temporaryDirectory(t);
  const cwd = join(root, "work");
  const state = join(root, "state");
  const prompt = join(root, "prompt.txt");
  const out = join(root, "out.txt");
  mkdirSync(cwd);
  writeFileSync(prompt, "single prompt");
  const { headless, usage } = await modules();
  const outcome = await headless.run([
    "run", "--model", "provider/model", "--effort", "medium",
    "--mode", "read-only", "--sandbox", "none", "--cwd", cwd,
    "--prompt-file", prompt, "--out", out,
  ], {
    env: envFor(state),
    runWorker: async () => workerResult(),
  });
  assert.equal(outcome.exitCode, 0);
  const [row] = usage.readRuns(usage.usageLogPath({ env: envFor(state) }));
  assert.equal(row.source, "run");
  assert.equal(row.job_name, null);
  assert.equal(readFileSync(out, "utf8"), "worker output");
});
