import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { prepareSqliteCli } from "../src/sqlite-cli.js";
import {
  openUsageLog,
  readStages,
  recordStage,
  summarizeStages,
  usageLogPath,
} from "../src/usage-log.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "src", "usage-cli.js");
const { DatabaseSync } = prepareSqliteCli();

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pm-stage-metrics-"));
  const state = path.join(root, "state");
  const project = path.join(root, "project");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    state,
    project: realpathSync(project),
    options: { env: { PM_SKILL_STATE_DIR: state } },
  };
}

function cli(value, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env, PM_SKILL_STATE_DIR: value.state },
    encoding: "utf8",
  });
}

function cliJson(value, args) {
  const result = cli(value, args);
  const text = result.stdout.trim() || result.stderr.trim();
  return { ...result, value: JSON.parse(text) };
}

function stage(value, overrides = {}) {
  return {
    project: value.project,
    stage: "write",
    session_mode: "new",
    source: "reported",
    ...overrides,
  };
}

function assertInvalid(operation) {
  assert.throws(operation, (error) => error?.code === "INVALID_ARGUMENT");
}

function group(summary, name) {
  return summary.byStage.find(({ stage: stageName }) => stageName === name);
}

test("M1 stage-add 写入并读取，非法枚举与负数返回 INVALID_ARGUMENT", (t) => {
  const value = fixture(t);
  const added = cliJson(value, [
    "stage-add", "--project", value.project, "--stage", "write",
    "--session-mode", "handoff", "--node", "T-128", "--duration-ms", "25",
    "--tool-calls", "3", "--input-tokens", "100", "--output-tokens", "40",
    "--retries", "1", "--management-ms", "5", "--note", "合同写作",
  ]);
  assert.equal(added.status, 0, added.stderr);
  assert.equal(Number.isSafeInteger(added.value.id), true);

  const [row] = readStages(usageLogPath(value.options), { project: value.project });
  assert.deepEqual(
    {
      project: row.project,
      node: row.node,
      stage: row.stage,
      session_mode: row.session_mode,
      duration_ms: row.duration_ms,
      tool_calls: row.tool_calls,
      input_tokens: row.input_tokens,
      output_tokens: row.output_tokens,
      retries: row.retries,
      management_ms: row.management_ms,
      source: row.source,
      note: row.note,
    },
    {
      project: value.project,
      node: "T-128",
      stage: "write",
      session_mode: "handoff",
      duration_ms: 25,
      tool_calls: 3,
      input_tokens: 100,
      output_tokens: 40,
      retries: 1,
      management_ms: 5,
      source: "reported",
      note: "合同写作",
    },
  );

  for (const args of [
    ["--stage", "invalid", "--session-mode", "new"],
    ["--stage", "write", "--session-mode", "invalid"],
    ["--stage", "write", "--session-mode", "new", "--duration-ms", "-1"],
  ]) {
    const failed = cliJson(value, ["stage-add", "--project", value.project, ...args]);
    assert.notEqual(failed.status, 0);
    assert.equal(failed.value.error.code, "INVALID_ARGUMENT");
  }
});

test("M2 汇总把空值计入 unknown，且不按零充当已知值", (t) => {
  const value = fixture(t);
  recordStage(value.options, stage(value, { duration_ms: 10, tool_calls: 0 }));
  recordStage(value.options, stage(value, { duration_ms: null, tool_calls: null }));

  const summary = summarizeStages(usageLogPath(value.options), { project: value.project });
  const write = group(summary, "write");
  assert.equal(write.records, 2);
  assert.deepEqual(write.duration_ms, { sum: 10, known: 1, unknown: 1 });
  assert.deepEqual(write.tool_calls, { sum: 0, known: 1, unknown: 1 });
  assert.deepEqual(write.input_tokens, { sum: 0, known: 0, unknown: 2 });
});

test("M3 includeRuns 按 kind 并入无头派工并标为 measured/new", (t) => {
  const value = fixture(t);
  const log = openUsageLog(value.options);
  log.recordRun({
    ts: "2026-12-14T10:00:00.000Z",
    kind: "review",
    node: "T-128",
    project: value.project,
    ok: true,
    duration_ms: 70,
    input_tokens: 11,
    output_tokens: 7,
    prompt: "不应进入阶段度量",
    output: "不应进入阶段度量",
  });
  log.close();

  const withoutRuns = summarizeStages(usageLogPath(value.options), { project: value.project });
  assert.equal(withoutRuns.records, 0);
  const summary = summarizeStages(usageLogPath(value.options), {
    project: value.project,
    node: "T-128",
    includeRuns: true,
  });
  assert.equal(summary.records, 1);
  assert.deepEqual(summary.bySource, { measured: 1, reported: 0 });
  assert.deepEqual(summary.bySessionMode, { new: 1, handoff: 0, continued: 0, unknown: 0 });
  assert.deepEqual(group(summary, "review").duration_ms, { sum: 70, known: 1, unknown: 0 });
});

test("M4 bySessionMode 分别统计四种会话方式", (t) => {
  const value = fixture(t);
  for (const session_mode of ["new", "handoff", "continued", "unknown", "new"]) {
    recordStage(value.options, stage(value, { session_mode }));
  }
  assert.deepEqual(
    summarizeStages(usageLogPath(value.options), { project: value.project }).bySessionMode,
    { new: 2, handoff: 1, continued: 1, unknown: 1 },
  );
});

test("M5 firstAcceptance 有验收时间时计算耗时，无验收时间时单列未达标", (t) => {
  const value = fixture(t);
  recordStage(value.options, stage(value, { ts: "2026-12-14T10:00:00.000Z" }));
  recordStage(value.options, stage(value, { ts: "2026-12-14T10:05:00.000Z", stage: "test" }));
  const pathToLog = usageLogPath(value.options);

  const accepted = summarizeStages(pathToLog, {
    project: value.project,
    acceptedAt: "2026-12-14T10:10:00.000Z",
  });
  assert.equal(accepted.firstAcceptance, 600_000);
  assert.equal(accepted.firstAcceptanceNote, null);

  const pending = summarizeStages(pathToLog, { project: value.project });
  assert.equal(pending.firstAcceptance, null);
  assert.equal(pending.firstAcceptanceNote, "未达标或未提供");
});

// 版本号保持1：新表是纯增量，旧版技能（只接受版本1）仍能打开同一个本机用量库。
test("M6 版本 1 用量库写打开后加表、保留旧数据且版本号不变", (t) => {
  const value = fixture(t);
  mkdirSync(value.state);
  const database = usageLogPath(value.options);
  const old = new DatabaseSync(database);
  old.exec(`
    CREATE TABLE pm_usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO pm_usage_meta VALUES ('schema_version', '1');
    CREATE TABLE mcp_calls (
      id INTEGER PRIMARY KEY, ts TEXT NOT NULL, client TEXT, client_version TEXT,
      server_pid INTEGER NOT NULL, tool TEXT NOT NULL, capability TEXT, project TEXT,
      ok INTEGER NOT NULL, error_code TEXT, duration_ms INTEGER NOT NULL,
      args_excerpt TEXT NOT NULL, result_excerpt TEXT NOT NULL
    );
    INSERT INTO mcp_calls VALUES (
      1, '2026-12-14T00:00:00.000Z', NULL, NULL, 1, 'old', NULL, '/old',
      1, NULL, 2, '{}', '{}'
    );
    CREATE TABLE headless_runs (
      id INTEGER PRIMARY KEY, ts TEXT NOT NULL, kind TEXT, via TEXT, model TEXT,
      effort TEXT, mode TEXT, node TEXT, project TEXT, ok INTEGER NOT NULL,
      reason TEXT, exit_code INTEGER, signal TEXT, duration_ms INTEGER NOT NULL,
      input_tokens INTEGER, output_tokens INTEGER, cost REAL,
      prompt_excerpt TEXT NOT NULL, output_excerpt TEXT NOT NULL
    );
    INSERT INTO headless_runs (
      id, ts, kind, project, ok, duration_ms, prompt_excerpt, output_excerpt
    ) VALUES (1, '2026-12-14T00:00:00.000Z', 'write', '/old', 1, 3, 'p', 'o');
  `);
  old.close();

  openUsageLog(value.options).close();
  const migrated = new DatabaseSync(database, { readOnly: true });
  try {
    assert.equal(
      migrated.prepare("SELECT value FROM pm_usage_meta WHERE key = 'schema_version'").get().value,
      "1",
    );
    assert.equal(
      migrated.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'stage_records'").get().present,
      1,
    );
    assert.deepEqual(
      { ...migrated.prepare("SELECT id, tool, project, duration_ms FROM mcp_calls").get() },
      { id: 1, tool: "old", project: "/old", duration_ms: 2 },
    );
    assert.deepEqual(
      { ...migrated.prepare("SELECT id, kind, project, duration_ms FROM headless_runs").get() },
      { id: 1, kind: "write", project: "/old", duration_ms: 3 },
    );
  } finally {
    migrated.close();
  }
});

test("M7 note 拒绝控制字符与超过 500 码点的文本", (t) => {
  const value = fixture(t);
  assertInvalid(() => recordStage(value.options, stage(value, { note: "a\tb" })));
  assertInvalid(() => recordStage(value.options, stage(value, { note: "字".repeat(501) })));
  assert.doesNotThrow(() => recordStage(value.options, stage(value, { note: "第一行\n第二行" })));
});

// —— 第1轮审查（T-128）证实的缺陷 ——

test("M9 主指标从该项目最早一条记录算起，不受since筛选影响", (t) => {
  const value = fixture(t);
  recordStage(value.options, stage(value, { ts: "2026-12-14T10:00:00.000Z" }));
  recordStage(value.options, stage(value, { ts: "2026-12-14T10:05:00.000Z", stage: "test" }));
  const summary = summarizeStages(usageLogPath(value.options), {
    project: value.project,
    since: "2026-12-14T10:05:00.000Z",
    acceptedAt: "2026-12-14T10:10:00.000Z",
  });
  assert.equal(summary.firstAcceptance.durationMs ?? summary.firstAcceptance, 600000);
});

test("M10 recordStage把项目路径规范为真实路径", (t) => {
  const value = fixture(t);
  const relative = path.relative(process.cwd(), value.project);
  recordStage(value.options, stage(value, { project: relative }));
  const rows = readStages(usageLogPath(value.options), { project: value.project });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].project, value.project);
});

test("M11 用量库尚不存在时也拒绝非法时间参数", (t) => {
  const value = fixture(t);
  const result = cli(value, ["stages", "--project", value.project, "--since", "invalid", "--accepted-at", "invalid"]);
  assert.notEqual(result.status, 0);
});

test("M12 库不存在时时间参数也按与库存在时相同的严格格式校验", (t) => {
  const value = fixture(t);
  for (const name of ["--since", "--accepted-at"]) {
    const result = cli(value, ["stages", "--project", value.project, name, "2026-12-14"]);
    assert.notEqual(result.status, 0, name);
  }
});
