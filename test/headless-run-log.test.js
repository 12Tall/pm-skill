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
  });
  log.close();
  const path = usageLogPath({ env });
  assert.deepEqual(readRuns(path, { kind: "write" }).map((row) => row.kind), ["write"]);
  assert.equal(readRuns(path, { since: "2026-12-12T10:30:00Z" }).length, 1);
  const summary = summarizeRuns(path);
  assert.deepEqual({ total: summary.total, ok: summary.ok, failed: summary.failed, cost: summary.cost }, {
    total: 2, ok: 1, failed: 1, cost: 2,
  });
  assert.equal((await runUsage(["runs", "--kind", "test"], { env })).runs.length, 1);
  assert.equal((await runUsage(["summary"], { env })).runs.total, 2);

  const old = join(temporaryDirectory(t), "old.sqlite");
  const db = new DatabaseSync(old);
  db.exec("CREATE TABLE legacy (id INTEGER PRIMARY KEY)");
  db.close();
  assert.deepEqual(readRuns(old), []);
  assert.deepEqual(summarizeRuns(old), {
    total: 0, ok: 0, failed: 0, cost: 0, byKind: [], first: null, last: null,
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
  const response = await httpJson(started.url, "/api/runs?kind=review&limit=1");
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).runs.length, 1);
  assert.equal((await httpJson(started.url, "/api/runs?limit=0")).status, 400);
  const port = new URL(started.url).port;
  assert.equal((await httpJson(started.url, "/api/runs", `evil:${port}`)).status, 421);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  const script = (await httpJson(started.url, "/app.js")).body;
  for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"]) {
    assert.equal(script.includes(banned), false, banned);
  }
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
  const holder = new DatabaseSync(usageLogPath({ env }));
  holder.exec("BEGIN IMMEDIATE");
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    holder.exec("ROLLBACK");
    holder.close();
  };
  t.after(release);
  const child = spawn(process.execPath, [
    cli, "run", "--cwd", cwd, "--out", join(root, "out.txt"), "--", process.execPath, script,
  ], { env: { ...process.env, PM_SKILL_USAGE_LOG: "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("close", (code) => resolve(code)));
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  // No wall-clock threshold: the lock is held until the result arrives. Printing first means
  // logging starts afterwards and succeeds once released; logging first would have failed on
  // the lock before printing (no row, one USAGE_LOG_FAILED warning).
  const line = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("result never printed")), 60_000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("\n")) {
        clearTimeout(timer);
        resolve(stdout.slice(0, stdout.indexOf("\n")));
      }
    });
  }).finally(release);
  assert.equal(JSON.parse(line).ok, true);
  assert.equal(await exited, 0);
  assert.doesNotMatch(stderr, /USAGE_LOG_FAILED/u);
  assert.equal(readRuns(usageLogPath({ env })).length, 1);
});
