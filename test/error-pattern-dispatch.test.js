import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  hasErrorPatternExtension,
  proposeConstraintFromErrorPattern,
  recordErrorPattern,
} from "../src/error-pattern-store.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-error-pattern-dispatch-"));
  const project = join(root, "project");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, {
    name: "反复错误派工测试",
    objective: "验证 T-141",
  });
  return project;
}

function input(id) {
  return {
    op: "input.add",
    id,
    kind: "user",
    text: `输入 ${id}`,
    source: "T-141 测试",
  };
}

function apply(store, changes) {
  return store.apply({
    expectedRevision: store.info().revision,
    actor: "error-pattern-dispatch-test",
    reason: "验证 T-141",
    changes,
  });
}

function seedDispatchProject(project) {
  const store = new ProjectStore(project);
  try {
    apply(store, [
      input("U-SOURCE"),
      {
        op: "node.add",
        id: "T-141-NODE",
        title: "实现错误防范",
        description: "处理反复错误",
        acceptance: "提示包含约束与错误模式",
      },
      {
        op: "kind.set",
        nodeId: "T-141-NODE",
        kind: "write",
        inputId: "U-SOURCE",
      },
    ]);
    return store.info().revision;
  } finally {
    store.close();
  }
}

function proposalOptions() {
  return {
    rule: "路径必须由平台无关 API 生成",
    scope: "文件路径处理",
    forbidden: "禁止拼接平台专属分隔符",
    verification: "运行可移植性测试",
    sourceInputId: "U-SOURCE",
    nodeIds: ["T-141-NODE"],
  };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

test("反复错误可原子提议为约束，非反复错误与重复提议被拒绝", (t) => {
  const project = fixture(t);
  const revision = seedDispatchProject(project);
  const db = new DatabaseSync(projectDatabasePath(project));
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");

  recordErrorPattern(db, {
    id: "ERR-RECUR",
    category: "test_ci_failure",
    signature: "Windows 路径失败",
    prevention: "使用 path.join",
    occurredAt: "2026-01-01T00:00:00Z",
  }, revision);
  recordErrorPattern(db, {
    category: "test_ci_failure",
    signature: "windows 路径失败",
    occurredAt: "2026-01-02T00:00:00Z",
  }, revision);
  recordErrorPattern(db, {
    id: "ERR-ONCE",
    category: "review_bug",
    signature: "只发生一次",
    occurredAt: "2026-01-03T00:00:00Z",
  }, revision);

  assert.throws(
    () => proposeConstraintFromErrorPattern(
      db,
      "ERR-ONCE",
      proposalOptions(),
      revision,
    ),
    expectCode("INVALID_STATE"),
  );

  const proposed = proposeConstraintFromErrorPattern(
    db,
    "ERR-RECUR",
    proposalOptions(),
    revision,
  );
  assert.equal(proposed.constraintId, "ERRC-ERR-RECUR");
  assert.equal(proposed.status, "proposed");
  assert.equal(proposed.pattern.constraintId, "ERRC-ERR-RECUR");
  assert.deepEqual(
    { ...db.prepare(`
      SELECT status,source_input_id,confirmed_input_id
      FROM pm_project_constraint_items WHERE id = ?
    `).get("ERRC-ERR-RECUR") },
    {
      status: "proposed",
      source_input_id: "U-SOURCE",
      confirmed_input_id: null,
    },
  );
  assert.deepEqual(
    db.prepare(`
      SELECT node_id,position FROM pm_project_constraint_nodes
      WHERE constraint_id = ? ORDER BY position
    `).all("ERRC-ERR-RECUR").map((row) => ({ ...row })),
    [{ node_id: "T-141-NODE", position: 0 }],
  );
  assert.throws(
    () => proposeConstraintFromErrorPattern(
      db,
      "ERR-RECUR",
      proposalOptions(),
      revision,
    ),
    expectCode("CONFLICT"),
  );
});

test("确认后的产品约束与反复错误模式同时注入派工提示", (t) => {
  const project = fixture(t);
  const revision = seedDispatchProject(project);
  const db = new DatabaseSync(projectDatabasePath(project));
  db.exec("PRAGMA foreign_keys = ON");
  recordErrorPattern(db, {
    id: "ERR-PROMPT",
    category: "review_bug",
    signature: "遗漏空值\n分支",
    prevention: "增加边界\n测试",
    occurredAt: "2026-02-01T00:00:00Z",
  }, revision);
  recordErrorPattern(db, {
    category: "review_bug",
    signature: "遗漏空值\n分支",
    occurredAt: "2026-02-02T00:00:00Z",
  }, revision);
  proposeConstraintFromErrorPattern(
    db,
    "ERR-PROMPT",
    proposalOptions(),
    revision,
  );
  db.close();

  const store = new ProjectStore(project);
  try {
    apply(store, [
      input("U-CONFIRM"),
      {
        op: "constraint.update",
        id: "ERRC-ERR-PROMPT",
        patch: {
          status: "confirmed",
          confirmedInputId: "U-CONFIRM",
        },
      },
    ]);
    const dispatch = store.nodeDispatch("T-141-NODE");
    assert.match(dispatch.prompt, /# 产品约束（实现、测试、审查、返工共用）/u);
    assert.match(
      dispatch.prompt,
      /ERRC-ERR-PROMPT 防范反复错误：遗漏空值 ↵ 分支：路径必须由平台无关 API 生成/u,
    );
    assert.match(
      dispatch.prompt,
      /# 反复错误模式（已达第2次以上，注意防范）/u,
    );
    assert.match(
      dispatch.prompt,
      /- ERR-PROMPT \[review_bug\] 遗漏空值 ↵ 分支（次数：2；防范：增加边界 ↵ 测试；关联约束：ERRC-ERR-PROMPT）/u,
    );
    assert.equal(Object.hasOwn(dispatch, "recurringErrorIds"), false);
  } finally {
    store.close();
  }
});

test("无错误模式扩展时派工正常且只读检查不建表", (t) => {
  const project = fixture(t);
  seedDispatchProject(project);
  const store = new ProjectStore(project);
  try {
    const dispatch = store.nodeDispatch("T-141-NODE");
    assert.doesNotMatch(dispatch.prompt, /# 反复错误模式/u);
  } finally {
    store.close();
  }

  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    assert.equal(hasErrorPatternExtension(db), false);
    assert.deepEqual(
      db.prepare(`
        SELECT name FROM sqlite_master
        WHERE name LIKE 'pm_project_error_%'
        ORDER BY name
      `).all(),
      [],
    );
  } finally {
    db.close();
  }
});

test("超长或含空字符的反复错误模式被截断并转义，不阻断派工", (t) => {
  const project = fixture(t);
  seedDispatchProject(project);

  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const longSig = `prefix\0${"x".repeat(60000)}`;
    recordErrorPattern(db, {
      id: "ERR-HUGE",
      category: "runtime_tool_error",
      signature: longSig,
      prevention: `prev\0${"p".repeat(60000)}`,
      occurredAt: "2026-01-01T00:00:00Z",
    }, 2);
    recordErrorPattern(db, {
      category: "runtime_tool_error",
      signature: longSig,
      occurredAt: "2026-01-02T00:00:00Z",
    }, 2);
  } finally {
    db.close();
  }

  const store = new ProjectStore(project);
  try {
    const dispatch = store.nodeDispatch("T-141-NODE");
    assert.match(dispatch.prompt, /- ERR-HUGE \[runtime_tool_error\] prefix/u);
    assert.equal(dispatch.prompt.includes("\0"), false);
    assert.ok(Buffer.byteLength(dispatch.prompt, "utf8") <= 100000);

    const baseLen = Buffer.byteLength(dispatch.prompt, "utf8");
    const extraNeed = 99980 - baseLen;
    if (extraNeed > 0) {
      const tight = store.nodeDispatch("T-141-NODE", {
        extraPrompt: "a".repeat(extraNeed),
      });
      assert.ok(Buffer.byteLength(tight.prompt, "utf8") <= 100000);
    }
  } finally {
    store.close();
  }
});
