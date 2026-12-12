import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { excerpt, redactText } from "../src/redact.js";
import { run as runProjectCli } from "../src/project-cli.js";
import {
  openUsageLog,
  readCalls,
  summarize,
  usageLogPath,
} from "../src/usage-log.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER = join(ROOT, "src", "mcp-server.js");
const USAGE_CLI = join(ROOT, "src", "usage-cli.js");

function temporaryDirectory(t, prefix = "pm-usage-") {
  const path = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 5 }));
  return path;
}

function startServer(t, env) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let stdout = "";
  let stderr = "";
  const pending = [];
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    while (stdout.includes("\n")) {
      const newline = stdout.indexOf("\n");
      const line = stdout.slice(0, newline);
      stdout = stdout.slice(newline + 1);
      pending.shift()?.resolve(JSON.parse(line));
    }
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.once("error", (error) => {
    while (pending.length > 0) pending.shift().reject(error);
  });
  let id = 1;
  const peer = {
    request(method, params) {
      const response = new Promise((resolve, reject) => pending.push({ resolve, reject }));
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: id++, method, params })}\n`);
      return response;
    },
    stderr: () => stderr,
    async close() {
      child.stdin.end();
      await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    },
  };
  t.after(async () => {
    if (child.exitCode === null) await peer.close();
  });
  return peer;
}

function call(peer, name, args) {
  return peer.request("tools/call", { name, arguments: args });
}

async function initializedProject(t) {
  const project = temporaryDirectory(t, "pm-usage-project-");
  await runProjectCli([
    "init", "--project", project, "--name", "Usage fixture", "--objective", "Test usage log",
  ]);
  return project;
}

function runUsageCli(state, args) {
  return spawnSync(process.execPath, [USAGE_CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env, PM_SKILL_STATE_DIR: state },
    encoding: "utf8",
  });
}

test("MCP records calls with client, capability, project, status, and CLI summaries", async (t) => {
  const state = temporaryDirectory(t);
  const project = await initializedProject(t);
  const peer = startServer(t, { PM_SKILL_STATE_DIR: state });
  await peer.request("initialize", {
    protocolVersion: "2025-11-25",
    clientInfo: { name: "probe", version: "1.2.3" },
  });
  await call(peer, "pm_roles", {});
  await call(peer, "pm_call", { capability: "plan.brief", arguments: { project } });
  await call(peer, "unknown", {});
  await peer.close();

  const path = usageLogPath({ env: { PM_SKILL_STATE_DIR: state } });
  const rows = readCalls(path, { limit: 10 });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(({ tool }) => tool), ["unknown", "pm_call", "pm_roles"]);
  for (const row of rows) {
    assert.equal(row.client, "probe");
    assert.equal(row.client_version, "1.2.3");
    assert.equal(row.server_pid > 0, true);
    assert.equal(row.duration_ms >= 0, true);
    assert.match(row.ts, /^\d{4}-\d\d-\d\dT/);
  }
  assert.equal(rows[0].ok, 0);
  assert.equal(rows[0].error_code, "RPC_-32602");
  assert.equal(rows[1].capability, "plan.brief");
  assert.equal(rows[1].project, project);
  assert.equal(rows[1].ok, 1);
  assert.equal(rows[2].project, null);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);

  const summary = JSON.parse(runUsageCli(state, ["summary"]).stdout);
  assert.equal(summary.total, 3);
  assert.equal(summary.ok, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.byTool.find(({ tool }) => tool === "pm_roles").count, 1);
  const filtered = JSON.parse(runUsageCli(state, ["calls", "--tool", "pm_roles"]).stdout);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].tool, "pm_roles");
});

test("logging is optional and never changes the tool response", async (t) => {
  const state = temporaryDirectory(t);
  const enabled = startServer(t, { PM_SKILL_STATE_DIR: state });
  const disabled = startServer(t, {
    PM_SKILL_STATE_DIR: join(state, "disabled"),
    PM_SKILL_USAGE_LOG: "0",
  });
  const first = await call(enabled, "pm_roles", {});
  const second = await call(disabled, "pm_roles", {});
  assert.deepEqual(first, second);
  await enabled.close();
  await disabled.close();
  assert.equal(existsSync(join(state, "disabled", "usage.sqlite")), false);
});

test("arguments and results are redacted, UTF-8 safe, and bounded", (t) => {
  const state = temporaryDirectory(t);
  const log = openUsageLog({ env: { PM_SKILL_STATE_DIR: state } });
  log.record({
    ts: new Date().toISOString(),
    client: null,
    client_version: null,
    server_pid: process.pid,
    tool: "fixture",
    capability: null,
    project: null,
    ok: true,
    error_code: null,
    duration_ms: 0,
    arguments: { token: `ghp_${"a".repeat(30)}`, body: "界".repeat(4000) },
    result: `Bearer ${"b".repeat(30)} ${"界".repeat(4000)}`,
  });
  log.close();
  const [row] = readCalls(usageLogPath({ env: { PM_SKILL_STATE_DIR: state } }));
  assert.match(row.args_excerpt, /\[REDACTED\]/);
  assert.match(row.result_excerpt, /\[REDACTED\]/);
  assert.ok(Buffer.byteLength(row.args_excerpt) <= 2048);
  assert.ok(Buffer.byteLength(row.result_excerpt) <= 2048);
  assert.equal(Buffer.from(row.args_excerpt).toString("utf8"), row.args_excerpt);
});

test("an unusable state path warns once and tools continue", async (t) => {
  const base = temporaryDirectory(t);
  const state = join(base, "not-a-directory");
  writeFileSync(state, "fixture");
  const peer = startServer(t, { PM_SKILL_STATE_DIR: state });
  assert.equal((await call(peer, "pm_roles", {})).result.isError, false);
  assert.equal((await call(peer, "pm_roles", {})).result.isError, false);
  await peer.close();
  const warnings = peer.stderr().trim().split("\n").filter(Boolean).map(JSON.parse);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].warning.code, "USAGE_LOG_FAILED");
});

test("summary and calls return stable empty and filtered shapes", (t) => {
  const missing = temporaryDirectory(t);
  assert.deepEqual(JSON.parse(runUsageCli(missing, ["summary"]).stdout), {
    total: 0, ok: 0, failed: 0, byTool: [], byProject: [], byClient: [], first: null, last: null,
    runs: { total: 0, ok: 0, failed: 0, cost: 0, byKind: [], bySource: [], first: null, last: null },
  });
  assert.deepEqual(JSON.parse(runUsageCli(missing, ["calls"]).stdout), []);

  const state = temporaryDirectory(t);
  const log = openUsageLog({ env: { PM_SKILL_STATE_DIR: state } });
  for (const [tool, project, ok, duration] of [
    ["a", "/p", true, 10], ["a", "/p", false, 20], ["b", null, true, 9],
  ]) {
    log.record({
      ts: new Date().toISOString(), client: "c", client_version: null,
      server_pid: process.pid, tool, capability: null, project, ok,
      error_code: ok ? null : "FAIL", duration_ms: duration, arguments: {}, result: {},
    });
  }
  log.close();
  const path = usageLogPath({ env: { PM_SKILL_STATE_DIR: state } });
  const summary = summarize(path);
  assert.deepEqual(summary.byTool[0], { tool: "a", count: 2, failed: 1, avgMs: 15 });
  assert.equal(readCalls(path, { project: "/p", tool: "a", limit: 1 }).length, 1);
});

test("redaction covers documented secret shapes and excerpt does not split characters", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----";
  const samples = [
    `Bearer ${"a".repeat(20)}`,
    `sk-ant-${"b".repeat(20)}`,
    `github_pat_${"c".repeat(24)}`,
    `AKIA${"D".repeat(16)}`,
    pem,
    '{"password":"x"}',
  ];
  for (const sample of samples) assert.match(redactText(sample), /\[REDACTED\]/);
  assert.equal(redactText("plain text"), "plain text");
  const shortened = excerpt("界".repeat(1000), 100);
  assert.ok(Buffer.byteLength(shortened) <= 100);
  assert.equal(Buffer.from(shortened).toString("utf8"), shortened);
});

// Added by the main agent after review round 1 (high): a symlinked usage
// database (or WAL/SHM sidecar) must not redirect writes outside the state dir.
test("openUsageLog refuses a symlinked database or sidecar without touching the target", async (t) => {
  const { mkdtempSync, rmSync, symlinkSync, writeFileSync, statSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { openUsageLog } = await import("../src/usage-log.js");
  for (const name of ["usage.sqlite", "usage.sqlite-wal", "usage.sqlite-shm"]) {
    const base = mkdtempSync(join(tmpdir(), "usage-symlink-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const state = join(base, "state");
    const outside = join(base, "outside.bin");
    writeFileSync(outside, "untouched");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(state, { mode: 0o700 });
    symlinkSync(outside, join(state, name));
    const before = statSync(outside).mode;
    assert.throws(() => openUsageLog({ env: { PM_SKILL_STATE_DIR: state } }), (error) => error?.code === "INVALID_ARGUMENT", name);
    assert.equal(readFileSync(outside, "utf8"), "untouched", name);
    assert.equal(statSync(outside).mode, before, name);
  }
});
