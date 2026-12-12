import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { excerpt, redactText } from "../src/redact.js";
import { prepareSqliteCli } from "../src/sqlite-cli.js";

prepareSqliteCli();
const { DatabaseSync } = await import("node:sqlite");

const ROOT = path.resolve(import.meta.dirname, "..");
const SERVER = path.join(ROOT, "src/mcp-server.js");
const PROJECT_CLI = path.join(ROOT, "src/project-cli.js");
const USAGE_CLI = path.join(ROOT, "src/usage-cli.js");

function isolatedEnv(stateDir, extra = {}) {
  return {
    ...process.env,
    PM_SKILL_STATE_DIR: stateDir,
    ...extra,
  };
}

async function tempDir(t, prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function runJson(script, args, env) {
  const child = spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const text = child.stdout.trim() || child.stderr.trim();
  let value;
  assert.doesNotThrow(() => { value = JSON.parse(text); }, text || "process emitted no JSON");
  return { ...child, value };
}

async function createProject(t, base, name = "project") {
  const project = path.join(base, name);
  await mkdir(project);
  const result = runJson(PROJECT_CLI, [
    "init", "--project", project, "--name", name, "--objective", "usage acceptance",
  ], isolatedEnv(path.join(base, "cli-state"), { PM_SKILL_USAGE_LOG: "0" }));
  assert.equal(result.status, 0, result.stderr);
  return project;
}

class RpcClient {
  constructor(env) {
    this.child = spawn(process.execPath, [SERVER, "--expose", "all"], {
      cwd: ROOT,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.pending = [];
    this.buffer = "";
    this.stderr = "";
    this.nextId = 1;
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.consume(chunk));
    this.child.stderr.on("data", (chunk) => { this.stderr += chunk; });
    this.child.on("error", (error) => {
      while (this.pending.length > 0) this.pending.shift().reject(error);
    });
  }

  consume(chunk) {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length === 0) continue;
      const waiter = this.pending.shift();
      if (waiter) waiter.resolve(JSON.parse(line));
    }
  }

  request(method, params) {
    const id = this.nextId++;
    const response = new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }

  initialize() {
    return this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "probe", version: "1.2.3" },
    });
  }

  call(name, args) {
    return this.request("tools/call", { name, arguments: args });
  }

  async close() {
    if (this.child.exitCode !== null) return;
    this.child.stdin.end();
    await new Promise((resolve, reject) => {
      this.child.once("error", reject);
      this.child.once("close", resolve);
    });
  }
}

async function useClient(t, env) {
  const client = new RpcClient(env);
  t.after(async () => {
    if (client.child.exitCode === null) {
      client.child.kill("SIGKILL");
      await new Promise((resolve) => client.child.once("close", resolve));
    }
  });
  return client;
}

function readDatabase(file, sql, params = []) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

async function populateThreeCalls(t, base) {
  const state = path.join(base, "state");
  const project = await createProject(t, base);
  const client = await useClient(t, isolatedEnv(state));
  await client.initialize();
  const roles = await client.call("pm_roles", {});
  const brief = await client.call("pm_call", {
    capability: "plan.brief",
    arguments: { project },
  });
  const unknown = await client.call("unknown_tool", {});
  await client.close();
  return { state, project, roles, brief, unknown, stderr: client.stderr };
}

function assertSuccessfulTool(response) {
  assert.equal(response.error, undefined);
  assert.equal(response.result?.isError, false);
}

test("U1 logs successful, indirect, and RPC-error tools/call rows", async (t) => {
  const base = await tempDir(t, "pm-usage-u1-");
  const { state, project, roles, brief, unknown, stderr } = await populateThreeCalls(t, base);
  assertSuccessfulTool(roles);
  assertSuccessfulTool(brief);
  assert.equal(unknown.error?.code, -32602);
  assert.equal(stderr, "");

  const database = path.join(state, "usage.sqlite");
  assert.equal(existsSync(database), true);
  const meta = readDatabase(database, "SELECT key, value FROM pm_usage_meta");
  assert.deepEqual(meta.map((row) => ({ ...row })), [{ key: "schema_version", value: "1" }]); // node:sqlite rows have a null prototype
  const rows = readDatabase(database, "SELECT * FROM mcp_calls ORDER BY id");
  assert.equal(rows.length, 3);

  const [direct, indirect, failed] = rows;
  for (const row of rows) {
    assert.equal(row.client, "probe");
    assert.equal(row.client_version, "1.2.3");
    assert.equal(row.server_pid > 0, true);
    assert.equal(Number.isInteger(row.duration_ms), true);
    assert.equal(row.duration_ms >= 0, true);
    assert.equal(Number.isNaN(Date.parse(row.ts)), false);
    assert.equal(row.ts.endsWith("Z"), true);
    assert.equal(typeof row.args_excerpt, "string");
    assert.equal(typeof row.result_excerpt, "string");
  }
  assert.deepEqual(
    [direct.tool, direct.capability, direct.project, direct.ok, direct.error_code],
    ["pm_roles", null, null, 1, null],
  );
  assert.deepEqual(
    [indirect.tool, indirect.capability, indirect.project, indirect.ok, indirect.error_code],
    ["pm_call", "plan.brief", project, 1, null],
  );
  assert.deepEqual(
    [failed.tool, failed.capability, failed.project, failed.ok, failed.error_code],
    ["unknown_tool", null, null, 0, "RPC_-32602"],
  );
});

test("U2 logging does not change tool or JSON-RPC results", async (t) => {
  const base = await tempDir(t, "pm-usage-u2-");
  const project = await createProject(t, base);
  const enabled = await useClient(t, isolatedEnv(path.join(base, "enabled")));
  const disabled = await useClient(t, isolatedEnv(path.join(base, "disabled"), {
    PM_SKILL_USAGE_LOG: "0",
  }));
  await enabled.initialize();
  await disabled.initialize();

  const calls = [
    ["pm_roles", {}],
    ["pm_call", { capability: "plan.brief", arguments: { project } }],
    ["unknown_tool", {}],
  ];
  for (const [name, args] of calls) {
    assert.deepEqual(await enabled.call(name, args), await disabled.call(name, args));
  }
  await enabled.close();
  await disabled.close();
});

test("U3 PM_SKILL_USAGE_LOG=0 creates no usage database", async (t) => {
  const base = await tempDir(t, "pm-usage-u3-");
  const state = path.join(base, "state");
  const client = await useClient(t, isolatedEnv(state, { PM_SKILL_USAGE_LOG: "0" }));
  await client.initialize();
  assertSuccessfulTool(await client.call("pm_roles", {}));
  await client.close();
  assert.equal(existsSync(path.join(state, "usage.sqlite")), false);
});

test("U4 stored arguments are redacted and truncated to 2048 UTF-8 bytes", async (t) => {
  const base = await tempDir(t, "pm-usage-u4-");
  const state = path.join(base, "state");
  const client = await useClient(t, isolatedEnv(state));
  await client.initialize();
  const secret = `ghp_${"a".repeat(30)}`;
  const response = await client.call("redact_probe", { secret, body: "文".repeat(10_000) });
  assert.equal(response.error?.code, -32602);
  await client.close();

  const [row] = readDatabase(
    path.join(state, "usage.sqlite"),
    "SELECT args_excerpt FROM mcp_calls WHERE tool = ?",
    ["redact_probe"],
  );
  assert.match(row.args_excerpt, /\[REDACTED\]/);
  assert.equal(row.args_excerpt.includes(secret), false);
  assert.equal(Buffer.byteLength(row.args_excerpt, "utf8") <= 2048, true);
});

test("U5 an unusable state path never breaks tools and warns only once", async (t) => {
  const base = await tempDir(t, "pm-usage-u5-");
  const stateFile = path.join(base, "not-a-directory");
  await writeFile(stateFile, "fixture");
  const client = await useClient(t, isolatedEnv(stateFile));
  await client.initialize();
  assertSuccessfulTool(await client.call("pm_roles", {}));
  assertSuccessfulTool(await client.call("pm_roles", {}));
  await client.close();

  const warnings = client.stderr.trim().split("\n").filter(Boolean).flatMap((line) => {
    try {
      const parsed = JSON.parse(line);
      return parsed.warning?.code === "USAGE_LOG_FAILED" ? [parsed] : [];
    } catch {
      return [];
    }
  });
  assert.equal(warnings.length, 1, client.stderr);
});

test("U6 usage CLI summarizes, filters calls, and treats a missing DB as empty", async (t) => {
  const base = await tempDir(t, "pm-usage-u6-");
  const { state, project } = await populateThreeCalls(t, base);
  const env = isolatedEnv(state);

  const summary = runJson(USAGE_CLI, ["summary"], env);
  assert.equal(summary.status, 0, summary.stderr);
  assert.equal(summary.value.total, 3);
  assert.equal(summary.value.ok, 2);
  assert.equal(summary.value.failed, 1);
  assert.deepEqual(
    Object.fromEntries(summary.value.byTool.map((row) => [row.tool, [row.count, row.failed]])),
    { pm_roles: [1, 0], pm_call: [1, 0], unknown_tool: [1, 1] },
  );
  // Calls without a project (e.g. pm_roles) form their own project:null bucket.
  assert.deepEqual(summary.value.byProject, [{ project: null, count: 2 }, { project, count: 1 }]);
  assert.deepEqual(summary.value.byClient, [{ client: "probe", count: 3 }]);
  assert.equal(Number.isNaN(Date.parse(summary.value.first)), false);
  assert.equal(Number.isNaN(Date.parse(summary.value.last)), false);

  const calls = runJson(USAGE_CLI, ["calls", "--tool", "pm_roles"], env);
  assert.equal(calls.status, 0, calls.stderr);
  assert.equal(calls.value.length, 1);
  assert.equal(calls.value[0].tool, "pm_roles");

  const missingEnv = isolatedEnv(path.join(base, "missing-state"));
  const missingSummary = runJson(USAGE_CLI, ["summary"], missingEnv);
  assert.equal(missingSummary.status, 0, missingSummary.stderr);
  assert.deepEqual(missingSummary.value, {
    total: 0,
    ok: 0,
    failed: 0,
    byTool: [],
    byProject: [],
    byClient: [],
    first: null,
    last: null,
    // T-103: summary also reports headless runs.
    runs: { total: 0, ok: 0, failed: 0, cost: 0, byKind: [], bySource: [], first: null, last: null },
  });
  const missingCalls = runJson(USAGE_CLI, ["calls"], missingEnv);
  assert.equal(missingCalls.status, 0, missingCalls.stderr);
  assert.deepEqual(missingCalls.value, []);
});

test("U7 redact.js masks contracted secret shapes and truncates on character boundaries", () => {
  const cases = [
    "Bearer abcdefghijklmnop",
    `sk-ant-${"a".repeat(20)}`,
    `github_pat_${"a".repeat(24)}`,
    `AKIA${"A".repeat(16)}`,
    "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----",
    "{\"password\":\"x\"}",
  ];
  for (const value of cases) {
    const redacted = redactText(value);
    assert.match(redacted, /\[REDACTED\]/, value);
    assert.equal(redacted.includes("secret\n"), false, value);
  }
  assert.equal(redactText("ordinary plain text"), "ordinary plain text");
  const cut = excerpt("😀😀", 7);
  assert.equal(cut, "😀…");
  assert.equal(Buffer.byteLength(cut, "utf8") <= 7, true);
  assert.equal(cut.includes("�"), false);
});
