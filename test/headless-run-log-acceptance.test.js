import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const USAGE_CLI = join(ROOT, "src", "usage-cli.js");
const WARNING = JSON.stringify({
  warning: {
    code: "USAGE_LOG_FAILED",
    message: "usage log disabled after logging failure",
  },
});

function temporaryDirectory(t, prefix = "pm-headless-run-log-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function fixture(t) {
  const root = temporaryDirectory(t);
  const cwd = join(root, "project");
  const state = join(root, "state");
  const prompt = join(root, "prompt.txt");
  const out = join(root, "out.txt");
  mkdirSync(cwd);
  writeFileSync(prompt, "Inspect safely");
  return { root, cwd, state, prompt, out };
}

function argvFor(value, overrides = {}) {
  return [
    "run",
    "--model", "provider/model",
    "--effort", "high",
    "--mode", overrides.mode ?? "write",
    "--sandbox", "none",
    "--cwd", value.cwd,
    "--prompt-file", value.prompt,
    "--out", overrides.out ?? value.out,
  ];
}

function workerResult(overrides = {}) {
  return {
    ok: true,
    reason: null,
    text: "worker output",
    stderr: "",
    exitCode: 0,
    signal: null,
    durationMs: 1250,
    model: "provider/model",
    kind: "test",
    effort: "high",
    usage: { input: 11, output: 7, cacheRead: 0, cacheWrite: 0, cost: 0.25 },
    turns: 1,
    ...overrides,
  };
}

async function modules() {
  const [headless, usage] = await Promise.all([
    import("../src/headless-cli.js"),
    import("../src/usage-log.js"),
  ]);
  assert.equal(typeof usage.readRuns, "function", "usage-log must export readRuns");
  assert.equal(typeof usage.summarizeRuns, "function", "usage-log must export summarizeRuns");
  return { headless, usage };
}

function envFor(state, extra = {}) {
  return { ...process.env, PM_SKILL_STATE_DIR: state, ...extra };
}

function entry(overrides = {}) {
  return {
    ts: "2026-12-12T12:00:00.000Z",
    kind: "test",
    via: "pi",
    model: "provider/model",
    effort: "high",
    mode: "write",
    node: null,
    project: "/project",
    ok: true,
    reason: null,
    exit_code: 0,
    signal: null,
    duration_ms: 1000,
    input_tokens: 2,
    output_tokens: 3,
    cost: 0.5,
    prompt: "prompt",
    output: "output",
    ...overrides,
  };
}

function runUsageCli(state, args) {
  return spawnSync(process.execPath, [USAGE_CLI, ...args], {
    cwd: ROOT,
    env: envFor(state),
    encoding: "utf8",
  });
}

function httpCall(url, path, { host, method = "GET" } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const call = request({
      hostname: "127.0.0.1",
      port: target.port,
      path,
      method,
      headers: { Host: host ?? `127.0.0.1:${target.port}` },
    }, (response) => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body,
      }));
    });
    call.once("error", reject);
    call.end();
  });
}

async function startMonitor(t, usagePath, roots) {
  const monitor = await import("../src/monitor-server.js");
  const started = await monitor.startMonitorServer({ usagePath, roots });
  t.after(() => new Promise((resolve, reject) => {
    started.server.close((error) => error ? reject(error) : resolve());
  }));
  return started;
}

test("H1 successful dispatch is logged without changing its public result or out file", async (t) => {
  const value = fixture(t);
  const { headless, usage } = await modules();
  const args = argvFor(value);
  const fakeWorker = async () => workerResult();

  const disabled = await headless.run(args, {
    env: envFor(value.state, { PM_SKILL_USAGE_LOG: "0" }),
    runWorker: fakeWorker,
  });
  const baselineJson = JSON.stringify(disabled.result);
  const baselineOut = readFileSync(value.out, "utf8");
  rmSync(value.out);

  const enabled = await headless.run(args, {
    env: envFor(value.state),
    runWorker: fakeWorker,
  });
  assert.equal(enabled.exitCode, 0);
  assert.equal(JSON.stringify(enabled.result), baselineJson);
  assert.equal(readFileSync(value.out, "utf8"), baselineOut);

  const path = usage.usageLogPath({ env: envFor(value.state) });
  const rows = usage.readRuns(path);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "test");
  assert.equal(rows[0].via, "pi");
  assert.equal(rows[0].model, "provider/model");
  assert.equal(rows[0].effort, "high");
  assert.equal(rows[0].mode, "write");
  assert.equal(rows[0].ok, 1);
  assert.equal(rows[0].duration_ms, 1250);
  assert.equal(rows[0].prompt_excerpt, "Inspect safely");
  assert.equal(rows[0].output_excerpt, "worker output");
});

test("H2 failed dispatch is logged and still returns exit code 2", async (t) => {
  const value = fixture(t);
  const { headless, usage } = await modules();
  const outcome = await headless.run(argvFor(value), {
    env: envFor(value.state),
    runWorker: async () => workerResult({
      ok: false,
      reason: "model_error",
      text: "",
      exitCode: 9,
      durationMs: 80,
    }),
  });
  assert.equal(outcome.exitCode, 2);
  assert.equal(outcome.result.reason, "model_error");
  assert.equal(existsSync(value.out), false);
  const [row] = usage.readRuns(usage.usageLogPath({ env: envFor(value.state) }));
  assert.equal(row.ok, 0);
  assert.equal(row.reason, "model_error");
  assert.equal(row.exit_code, 9);
  assert.equal(row.output_excerpt, "");
});

test("H3 prompt and output excerpts are redacted, UTF-8 safe, and at most 1024 bytes", async (t) => {
  const value = fixture(t);
  const token = `ghp_${"a".repeat(30)}`;
  writeFileSync(value.prompt, `${token} ${"界".repeat(2000)}`);
  const { headless, usage } = await modules();
  await headless.run(argvFor(value), {
    env: envFor(value.state),
    runWorker: async () => workerResult({ text: `${token} ${"界".repeat(30000)}` }),
  });
  const [row] = usage.readRuns(usage.usageLogPath({ env: envFor(value.state) }));
  for (const excerpt of [row.prompt_excerpt, row.output_excerpt]) {
    assert.match(excerpt, /\[REDACTED\]/u);
    assert.equal(excerpt.includes(token), false);
    assert.ok(Buffer.byteLength(excerpt, "utf8") <= 1024);
    assert.equal(Buffer.from(excerpt).toString("utf8"), excerpt);
  }
});

test("H4 disabled logging creates no usage database", async (t) => {
  const value = fixture(t);
  const headless = await import("../src/headless-cli.js");
  const outcome = await headless.run(argvFor(value), {
    env: envFor(value.state, { PM_SKILL_USAGE_LOG: "0" }),
    runWorker: async () => workerResult(),
  });
  assert.equal(outcome.exitCode, 0);
  assert.equal(existsSync(join(value.state, "usage.sqlite")), false);
});

test("H5 unsafe usage database warns once but cannot change dispatch output", (t) => {
  const value = fixture(t);
  mkdirSync(value.state, { mode: 0o700 });
  const outside = join(value.root, "outside.bin");
  const worker = join(value.root, "worker.mjs");
  writeFileSync(outside, "untouched");
  writeFileSync(worker, "for await (const _ of process.stdin) {} process.stdout.write('worker output');\n");
  symlinkSync(outside, join(value.state, "usage.sqlite"));
  const child = spawnSync(process.execPath, [
    join(ROOT, "src", "headless-cli.js"),
    "run",
    "--cwd", value.cwd,
    "--out", value.out,
    "--prompt-file", value.prompt,
    "--",
    process.execPath,
    worker,
  ], {
    cwd: ROOT,
    env: envFor(value.state),
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).ok, true);
  assert.equal(readFileSync(value.out, "utf8"), "worker output");
  assert.deepEqual(child.stderr.trim().split("\n").filter(Boolean), [WARNING]);
  assert.equal(readFileSync(outside, "utf8"), "untouched");
});

test("H6 run readers support filters, summaries, empty logs, and old databases", async (t) => {
  const { usage } = await modules();
  const state = temporaryDirectory(t, "pm-run-readers-");
  const log = usage.openUsageLog({ env: envFor(state) });
  assert.equal(typeof log.recordRun, "function");
  log.recordRun(entry({ ts: "2026-12-12T10:00:00.000Z", kind: "test", model: "m/a", ok: true, duration_ms: 1000, cost: 1 }));
  log.recordRun(entry({ ts: "2026-12-12T11:00:00.000Z", kind: "review", model: "m/b", ok: false, reason: "failed", duration_ms: 3000, cost: 2 }));
  log.recordRun(entry({ ts: "2026-12-12T12:00:00.000Z", kind: "test", model: "m/a", ok: true, duration_ms: 2000, cost: null }));
  log.close();
  const path = usage.usageLogPath({ env: envFor(state) });
  assert.deepEqual(usage.readRuns(path, { kind: "test" }).map((row) => row.ts), [
    "2026-12-12T12:00:00.000Z",
    "2026-12-12T10:00:00.000Z",
  ]);
  assert.equal(usage.readRuns(path, { since: "2026-12-12T11:00:00.000Z" }).length, 2);
  assert.throws(() => usage.readRuns(path, { limit: -1 }), (error) => error?.code === "INVALID_ARGUMENT");
  const summary = usage.summarizeRuns(path);
  assert.deepEqual({ total: summary.total, ok: summary.ok, failed: summary.failed, cost: summary.cost }, {
    total: 3, ok: 2, failed: 1, cost: 3,
  });
  assert.deepEqual(summary.byKind.find((row) => row.kind === "test"), {
    kind: "test", model: "m/a", count: 2, failed: 0, avgMs: 1500, cost: 1,
  });

  const emptyState = temporaryDirectory(t, "pm-run-empty-");
  const emptyLog = usage.openUsageLog({ env: envFor(emptyState) });
  emptyLog.close();
  const emptyPath = usage.usageLogPath({ env: envFor(emptyState) });
  assert.deepEqual(usage.readRuns(emptyPath), []);
  assert.deepEqual(usage.summarizeRuns(emptyPath), {
    total: 0, ok: 0, failed: 0, cost: 0, byKind: [], bySource: [], first: null, last: null,
  });

  const oldState = temporaryDirectory(t, "pm-run-old-");
  const oldPath = join(oldState, "usage.sqlite");
  const { prepareSqliteCli } = await import("../src/sqlite-cli.js");
  const { DatabaseSync } = prepareSqliteCli();
  const db = new DatabaseSync(oldPath);
  db.exec("CREATE TABLE pm_usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO pm_usage_meta VALUES ('schema_version', '1')");
  db.close();
  assert.deepEqual(usage.readRuns(oldPath), []);
  assert.deepEqual(usage.summarizeRuns(oldPath), {
    total: 0, ok: 0, failed: 0, cost: 0, byKind: [], bySource: [], first: null, last: null,
  });
});

test("H7 usage CLI exposes runs and summary.runs, including a missing database", async (t) => {
  const { usage } = await modules();
  const state = temporaryDirectory(t, "pm-run-cli-");
  const log = usage.openUsageLog({ env: envFor(state) });
  log.recordRun(entry());
  log.close();

  const runs = runUsageCli(state, ["runs", "--limit", "1", "--kind", "test"]);
  assert.equal(runs.status, 0, runs.stderr);
  const runsPayload = JSON.parse(runs.stdout);
  assert.equal(runsPayload.runs.length, 1);
  assert.equal(runsPayload.runs[0].kind, "test");
  const summary = runUsageCli(state, ["summary"]);
  assert.equal(summary.status, 0, summary.stderr);
  assert.equal(JSON.parse(summary.stdout).runs.total, 1);

  const missing = temporaryDirectory(t, "pm-run-cli-missing-");
  assert.deepEqual(JSON.parse(runUsageCli(missing, ["runs"]).stdout), { runs: [] });
  assert.deepEqual(JSON.parse(runUsageCli(missing, ["summary"]).stdout).runs, {
    total: 0, ok: 0, failed: 0, cost: 0, byKind: [], bySource: [], first: null, last: null,
  });
});

test("H8 monitor runs route validates queries, Host, and security headers", async (t) => {
  const { usage } = await modules();
  const state = temporaryDirectory(t, "pm-run-monitor-");
  const rootsBase = temporaryDirectory(t, "pm-run-monitor-roots-");
  const log = usage.openUsageLog({ env: envFor(state) });
  log.recordRun(entry());
  log.close();
  const path = usage.usageLogPath({ env: envFor(state) });
  const started = await startMonitor(t, path, {
    claudeCode: join(rootsBase, "claude"),
    pi: join(rootsBase, "pi"),
  });
  const response = await httpCall(started.url, "/api/runs?limit=1&kind=test&since=2026-12-12T00%3A00%3A00Z");
  assert.equal(response.status, 200);
  const payload = JSON.parse(response.body);
  assert.equal(payload.summary.total, 1);
  assert.equal(payload.runs.length, 1);
  assert.equal(response.headers["content-security-policy"].startsWith("default-src 'none'"), true);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal((await httpCall(started.url, "/api/runs?limit=0")).status, 400);
  assert.equal((await httpCall(started.url, "/api/runs?limit=1001")).status, 400);
  assert.equal((await httpCall(started.url, "/api/runs?extra=1")).status, 400);
  const port = new URL(started.url).port;
  assert.equal((await httpCall(started.url, "/api/runs", { host: `evil.example:${port}` })).status, 421);
});

test("H9 monitor page has the headless section and app.js avoids unsafe DOM or eval APIs", async (t) => {
  const base = temporaryDirectory(t, "pm-run-page-");
  const started = await startMonitor(t, join(base, "missing.sqlite"), {
    claudeCode: join(base, "claude"),
    pi: join(base, "pi"),
  });
  const page = await httpCall(started.url, "/");
  const script = await httpCall(started.url, "/app.js");
  assert.match(page.body, /无头派工/u);
  assert.ok(page.body.indexOf("无头派工") > page.body.indexOf("最近调用"));
  const assets = `${page.body}\n${script.body}`;
  for (const kind of ["understand", "design", "plan", "write", "test", "review", "conclude", "confirm"]) {
    assert.match(assets, new RegExp(`(?:value=["']${kind}["']|["']${kind}["'])`, "u"), kind);
  }
  for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"]) {
    assert.equal(script.body.includes(banned), false, banned);
  }
  assert.match(script.body, /createElement/u);
  assert.match(script.body, /textContent/u);
});

test("H10 every existing test that mentions headless-cli opts out or injects a usage log", () => {
  const testDirectory = join(ROOT, "test");
  const exemptions = new Set([
    "headless-run-log.test.js",
    "headless-run-log-acceptance.test.js",
  ]);
  const offenders = [];
  for (const name of readdirSync(testDirectory)) {
    if (!name.endsWith(".test.js") || exemptions.has(name)) continue;
    const source = readFileSync(join(testDirectory, name), "utf8");
    if (
      source.includes("headless-cli") &&
      !source.includes("PM_SKILL_USAGE_LOG") &&
      !source.includes("usageLog")
    ) {
      offenders.push(name);
    }
  }
  assert.deepEqual(offenders, []);
});
