import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { validateBatch } from "../src/project-validation.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));

function project(t, prefix = "pm-workload-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(directory, { name: "Workload", objective: "Test" });
  return directory;
}

function batch(expectedRevision, changes) {
  return { expectedRevision, actor: "tester", reason: "workload test", changes };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function tables(directory) {
  const db = new DatabaseSync(projectDatabasePath(directory));
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map(({ name }) => name);
  } finally {
    db.close();
  }
}

function addUserAndLeaves(store) {
  return store.apply(
    batch(1, [
      { op: "input.add", id: "U-1", kind: "user", text: "yes", source: "chat" },
      { op: "input.add", id: "O-1", kind: "observation", text: "seen", source: "test" },
      { op: "node.add", id: "N-A", title: "A", acceptance: "A accepted" },
      { op: "node.add", id: "N-B", title: "B", acceptance: "B accepted" },
    ]),
  );
}

test("workload validation is strict and only accepts numeric scale points", () => {
  const valid = validateBatch(
    batch(1, [
      { op: "workload.propose", id: "W-1", nodeId: "N-1", points: 3, rationale: " medium " },
      { op: "workload.confirm", id: "W-1", inputId: "U-1" },
      { op: "workload.revoke", id: "W-1", inputId: "U-1", reason: " changed " },
    ]),
  );
  assert.equal(valid.changes[0].rationale, "medium");
  assert.equal(valid.changes[2].reason, "changed");
  for (const points of [0, 4, 13, "3", null, NaN]) {
    assert.throws(
      () => validateBatch(batch(1, [{ op: "workload.propose", id: "W-1", nodeId: "N-1", points, rationale: "x" }])),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  assert.throws(
    () => validateBatch(batch(1, [{ op: "workload.confirm", id: "W-1", inputId: "U-1", secret: "hidden" }])),
    (error) => error?.code === "INVALID_ARGUMENT" && !error.message.includes("hidden"),
  );
});

test("queries and failed first proposals do not create the optional extension", (t) => {
  const directory = project(t);
  const store = new ProjectStore(directory);
  assert.throws(() => store.workload("N-missing"), expectCode("NOT_FOUND"));
  assert.equal(tables(directory).some((name) => name.startsWith("pm_project_workload_")), false);
  assert.throws(
    () => store.apply(batch(1, [{ op: "workload.propose", id: "W-1", nodeId: "N-missing", points: 3, rationale: "x" }])),
    expectCode("NOT_FOUND"),
  );
  assert.equal(store.info().revision, 1);
  assert.equal(tables(directory).some((name) => name.startsWith("pm_project_workload_")), false);
  store.close();
});

test("LIKE-shaped unrelated tables are ignored without modifying their data", { timeout: 10000 }, (t) => {
  const directory = project(t);
  const databasePath = projectDatabasePath(directory);
  const unrelated = new DatabaseSync(databasePath);
  try {
    unrelated.exec("CREATE TABLE pmXprojectXworkloadXnotes (value TEXT NOT NULL)");
    unrelated.prepare("INSERT INTO pmXprojectXworkloadXnotes (value) VALUES (?)").run("unrelated");
  } finally {
    unrelated.close();
  }

  const store = new ProjectStore(directory);
  try {
    store.apply(batch(1, [
      { op: "input.add", id: "U-1", kind: "user", text: "confirm", source: "synthetic test input" },
      { op: "node.add", id: "N-1", title: "one", acceptance: "accepted" },
      { op: "workload.propose", id: "W-1", nodeId: "N-1", points: 1, rationale: "small" },
      { op: "workload.confirm", id: "W-1", inputId: "U-1" },
    ]));
    assert.equal(store.workload("N-1").effectivePoints, 1);
  } finally {
    store.close();
  }

  const reopened = new ProjectStore(directory);
  try {
    assert.equal(reopened.workload("N-1").effectivePoints, 1);
  } finally {
    reopened.close();
  }
  const check = new DatabaseSync(databasePath);
  try {
    assert.equal(
      check.prepare("SELECT value FROM pmXprojectXworkloadXnotes").get().value,
      "unrelated",
    );
  } finally {
    check.close();
  }
});

test("Unicode case-fold lookalikes are unrelated and remain unchanged", { timeout: 10000 }, (t) => {
  const directory = project(t, "pm-workload-unicode-prefix-");
  const databasePath = projectDatabasePath(directory);
  const unicodeNotes = "pm_project_worKload_notes";
  const unicodeSchema = "pm_project_worKload_schema";
  const unrelated = new DatabaseSync(databasePath);
  try {
    unrelated.exec(`
      CREATE TABLE "${unicodeNotes}" (value TEXT NOT NULL);
      CREATE TABLE "${unicodeSchema}" (
        id INTEGER PRIMARY KEY,
        version INTEGER NOT NULL
      );
    `);
    unrelated.prepare(`INSERT INTO "${unicodeNotes}" (value) VALUES (?)`).run("unrelated");
    unrelated.prepare(`INSERT INTO "${unicodeSchema}" (id, version) VALUES (1, 99)`).run();
  } finally {
    unrelated.close();
  }

  const store = new ProjectStore(directory);
  try {
    store.apply(batch(1, [
      { op: "input.add", id: "U-1", kind: "user", text: "confirm", source: "synthetic test input" },
      { op: "node.add", id: "N-1", title: "one", acceptance: "accepted" },
      { op: "workload.propose", id: "W-1", nodeId: "N-1", points: 1, rationale: "small" },
      { op: "workload.confirm", id: "W-1", inputId: "U-1" },
    ]));
    assert.equal(store.workload("N-1").effectivePoints, 1);
  } finally {
    store.close();
  }

  const reopened = new ProjectStore(directory);
  try {
    assert.equal(reopened.workload("N-1").effectivePoints, 1);
  } finally {
    reopened.close();
  }
  const check = new DatabaseSync(databasePath);
  try {
    assert.equal(check.prepare(`SELECT value FROM "${unicodeNotes}"`).get().value, "unrelated");
    assert.deepEqual(
      { ...check.prepare(`SELECT id, version FROM "${unicodeSchema}"`).get() },
      { id: 1, version: 99 },
    );
    assert.equal(
      check.prepare("SELECT version FROM pm_project_workload_schema WHERE id = 1").get().version,
      1,
    );
  } finally {
    check.close();
  }
});

test("case variants of workload table names still trigger version protection", { timeout: 10000 }, (t) => {
  const directory = project(t, "pm-workload-case-variant-");
  const db = new DatabaseSync(projectDatabasePath(directory));
  try {
    db.exec(`
      CREATE TABLE PM_PROJECT_WORKLOAD_SCHEMA (
        id INTEGER PRIMARY KEY,
        version INTEGER NOT NULL
      );
      INSERT INTO PM_PROJECT_WORKLOAD_SCHEMA (id, version) VALUES (1, 99);
    `);
  } finally {
    db.close();
  }
  assert.throws(() => new ProjectStore(directory), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
});

test("proposal, confirmation, replacement and revocation preserve immutable history", (t) => {
  const directory = project(t);
  const store = new ProjectStore(directory);
  try {
    addUserAndLeaves(store);
    store.apply(batch(2, [{ op: "workload.propose", id: "W-Z", nodeId: "N-A", points: 3, rationale: "first" }]));
    assert.equal(store.workload("N-A").effectivePoints, null);
    store.apply(batch(3, [{ op: "workload.confirm", id: "W-Z", inputId: "U-1" }]));
    assert.equal(store.workload("N-A").effectivePoints, 3);

    store.apply(batch(4, [{ op: "workload.propose", id: "W-A", nodeId: "N-A", points: 5, rationale: "later id sorts earlier" }]));
    let value = store.workload("N-A");
    assert.equal(value.proposal.id, "W-A");
    assert.equal(value.proposal.state, "proposed");
    assert.equal(value.confirmed.id, "W-Z");
    assert.equal(value.effectivePoints, 3);

    store.apply(batch(5, [{ op: "workload.confirm", id: "W-A", inputId: "U-1" }]));
    value = store.workload("N-A");
    assert.equal(value.confirmed.id, "W-A");
    assert.equal(value.effectivePoints, 5);
    const old = new DatabaseSync(projectDatabasePath(directory));
    try {
      const row = old.prepare("SELECT state, close_reason, closed_revision, answer_input_id FROM pm_project_workload_proposals WHERE id='W-Z'").get();
      assert.deepEqual({ ...row }, { state: "superseded", close_reason: "superseded", closed_revision: 6, answer_input_id: "U-1" });
    } finally {
      old.close();
    }

    store.apply(batch(6, [{ op: "workload.revoke", id: "W-A", inputId: "U-1", reason: "user withdrew estimate" }]));
    value = store.workload("N-A");
    assert.equal(value.proposal.state, "revoked");
    assert.equal(value.proposal.closeReason, "user withdrew estimate");
    assert.equal(value.proposal.closeInputId, "U-1");
    assert.equal(value.confirmed, null);
    assert.equal(value.effectivePoints, null);
    assert.throws(() => store.apply(batch(7, [{ op: "workload.revoke", id: "W-A", inputId: "U-1", reason: "again" }])), expectCode("INVALID_STATE"));
  } finally {
    store.close();
  }
});

test("confirmation requires the current candidate, matching scope, and a user input", (t) => {
  const directory = project(t);
  const store = new ProjectStore(directory);
  try {
    addUserAndLeaves(store);
    store.apply(batch(2, [
      { op: "workload.propose", id: "W-1", nodeId: "N-A", points: 2, rationale: "one" },
      { op: "workload.propose", id: "W-2", nodeId: "N-A", points: 3, rationale: "two" },
    ]));
    assert.throws(() => store.apply(batch(3, [{ op: "workload.confirm", id: "W-1", inputId: "U-1" }])), expectCode("INVALID_STATE"));
    assert.throws(() => store.apply(batch(3, [{ op: "workload.confirm", id: "W-2", inputId: "O-1" }])), expectCode("INVALID_STATE"));
    assert.throws(
      () => store.apply(batch(3, [
        { op: "node.update", id: "N-A", patch: { description: "changed" } },
        { op: "workload.confirm", id: "W-2", inputId: "U-1" },
      ])),
      expectCode("INVALID_STATE"),
    );
    assert.equal(store.info().revision, 3);
    assert.equal(store.workload("N-A").proposal.id, "W-2");
  } finally {
    store.close();
  }
});

test("final scope changes invalidate old estimates but same-batch restoration does not", (t) => {
  const directory = project(t);
  const store = new ProjectStore(directory);
  try {
    addUserAndLeaves(store);
    store.apply(batch(2, [
      { op: "workload.propose", id: "W-1", nodeId: "N-A", points: 3, rationale: "estimate" },
      { op: "workload.confirm", id: "W-1", inputId: "U-1" },
    ]));
    store.apply(batch(3, [
      { op: "node.update", id: "N-A", patch: { title: "temporary" } },
      { op: "node.update", id: "N-A", patch: { title: "A" } },
    ]));
    assert.equal(store.workload("N-A").effectivePoints, 3);
    store.apply(batch(4, [{ op: "node.update", id: "N-A", patch: { acceptance: "new acceptance" } }]));
    const invalidated = store.workload("N-A").proposal;
    assert.equal(invalidated.state, "invalidated");
    assert.equal(invalidated.closeReason, "scope_changed");
    assert.equal(invalidated.closedRevision, 5);
    store.apply(batch(5, [{ op: "node.update", id: "N-A", patch: { acceptance: "A accepted" } }]));
    assert.equal(store.workload("N-A").effectivePoints, null);
  } finally {
    store.close();
  }
});

test("becoming a parent invalidates without propagation and a new inapplicable proposal rolls back", (t) => {
  const directory = project(t);
  const store = new ProjectStore(directory);
  try {
    addUserAndLeaves(store);
    store.apply(batch(2, [
      { op: "workload.propose", id: "W-A", nodeId: "N-A", points: 5, rationale: "parent candidate" },
      { op: "workload.confirm", id: "W-A", inputId: "U-1" },
    ]));
    store.apply(batch(3, [{ op: "node.add", id: "N-A1", parentId: "N-A", title: "child" }]));
    assert.equal(store.workload("N-A").proposal.closeReason, "not_leaf");
    assert.equal(store.workload("N-A1").proposal, null);

    assert.throws(
      () => store.apply(batch(4, [
        { op: "workload.propose", id: "W-B", nodeId: "N-B", points: 2, rationale: "new" },
        { op: "node.add", id: "N-B1", parentId: "N-B", title: "child" },
      ])),
      expectCode("INVALID_STATE"),
    );
    assert.equal(store.info().revision, 4);
    assert.equal(store.workload("N-B").proposal, null);
    assert.equal(store.tree({ rootId: "N-B" })[0].children.length, 0);
  } finally {
    store.close();
  }
});

test("progress is deterministic, weighted, rounded, and conservative for missing and empty scopes", (t) => {
  const directory = project(t);
  const store = new ProjectStore(directory);
  try {
    addUserAndLeaves(store);
    let value = store.progress();
    assert.equal(value.status, "missing_weights");
    assert.deepEqual(value.missingWeightIds, ["N-A", "N-B"]);
    assert.equal(value.percentage, null);

    store.apply(batch(2, [
      { op: "workload.propose", id: "W-A", nodeId: "N-A", points: 1, rationale: "small" },
      { op: "workload.confirm", id: "W-A", inputId: "U-1" },
      { op: "workload.propose", id: "W-B", nodeId: "N-B", points: 2, rationale: "larger" },
      { op: "workload.confirm", id: "W-B", inputId: "U-1" },
    ]));
    store.apply(batch(3, [{ op: "node.update", id: "N-A", patch: { state: "done", evidence: "passed" } }]));
    value = store.progress();
    assert.equal(value.status, "ready");
    assert.equal(value.totalPoints, 3);
    assert.equal(value.completedPoints, 1);
    assert.equal(value.percentage, 33.33);
    assert.deepEqual(value.includedLeafIds, ["N-A", "N-B"]);

    store.apply(batch(4, [{ op: "node.update", id: "N-B", patch: { state: "cancelled" } }]));
    value = store.progress();
    assert.equal(value.status, "ready");
    assert.equal(value.totalPoints, 1);
    assert.equal(value.percentage, 100);
    assert.deepEqual(value.cancelledLeafIds, ["N-B"]);

    store.apply(batch(5, [{ op: "node.update", id: "N-A", patch: { state: "cancelled" } }]));
    value = store.progress();
    assert.equal(value.status, "empty");
    assert.equal(value.totalPoints, 0);
    assert.equal(value.completedPoints, 0);
    assert.equal(value.percentage, null);
  } finally {
    store.close();
  }
});

test("progress rounds exact half-hundredths up using safe integer inputs", { timeout: 10000 }, (t) => {
  const directory = project(t, "pm-workload-rounding-");
  const store = new ProjectStore(directory);
  try {
    const specs = [
      ...Array.from({ length: 7 }, () => ({ points: 8, done: true })),
      { points: 1, done: true },
      ...Array.from({ length: 92 }, () => ({ points: 8, done: false })),
      { points: 5, done: false },
      { points: 2, done: false },
    ];
    const ids = specs.map((_, index) => `N-${String(index + 1).padStart(3, "0")}`);
    let revision = 1;
    store.apply(batch(revision, [
      { op: "input.add", id: "U-ROUND", kind: "user", text: "confirm all synthetic estimates", source: "synthetic test input" },
      ...ids.map((id) => ({ op: "node.add", id, title: id, acceptance: `${id} accepted` })),
    ]));
    revision += 1;

    const workloadChanges = specs.flatMap((spec, index) => {
      const id = ids[index];
      return [
        { op: "workload.propose", id: `W-${id}`, nodeId: id, points: spec.points, rationale: "synthetic estimate" },
        { op: "workload.confirm", id: `W-${id}`, inputId: "U-ROUND" },
      ];
    });
    for (let offset = 0; offset < workloadChanges.length; offset += 200) {
      store.apply(batch(revision, workloadChanges.slice(offset, offset + 200)));
      revision += 1;
    }

    store.apply(batch(
      revision,
      specs.flatMap((spec, index) =>
        spec.done
          ? [{ op: "node.update", id: ids[index], patch: { state: "done", evidence: "synthetic acceptance passed" } }]
          : [],
      ),
    ));

    const value = store.progress();
    assert.equal(value.status, "ready");
    assert.equal(value.totalPoints, 800);
    assert.equal(value.completedPoints, 57);
    assert.equal(value.percentage, 7.13);
    assert.equal(typeof value.percentage, "number");
  } finally {
    store.close();
  }
});

test("cancelled ancestors produce scope conflicts even when outside the requested subtree", (t) => {
  const directory = project(t);
  const store = new ProjectStore(directory);
  try {
    store.apply(batch(1, [
      { op: "input.add", id: "U-1", kind: "user", text: "yes", source: "chat" },
      { op: "node.add", id: "ROOT", title: "root" },
      { op: "node.add", id: "CHILD", parentId: "ROOT", title: "child" },
      { op: "workload.propose", id: "W-1", nodeId: "CHILD", points: 3, rationale: "estimate" },
      { op: "workload.confirm", id: "W-1", inputId: "U-1" },
    ]));
    store.apply(batch(2, [{ op: "node.update", id: "ROOT", patch: { state: "cancelled" } }]));
    const value = store.progress({ rootId: "CHILD" });
    assert.equal(value.status, "scope_conflict");
    assert.deepEqual(value.scopeConflictIds, ["CHILD"]);
    assert.equal(value.totalPoints, null);
    assert.equal(store.tree({ rootId: "CHILD" })[0].state, "planned");
  } finally {
    store.close();
  }
});

test("future and malformed workload extensions are rejected by old and open connections", (t) => {
  const directory = project(t);
  const open = new ProjectStore(directory);
  addUserAndLeaves(open);
  open.apply(batch(2, [{ op: "workload.propose", id: "W-1", nodeId: "N-A", points: 1, rationale: "x" }]));

  const db = new DatabaseSync(projectDatabasePath(directory));
  db.prepare("UPDATE pm_project_workload_schema SET version=99 WHERE id=1").run();
  db.close();
  assert.throws(() => open.progress(), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
  assert.throws(() => open.apply(batch(3, [{ op: "project.update", patch: { name: "x" } }])), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
  open.close();
  assert.throws(() => new ProjectStore(directory), expectCode("UNSUPPORTED_SCHEMA_VERSION"));

  const malformed = project(t, "pm-workload-malformed-");
  const bad = new DatabaseSync(projectDatabasePath(malformed));
  bad.exec("CREATE TABLE PM_PROJECT_WORKLOAD_PROPOSALS (id TEXT)");
  bad.close();
  assert.throws(() => new ProjectStore(malformed), expectCode("INVALID_STATE"));
});

test("CLI exposes workload and progress, brief shape stays unchanged, and closed methods fail", (t) => {
  const directory = project(t, "pm workload 中文 ");
  const store = new ProjectStore(directory);
  addUserAndLeaves(store);
  store.apply(batch(2, [
    { op: "workload.propose", id: "W-1", nodeId: "N-A", points: 2, rationale: "x" },
    { op: "workload.confirm", id: "W-1", inputId: "U-1" },
  ]));
  const brief = store.brief();
  assert.deepEqual(Object.keys(brief), ["project", "counts", "facts", "nodes", "nextQuestion", "truncated"]);
  store.close();

  const workload = spawnSync(process.execPath, [cliPath, "workload", "--project", directory, "--id", "N-A"], { cwd: root, encoding: "utf8", timeout: 10000 });
  assert.equal(workload.status, 0, workload.stderr);
  assert.equal(JSON.parse(workload.stdout).effectivePoints, 2);
  const progress = spawnSync(process.execPath, [cliPath, "progress", "--project", directory, "--root", "N-A"], { cwd: root, encoding: "utf8", timeout: 10000 });
  assert.equal(progress.status, 0, progress.stderr);
  assert.equal(JSON.parse(progress.stdout).status, "ready");

  assert.throws(() => store.workload("N-A"), expectCode("CLOSED"));
  assert.throws(() => store.progress(), expectCode("CLOSED"));
  assert.equal(existsSync(projectDatabasePath(directory)), true);
});
