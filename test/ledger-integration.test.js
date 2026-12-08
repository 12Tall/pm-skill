import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  backupProject,
  checkBackup,
  restoreProject,
} from "../src/project-backup.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { upgradeProject } from "../src/schema-upgrade.js";
import { traceInput, unusedInputs } from "../src/trace.js";

function fixture(t, prefix = "pm-ledger-integration-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "project 中文 空格");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, {
    name: "Synthetic ledger integration project",
    objective: "Exercise T-065 integration only",
  });
  return { root, project };
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "ledger-integration-test",
    reason: "synthetic T-065 integration",
    changes,
  };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

test("ledger operations share one atomic batch with all current project extensions", (t) => {
  const { project } = fixture(t);
  const store = new ProjectStore(project);
  try {
    assert.deepEqual(store.apply(batch(1, [
      { op: "input.add", id: "U-REQUEST", kind: "user", text: "Synthetic request", source: "test" },
      { op: "input.add", id: "U-ACTOR", kind: "user", text: "Synthetic decision", source: "test" },
      { op: "input.add", id: "O-DEP", kind: "observation", text: "Synthetic dependency", source: "test" },
      { op: "fact.set", key: "F-SCOPE", value: "Synthetic fact", certainty: "confirmed", inputId: "U-REQUEST" },
      { op: "question.add", id: "Q-SCOPE", text: "Synthetic question?", inputId: "U-REQUEST" },
      { op: "question.answer", id: "Q-SCOPE", answerInputId: "U-ACTOR", decision: "Synthetic answer" },
      { op: "node.add", id: "N-A", title: "Synthetic prerequisite" },
      { op: "node.add", id: "N-B", title: "Synthetic dependent" },
      { op: "workload.propose", id: "W-A", nodeId: "N-A", points: 2, rationale: "Synthetic size" },
      { op: "workload.confirm", id: "W-A", inputId: "U-ACTOR" },
      { op: "dependency.add", prerequisiteId: "N-A", dependentId: "N-B", inputId: "O-DEP" },
      { op: "owner.set", nodeId: "N-A", owner: "Synthetic Owner", inputId: "U-ACTOR" },
      { op: "intake.set", requestId: "U-REQUEST", disposition: "accepted", nodeIds: ["N-B"], reason: "Synthetic acceptance", inputId: "U-ACTOR" },
      { op: "ledger.add", id: "L-MIXED", kind: "issue", title: "Synthetic issue", inputId: "U-REQUEST", nodeIds: ["N-A"] },
    ])), { revision: 2, applied: 14 });

    assert.equal(store.record("L-MIXED").state, "open");
    assert.equal(store.workload("N-A").effectivePoints, 2);
    assert.deepEqual(store.dependencies().edges.map(({ prerequisiteId, dependentId }) => ({ prerequisiteId, dependentId })), [
      { prerequisiteId: "N-A", dependentId: "N-B" },
    ]);
    assert.equal(store.owners().owners[0].owner, "Synthetic Owner");
    assert.equal(store.intake({ disposition: "accepted" }).items[0].requestId, "U-REQUEST");
    assert.equal(store.brief().counts.nodes, 2);
    assert.equal(store.snapshot().nodes.length, 2);

    const before = store.record("L-MIXED");
    assert.throws(() => store.apply(batch(2, [
      { op: "ledger.update", id: "L-MIXED", inputId: "U-ACTOR", patch: { title: "Must roll back" } },
      { op: "owner.set", nodeId: "N-B", owner: "Nobody", inputId: "U-MISSING" },
    ])), expectCode("NOT_FOUND"));
    assert.deepEqual(store.record("L-MIXED"), before);
    assert.equal(store.info().revision, 2);
  } finally {
    store.close();
  }
});

test("generated or hidden ledger columns are rejected through table_xinfo", (t) => {
  const { project } = fixture(t, "pm-ledger-generated-");
  const store = new ProjectStore(project);
  store.apply(batch(1, [
    { op: "input.add", id: "U-GEN", kind: "user", text: "Synthetic", source: "test" },
    { op: "ledger.add", id: "L-GEN", kind: "risk", title: "Synthetic", inputId: "U-GEN" },
  ]));
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.exec("ALTER TABLE pm_project_ledger_records ADD COLUMN generated_extra TEXT GENERATED ALWAYS AS (title) VIRTUAL");
  } finally {
    db.close();
  }
  try {
    assert.throws(() => new ProjectStore(project), expectCode("INVALID_STATE"));
    assert.throws(() => store.record("L-GEN"), expectCode("INVALID_STATE"));
    assert.throws(() => store.records(), expectCode("INVALID_STATE"));
    assert.throws(() => store.apply(batch(2, [
      { op: "node.add", id: "N-BLOCKED", title: "Blocked" },
    ])), expectCode("INVALID_STATE"));
  } finally {
    store.close();
  }
});

test("backup, check, and restore preserve ledger data and classify damaged or future copies", (t) => {
  const { root, project } = fixture(t, "pm-ledger-backup-");
  const store = new ProjectStore(project);
  store.apply(batch(1, [
    { op: "input.add", id: "U-BACKUP", kind: "user", text: "Synthetic", source: "test" },
    { op: "ledger.add", id: "L-BACKUP", kind: "issue", title: "Synthetic backup issue", inputId: "U-BACKUP" },
  ]));
  store.close();

  const backupPath = join(root, "ledger-backup.sqlite");
  const backup = backupProject(project, { out: backupPath });
  assert.equal(checkBackup(backup.out).revision, 2);

  const restored = join(root, "restored project");
  mkdirSync(restored);
  restoreProject(restored, backup.out);
  const restoredStore = new ProjectStore(restored);
  try {
    assert.equal(restoredStore.record("L-BACKUP").title, "Synthetic backup issue");
    assert.equal(restoredStore.apply(batch(2, [
      { op: "ledger.update", id: "L-BACKUP", inputId: "U-BACKUP", patch: { title: "Writable after restore" } },
    ])).revision, 3);
  } finally {
    restoredStore.close();
  }

  const damaged = join(root, "damaged.sqlite");
  copyFileSync(backup.out, damaged);
  let db = new DatabaseSync(damaged);
  db.exec("ALTER TABLE pm_project_ledger_records ADD COLUMN extra_generated TEXT GENERATED ALWAYS AS (title) VIRTUAL");
  db.close();
  assert.throws(() => checkBackup(damaged), expectCode("INVALID_BACKUP"));

  const future = join(root, "future.sqlite");
  copyFileSync(backup.out, future);
  db = new DatabaseSync(future);
  db.prepare("UPDATE pm_project_ledger_schema SET version = 2 WHERE id = 1").run();
  db.close();
  assert.throws(() => checkBackup(future), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
});

test("trace treats ledger provenance as use without changing trace output fields", (t) => {
  const { project } = fixture(t, "pm-ledger-trace-");
  const store = new ProjectStore(project);
  store.apply(batch(1, [
    { op: "input.add", id: "U-LEDGER-ONLY", kind: "user", text: "Synthetic", source: "test" },
    { op: "input.add", id: "U-UNUSED", kind: "user", text: "Synthetic unused", source: "test" },
    { op: "ledger.add", id: "L-TRACE", kind: "risk", title: "Synthetic trace risk", inputId: "U-LEDGER-ONLY" },
  ]));
  store.close();

  assert.deepEqual(unusedInputs(project).inputs.map(({ id }) => id), ["U-UNUSED"]);
  const traced = traceInput(project, "U-LEDGER-ONLY");
  assert.equal(Object.hasOwn(traced, "ledger"), false);
  assert.deepEqual(traced.history[0].ops, ["input.add", "ledger.add"]);
});

test("already-open record and records reject a later base schema upgrade", (t) => {
  const { root, project } = fixture(t, "pm-ledger-upgrade-");
  const store = new ProjectStore(project);
  store.apply(batch(1, [
    { op: "input.add", id: "U-UPGRADE", kind: "user", text: "Synthetic", source: "test" },
    { op: "ledger.add", id: "L-UPGRADE", kind: "issue", title: "Synthetic", inputId: "U-UPGRADE" },
  ]));

  const migration = {
    from: 1,
    to: 2,
    up(db) {
      db.exec("CREATE TABLE synthetic_schema_v2_guard (value TEXT NOT NULL)");
    },
    verify(db) {
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM synthetic_schema_v2_guard").get().count,
        0,
      );
    },
  };
  const upgraded = upgradeProject(project, {
    migrations: [migration],
    out: join(root, "before-upgrade.sqlite"),
  });
  assert.equal(upgraded.status, "upgraded");
  try {
    assert.throws(() => store.record("L-UPGRADE"), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
    assert.throws(() => store.records(), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
    assert.throws(() => store.apply(batch(2, [
      { op: "node.add", id: "N-BLOCKED", title: "Blocked" },
    ])), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
  } finally {
    store.close();
  }
});
