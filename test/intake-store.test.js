import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  backupProject,
  checkBackup,
  restoreProject,
} from "../src/project-backup.js";
import { run as invokeProjectCli } from "../src/project-cli.js";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";
import { validateBatch } from "../src/project-validation.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));

function temporaryProject(t, prefix = "pm-intake-store-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, {
    name: "Synthetic intake project",
    objective: "Exercise the frozen T-056 intake contract",
  });
  return { root, project };
}

function freshProject(t, prefix = "pm-intake-store-fresh-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return { root, project };
}

function encodedProject(t, encoding, prefix) {
  const fixture = freshProject(t, prefix);
  mkdirSync(join(fixture.project, ".pm"));
  const db = new DatabaseSync(projectDatabasePath(fixture.project));
  db.exec(`
    PRAGMA encoding = '${encoding}';
    CREATE TABLE synthetic_encoding_anchor (value TEXT);
  `);
  db.close();
  ProjectStore.initialize(fixture.project, {
    name: `Synthetic ${encoding} intake project`,
    objective: "Exercise ordinary TEXT storage for intake reasons",
  });
  return fixture;
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "intake-test",
    reason: "exercise intake behavior",
    changes,
    ...overrides,
  };
}

function input(id, kind = "user", text = `Synthetic source ${id}`) {
  return {
    op: "input.add",
    id,
    kind,
    text,
    source: "synthetic T-056 test source",
  };
}

function node(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Synthetic task ${id}`,
    ...overrides,
  };
}

function intakeSet(
  requestId,
  disposition,
  nodeIds,
  inputId = requestId,
  reason = `Synthetic ${disposition} disposition`,
) {
  return {
    op: "intake.set",
    requestId,
    disposition,
    nodeIds,
    reason,
    inputId,
  };
}

function applyNext(store, changes, overrides = {}) {
  return store.apply(batch(store.info().revision, changes, overrides));
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function intakeTableNames(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name)
      .filter((name) => name.toLowerCase().startsWith("pm_project_intake"));
  } finally {
    db.close();
  }
}

function intakeRows(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    const present = db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pm_project_intake'",
      )
      .get();
    if (!present) return { intake: [], nodes: [] };
    return {
      intake: db
        .prepare(`
          SELECT request_id, disposition, reason, input_id, set_revision
          FROM pm_project_intake ORDER BY request_id
        `)
        .all()
        .map((row) => ({ ...row })),
      nodes: db
        .prepare(`
          SELECT request_id, node_id
          FROM pm_project_intake_nodes ORDER BY request_id, node_id
        `)
        .all()
        .map((row) => ({ ...row })),
    };
  } finally {
    db.close();
  }
}

function extensionSnapshot(project, prefixes) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    const result = {};
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name)
      .filter((name) => prefixes.some((prefix) => name.startsWith(prefix)));
    for (const name of tables) {
      result[name] = db
        .prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
        .all()
        .map((row) => ({ ...row }));
    }
    return result;
  } finally {
    db.close();
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 20_000,
  });
}

function parseSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.endsWith("\n"), true);
  assert.equal(result.stdout.slice(0, -1).includes("\n"), false);
  return JSON.parse(result.stdout);
}

function parseFailure(result, code) {
  assert.notEqual(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, code);
  return payload;
}

function createExactIntakeTables(db, version = 1) {
  db.exec(`
    CREATE TABLE pm_project_intake_schema (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );
    CREATE TABLE pm_project_intake (
      request_id TEXT NOT NULL PRIMARY KEY REFERENCES pm_project_inputs(id),
      disposition TEXT NOT NULL,
      reason TEXT NOT NULL,
      input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
      set_revision INTEGER NOT NULL
    );
    CREATE TABLE pm_project_intake_nodes (
      request_id TEXT NOT NULL REFERENCES pm_project_intake(request_id),
      node_id TEXT NOT NULL REFERENCES pm_project_nodes(id),
      PRIMARY KEY (request_id, node_id)
    );
  `);
  db.prepare(
    "INSERT INTO pm_project_intake_schema (id, version) VALUES (1, ?)",
  ).run(version);
}

function seedIntakeProject(project) {
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        input("U-REQUEST"),
        input("U-SOURCE"),
        input("O-SOURCE", "observation"),
        node("A"),
        node("B"),
        intakeSet(
          "U-REQUEST",
          "accepted",
          ["B", "A"],
          "U-SOURCE",
          "Accepted into two synthetic tasks",
        ),
      ]),
    );
  } finally {
    store.close();
  }
}

test("intake.set validation is closed, detached, dense, unique, and workload-style normalized", () => {
  const supplied = batch(1, [
    intakeSet("U-REQUEST", "accepted", ["B", "A"], "U-SOURCE", "  reason  "),
  ]);
  const checked = validateBatch(supplied);
  assert.notEqual(checked, supplied);
  assert.notEqual(checked.changes, supplied.changes);
  assert.notEqual(checked.changes[0].nodeIds, supplied.changes[0].nodeIds);
  assert.deepEqual(checked.changes[0], {
    op: "intake.set",
    requestId: "U-REQUEST",
    disposition: "accepted",
    nodeIds: ["B", "A"],
    reason: "reason",
    inputId: "U-SOURCE",
  });
  supplied.changes[0].nodeIds[0] = "CHANGED";
  assert.deepEqual(checked.changes[0].nodeIds, ["B", "A"]);

  const valid = intakeSet("U-REQUEST", "pending", [], "U-SOURCE", "reason");
  for (const key of [
    "op",
    "requestId",
    "disposition",
    "nodeIds",
    "reason",
    "inputId",
  ]) {
    const value = { ...valid };
    delete value[key];
    assert.throws(() => validateBatch(batch(1, [value])), expectCode("INVALID_ARGUMENT"));
  }

  const sparse = new Array(1);
  const accessor = [];
  let getterCalls = 0;
  Object.defineProperty(accessor, "0", {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls += 1;
      return "A";
    },
  });
  const extra = ["A"];
  extra.extra = true;
  for (const change of [
    { ...valid, extra: true },
    { ...valid, disposition: "later" },
    intakeSet("U-REQUEST", "accepted", [], "U-SOURCE", "reason"),
    intakeSet("U-REQUEST", "pending", ["A"], "U-SOURCE", "reason"),
    intakeSet("U-REQUEST", "deferred", ["A"], "U-SOURCE", "reason"),
    intakeSet("U-REQUEST", "accepted", ["A", "A"], "U-SOURCE", "reason"),
    intakeSet("U-REQUEST", "accepted", sparse, "U-SOURCE", "reason"),
    intakeSet("U-REQUEST", "accepted", accessor, "U-SOURCE", "reason"),
    intakeSet("U-REQUEST", "accepted", extra, "U-SOURCE", "reason"),
    intakeSet(
      "U-REQUEST",
      "accepted",
      Array.from({ length: 101 }, (_, index) => `N${index}`),
      "U-SOURCE",
      "reason",
    ),
    intakeSet("U-REQUEST", "pending", [], "U-SOURCE", " "),
    intakeSet("U-REQUEST", "pending", [], "U-SOURCE", "has\0nul"),
    intakeSet("U-REQUEST", "pending", [], "U-SOURCE", "\uD800"),
    intakeSet("U-REQUEST", "pending", [], "U-SOURCE", "\uDC00"),
    intakeSet("U-REQUEST", "pending", [], "U-SOURCE", "x".repeat(4001)),
    intakeSet("U-REQUEST", "pending", [], "U-SOURCE", "🙂".repeat(2001)),
  ]) {
    assert.throws(
      () => validateBatch(batch(1, [change])),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  assert.equal(getterCalls, 0);
  assert.equal(
    validateBatch(
      batch(1, [intakeSet("U-REQUEST", "pending", [], "U-SOURCE", "x".repeat(4000))]),
    ).changes[0].reason.length,
    4000,
  );
  assert.equal(
    validateBatch(
      batch(1, [intakeSet("U-REQUEST", "accepted", ["A"], "U-SOURCE", "🙂".repeat(2000))]),
    ).changes[0].reason.length,
    4000,
  );
});

test("UTF-16 databases preserve intake reasons and reject identical dispositions", (t) => {
  for (const encoding of ["UTF-16le", "UTF-16be"]) {
    const { project } = encodedProject(
      t,
      encoding,
      `pm-intake-${encoding.toLowerCase()}-`,
    );
    const store = new ProjectStore(project);
    try {
      const reason = `ordinary ${encoding} TEXT 中文 🙂`;
      const change = intakeSet("U", "pending", [], "U", reason);
      store.apply(batch(1, [input("U"), change]));
      assert.equal(store.intake().items[0].reason, reason);
      assert.throws(() => store.apply(batch(2, [change])), expectCode("CONFLICT"));
      assert.equal(store.info().revision, 2);
    } finally {
      store.close();
    }
  }
});

test("unused intake storage stays absent and unrecorded means every user input without a disposition", (t) => {
  const { project } = temporaryProject(t, "pm-intake-optional-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-Z"),
      input("O-A", "observation"),
      input("U-A"),
      input("U-M"),
      node("A"),
    ]);
    assert.deepEqual(store.intake(), {
      revision: 2,
      disposition: null,
      counts: { pending: 0, accepted: 0, deferred: 0, unrecorded: 3 },
      items: [],
      unrecorded: ["U-A", "U-M", "U-Z"],
    });
    assert.deepEqual(store.intake({ disposition: "pending" }), {
      revision: 2,
      disposition: "pending",
      counts: { pending: 0, accepted: 0, deferred: 0, unrecorded: 3 },
      items: [],
      unrecorded: [],
    });
    assert.deepEqual(intakeTableNames(project), []);
    applyNext(store, [{ op: "project.update", patch: { name: "Still no intake" } }]);
    assert.deepEqual(intakeTableNames(project), []);

    for (const options of [
      null,
      [],
      { extra: true },
      { disposition: null },
      { disposition: "Pending" },
      { disposition: undefined },
    ]) {
      assert.throws(() => store.intake(options), expectCode("INVALID_ARGUMENT"));
    }
  } finally {
    store.close();
  }
  assert.throws(() => store.intake(), expectCode("CLOSED"));
});

test("first set creates the exact schema; replacement, set equality, filters, counts, and node state are deterministic", (t) => {
  const { project } = temporaryProject(t, "pm-intake-lifecycle-");
  const store = new ProjectStore(project);
  try {
    const firstChanges = [
      input("U-Z"),
      input("U-A"),
      input("U-M"),
      input("U-SOURCE"),
      node("N-Z", { title: "Zulu" }),
      node("N-A", { title: "Alpha" }),
      intakeSet("U-Z", "pending", [], "U-Z", "  review later  "),
      intakeSet("U-A", "accepted", ["N-Z", "N-A"], "U-SOURCE", "  in scope  "),
      intakeSet("U-M", "deferred", [], "U-SOURCE", "  wait  "),
    ];
    assert.deepEqual(store.apply(batch(1, firstChanges)), {
      revision: 2,
      applied: firstChanges.length,
    });
    assert.deepEqual(intakeTableNames(project), [
      "pm_project_intake",
      "pm_project_intake_nodes",
      "pm_project_intake_schema",
    ]);

    const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
    try {
      assert.deepEqual(
        db.prepare("PRAGMA table_info(pm_project_intake_schema)").all().map(({ name }) => name),
        ["id", "version"],
      );
      assert.deepEqual(
        db.prepare("PRAGMA table_info(pm_project_intake)").all().map(({ name }) => name),
        ["request_id", "disposition", "reason", "input_id", "set_revision"],
      );
      assert.deepEqual(
        db.prepare("PRAGMA table_info(pm_project_intake_nodes)").all().map(({ name }) => name),
        ["request_id", "node_id"],
      );
      assert.deepEqual(
        db.prepare("SELECT id, version FROM pm_project_intake_schema").all().map((row) => ({ ...row })),
        [{ id: 1, version: 1 }],
      );
      assert.equal(
        db.prepare("SELECT version FROM pm_project_schema WHERE id = 1").get().version,
        1,
      );
    } finally {
      db.close();
    }

    const expected = {
      revision: 2,
      disposition: null,
      counts: { pending: 1, accepted: 1, deferred: 1, unrecorded: 1 },
      items: [
        {
          requestId: "U-A",
          disposition: "accepted",
          reason: "in scope",
          inputId: "U-SOURCE",
          setRevision: 2,
          nodes: [
            { id: "N-A", title: "Alpha", state: "planned" },
            { id: "N-Z", title: "Zulu", state: "planned" },
          ],
        },
        {
          requestId: "U-M",
          disposition: "deferred",
          reason: "wait",
          inputId: "U-SOURCE",
          setRevision: 2,
          nodes: [],
        },
        {
          requestId: "U-Z",
          disposition: "pending",
          reason: "review later",
          inputId: "U-Z",
          setRevision: 2,
          nodes: [],
        },
      ],
      unrecorded: ["U-SOURCE"],
    };
    assert.deepEqual(store.intake(), expected);
    assert.deepEqual(store.intake({ disposition: "accepted" }), {
      ...expected,
      disposition: "accepted",
      items: [expected.items[0]],
      unrecorded: [],
    });

    assert.throws(
      () =>
        applyNext(store, [
          intakeSet("U-A", "accepted", ["N-A", "N-Z"], "U-SOURCE", "in scope"),
        ]),
      expectCode("CONFLICT"),
    );
    applyNext(store, [
      intakeSet("U-Z", "accepted", ["N-Z"], "U-SOURCE", "now accepted"),
      { op: "node.update", id: "N-Z", patch: { state: "cancelled" } },
    ]);
    const accepted = store.intake({ disposition: "accepted" });
    assert.equal(accepted.counts.accepted, 2);
    assert.equal(accepted.items[1].setRevision, 3);
    assert.deepEqual(accepted.items[1].nodes, [
      { id: "N-Z", title: "Zulu", state: "cancelled" },
    ]);

    applyNext(store, [
      intakeSet("U-A", "deferred", [], "U-A", "  no longer in scope  "),
    ]);
    assert.deepEqual(
      intakeRows(project).nodes,
      [{ request_id: "U-Z", node_id: "N-Z" }],
    );
    assert.deepEqual(store.history({ after: 3, limit: 1 })[0].changes, [
      intakeSet("U-A", "deferred", [], "U-A", "no longer in scope"),
    ]);
  } finally {
    store.close();
  }
});

test("references require prior rows and user inputs; failures roll back first-use DDL, data, revision, and history", (t) => {
  const { project } = temporaryProject(t, "pm-intake-atomic-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-VALID"),
      input("O-INVALID", "observation"),
      node("A"),
    ]);
    const revision = store.info().revision;
    const history = store.history();

    for (const [changes, code] of [
      [[intakeSet("U-MISSING", "pending", [], "U-VALID", "missing request")], "NOT_FOUND"],
      [[intakeSet("U-VALID", "pending", [], "U-MISSING", "missing source")], "NOT_FOUND"],
      [[intakeSet("U-VALID", "accepted", ["MISSING"], "U-VALID", "missing node")], "NOT_FOUND"],
      [[intakeSet("O-INVALID", "pending", [], "U-VALID", "tool request")], "INVALID_STATE"],
      [[intakeSet("U-VALID", "pending", [], "O-INVALID", "tool source")], "INVALID_STATE"],
      [[intakeSet("U-LATE", "pending", [], "U-VALID", "late"), input("U-LATE")], "NOT_FOUND"],
      [[intakeSet("U-VALID", "accepted", ["N-LATE"], "U-VALID", "late"), node("N-LATE")], "NOT_FOUND"],
      [[intakeSet("U-VALID", "pending", [], "U-VALID", "first"), node("NEVER", { inputId: "MISSING" })], "NOT_FOUND"],
    ]) {
      assert.throws(() => applyNext(store, changes), expectCode(code));
      assert.equal(store.info().revision, revision);
      assert.deepEqual(store.history(), history);
      assert.deepEqual(intakeTableNames(project), []);
    }

    assert.deepEqual(
      applyNext(store, [intakeSet("U-VALID", "pending", [], "U-VALID", "valid")]),
      { revision: revision + 1, applied: 1 },
    );
    const rows = intakeRows(project);
    const currentHistory = store.history();
    assert.throws(
      () =>
        applyNext(store, [
          intakeSet("U-VALID", "deferred", [], "U-VALID", "temporary"),
          node("NEVER-2", { inputId: "MISSING" }),
        ]),
      expectCode("NOT_FOUND"),
    );
    assert.deepEqual(intakeRows(project), rows);
    assert.deepEqual(store.history(), currentHistory);
  } finally {
    store.close();
  }
});

test("intake writes leave progress and other optional extensions unchanged except project revision", (t) => {
  const { project } = temporaryProject(t, "pm-intake-coexist-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-REQUEST"),
      input("U-SOURCE"),
      input("O-DEPENDENCY", "observation"),
      node("A", {
        state: "done",
        acceptance: "Accepted A",
        evidence: "Verified A",
      }),
      node("B", { acceptance: "Accepted B" }),
      {
        op: "workload.propose",
        id: "W-B",
        nodeId: "B",
        points: 3,
        rationale: "Synthetic estimate",
      },
      { op: "workload.confirm", id: "W-B", inputId: "U-SOURCE" },
      {
        op: "dependency.add",
        prerequisiteId: "A",
        dependentId: "B",
        inputId: "O-DEPENDENCY",
      },
      { op: "owner.set", nodeId: "B", owner: "Builder", inputId: "U-SOURCE" },
    ]);
    const prefixes = [
      "pm_project_workload_",
      "pm_project_dependency_",
      "pm_project_owner",
    ];
    const extensionsBefore = extensionSnapshot(project, prefixes);
    const progressBefore = store.progress();
    const treeBefore = store.tree();
    const workloadBefore = store.workload("B");
    const dependencyBefore = store.dependencies();
    const ownersBefore = store.owners();

    applyNext(store, [
      intakeSet("U-REQUEST", "accepted", ["B"], "U-SOURCE", "Accepted request"),
    ]);
    assert.deepEqual(extensionSnapshot(project, prefixes), extensionsBefore);
    const progressAfter = store.progress();
    assert.equal(progressAfter.revision, progressBefore.revision + 1);
    assert.deepEqual(
      { ...progressAfter, revision: progressBefore.revision },
      progressBefore,
    );
    assert.deepEqual(store.tree(), treeBefore);
    assert.deepEqual(store.workload("B"), workloadBefore);
    assert.deepEqual(
      { ...store.dependencies(), revision: dependencyBefore.revision },
      dependencyBefore,
    );
    assert.deepEqual(
      { ...store.owners(), revision: ownersBefore.revision },
      ownersBefore,
    );
  } finally {
    store.close();
  }
});

test("stale writers fail and intake reads use one WAL snapshot", (t) => {
  const staleFixture = temporaryProject(t, "pm-intake-stale-");
  const setup = new ProjectStore(staleFixture.project);
  applyNext(setup, [input("U-A"), input("U-B")]);
  setup.close();
  const winner = new ProjectStore(staleFixture.project);
  const stale = new ProjectStore(staleFixture.project);
  try {
    winner.apply(batch(2, [intakeSet("U-A", "pending", [], "U-A", "winner")]));
    assert.throws(
      () => stale.apply(batch(2, [intakeSet("U-B", "pending", [], "U-B", "stale")])),
      expectCode("STALE_REVISION"),
    );
    assert.deepEqual(stale.intake().items.map(({ requestId }) => requestId), ["U-A"]);
  } finally {
    winner.close();
    stale.close();
  }

  const snapshotFixture = temporaryProject(t, "pm-intake-snapshot-");
  const seeded = new ProjectStore(snapshotFixture.project);
  applyNext(seeded, [
    input("U-REQUEST"),
    node("A"),
    intakeSet("U-REQUEST", "pending", [], "U-REQUEST", "before"),
  ]);
  seeded.close();
  const mode = new DatabaseSync(projectDatabasePath(snapshotFixture.project));
  mode.exec("PRAGMA journal_mode = WAL");
  mode.close();

  const reader = new ProjectStore(snapshotFixture.project);
  const writer = new ProjectStore(snapshotFixture.project);
  const originalPrepare = DatabaseSync.prototype.prepare;
  try {
    let injected = false;
    DatabaseSync.prototype.prepare = function prepareWithWrite(sql, ...args) {
      if (
        !injected &&
        typeof sql === "string" &&
        /SELECT id, kind FROM pm_project_inputs/u.test(sql)
      ) {
        injected = true;
        writer.apply(
          batch(2, [
            intakeSet("U-REQUEST", "accepted", ["A"], "U-REQUEST", "after"),
            { op: "node.update", id: "A", patch: { state: "cancelled" } },
          ]),
        );
      }
      return Reflect.apply(originalPrepare, this, [sql, ...args]);
    };
    const before = reader.intake();
    assert.equal(injected, true);
    assert.equal(before.revision, 2);
    assert.equal(before.items[0].disposition, "pending");
    assert.deepEqual(before.items[0].nodes, []);
    const after = reader.intake();
    assert.equal(after.revision, 3);
    assert.equal(after.items[0].disposition, "accepted");
    assert.deepEqual(after.items[0].nodes, [
      { id: "A", title: "Synthetic task A", state: "cancelled" },
    ]);
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
    reader.close();
    writer.close();
  }
});

test("future and malformed intake extensions are rejected without repair and backups use owner-style codes", async (t) => {
  async function damaged(label, mutate, code = "INVALID_STATE") {
    await t.test(label, () => {
      const { project } = temporaryProject(t, `pm-intake-damaged-${label}-`);
      seedIntakeProject(project);
      const open = new ProjectStore(project);
      const db = new DatabaseSync(projectDatabasePath(project));
      try {
        db.exec("PRAGMA foreign_keys = OFF");
        mutate(db);
      } finally {
        db.close();
      }
      assert.throws(() => open.intake(), expectCode(code));
      assert.throws(
        () => open.apply(batch(2, [{ op: "project.update", patch: { name: "x" } }])),
        expectCode(code),
      );
      open.close();
      assert.throws(() => new ProjectStore(project), expectCode(code));
      assert.throws(
        () => checkBackup(projectDatabasePath(project)),
        expectCode(code === "UNSUPPORTED_SCHEMA_VERSION" ? code : "INVALID_BACKUP"),
      );
    });
  }

  await damaged(
    "future-version",
    (db) => db.exec("UPDATE pm_project_intake_schema SET version = 99 WHERE id = 1"),
    "UNSUPPORTED_SCHEMA_VERSION",
  );
  await damaged("missing-table", (db) => db.exec("DROP TABLE pm_project_intake_nodes"));
  await damaged("extra-table", (db) => db.exec("CREATE TABLE PM_PROJECT_INTAKE_EXTRA (value TEXT)"));
  await damaged("noncanonical-reason", (db) =>
    db.exec("UPDATE pm_project_intake SET reason = ' accepted '")
  );
  await damaged("request-is-observation", (db) =>
    db.exec("UPDATE pm_project_intake SET request_id = 'O-SOURCE'")
  );
  await damaged("source-is-observation", (db) =>
    db.exec("UPDATE pm_project_intake SET input_id = 'O-SOURCE'")
  );
  await damaged("accepted-without-nodes", (db) =>
    db.exec("DELETE FROM pm_project_intake_nodes")
  );
  await damaged("pending-with-nodes", (db) =>
    db.exec("UPDATE pm_project_intake SET disposition = 'pending'")
  );
  await damaged("dangling-node", (db) =>
    db.exec("UPDATE pm_project_intake_nodes SET node_id = 'MISSING' WHERE node_id = 'A'")
  );
  await damaged("future-revision", (db) =>
    db.exec("UPDATE pm_project_intake SET set_revision = 999")
  );
});

test("backup, check, and restore round-trip intake; damaged copies are not restored", (t) => {
  const source = temporaryProject(t, "pm-intake-backup-source-");
  seedIntakeProject(source.project);
  const expectedStore = new ProjectStore(source.project);
  const expected = expectedStore.intake();
  expectedStore.close();

  const backupPath = join(source.root, "intake.sqlite");
  const backup = backupProject(source.project, { out: backupPath });
  assert.equal(checkBackup(backup.out).revision, expected.revision);
  const restoredProject = join(source.root, "restored");
  mkdirSync(restoredProject);
  restoreProject(restoredProject, backup.out);
  const restored = new ProjectStore(restoredProject);
  try {
    assert.deepEqual(restored.intake(), expected);
  } finally {
    restored.close();
  }

  const invalid = join(source.root, "invalid.sqlite");
  copyFileSync(backup.out, invalid);
  const db = new DatabaseSync(invalid);
  db.exec("DELETE FROM pm_project_intake_nodes");
  db.close();
  assert.throws(() => checkBackup(invalid), expectCode("INVALID_BACKUP"));
  const target = freshProject(t, "pm-intake-invalid-restore-");
  assert.throws(
    () => restoreProject(target.project, invalid),
    expectCode("INVALID_BACKUP"),
  );
  assert.equal(existsSync(projectDatabasePath(target.project)), false);
});

test("CLI intake is strict, emits exact fields and filters, and help adds only intake", (t) => {
  const absent = freshProject(t, "pm-intake-cli-absent-");
  parseFailure(runCli(["intake", "--project", absent.project]), "NOT_INITIALIZED");
  assert.equal(existsSync(join(absent.project, ".pm")), false);
  for (const args of [
    ["intake"],
    ["intake", "--project", absent.project, "--disposition"],
    ["intake", "--project", absent.project, "--disposition", "Pending"],
    ["intake", "--project", absent.project, "--disposition", "pending", "--disposition", "pending"],
    ["intake", "--project", absent.project, "--unknown", "x"],
    ["intake", "--project", absent.project, "extra"],
  ]) {
    parseFailure(runCli(args), "INVALID_ARGUMENT");
  }

  const fixture = temporaryProject(t, "pm-intake-cli-");
  seedIntakeProject(fixture.project);
  const expected = {
    revision: 2,
    disposition: null,
    counts: { pending: 0, accepted: 1, deferred: 0, unrecorded: 1 },
    items: [
      {
        requestId: "U-REQUEST",
        disposition: "accepted",
        reason: "Accepted into two synthetic tasks",
        inputId: "U-SOURCE",
        setRevision: 2,
        nodes: [
          { id: "A", title: "Synthetic task A", state: "planned" },
          { id: "B", title: "Synthetic task B", state: "planned" },
        ],
      },
    ],
    unrecorded: ["U-SOURCE"],
  };
  const result = runCli(["intake", "--project", fixture.project]);
  assert.deepEqual(parseSuccess(result), expected);
  assert.equal(result.stdout, `${JSON.stringify(expected)}\n`);
  assert.deepEqual(
    parseSuccess(
      runCli([
        "intake",
        "--project",
        fixture.project,
        "--disposition",
        "accepted",
      ]),
    ),
    { ...expected, disposition: "accepted", unrecorded: [] },
  );

  const help = parseSuccess(runCli(["--help"]));
  assert.equal(
    help.commands.intake,
    "--project ROOT [--disposition pending|accepted|deferred]",
  );
  assert.deepEqual(Object.keys(help.commands).sort(), [
    "apply",
    "brief",
    "capture",
    "constraint",
    "constraints",
    "dependencies",
    "dependencies --stored",
    "doc",
    "doc-check",
    "docs",
    "history",
    "impact",
    "impact --stored",
    "info",
    "init",
    "input",
    "intake",
    "kind-apply",
    "kind-confirm",
    "kind-prepare",
    "kind-preview",
    "kind-suggest",
    "kinds",
    "labels",
    "next",
    "next-task",
    "owners",
    "progress",
    "record",
    "records",
    "reviews",
    "security-review",
    "tree",
    "verifications",
    "workload",
  ]);
  assert.equal(Object.hasOwn(help.examples, "intake"), false);

  const changePath = join(fixture.root, "defer.json");
  writeFileSync(
    changePath,
    `${JSON.stringify(
      batch(2, [
        intakeSet("U-REQUEST", "deferred", [], "U-REQUEST", "defer now"),
      ]),
    )}\n`,
  );
  assert.deepEqual(
    parseSuccess(runCli(["apply", "--project", fixture.project, "--file", changePath])),
    { revision: 3, applied: 1 },
  );
});

test("CLI intake open validation and query each use a consistent WAL snapshot", async (t) => {
  const { project } = temporaryProject(t, "pm-intake-open-snapshot-");
  const setup = new ProjectStore(project);
  applyNext(setup, [
    input("U-REQUEST"),
    node("N-REQUEST"),
    intakeSet("U-REQUEST", "pending", [], "U-REQUEST", "before"),
  ]);
  setup.close();

  const mode = new DatabaseSync(projectDatabasePath(project));
  mode.exec("PRAGMA journal_mode = WAL");
  mode.close();

  const writer = new ProjectStore(project);
  const originalPrepare = DatabaseSync.prototype.prepare;
  try {
    let injected = false;
    DatabaseSync.prototype.prepare = function prepareWithConcurrentWrite(
      sql,
      ...args
    ) {
      if (
        !injected &&
        typeof sql === "string" &&
        /\bFROM pm_project_intake_nodes\b/u.test(sql)
      ) {
        injected = true;
        writer.apply(
          batch(2, [
            intakeSet(
              "U-REQUEST",
              "accepted",
              ["N-REQUEST"],
              "U-REQUEST",
              "after",
            ),
          ]),
        );
      }
      return Reflect.apply(originalPrepare, this, [sql, ...args]);
    };

    const result = await invokeProjectCli(["intake", "--project", project]);
    assert.equal(injected, true);
    assert.equal(result.revision, 3);
    assert.equal(result.items[0].disposition, "accepted");
    assert.deepEqual(result.items[0].nodes, [
      {
        id: "N-REQUEST",
        title: "Synthetic task N-REQUEST",
        state: "planned",
      },
    ]);
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
    writer.close();
  }
});

test("composite intake input foreign key is rejected as damaged schema", (t) => {
  const { project } = temporaryProject(t, "pm-intake-composite-fk-");
  const setup = new ProjectStore(project);
  applyNext(setup, [input("U-REQUEST")]);
  setup.close();

  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    createExactIntakeTables(db);
    db.exec(`
      DROP TABLE pm_project_intake;
      CREATE TABLE pm_project_intake (
        request_id TEXT NOT NULL PRIMARY KEY,
        disposition TEXT NOT NULL,
        reason TEXT NOT NULL,
        input_id TEXT NOT NULL,
        set_revision INTEGER NOT NULL,
        FOREIGN KEY (request_id, input_id)
          REFERENCES pm_project_inputs(id, id)
      );
    `);
  } finally {
    db.close();
  }

  assert.throws(() => {
    const invalid = new ProjectStore(project);
    invalid.close();
  }, expectCode("INVALID_STATE"));
});

test("future intake schema blocks initialization without creating the base schema", (t) => {
  const fixture = freshProject(t, "pm-intake-initialize-guard-");
  mkdirSync(join(fixture.project, ".pm"));
  const db = new DatabaseSync(projectDatabasePath(fixture.project));
  createExactIntakeTables(db, 99);
  db.close();
  assert.throws(
    () =>
      ProjectStore.initialize(fixture.project, {
        name: "Must not initialize",
        objective: "Future intake schema remains untouched",
      }),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  const verify = new DatabaseSync(projectDatabasePath(fixture.project));
  try {
    assert.equal(
      verify.prepare("SELECT version FROM pm_project_intake_schema WHERE id = 1").get().version,
      99,
    );
    assert.equal(
      verify.prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'pm_project_schema'",
      ).get().count,
      0,
    );
  } finally {
    verify.close();
  }
});
