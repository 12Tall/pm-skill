import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  backupProject,
  checkBackup,
  restoreProject,
} from "../src/project-backup.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ERROR_CLI = join(ROOT, "src", "error-pattern-cli.js");
const PROJECT_CLI = join(ROOT, "src", "project-cli.js");

function temporaryProject(t, prefix = "pm-error-pattern-backup-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "project");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, {
    name: "错误模式备份验收",
    objective: "用合成项目验证项目库写入与备份恢复",
  });
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: store.info().revision,
      actor: "independent-error-pattern-acceptance",
      reason: "准备合成来源与节点",
      changes: [
        {
          op: "input.add",
          id: "U-SOURCE",
          kind: "user",
          text: "将反复错误升级为约束",
          source: "T-133/T-142 合成验收",
        },
        {
          op: "node.add",
          id: "T-SYNTHETIC",
          title: "修复合成错误",
          description: "只用于临时项目验收",
          acceptance: "错误模式与约束可备份恢复",
        },
      ],
    });
  } finally {
    store.close();
  }
  return { root, project };
}

function invoke(cli, args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
}

function cliSuccess(cli, args) {
  const result = invoke(cli, args);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  assert.doesNotThrow(() => JSON.parse(result.stdout), result.stdout);
  return JSON.parse(result.stdout);
}

function cliFailure(cli, args, code) {
  const result = invoke(cli, args);
  assert.equal(result.signal, null);
  assert.notEqual(result.status, 0, result.stdout);
  assert.equal(result.stdout, "");
  assert.doesNotThrow(() => JSON.parse(result.stderr), result.stderr);
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, code);
  return payload;
}

function projectState(project) {
  const store = new ProjectStore(project);
  try {
    const info = store.info();
    return {
      revision: info.revision,
      history: store.history({ after: 0, limit: 50 }),
    };
  } finally {
    store.close();
  }
}

function record(project, {
  id,
  signature,
  occurredAt,
  link = null,
}) {
  const args = [
    "record",
    "--project", project,
    "--category", "test_ci_failure",
    "--signature", signature,
    "--occurred-at", occurredAt,
  ];
  if (id !== undefined) args.push("--id", id);
  if (link !== null) args.push("--link", link);
  return cliSuccess(ERROR_CLI, args);
}

function propose(project, {
  patternId,
  constraintId,
  sourceInput = "U-SOURCE",
}) {
  return cliSuccess(ERROR_CLI, [
    "propose-constraint",
    "--project", project,
    "--id", patternId,
    "--rule", "路径必须由平台无关 API 生成",
    "--scope", "文件路径处理",
    "--forbidden", "禁止拼接平台专属分隔符",
    "--verification", "运行可移植性测试",
    "--source-input", sourceInput,
    "--constraint-id", constraintId,
    "--node", "T-SYNTHETIC",
  ]);
}

function assertSingleHistoryAdvance(before, after, expectedText) {
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.history.length, before.history.length + 1);
  const entry = after.history.at(-1);
  assert.equal(entry.revision, after.revision);
  assert.match(JSON.stringify(entry.changes), expectedText);
}

test("record 成功只推进一次项目 revision 并写入对应 history", (t) => {
  const { project } = temporaryProject(t, "pm-error-record-history-");
  const before = projectState(project);

  const pattern = record(project, {
    id: "ERR-RECORD",
    signature: "Windows Path Failure",
    occurredAt: "2026-01-01T00:00:00Z",
    link: "ci:RUN-1",
  });
  assert.equal(pattern.id, "ERR-RECORD");

  assertSingleHistoryAdvance(before, projectState(project), /ERR-RECORD/u);
});

test("过期版本不能重复计数或生成约束，非法版本不能进入事务", (t) => {
  const { project } = temporaryProject(t);
  const entry = ["record", "--project", project, "--category", "review_bug", "--signature", "路径失败"];
  const rev = projectState(project).revision;
  const first = cliSuccess(ERROR_CLI, [...entry, "--expected-revision", String(rev)]);
  cliFailure(ERROR_CLI, [...entry, "--expected-revision", String(rev)], "STALE_REVISION");
  cliFailure(ERROR_CLI, [...entry, "--expected-revision", "1e1"], "INVALID_ARGUMENT");
  const second = cliSuccess(ERROR_CLI, [...entry, "--expected-revision", String(rev + 1)]);
  assert.equal(second.count, 2);
  const before = projectState(project);
  cliFailure(ERROR_CLI, [
    "propose-constraint", "--project", project, "--id", first.id,
    "--rule", "规则", "--scope", "范围", "--forbidden", "禁止", "--verification", "验证",
    "--source-input", "U-SOURCE", "--expected-revision", String(rev + 1),
  ], "STALE_REVISION");
  assert.deepEqual(projectState(project), before);
});

test("propose-constraint 成功只推进一次 revision 并留下约束 history", (t) => {
  const { project } = temporaryProject(t, "pm-error-proposal-history-");
  record(project, {
    id: "ERR-PROPOSE",
    signature: "重复路径错误",
    occurredAt: "2026-01-01T00:00:00Z",
  });
  record(project, {
    signature: "重复路径错误",
    occurredAt: "2026-01-02T00:00:00Z",
  });
  const before = projectState(project);

  const result = propose(project, {
    patternId: "ERR-PROPOSE",
    constraintId: "C-PROPOSE",
  });
  assert.equal(result.constraintId, "C-PROPOSE");
  assert.equal(result.pattern.constraintId, "C-PROPOSE");

  const after = projectState(project);
  assertSingleHistoryAdvance(before, after, /(?:ERR-PROPOSE|C-PROPOSE)/u);
  const constraint = cliSuccess(PROJECT_CLI, [
    "constraint", "--project", project, "--id", "C-PROPOSE",
  ]);
  assert.equal(constraint.status, "proposed");
  assert.deepEqual(constraint.nodeIds, ["T-SYNTHETIC"]);
});

test("缺失来源的提议失败不推进项目且不留下孤立约束", (t) => {
  const { project } = temporaryProject(t, "pm-error-proposal-rollback-");
  record(project, {
    id: "ERR-ROLLBACK",
    signature: "需要回滚的重复错误",
    occurredAt: "2026-02-01T00:00:00Z",
  });
  record(project, {
    signature: "需要回滚的重复错误",
    occurredAt: "2026-02-02T00:00:00Z",
  });
  const before = projectState(project);

  cliFailure(ERROR_CLI, [
    "propose-constraint",
    "--project", project,
    "--id", "ERR-ROLLBACK",
    "--rule", "失败时必须完整回滚",
    "--scope", "错误模式提议",
    "--forbidden", "禁止留下孤立约束",
    "--verification", "核对 revision、history 与关联",
    "--source-input", "U-MISSING",
    "--constraint-id", "C-ORPHAN",
    "--node", "T-SYNTHETIC",
  ], "NOT_FOUND");

  assert.deepEqual(projectState(project), before);
  const pattern = cliSuccess(ERROR_CLI, [
    "show", "--project", project, "--id", "ERR-ROLLBACK",
  ]);
  assert.equal(pattern.constraintId, null);
  const constraints = cliSuccess(PROJECT_CLI, ["constraints", "--project", project]);
  assert.equal(constraints.some(({ id }) => id === "C-ORPHAN"), false);
});

test("错误模式及项目库只读查询不推进 revision 或 history", (t) => {
  const { project } = temporaryProject(t, "pm-error-readonly-");
  record(project, {
    id: "ERR-READONLY",
    signature: "只读查询错误",
    occurredAt: "2026-03-01T00:00:00Z",
  });
  const before = projectState(project);

  cliSuccess(ERROR_CLI, ["list", "--project", project]);
  cliSuccess(ERROR_CLI, [
    "show", "--project", project, "--id", "ERR-READONLY",
  ]);
  cliSuccess(PROJECT_CLI, ["constraints", "--project", project]);
  cliSuccess(PROJECT_CLI, ["history", "--project", project]);

  assert.deepEqual(projectState(project), before);
});

test("备份恢复后仍可查询反复模式、关联约束、节点及错误链接", (t) => {
  const { root, project } = temporaryProject(t, "pm-error-backup-roundtrip-");
  record(project, {
    id: "ERR-BACKUP",
    signature: "备份中的重复错误",
    occurredAt: "2026-04-01T00:00:00Z",
    link: "ci:RUN-BACKUP",
  });
  record(project, {
    signature: "备份中的重复错误",
    occurredAt: "2026-04-02T00:00:00Z",
    link: "review:REV-BACKUP",
  });
  propose(project, {
    patternId: "ERR-BACKUP",
    constraintId: "C-BACKUP",
  });

  const out = join(root, "error-pattern.sqlite");
  const backup = backupProject(project, { out });
  const checked = checkBackup(backup.out);
  assert.equal(checked.revision, projectState(project).revision);

  const restored = join(root, "restored");
  mkdirSync(restored);
  const restoration = restoreProject(restored, backup.out);
  assert.equal(restoration.revision, checked.revision);

  const patterns = cliSuccess(ERROR_CLI, [
    "list", "--project", restored, "--recurring", "true",
  ]);
  assert.deepEqual(patterns.map(({ id }) => id), ["ERR-BACKUP"]);
  const pattern = cliSuccess(ERROR_CLI, [
    "show", "--project", restored, "--id", "ERR-BACKUP",
  ]);
  assert.equal(pattern.count, 2);
  assert.equal(pattern.constraintId, "C-BACKUP");
  assert.deepEqual(pattern.links, [
    { kind: "ci", targetId: "RUN-BACKUP" },
    { kind: "review", targetId: "REV-BACKUP" },
  ]);
  const constraint = cliSuccess(PROJECT_CLI, [
    "constraint", "--project", restored, "--id", "C-BACKUP",
  ]);
  assert.equal(constraint.sourceInputId, "U-SOURCE");
  assert.deepEqual(constraint.nodeIds, ["T-SYNTHETIC"]);
});

test("checkBackup 拒绝缺少一张错误模式扩展表的备份", (t) => {
  const { root, project } = temporaryProject(t, "pm-error-backup-damaged-");
  record(project, {
    id: "ERR-DAMAGED",
    signature: "损坏备份中的错误",
    occurredAt: "2026-05-01T00:00:00Z",
    link: "ci:RUN-DAMAGED",
  });
  const valid = backupProject(project, { out: join(root, "valid.sqlite") }).out;
  const damaged = join(root, "damaged.sqlite");
  copyFileSync(valid, damaged);
  const db = new DatabaseSync(damaged);
  try {
    db.exec("DROP TABLE pm_project_error_links");
  } finally {
    db.close();
  }

  assert.throws(
    () => checkBackup(damaged),
    (error) => error?.code === "INVALID_BACKUP",
  );
});

test("没有错误模式扩展的旧项目库仍可备份和检查", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-error-backup-legacy-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(root, "project");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "无错误模式扩展的旧项目",
    objective: "验证可选扩展向后兼容",
  });
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    const count = db.prepare(`
      SELECT COUNT(*) AS count FROM sqlite_master
      WHERE type = 'table' AND name LIKE 'pm_project_error_%'
    `).get().count;
    assert.equal(count, 0);
  } finally {
    db.close();
  }

  const backup = backupProject(project, { out: join(root, "legacy.sqlite") });
  assert.equal(checkBackup(backup.out).revision, 1);
});

test("仅有空 .pm 目录时 record 失败且不创建空数据库", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-error-empty-metadata-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(root, "project");
  mkdirSync(join(project, ".pm"), { recursive: true });
  const dbPath = projectDatabasePath(project);
  assert.equal(existsSync(dbPath), false);

  cliFailure(ERROR_CLI, [
    "record",
    "--project", project,
    "--category", "review_bug",
    "--signature", "不应创建数据库",
  ], "NOT_INITIALIZED");

  assert.equal(existsSync(dbPath), false);
});
