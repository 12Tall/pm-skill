import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { backupProject, checkBackup } from "../src/project-backup.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const cli = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));

function fixture(t) {
  const project = mkdtempSync(join(tmpdir(), "pm-constraint-"));
  t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, { name: "约束测试", objective: "合成数据" });
  return project;
}

function batch(store, changes) {
  return {
    expectedRevision: store.info().revision,
    actor: "constraint-test",
    reason: "约束数据层测试",
    changes,
  };
}

function apply(store, changes) {
  return store.apply(batch(store, changes));
}

function input(id, kind = "user") {
  return { op: "input.add", id, kind, text: `来源 ${id}`, source: "合成测试" };
}

function node(id, parentId = null) {
  return { op: "node.add", id, title: `节点 ${id}`, ...(parentId === null ? {} : { parentId }) };
}

function constraint(id, overrides = {}) {
  return {
    op: "constraint.add",
    id,
    title: `约束 ${id}`,
    rule: "失败或取消不得改变用户已有文件",
    scope: "文件写入任务",
    forbidden: "覆盖用户已有文件",
    verification: "比较执行前后摘要",
    status: "proposed",
    sourceInputId: "U-SOURCE",
    ...overrides,
  };
}

function review(id, classification, decision, overrides = {}) {
  return {
    op: "review.add",
    id,
    nodeId: "N-CHILD",
    test: `测试 ${id}`,
    assertion: "断言内容",
    classification,
    decision,
    ...overrides,
  };
}

function verification(id, overrides = {}) {
  return {
    op: "verification.add",
    id,
    constraintId: "C-1",
    artifact: "output.txt",
    method: "node --test",
    result: "not-run",
    platform: "linux",
    executor: "local-node",
    ...overrides,
  };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function extensionTables(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    return db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name GLOB 'pm_project_constraint_*'
      ORDER BY name
    `).all().map(({ name }) => name);
  } finally {
    db.close();
  }
}

function seed(store) {
  apply(store, [
    input("U-SOURCE"),
    input("U-CONFIRM"),
    input("O-OBS", "observation"),
    node("N-ROOT"),
    node("N-CHILD", "N-ROOT"),
  ]);
}

function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    timeout: 20_000,
  });
}

function cliJson(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("S1 老库查询为空且不建表", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    assert.deepEqual(store.constraints(), []);
    assert.deepEqual(store.reviews(), []);
    assert.deepEqual(store.verifications(), []);
    assert.throws(() => store.constraint("C-MISSING"), expectCode("NOT_FOUND"));
    assert.deepEqual(extensionTables(project), []);
  } finally {
    store.close();
  }
});

test("S2 proposed与confirmed来源规则失败时库不变", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    apply(store, [constraint("C-PROPOSED")]);
    apply(store, [constraint("C-CONFIRMED", {
      status: "confirmed",
      confirmedInputId: "U-CONFIRM",
    })]);
    assert.equal(store.constraint("C-PROPOSED").status, "proposed");
    assert.equal(store.constraint("C-CONFIRMED").status, "confirmed");
    const revision = store.info().revision;
    for (const change of [
      constraint("C-NO-INPUT", { status: "confirmed" }),
      constraint("C-OBS", { status: "confirmed", confirmedInputId: "O-OBS" }),
    ]) {
      assert.throws(() => apply(store, [change]), (error) =>
        error?.code === "INVALID_ARGUMENT" || error?.code === "INVALID_STATE");
      assert.equal(store.info().revision, revision);
    }
  } finally {
    store.close();
  }
});

test("S3 正文变化重置确认、同patch重确认及retired规则", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    apply(store, [constraint("C-1", {
      status: "confirmed",
      confirmedInputId: "U-CONFIRM",
    })]);
    apply(store, [{ op: "constraint.update", id: "C-1", patch: { rule: "新正文" } }]);
    assert.equal(store.constraint("C-1").status, "proposed");
    assert.equal(store.constraint("C-1").confirmedInputId, null);
    apply(store, [{
      op: "constraint.update",
      id: "C-1",
      patch: { status: "confirmed", confirmedInputId: "U-CONFIRM" },
    }]);
    // 改正文同时重确认须用另一条用户原话；沿用原确认输入不算新的确认。
    apply(store, [input("U-CONFIRM-2")]);
    apply(store, [{
      op: "constraint.update",
      id: "C-1",
      patch: { scope: "新范围", confirmedInputId: "U-CONFIRM-2" },
    }]);
    assert.equal(store.constraint("C-1").status, "confirmed");
    assert.equal(store.constraint("C-1").confirmedInputId, "U-CONFIRM-2");
    apply(store, [{ op: "constraint.update", id: "C-1", patch: { status: "retired" } }]);
    assert.throws(
      () => apply(store, [{ op: "constraint.update", id: "C-1", patch: { title: "不可改" } }]),
      expectCode("INVALID_STATE"),
    );
    apply(store, [{ op: "constraint.update", id: "C-1", patch: { status: "proposed" } }]);
    assert.equal(store.constraint("C-1").status, "proposed");
  } finally {
    store.close();
  }
});

test("S4 nodeIds与节点祖先筛选", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    apply(store, [
      constraint("C-ROOT", { nodeIds: ["N-ROOT"] }),
      constraint("C-CHILD", { nodeIds: ["N-CHILD"] }),
    ]);
    assert.deepEqual(store.constraint("C-ROOT").nodeIds, ["N-ROOT"]);
    assert.deepEqual(
      store.constraints({ nodeId: "N-CHILD" }).map(({ id }) => id),
      ["C-CHILD", "C-ROOT"],
    );
  } finally {
    store.close();
  }
});

test("S5 review分类决定组合与链接校验", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    apply(store, [constraint("C-1")]);
    const valid = [
      ["implementation-defect", "fix-implementation"],
      ["test-expectation-wrong", "fix-test"],
      ["requirement-undecided", "ask-user"],
      ["environment", "fix-environment"],
    ];
    apply(store, valid.map(([classification, decision], index) =>
      review(`R-${index}`, classification, decision, {
        constraintIds: ["C-1"],
        inputIds: ["U-SOURCE"],
      })));
    assert.equal(store.reviews().length, 4);
    assert.deepEqual(store.reviews()[0].constraintIds, ["C-1"]);
    for (const change of [
      review("R-BAD", "environment", "fix-test"),
      review("R-MISSING-C", "implementation-defect", "fix-implementation", {
        constraintIds: ["C-MISSING"],
      }),
      review("R-MISSING-I", "implementation-defect", "fix-implementation", {
        inputIds: ["U-MISSING"],
      }),
    ]) {
      assert.throws(() => apply(store, [change]));
    }
  } finally {
    store.close();
  }
});

test("S6 resolved须有evidence且之后只能改evidence", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    apply(store, [review("R-1", "implementation-defect", "fix-implementation")]);
    assert.throws(
      () => apply(store, [{ op: "review.update", id: "R-1", patch: { state: "resolved" } }]),
      expectCode("INVALID_STATE"),
    );
    apply(store, [{
      op: "review.update",
      id: "R-1",
      patch: { state: "resolved", evidence: "复现与修复证据" },
    }]);
    assert.throws(
      () => apply(store, [{ op: "review.update", id: "R-1", patch: { platform: "win32" } }]),
      expectCode("INVALID_STATE"),
    );
    apply(store, [{ op: "review.update", id: "R-1", patch: { evidence: "补充证据" } }]);
    assert.equal(store.reviews()[0].evidence, "补充证据");
  } finally {
    store.close();
  }
});

test("S7 pass证据门禁且核验只追加", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    apply(store, [constraint("C-1")]);
    for (const change of [
      verification("V-NO-DIGEST", { result: "pass", exitCode: 0 }),
      verification("V-NO-EXIT", {
        result: "pass",
        artifactSha256: "a".repeat(64),
      }),
    ]) {
      assert.throws(() => apply(store, [change]), expectCode("INVALID_ARGUMENT"));
    }
    const passing = verification("V-PASS", {
      result: "pass",
      artifactSha256: "a".repeat(64),
      exitCode: 0,
    });
    // 普通批次不能记pass（自报不算），只有执行器通道（delivery.verify）可以。
    assert.throws(() => apply(store, [passing]), expectCode("INVALID_STATE"));
    store.apply(batch(store, [passing]), { trustedVerification: true });
    assert.equal(store.verifications().length, 1);
    assert.throws(
      () => apply(store, [{ op: "verification.update", id: "V-PASS", patch: {} }]),
      expectCode("INVALID_ARGUMENT"),
    );
  } finally {
    store.close();
  }
});

test("S8 constraint返回每平台最新核验", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    apply(store, [constraint("C-1")]);
    apply(store, [verification("V-LINUX-OLD"), verification("V-WIN", { platform: "win32" })]);
    apply(store, [verification("V-LINUX-NEW", { result: "fail", details: "最新" })]);
    assert.deepEqual(
      store.constraint("C-1").latestVerifications.map(({ id }) => id),
      ["V-LINUX-NEW", "V-WIN"],
    );
  } finally {
    store.close();
  }
});

test("S9 CLI四个查询", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    apply(store, [
      constraint("C-1", { nodeIds: ["N-ROOT"] }),
      review("R-1", "test-expectation-wrong", "fix-test", { constraintIds: ["C-1"] }),
      verification("V-1", { nodeId: "N-CHILD" }),
    ]);
  } finally {
    store.close();
  }
    assert.equal(cliJson(runCli(["constraints", "--project", project, "--node", "N-CHILD"])).length, 1);
    assert.equal(cliJson(runCli(["constraint", "--project", project, "--id", "C-1"])).id, "C-1");
    assert.equal(cliJson(runCli(["reviews", "--project", project, "--state", "open"])).length, 1);
    assert.equal(cliJson(runCli(["verifications", "--project", project, "--constraint", "C-1"])).length, 1);
});

test("S10 正常备份通过且篡改结构失败", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    apply(store, [constraint("C-1")]);
  } finally {
    store.close();
  }
  const backup = backupProject(project, { out: join(project, "backup.sqlite") });
  assert.equal(checkBackup(backup.out).revision, 3);
  const damaged = join(project, "damaged.sqlite");
  copyFileSync(backup.out, damaged);
  const db = new DatabaseSync(damaged);
  try {
    db.exec(`ALTER TABLE pm_project_constraint_items
      ADD COLUMN extra TEXT GENERATED ALWAYS AS (title) VIRTUAL`);
  } finally {
    db.close();
  }
  assert.throws(() => checkBackup(damaged), expectCode("INVALID_BACKUP"));
});

test("S11 批次失败时扩展建表与数据全部回滚", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    const revision = store.info().revision;
    assert.throws(
      () => apply(store, [
        constraint("C-ROLLBACK"),
        review("R-ROLLBACK", "implementation-defect", "fix-implementation", {
          constraintIds: ["C-MISSING"],
        }),
      ]),
      expectCode("NOT_FOUND"),
    );
    assert.equal(store.info().revision, revision);
    assert.deepEqual(extensionTables(project), []);
    assert.deepEqual(store.constraints(), []);
  } finally {
    store.close();
  }
});

test("S12 改已确认约束的正文时沿用原确认输入→INVALID_STATE且库不变", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    apply(store, [constraint("C-1", { status: "confirmed", confirmedInputId: "U-CONFIRM" })]);
    const revision = store.info().revision;
    assert.throws(
      () => apply(store, [{ op: "constraint.update", id: "C-1", patch: { rule: "改了", confirmedInputId: "U-CONFIRM" } }]),
      expectCode("INVALID_STATE"),
    );
    assert.equal(store.info().revision, revision);
    assert.equal(store.constraint("C-1").rule, "失败或取消不得改变用户已有文件");
    assert.equal(store.constraint("C-1").status, "confirmed");
  } finally {
    store.close();
  }
});

// —— 第1轮审查（T-124）证实的缺陷 ——

test("S13 备份校验比较完整建表语句：去掉NOT NULL等改动也判为无效", (t) => {
  const project = fixture(t);
  const store = new ProjectStore(project);
  try {
    seed(store);
    apply(store, [constraint("C-1")]);
  } finally {
    store.close();
  }
  const backup = backupProject(project, { out: join(project, "backup-s13.sqlite") });
  const damaged = join(project, "damaged-s13.sqlite");
  copyFileSync(backup.out, damaged);
  const db = new DatabaseSync(damaged);
  try {
    const original = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'pm_project_constraint_items'").get().sql;
    const weakened = original
      .split("pm_project_constraint_items").join("pm_project_constraint_items_new")
      .split("title TEXT NOT NULL CHECK").join("title TEXT CHECK");
    assert.notEqual(weakened, original);
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("PRAGMA legacy_alter_table = ON");
    db.exec("BEGIN");
    db.exec(weakened);
    db.exec("INSERT INTO pm_project_constraint_items_new SELECT * FROM pm_project_constraint_items");
    db.exec("DROP TABLE pm_project_constraint_items");
    db.exec("ALTER TABLE pm_project_constraint_items_new RENAME TO pm_project_constraint_items");
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  assert.throws(() => checkBackup(damaged), expectCode("INVALID_BACKUP"));
});
