import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  ensureErrorPatternExtension,
  getErrorPattern,
  linkErrorConstraint,
  listErrorPatterns,
  recordErrorPattern,
} from "../src/error-pattern-store.js";

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

test("ensureErrorPatternExtension 初始化完整扩展表并可重复校验", (t) => {
  const db = database();
  t.after(() => db.close());

  assert.equal(ensureErrorPatternExtension(db), true);
  assert.equal(ensureErrorPatternExtension(db), true);
  assert.deepEqual(
    db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name LIKE 'pm_project_error_%'
      ORDER BY name ASC
    `).all().map((row) => row.name),
    [
      "pm_project_error_links",
      "pm_project_error_patterns",
      "pm_project_error_schema",
    ],
  );
  assert.deepEqual(
    db.prepare("SELECT id,version FROM pm_project_error_schema").all()
      .map((row) => ({ id: row.id, version: row.version })),
    [{ id: 1, version: 1 }],
  );
});

test("ensureErrorPatternExtension 拒绝部分扩展、缺列与额外前缀对象", () => {
  for (const setup of [
    (db) => db.exec(`CREATE TABLE pm_project_error_schema (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL CHECK (version = 1)
    ); INSERT INTO pm_project_error_schema VALUES (1,1)`),
    (db) => {
      ensureErrorPatternExtension(db);
      db.exec("ALTER TABLE pm_project_error_patterns DROP COLUMN prevention");
    },
    (db) => {
      ensureErrorPatternExtension(db);
      db.exec("CREATE TABLE pm_project_error_extra (id TEXT)");
    },
  ]) {
    const db = database();
    try {
      setup(db);
      assert.throws(() => ensureErrorPatternExtension(db), expectCode("INVALID_STATE"));
    } finally {
      db.close();
    }
  }
});

test("首次记录自动编号，第二次规范化匹配后标记 recurring", (t) => {
  const db = database();
  t.after(() => db.close());

  const first = recordErrorPattern(db, {
    category: "test_ci_failure",
    signature: "  Windows Path Failure  ",
    occurredAt: "2026-01-02T03:04:05Z",
    links: [
      { kind: "ci", targetId: "CI-100" },
      { kind: "commit", targetId: "123abc" },
    ],
  }, 3);
  assert.deepEqual(first, {
    id: "ERR-001",
    category: "test_ci_failure",
    signature: "  Windows Path Failure  ",
    firstSeenAt: "2026-01-02T03:04:05.000Z",
    lastSeenAt: "2026-01-02T03:04:05.000Z",
    count: 1,
    recurring: false,
    prevention: "",
    constraintId: null,
    links: [
      { kind: "ci", targetId: "CI-100" },
      { kind: "commit", targetId: "123abc" },
    ],
    createdRevision: 3,
    updatedRevision: 3,
  });

  const second = recordErrorPattern(db, {
    category: "test_ci_failure",
    signature: "windows path failure",
    occurredAt: "2026-01-03T03:04:05+00:00",
    prevention: "统一使用 path.join",
    links: [
      { kind: "ci", targetId: "CI-100" },
      { kind: "review", targetId: "REV-2" },
      { kind: "review", targetId: "REV-2" },
    ],
  }, 4);

  assert.equal(second.id, "ERR-001");
  assert.equal(second.signature, "  Windows Path Failure  ");
  assert.equal(second.count, 2);
  assert.equal(second.recurring, true);
  assert.equal(second.lastSeenAt, "2026-01-03T03:04:05.000Z");
  assert.equal(second.prevention, "统一使用 path.join");
  assert.equal(second.createdRevision, 3);
  assert.equal(second.updatedRevision, 4);
  assert.deepEqual(second.links, [
    { kind: "ci", targetId: "CI-100" },
    { kind: "commit", targetId: "123abc" },
    { kind: "review", targetId: "REV-2" },
  ]);
});

test("自定义 ID 与自动 ID 共存，空 prevention 不覆盖已有措施", (t) => {
  const db = database();
  t.after(() => db.close());

  const custom = recordErrorPattern(db, {
    id: "ERR-007",
    category: "review_bug",
    signature: "遗漏空值分支",
    prevention: "增加边界测试",
    occurredAt: "2026-02-01T00:00:00Z",
  });
  assert.equal(custom.id, "ERR-007");

  const generated = recordErrorPattern(db, {
    category: "runtime_tool_error",
    signature: "命令超时",
    occurredAt: "2026-02-02T00:00:00Z",
  });
  assert.equal(generated.id, "ERR-008");

  const repeated = recordErrorPattern(db, {
    category: "review_bug",
    signature: "遗漏空值分支",
    prevention: "",
    occurredAt: "2026-02-03T00:00:00Z",
  }, 2);
  assert.equal(repeated.prevention, "增加边界测试");
  assert.equal(repeated.updatedRevision, 2);
});

test("列表支持过滤、稳定排序，单条查询与 present=false 行为明确", (t) => {
  const db = database();
  t.after(() => db.close());
  ensureErrorPatternExtension(db);

  assert.deepEqual(listErrorPatterns(db, {}, false), []);
  assert.equal(getErrorPattern(db, "ERR-001", false), null);

  recordErrorPattern(db, {
    id: "ERR-B",
    category: "review_bug",
    signature: "B",
    occurredAt: "2026-03-02T00:00:00Z",
  });
  recordErrorPattern(db, {
    id: "ERR-A",
    category: "review_bug",
    signature: "A",
    occurredAt: "2026-03-01T00:00:00Z",
  });
  recordErrorPattern(db, {
    id: "ERR-C",
    category: "runtime_tool_error",
    signature: "C",
    occurredAt: "2026-03-01T00:00:00Z",
  });
  recordErrorPattern(db, {
    category: "review_bug",
    signature: "a",
    occurredAt: "2026-03-03T00:00:00Z",
  });

  assert.deepEqual(listErrorPatterns(db).map((item) => item.id), ["ERR-A", "ERR-C", "ERR-B"]);
  assert.deepEqual(
    listErrorPatterns(db, { category: "review_bug" }).map((item) => item.id),
    ["ERR-A", "ERR-B"],
  );
  assert.deepEqual(
    listErrorPatterns(db, { recurring: true }).map((item) => item.id),
    ["ERR-A"],
  );
  assert.equal(getErrorPattern(db, "ERR-B").signature, "B");
  assert.equal(getErrorPattern(db, "ERR-Z"), null);
});

test("linkErrorConstraint 更新关联与修订，并报告不存在记录", (t) => {
  const db = database();
  t.after(() => db.close());

  recordErrorPattern(db, {
    category: "review_bug",
    signature: "错误分类",
    occurredAt: "2026-04-01T00:00:00Z",
  });
  const linked = linkErrorConstraint(db, "ERR-001", "CONSTRAINT-9", 5);
  assert.equal(linked.constraintId, "CONSTRAINT-9");
  assert.equal(linked.createdRevision, 1);
  assert.equal(linked.updatedRevision, 5);
  assert.throws(
    () => linkErrorConstraint(db, "ERR-999", "CONSTRAINT-9", 5),
    expectCode("NOT_FOUND"),
  );
});

test("输入校验返回 INVALID_ARGUMENT，ID 冲突返回 CONFLICT 且不留链接", (t) => {
  const db = database();
  t.after(() => db.close());

  const invalidEntries = [
    null,
    { category: "other", signature: "x" },
    { category: "review_bug", signature: "   " },
    { category: "review_bug", signature: "x", prevention: 1 },
    { category: "review_bug", signature: "x", occurredAt: "today" },
    { category: "review_bug", signature: "x", links: {} },
    { category: "review_bug", signature: "x", links: [{ kind: "bad", targetId: "X" }] },
    { category: "review_bug", signature: "x", links: [{ kind: "ci", targetId: "" }] },
    { id: "1bad", category: "review_bug", signature: "x" },
  ];
  for (const entry of invalidEntries) {
    assert.throws(() => recordErrorPattern(db, entry), expectCode("INVALID_ARGUMENT"));
  }
  assert.throws(
    () => recordErrorPattern(db, { category: "review_bug", signature: "x" }, 0),
    expectCode("INVALID_ARGUMENT"),
  );

  recordErrorPattern(db, { id: "CUSTOM", category: "review_bug", signature: "one" });
  assert.throws(
    () => recordErrorPattern(db, {
      id: "CUSTOM",
      category: "runtime_tool_error",
      signature: "two",
      links: [{ kind: "ci", targetId: "CI-2" }],
    }),
    expectCode("CONFLICT"),
  );
  assert.equal(db.prepare("SELECT count(*) AS count FROM pm_project_error_links").get().count, 0);

  assert.throws(() => listErrorPatterns(db, { recurring: 1 }), expectCode("INVALID_ARGUMENT"));
  assert.throws(() => getErrorPattern(db, ""), expectCode("INVALID_ARGUMENT"));
  assert.throws(
    () => linkErrorConstraint(db, "CUSTOM", "bad id", 1),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("完整性校验拒绝被绕过约束写入的不一致行", (t) => {
  const db = database();
  t.after(() => db.close());
  recordErrorPattern(db, {
    category: "review_bug",
    signature: "一致性",
    occurredAt: "2026-05-01T00:00:00Z",
  });

  db.exec("PRAGMA ignore_check_constraints = ON");
  db.exec("UPDATE pm_project_error_patterns SET recurring = 1 WHERE id = 'ERR-001'");
  db.exec("PRAGMA ignore_check_constraints = OFF");
  assert.throws(() => ensureErrorPatternExtension(db), expectCode("INVALID_STATE"));
});

test("乱序时间记录维持最早与最晚时间顺序", (t) => {
  const db = database();
  t.after(() => db.close());

  recordErrorPattern(db, {
    category: "review_bug",
    signature: "乱序事件",
    occurredAt: "2026-05-02T00:00:00Z",
  });
  const second = recordErrorPattern(db, {
    category: "review_bug",
    signature: "乱序事件",
    occurredAt: "2026-05-01T00:00:00Z",
  });
  assert.equal(second.firstSeenAt, "2026-05-01T00:00:00.000Z");
  assert.equal(second.lastSeenAt, "2026-05-02T00:00:00.000Z");
  assert.doesNotThrow(() => ensureErrorPatternExtension(db));
});

test("完整性校验拒绝额外前缀触发器", (t) => {
  const db = database();
  t.after(() => db.close());
  ensureErrorPatternExtension(db);
  db.exec(`
    CREATE TRIGGER pm_project_error_tamper
    AFTER INSERT ON pm_project_error_patterns
    BEGIN
      UPDATE pm_project_error_patterns SET recurring = 1 WHERE id = NEW.id;
    END
  `);
  assert.throws(() => ensureErrorPatternExtension(db), expectCode("INVALID_STATE"));
});

test("超大自定义编号后自动编号不发生精度死循环", async () => {
  const { spawnSync } = await import("node:child_process");
  const script = `
    import { DatabaseSync } from "node:sqlite";
    import { recordErrorPattern } from "./src/error-pattern-store.js";
    const db = new DatabaseSync(":memory:");
    recordErrorPattern(db, { id: "ERR-9007199254740992", category: "review_bug", signature: "big" });
    const next = recordErrorPattern(db, { category: "review_bug", signature: "next" });
    if (!next.id) process.exit(1);
  `;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    timeout: 2000,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `expected exit 0, got status=${res.status} signal=${res.signal} stderr=${res.stderr}`);
});
