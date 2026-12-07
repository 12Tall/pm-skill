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
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import {
  normalizeOwnerLabel,
  validateBatch,
} from "../src/project-validation.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));

function temporaryProject(t, prefix = "pm-owner-store-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, {
    name: "Synthetic owner project",
    objective: "Exercise only the frozen T-042 owner contract",
  });
  return { root, project };
}

function freshProject(t, prefix = "pm-owner-store-fresh-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return { root, project };
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "owner-test",
    reason: "exercise owner behavior",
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
    source: "synthetic T-042 test source",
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

function ownerSet(nodeId, owner, inputId = "U-OWNER") {
  return { op: "owner.set", nodeId, owner, inputId };
}

function ownerClear(
  nodeId,
  inputId = "U-CLEAR",
  reason = "Synthetic owner removal",
) {
  return { op: "owner.clear", nodeId, inputId, reason };
}

function applyNext(store, changes, overrides = {}) {
  return store.apply(batch(store.info().revision, changes, overrides));
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function ownerTableNames(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name)
      .filter((name) => name.toLowerCase().startsWith("pm_project_owner"));
  } finally {
    db.close();
  }
}

function ownerRows(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    const present = db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pm_project_owners'",
      )
      .get();
    if (!present) return [];
    return db
      .prepare(`
        SELECT node_id, owner, input_id, set_revision
        FROM pm_project_owners ORDER BY node_id
      `)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

function extensionSnapshot(project, prefix) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    const tables = db
      .prepare(`
        SELECT name, sql FROM sqlite_master
        WHERE type = 'table' AND lower(name) LIKE ?
        ORDER BY name
      `)
      .all(`${prefix}%`)
      .map((row) => ({ ...row }));
    const rows = {};
    for (const { name } of tables) {
      rows[name] = db
        .prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
        .all()
        .map((row) => ({ ...row }));
    }
    return { tables, rows };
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

function createExactOwnerTables(db, version = 1) {
  db.exec(`
    CREATE TABLE pm_project_owner_schema (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );
    CREATE TABLE pm_project_owners (
      node_id TEXT NOT NULL PRIMARY KEY REFERENCES pm_project_nodes(id),
      owner TEXT NOT NULL,
      input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
      set_revision INTEGER NOT NULL
    );
  `);
  db.prepare(
    "INSERT INTO pm_project_owner_schema (id, version) VALUES (1, ?)",
  ).run(version);
}

function seedOwnedProject(project) {
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        input("U-OWNER"),
        input("U-CLEAR"),
        input("O-OWNER", "observation"),
        node("A"),
        node("B"),
        ownerSet("A", "Alice"),
      ]),
    );
  } finally {
    store.close();
  }
}

test("owner changes are closed, normalized by code point, detached, and reject unsafe labels", () => {
  assert.equal(normalizeOwnerLabel("  Alice  "), "Alice");
  assert.equal(normalizeOwnerLabel("🙂".repeat(200)), "🙂".repeat(200));
  assert.equal(normalizeOwnerLabel("e\u0301"), "e\u0301");

  const supplied = batch(1, [
    ownerSet("A", "  Alice  "),
    ownerClear("A", "U-CLEAR", "  no longer responsible  "),
  ]);
  const checked = validateBatch(supplied);
  assert.notEqual(checked, supplied);
  assert.notEqual(checked.changes, supplied.changes);
  assert.equal(checked.changes[0].owner, "Alice");
  assert.equal(checked.changes[1].reason, "no longer responsible");
  supplied.changes[0].owner = "Changed";
  assert.equal(checked.changes[0].owner, "Alice");

  for (const change of [
    { ...ownerSet("A", "Alice"), extra: true },
    { op: "owner.set", nodeId: "A", owner: "Alice" },
    ownerSet("A", ""),
    ownerSet("A", " "),
    ownerSet("A", "x".repeat(201)),
    ownerSet("A", "🙂".repeat(201)),
    ownerSet("A", "Alice\nBob"),
    ownerSet("A", "\tAlice"),
    ownerSet("A", "Alice\u0000Bob"),
    ownerSet("A", "Alice\u202eBob"),
    ownerSet("A", "Alice\u2066Bob"),
    ownerSet("A", "\ud800"),
    ownerSet("A", "\udc00"),
    ownerSet("A", "Alice\ud800Bob"),
    ownerSet("A", 1),
    { ...ownerClear("A"), extra: true },
    ownerClear("A", "U-CLEAR", " "),
    ownerClear("A", "U-CLEAR", "x".repeat(4001)),
    ownerClear("A", "U-CLEAR", "🙂".repeat(4001)),
  ]) {
    assert.throws(
      () => validateBatch(batch(1, [change])),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  assert.equal(
    validateBatch(batch(1, [ownerClear("A", "U-CLEAR", "x".repeat(4000))]))
      .changes[0].reason.length,
    4000,
  );
  const unicodeReason = validateBatch(
    batch(1, [ownerClear("A", "U-CLEAR", "🙂".repeat(4000))]),
  ).changes[0].reason;
  assert.equal(Array.from(unicodeReason).length, 4000);
});

test("unused owner storage stays absent while queries report active unassigned leaves", (t) => {
  const { project } = temporaryProject(t, "pm-owner-optional-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      node("ROOT"),
      node("A", { parentId: "ROOT" }),
      node("B", {
        parentId: "ROOT",
        state: "done",
        acceptance: "accepted",
        evidence: "verified",
      }),
      node("C", { parentId: "ROOT", state: "cancelled" }),
    ]);
    assert.deepEqual(store.owners(), {
      revision: 2,
      rootId: null,
      owners: [],
      unassigned: [
        {
          id: "A",
          title: "Synthetic task A",
          parentId: "ROOT",
          state: "planned",
        },
      ],
    });
    assert.deepEqual(store.owners({ rootId: "ROOT", owner: "Nobody" }), {
      revision: 2,
      rootId: "ROOT",
      owners: [],
      unassigned: [],
    });
    assert.deepEqual(ownerTableNames(project), []);
    applyNext(store, [{ op: "project.update", patch: { name: "Still owner-free" } }]);
    assert.deepEqual(ownerTableNames(project), []);
    assert.throws(
      () => store.owners({ rootId: "MISSING" }),
      expectCode("NOT_FOUND"),
    );
    assert.deepEqual(ownerTableNames(project), []);
  } finally {
    store.close();
  }
});

test("set replaces, same-value conflicts, clear removes, user sources are required, and history is normalized", (t) => {
  const { project } = temporaryProject(t, "pm-owner-write-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-OWNER"),
      input("U-SECOND"),
      input("U-CLEAR"),
      input("O-OWNER", "observation"),
      node("PARENT"),
      node("DONE", {
        state: "done",
        acceptance: "accepted",
        evidence: "verified",
      }),
      node("CANCELLED", { state: "cancelled" }),
    ]);

    const beforeRevision = store.info().revision;
    assert.throws(
      () => applyNext(store, [ownerSet("PARENT", "Alice", "O-OWNER")]),
      expectCode("INVALID_STATE"),
    );
    assert.equal(store.info().revision, beforeRevision);
    assert.deepEqual(ownerTableNames(project), []);

    assert.deepEqual(
      applyNext(store, [
        ownerSet("PARENT", "  Alice  "),
        ownerSet("DONE", "Alice"),
        ownerSet("CANCELLED", "Alice"),
      ]),
      { revision: 3, applied: 3 },
    );
    assert.deepEqual(ownerTableNames(project), [
      "pm_project_owner_schema",
      "pm_project_owners",
    ]);
    assert.deepEqual(ownerRows(project), [
      {
        node_id: "CANCELLED",
        owner: "Alice",
        input_id: "U-OWNER",
        set_revision: 3,
      },
      {
        node_id: "DONE",
        owner: "Alice",
        input_id: "U-OWNER",
        set_revision: 3,
      },
      {
        node_id: "PARENT",
        owner: "Alice",
        input_id: "U-OWNER",
        set_revision: 3,
      },
    ]);

    assert.throws(
      () => applyNext(store, [ownerSet("PARENT", "Alice", "U-SECOND")]),
      expectCode("CONFLICT"),
    );
    assert.throws(
      () => applyNext(store, [ownerSet("MISSING", "Bob", "U-SECOND")]),
      expectCode("NOT_FOUND"),
    );
    assert.throws(
      () => applyNext(store, [ownerSet("PARENT", "Bob", "MISSING")]),
      expectCode("NOT_FOUND"),
    );

    applyNext(store, [ownerSet("PARENT", "Bob", "U-SECOND")]);
    assert.deepEqual(ownerRows(project).find(({ node_id }) => node_id === "PARENT"), {
      node_id: "PARENT",
      owner: "Bob",
      input_id: "U-SECOND",
      set_revision: 4,
    });

    assert.throws(
      () => applyNext(store, [ownerClear("PARENT", "O-OWNER")]),
      expectCode("INVALID_STATE"),
    );
    applyNext(store, [ownerClear("PARENT", "U-CLEAR", "  role ended  ")]);
    assert.equal(ownerRows(project).some(({ node_id }) => node_id === "PARENT"), false);
    assert.equal(
      store.history({ after: 4 }).at(-1).changes[0].reason,
      "role ended",
    );
    assert.throws(
      () => applyNext(store, [ownerClear("PARENT")]),
      expectCode("NOT_FOUND"),
    );

    const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
    try {
      assert.deepEqual(
        db.prepare("PRAGMA table_info(pm_project_owners)").all().map(({ name }) => name),
        ["node_id", "owner", "input_id", "set_revision"],
      );
      assert.deepEqual(
        db.prepare("SELECT id, version FROM pm_project_owner_schema").all()
          .map((row) => ({ ...row })),
        [{ id: 1, version: 1 }],
      );
      assert.equal(
        db.prepare("SELECT version FROM pm_project_schema WHERE id = 1").get().version,
        1,
      );
    } finally {
      db.close();
    }
  } finally {
    store.close();
  }
});

test("owners query uses direct assignments, code-point ordering, state counts, effective leaf points, roots, and exact filters", (t) => {
  const { project } = temporaryProject(t, "pm-owner-query-");
  const store = new ProjectStore(project);
  const lowerCodePointOwner = "\ue000";
  const higherCodePointOwner = "\u{10000}";
  try {
    applyNext(store, [
      input("U-OWNER"),
      input("U-WORKLOAD"),
      node("ROOT"),
      node("A", {
        parentId: "ROOT",
        state: "done",
        acceptance: "accepted A",
        evidence: "verified A",
      }),
      node("B", { parentId: "ROOT", acceptance: "accepted B" }),
      node("C", {
        parentId: "ROOT",
        state: "blocked",
        acceptance: "accepted C",
      }),
      node("D", { parentId: "ROOT", state: "cancelled" }),
      node("E", { parentId: "ROOT" }),
      node("F", {
        parentId: "ROOT",
        state: "done",
        acceptance: "accepted F",
        evidence: "verified F",
      }),
      node("SUB", { parentId: "ROOT" }),
      node("SUB-LEAF", { parentId: "SUB", acceptance: "accepted sub" }),
      ownerSet("ROOT", "Parent only"),
      ownerSet("A", higherCodePointOwner),
      ownerSet("B", higherCodePointOwner),
      ownerSet("C", lowerCodePointOwner),
      ownerSet("D", lowerCodePointOwner),
      ownerSet("SUB-LEAF", "Alice"),
      {
        op: "workload.propose",
        id: "W-A",
        nodeId: "A",
        points: 2,
        rationale: "Synthetic A estimate",
      },
      { op: "workload.confirm", id: "W-A", inputId: "U-WORKLOAD" },
      {
        op: "workload.propose",
        id: "W-B",
        nodeId: "B",
        points: 3,
        rationale: "Synthetic B estimate",
      },
      { op: "workload.confirm", id: "W-B", inputId: "U-WORKLOAD" },
      {
        op: "workload.propose",
        id: "W-SUB",
        nodeId: "SUB-LEAF",
        points: 5,
        rationale: "Synthetic sub estimate",
      },
      { op: "workload.confirm", id: "W-SUB", inputId: "U-WORKLOAD" },
    ]);

    const result = store.owners({ rootId: "ROOT" });
    assert.equal(result.revision, 2);
    assert.equal(result.rootId, "ROOT");
    assert.deepEqual(result.owners.map(({ owner }) => owner), [
      "Alice",
      "Parent only",
      lowerCodePointOwner,
      higherCodePointOwner,
    ]);
    assert.deepEqual(result.owners[0], {
      owner: "Alice",
      nodes: [
        {
          id: "SUB-LEAF",
          title: "Synthetic task SUB-LEAF",
          parentId: "SUB",
          state: "planned",
          inputId: "U-OWNER",
        },
      ],
      counts: {
        planned: 1,
        in_progress: 0,
        blocked: 0,
        done: 0,
        cancelled: 0,
      },
      points: { total: 5, completed: 0, missing: [] },
    });
    assert.deepEqual(result.owners[1].points, {
      total: 0,
      completed: 0,
      missing: [],
    });
    assert.deepEqual(result.owners[2].counts, {
      planned: 0,
      in_progress: 0,
      blocked: 1,
      done: 0,
      cancelled: 1,
    });
    assert.deepEqual(result.owners[2].points, {
      total: 0,
      completed: 0,
      missing: ["C"],
    });
    assert.deepEqual(result.owners[3].nodes.map(({ id }) => id), ["A", "B"]);
    assert.deepEqual(result.owners[3].points, {
      total: 5,
      completed: 2,
      missing: [],
    });
    assert.deepEqual(result.unassigned, [
      {
        id: "E",
        title: "Synthetic task E",
        parentId: "ROOT",
        state: "planned",
      },
    ]);

    assert.deepEqual(store.owners({ rootId: "SUB" }), {
      revision: 2,
      rootId: "SUB",
      owners: [result.owners[0]],
      unassigned: [],
    });
    assert.deepEqual(store.owners({ owner: `  ${higherCodePointOwner}  ` }), {
      revision: 2,
      rootId: null,
      owners: [result.owners[3]],
      unassigned: [],
    });
    assert.deepEqual(store.owners({ owner: "alice" }), {
      revision: 2,
      rootId: null,
      owners: [],
      unassigned: [],
    });
  } finally {
    store.close();
  }
});

test("same-batch registration order, later failures, first-use DDL, and stale writers are atomic", (t) => {
  const first = temporaryProject(t, "pm-owner-atomic-first-");
  const firstStore = new ProjectStore(first.project);
  try {
    assert.throws(
      () =>
        firstStore.apply(
          batch(1, [
            ownerSet("LATE", "Alice", "U-LATE"),
            input("U-LATE"),
            node("LATE"),
          ]),
        ),
      expectCode("NOT_FOUND"),
    );
    assert.equal(firstStore.info().revision, 1);
    assert.deepEqual(ownerTableNames(first.project), []);

    firstStore.apply(
      batch(1, [input("U-LATE"), node("LATE"), ownerSet("LATE", "Alice", "U-LATE")]),
    );
    assert.equal(firstStore.owners().owners[0].owner, "Alice");
    const revision = firstStore.info().revision;
    const history = firstStore.history();
    assert.throws(
      () =>
        firstStore.apply(
          batch(revision, [
            ownerSet("LATE", "Bob", "U-LATE"),
            node("NEVER", { inputId: "MISSING" }),
          ]),
        ),
      expectCode("NOT_FOUND"),
    );
    assert.equal(firstStore.info().revision, revision);
    assert.deepEqual(firstStore.history(), history);
    assert.equal(firstStore.owners().owners[0].owner, "Alice");
  } finally {
    firstStore.close();
  }

  const race = temporaryProject(t, "pm-owner-stale-");
  const setup = new ProjectStore(race.project);
  applyNext(setup, [input("U-OWNER"), node("A"), node("B")]);
  const expectedRevision = setup.info().revision;
  setup.close();
  const winner = new ProjectStore(race.project);
  const stale = new ProjectStore(race.project);
  try {
    winner.apply(batch(expectedRevision, [ownerSet("A", "Winner")]));
    assert.throws(
      () => stale.apply(batch(expectedRevision, [ownerSet("B", "Loser")])),
      expectCode("STALE_REVISION"),
    );
    assert.deepEqual(stale.owners().owners.map(({ owner }) => owner), ["Winner"]);
    assert.equal(stale.info().revision, expectedRevision + 1);
  } finally {
    winner.close();
    stale.close();
  }
});

test("owners reads use one WAL snapshot when a concurrent owner replacement commits", (t) => {
  const { project } = temporaryProject(t, "pm-owner-snapshot-");
  seedOwnedProject(project);
  const mode = new DatabaseSync(projectDatabasePath(project));
  mode.exec("PRAGMA journal_mode = WAL");
  mode.close();

  const reader = new ProjectStore(project);
  const writer = new ProjectStore(project);
  const originalPrepare = DatabaseSync.prototype.prepare;
  try {
    let injected = false;
    DatabaseSync.prototype.prepare = function prepareWithWrite(sql) {
      if (
        !injected &&
        typeof sql === "string" &&
        /SELECT id, parent_id, title, state\s+FROM pm_project_nodes/u.test(sql)
      ) {
        injected = true;
        writer.apply(batch(2, [ownerSet("A", "Bob", "U-CLEAR")]));
      }
      return Reflect.apply(originalPrepare, this, [sql]);
    };
    const before = reader.owners();
    assert.equal(injected, true);
    assert.equal(before.revision, 2);
    assert.equal(before.owners[0].owner, "Alice");
    const after = reader.owners();
    assert.equal(after.revision, 3);
    assert.equal(after.owners[0].owner, "Bob");
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
    reader.close();
    writer.close();
  }
});

test("owner writes coexist with workload and dependency extensions without changing their tables", (t) => {
  const { project } = temporaryProject(t, "pm-owner-coexist-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-OWNER"),
      input("U-WORKLOAD"),
      input("O-DEPENDENCY", "observation"),
      node("A", { acceptance: "accepted A" }),
      node("B"),
      {
        op: "workload.propose",
        id: "W-A",
        nodeId: "A",
        points: 3,
        rationale: "Synthetic estimate",
      },
      { op: "workload.confirm", id: "W-A", inputId: "U-WORKLOAD" },
      {
        op: "dependency.add",
        prerequisiteId: "A",
        dependentId: "B",
        inputId: "O-DEPENDENCY",
      },
    ]);
    const workloadBefore = extensionSnapshot(project, "pm_project_workload_");
    const dependencyBefore = extensionSnapshot(project, "pm_project_dependency_");
    applyNext(store, [ownerSet("A", "Alice")]);
    assert.deepEqual(
      extensionSnapshot(project, "pm_project_workload_"),
      workloadBefore,
    );
    assert.deepEqual(
      extensionSnapshot(project, "pm_project_dependency_"),
      dependencyBefore,
    );
    assert.equal(store.workload("A").effectivePoints, 3);
    assert.deepEqual(store.dependencies().edges, [
      { prerequisiteId: "A", dependentId: "B", inputId: "O-DEPENDENCY" },
    ]);
  } finally {
    store.close();
  }
});

test("future, partial, extra, malformed, dangling, non-user, and illegal owner extensions are rejected", async (t) => {
  async function damaged(label, mutate, code = "INVALID_STATE") {
    await t.test(label, () => {
      const { project } = temporaryProject(t, `pm-owner-damaged-${label}-`);
      seedOwnedProject(project);
      const open = new ProjectStore(project);
      const db = new DatabaseSync(projectDatabasePath(project));
      try {
        db.exec("PRAGMA foreign_keys = OFF");
        mutate(db);
      } finally {
        db.close();
      }
      assert.throws(() => open.owners(), expectCode(code));
      assert.throws(
        () => open.apply(batch(2, [{ op: "project.update", patch: { name: "x" } }])),
        expectCode(code),
      );
      open.close();
      assert.throws(() => new ProjectStore(project), expectCode(code));
    });
  }

  await damaged(
    "future-version",
    (db) => db.exec("UPDATE pm_project_owner_schema SET version = 99 WHERE id = 1"),
    "UNSUPPORTED_SCHEMA_VERSION",
  );
  await damaged("missing-table", (db) => db.exec("DROP TABLE pm_project_owners"));
  await damaged("extra-table", (db) =>
    db.exec("CREATE TABLE pm_project_owner_extra (value TEXT)"),
  );
  await damaged("generated-column", (db) =>
    db.exec(`
      ALTER TABLE pm_project_owners
      ADD COLUMN extra TEXT GENERATED ALWAYS AS (owner) VIRTUAL
    `),
  );
  await damaged("generated-owner-replacement", (db) => {
    const row = db.prepare("SELECT * FROM pm_project_owners").get();
    db.exec(`
      DROP TABLE pm_project_owners;
      CREATE TABLE pm_project_owners (
        node_id TEXT NOT NULL PRIMARY KEY REFERENCES pm_project_nodes(id),
        owner TEXT NOT NULL GENERATED ALWAYS AS ('Alice') VIRTUAL,
        input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
        set_revision INTEGER NOT NULL
      );
    `);
    db.prepare(`
      INSERT INTO pm_project_owners (node_id, input_id, set_revision)
      VALUES (?, ?, ?)
    `).run(row.node_id, row.input_id, row.set_revision);
  });
  await damaged("oversized-set-revision", (db) =>
    db.exec(`
      UPDATE pm_project_owners
      SET set_revision = 9223372036854775807
    `),
  );
  await damaged(
    "large-future-version",
    (db) => db.exec(`
      UPDATE pm_project_owner_schema
      SET version = 9223372036854775807
      WHERE id = 1
    `),
    "UNSUPPORTED_SCHEMA_VERSION",
  );
  await damaged("wrong-columns", (db) => {
    const row = db.prepare("SELECT * FROM pm_project_owners").get();
    db.exec(`
      DROP TABLE pm_project_owners;
      CREATE TABLE pm_project_owners (
        node_id TEXT,
        owner TEXT,
        input_id TEXT,
        wrong_revision INTEGER
      );
    `);
    db.prepare("INSERT INTO pm_project_owners VALUES (?, ?, ?, ?)").run(
      row.node_id,
      row.owner,
      row.input_id,
      row.set_revision,
    );
  });
  await damaged("dangling-node", (db) =>
    db.exec("UPDATE pm_project_owners SET node_id = 'MISSING'"),
  );
  await damaged("non-user-source", (db) =>
    db.exec("UPDATE pm_project_owners SET input_id = 'O-OWNER'"),
  );
  await damaged("non-canonical-owner", (db) =>
    db.exec("UPDATE pm_project_owners SET owner = ' Alice '"),
  );
  await damaged("control-owner", (db) =>
    db.prepare("UPDATE pm_project_owners SET owner = ?").run("Alice\u202eBob"),
  );
  await damaged("future-revision", (db) =>
    db.exec("UPDATE pm_project_owners SET set_revision = 999"),
  );
});

test("backup, check, and restore preserve owners and classify damaged owner extensions", (t) => {
  const source = temporaryProject(t, "pm-owner-backup-source-");
  seedOwnedProject(source.project);
  const backupPath = join(source.root, "owners.sqlite");
  const backup = backupProject(source.project, { out: backupPath });
  assert.equal(checkBackup(backup.out).revision, 2);

  const restoredProject = join(source.root, "restored");
  mkdirSync(restoredProject);
  restoreProject(restoredProject, backup.out);
  const restored = new ProjectStore(restoredProject);
  try {
    assert.deepEqual(restored.owners().owners, [
      {
        owner: "Alice",
        nodes: [
          {
            id: "A",
            title: "Synthetic task A",
            parentId: null,
            state: "planned",
            inputId: "U-OWNER",
          },
        ],
        counts: {
          planned: 1,
          in_progress: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
        },
        points: { total: 0, completed: 0, missing: ["A"] },
      },
    ]);
  } finally {
    restored.close();
  }

  const future = join(source.root, "future.sqlite");
  copyFileSync(backup.out, future);
  let db = new DatabaseSync(future);
  db.exec("UPDATE pm_project_owner_schema SET version = 2 WHERE id = 1");
  db.close();
  assert.throws(() => checkBackup(future), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
  const futureTarget = freshProject(t, "pm-owner-future-restore-");
  assert.throws(
    () => restoreProject(futureTarget.project, future),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );

  const largeFuture = join(source.root, "large-future.sqlite");
  copyFileSync(backup.out, largeFuture);
  db = new DatabaseSync(largeFuture);
  db.exec(`
    UPDATE pm_project_owner_schema
    SET version = 9223372036854775807
    WHERE id = 1
  `);
  db.close();
  assert.throws(
    () => checkBackup(largeFuture),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );

  const generated = join(source.root, "generated.sqlite");
  copyFileSync(backup.out, generated);
  db = new DatabaseSync(generated);
  db.exec(`
    ALTER TABLE pm_project_owners
    ADD COLUMN extra TEXT GENERATED ALWAYS AS (owner) VIRTUAL
  `);
  db.close();
  assert.throws(() => checkBackup(generated), expectCode("INVALID_BACKUP"));

  const generatedOwner = join(source.root, "generated-owner.sqlite");
  copyFileSync(backup.out, generatedOwner);
  db = new DatabaseSync(generatedOwner);
  const generatedOwnerRow = db.prepare("SELECT * FROM pm_project_owners").get();
  db.exec(`
    DROP TABLE pm_project_owners;
    CREATE TABLE pm_project_owners (
      node_id TEXT NOT NULL PRIMARY KEY REFERENCES pm_project_nodes(id),
      owner TEXT NOT NULL GENERATED ALWAYS AS ('Alice') VIRTUAL,
      input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
      set_revision INTEGER NOT NULL
    );
  `);
  db.prepare(`
    INSERT INTO pm_project_owners (node_id, input_id, set_revision)
    VALUES (?, ?, ?)
  `).run(
    generatedOwnerRow.node_id,
    generatedOwnerRow.input_id,
    generatedOwnerRow.set_revision,
  );
  db.close();
  assert.throws(() => checkBackup(generatedOwner), expectCode("INVALID_BACKUP"));

  const invalid = join(source.root, "invalid.sqlite");
  copyFileSync(backup.out, invalid);
  db = new DatabaseSync(invalid);
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec("UPDATE pm_project_owners SET input_id = 'O-OWNER'");
  db.close();
  assert.throws(() => checkBackup(invalid), expectCode("INVALID_BACKUP"));
  const invalidTarget = freshProject(t, "pm-owner-invalid-restore-");
  assert.throws(
    () => restoreProject(invalidTarget.project, invalid),
    expectCode("INVALID_BACKUP"),
  );

  const liveDb = new DatabaseSync(projectDatabasePath(source.project));
  liveDb.exec("PRAGMA foreign_keys = OFF");
  liveDb.exec("UPDATE pm_project_owners SET input_id = 'O-OWNER'");
  liveDb.close();
  assert.throws(
    () => backupProject(source.project, { out: join(source.root, "must-not-exist.sqlite") }),
    expectCode("INVALID_BACKUP"),
  );
  assert.equal(existsSync(join(source.root, "must-not-exist.sqlite")), false);
});

test("CLI owners command and help use exact fields, filters, and strict options", (t) => {
  const { root, project } = temporaryProject(t, "pm-owner-cli-");
  seedOwnedProject(project);
  const help = parseSuccess(runCli(["--help"]));
  assert.equal(help.commands.owners, "--project ROOT [--root ID] [--owner NAME]");
  assert.equal(Object.hasOwn(help.examples, "owners"), false);

  assert.deepEqual(parseSuccess(runCli(["owners", "--project", project])), {
    revision: 2,
    rootId: null,
    owners: [
      {
        owner: "Alice",
        nodes: [
          {
            id: "A",
            title: "Synthetic task A",
            parentId: null,
            state: "planned",
            inputId: "U-OWNER",
          },
        ],
        counts: {
          planned: 1,
          in_progress: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
        },
        points: { total: 0, completed: 0, missing: ["A"] },
      },
    ],
    unassigned: [
      {
        id: "B",
        title: "Synthetic task B",
        parentId: null,
        state: "planned",
      },
    ],
  });
  assert.deepEqual(
    parseSuccess(
      runCli(["owners", "--project", project, "--owner", "  Alice  "]),
    ).unassigned,
    [],
  );
  assert.deepEqual(
    parseSuccess(
      runCli(["owners", "--project", project, "--owner", "alice"]),
    ).owners,
    [],
  );

  for (const args of [
    ["owners"],
    ["owners", "--project", project, "--unknown", "x"],
    ["owners", "--project", project, "--root", "1BAD"],
    ["owners", "--project", project, "--owner"],
    ["owners", "--project", project, "--owner", "Alice", "--owner", "Bob"],
    ["owners", "--project", project, "--owner", "Alice\nBob"],
  ]) {
    parseFailure(runCli(args), "INVALID_ARGUMENT");
  }
  parseFailure(
    runCli(["owners", "--project", project, "--root", "MISSING"]),
    "NOT_FOUND",
  );

  const batchPath = join(root, "clear.json");
  writeFileSync(
    batchPath,
    `${JSON.stringify(batch(2, [ownerClear("A")]))}\n`,
  );
  assert.deepEqual(
    parseSuccess(runCli(["apply", "--project", project, "--file", batchPath])),
    { revision: 3, applied: 1 },
  );
});

test("future owner schemas block initialize and closed stores reject owners", (t) => {
  const fixture = freshProject(t, "pm-owner-initialize-guard-");
  mkdirSync(join(fixture.project, ".pm"));
  const db = new DatabaseSync(projectDatabasePath(fixture.project));
  createExactOwnerTables(db, 99);
  db.close();
  assert.throws(
    () =>
      ProjectStore.initialize(fixture.project, {
        name: "Must not initialize",
        objective: "Future owner schema remains untouched",
      }),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  const verify = new DatabaseSync(projectDatabasePath(fixture.project));
  assert.equal(
    verify.prepare("SELECT version FROM pm_project_owner_schema WHERE id = 1").get()
      .version,
    99,
  );
  verify.close();

  const closedFixture = temporaryProject(t, "pm-owner-closed-");
  const store = new ProjectStore(closedFixture.project);
  store.close();
  assert.throws(() => store.owners(), expectCode("CLOSED"));
});
