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
import { validateBatch } from "../src/project-validation.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));

function temporaryProject(t, prefix = "pm-dependency-store-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, {
    name: "Dependency store",
    objective: "Exercise stored dependency behavior",
  });
  return { root, project };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "dependency-test",
    reason: "exercise dependency storage",
    changes,
    ...overrides,
  };
}

function tableNames(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name);
  } finally {
    db.close();
  }
}

function dependencyTables(project) {
  return tableNames(project).filter((name) =>
    name.toLowerCase().startsWith("pm_project_dependency_"),
  );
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
  return JSON.parse(result.stdout);
}

function parseFailure(result, code) {
  assert.notEqual(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, code);
  return payload;
}

function metadata(id, title, state) {
  return { id, title, state };
}

function seedSimpleDependencyProject(project) {
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-DEP",
          kind: "user",
          text: "A must finish before B",
          source: "synthetic user input",
        },
        { op: "node.add", id: "A", title: "Task A", acceptance: "A accepted" },
        { op: "node.add", id: "B", title: "Task B", acceptance: "B accepted" },
        {
          op: "dependency.add",
          prerequisiteId: "A",
          dependentId: "B",
          inputId: "U-DEP",
        },
      ]),
    );
  } finally {
    store.close();
  }
}

function applyChunks(store, revision, changes, size = 200) {
  let current = revision;
  for (let offset = 0; offset < changes.length; offset += size) {
    const chunk = changes.slice(offset, offset + size);
    const result = store.apply(batch(current, chunk));
    current = result.revision;
  }
  return current;
}

test("dependency changes are closed, normalized, detached, and strict", () => {
  const supplied = batch(1, [
    {
      op: "dependency.add",
      prerequisiteId: "A",
      dependentId: "B",
      inputId: "U-1",
    },
    {
      op: "dependency.remove",
      prerequisiteId: "A",
      dependentId: "B",
      inputId: "O-1",
      reason: "  superseded by a confirmed source  ",
    },
  ]);
  const checked = validateBatch(supplied);
  assert.notEqual(checked, supplied);
  assert.notEqual(checked.changes, supplied.changes);
  assert.equal(checked.changes[1].reason, "superseded by a confirmed source");
  supplied.changes[0].prerequisiteId = "CHANGED";
  assert.equal(checked.changes[0].prerequisiteId, "A");

  for (const change of [
    {
      op: "dependency.add",
      prerequisiteId: "A",
      dependentId: "B",
      inputId: "U-1",
      extra: true,
    },
    {
      op: "dependency.remove",
      prerequisiteId: "A",
      dependentId: "B",
      inputId: "U-1",
      reason: " ",
    },
    {
      op: "dependency.remove",
      prerequisiteId: "A",
      dependentId: "B",
      inputId: "U-1",
      reason: "x".repeat(4001),
    },
    {
      op: "dependency.add",
      prerequisiteId: "1BAD",
      dependentId: "B",
      inputId: "U-1",
    },
  ]) {
    assert.throws(() => validateBatch(batch(1, [change])), expectCode("INVALID_ARGUMENT"));
  }
});

test("queries, unrelated writes, workload use, and failed first adds keep the extension absent", (t) => {
  const { project } = temporaryProject(t, "pm-dependency-optional-");
  const store = new ProjectStore(project);
  try {
    assert.deepEqual(store.dependencies(), {
      revision: 1,
      edges: [],
      topologicalOrder: [],
      ready: [],
      waiting: [],
    });
    assert.equal(dependencyTables(project).length, 0);

    store.apply(
      batch(1, [
        { op: "input.add", id: "U-1", kind: "user", text: "confirm", source: "test" },
        { op: "node.add", id: "N-1", title: "Leaf", acceptance: "accepted" },
        {
          op: "workload.propose",
          id: "W-1",
          nodeId: "N-1",
          points: 2,
          rationale: "small",
        },
        { op: "workload.confirm", id: "W-1", inputId: "U-1" },
      ]),
    );
    assert.equal(store.workload("N-1").effectivePoints, 2);
    assert.equal(dependencyTables(project).length, 0);

    store.apply(batch(2, [{ op: "project.update", patch: { name: "Still no dependency" } }]));
    assert.equal(dependencyTables(project).length, 0);

    assert.throws(
      () =>
        store.apply(
          batch(3, [
            {
              op: "dependency.add",
              prerequisiteId: "N-1",
              dependentId: "N-MISSING",
              inputId: "U-1",
            },
          ]),
        ),
      expectCode("NOT_FOUND"),
    );
    assert.equal(store.info().revision, 3);
    assert.equal(dependencyTables(project).length, 0);
    assert.deepEqual(store.dependencyImpact(["N-1"]), {
      revision: 3,
      changedNodes: [metadata("N-1", "Leaf", "planned")],
      impactedNodes: [],
    });
    assert.equal(dependencyTables(project).length, 0);
  } finally {
    store.close();
  }
});

test("stored queries expose sorted edges, topology, ready, waiting, and downstream impact", (t) => {
  const { project } = temporaryProject(t, "pm-dependency-query-");
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        { op: "input.add", id: "U-1", kind: "user", text: "dependency", source: "chat" },
        { op: "input.add", id: "O-1", kind: "observation", text: "observed", source: "test" },
        {
          op: "node.add",
          id: "A",
          title: "Done prerequisite",
          state: "done",
          acceptance: "accepted",
          evidence: "verified",
        },
        {
          op: "node.add",
          id: "B",
          title: "Waiting task",
          acceptance: "accepted",
        },
        {
          op: "node.add",
          id: "C",
          title: "Cancelled prerequisite",
          state: "cancelled",
          acceptance: "accepted",
        },
        { op: "node.add", id: "D", title: "Ready prerequisite" },
        {
          op: "node.add",
          id: "E",
          title: "Blocked dependent",
          state: "blocked",
        },
        {
          op: "dependency.add",
          prerequisiteId: "D",
          dependentId: "E",
          inputId: "O-1",
        },
        {
          op: "dependency.add",
          prerequisiteId: "C",
          dependentId: "B",
          inputId: "U-1",
        },
        {
          op: "dependency.add",
          prerequisiteId: "A",
          dependentId: "B",
          inputId: "U-1",
        },
      ]),
    );

    assert.deepEqual(store.dependencies(), {
      revision: 2,
      edges: [
        { prerequisiteId: "A", dependentId: "B", inputId: "U-1" },
        { prerequisiteId: "C", dependentId: "B", inputId: "U-1" },
        { prerequisiteId: "D", dependentId: "E", inputId: "O-1" },
      ],
      topologicalOrder: [
        metadata("A", "Done prerequisite", "done"),
        metadata("C", "Cancelled prerequisite", "cancelled"),
        metadata("B", "Waiting task", "planned"),
        metadata("D", "Ready prerequisite", "planned"),
        metadata("E", "Blocked dependent", "blocked"),
      ],
      ready: [metadata("D", "Ready prerequisite", "planned")],
      waiting: [
        {
          node: metadata("B", "Waiting task", "planned"),
          waitingFor: [
            metadata("C", "Cancelled prerequisite", "cancelled"),
          ],
        },
      ],
    });
    assert.deepEqual(store.dependencyImpact(["D", "A"]), {
      revision: 2,
      changedNodes: [
        metadata("A", "Done prerequisite", "done"),
        metadata("D", "Ready prerequisite", "planned"),
      ],
      impactedNodes: [
        metadata("B", "Waiting task", "planned"),
        metadata("E", "Blocked dependent", "blocked"),
      ],
    });

    store.apply(
      batch(2, [
        {
          op: "node.update",
          id: "C",
          patch: { state: "done", evidence: "cancelled work was accepted" },
        },
      ]),
    );
    const after = store.dependencies();
    assert.deepEqual(after.ready, [
      metadata("B", "Waiting task", "planned"),
      metadata("D", "Ready prerequisite", "planned"),
    ]);
    assert.deepEqual(after.waiting, []);

    const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
    try {
      assert.deepEqual(
        db
          .prepare("PRAGMA table_info(pm_project_dependency_edges)")
          .all()
          .map(({ name }) => name),
        ["prerequisite_id", "dependent_id", "input_id", "added_revision"],
      );
      assert.deepEqual(
        db
          .prepare("SELECT id, version FROM pm_project_dependency_schema")
          .all()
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

test("edge conflicts, removals, source references, history, and first-use rollback are atomic", (t) => {
  const { project } = temporaryProject(t, "pm-dependency-atomic-");
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        { op: "input.add", id: "U-1", kind: "user", text: "dependency", source: "chat" },
        { op: "input.add", id: "O-1", kind: "observation", text: "remove", source: "test" },
        { op: "node.add", id: "A", title: "A" },
        { op: "node.add", id: "B", title: "B" },
        { op: "node.add", id: "C", title: "C" },
      ]),
    );

    assert.throws(
      () =>
        store.apply(
          batch(2, [
            {
              op: "dependency.add",
              prerequisiteId: "A",
              dependentId: "MISSING",
              inputId: "U-1",
            },
          ]),
        ),
      expectCode("NOT_FOUND"),
    );
    assert.equal(dependencyTables(project).length, 0);

    store.apply(
      batch(2, [
        {
          op: "dependency.add",
          prerequisiteId: "A",
          dependentId: "B",
          inputId: "U-1",
        },
      ]),
    );
    assert.throws(
      () =>
        store.apply(
          batch(3, [
            {
              op: "dependency.add",
              prerequisiteId: "A",
              dependentId: "B",
              inputId: "U-1",
            },
          ]),
        ),
      expectCode("CONFLICT"),
    );
    assert.throws(
      () =>
        store.apply(
          batch(3, [
            {
              op: "dependency.remove",
              prerequisiteId: "B",
              dependentId: "A",
              inputId: "O-1",
              reason: "not present",
            },
          ]),
        ),
      expectCode("NOT_FOUND"),
    );
    assert.throws(
      () =>
        store.apply(
          batch(3, [
            {
              op: "dependency.remove",
              prerequisiteId: "A",
              dependentId: "B",
              inputId: "O-MISSING",
              reason: "missing source",
            },
          ]),
        ),
      expectCode("NOT_FOUND"),
    );
    assert.equal(store.info().revision, 3);
    assert.equal(store.dependencies().edges.length, 1);

    store.apply(
      batch(3, [
        {
          op: "dependency.remove",
          prerequisiteId: "A",
          dependentId: "B",
          inputId: "O-1",
          reason: "  observation superseded the edge  ",
        },
      ]),
    );
    assert.deepEqual(store.dependencies().edges, []);
    assert.equal(
      store.history({ after: 3 }).at(-1).changes[0].reason,
      "observation superseded the edge",
    );

    store.apply(
      batch(4, [
        {
          op: "dependency.add",
          prerequisiteId: "A",
          dependentId: "B",
          inputId: "U-1",
        },
        {
          op: "dependency.remove",
          prerequisiteId: "A",
          dependentId: "B",
          inputId: "O-1",
          reason: "same batch final state",
        },
      ]),
    );
    assert.deepEqual(store.dependencies().edges, []);

    assert.throws(
      () =>
        store.apply(
          batch(5, [
            {
              op: "dependency.add",
              prerequisiteId: "B",
              dependentId: "C",
              inputId: "U-LATE",
            },
            {
              op: "input.add",
              id: "U-LATE",
              kind: "user",
              text: "too late",
              source: "test",
            },
          ]),
        ),
      expectCode("NOT_FOUND"),
    );
    assert.equal(store.info().revision, 5);
    assert.throws(() => store.input("U-LATE"), expectCode("NOT_FOUND"));
    assert.deepEqual(store.dependencies().edges, []);
  } finally {
    store.close();
  }
});

test("cycles and ancestor edges use only the batch final state", (t) => {
  const { project } = temporaryProject(t, "pm-dependency-final-state-");
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        { op: "input.add", id: "U-1", kind: "user", text: "dependency", source: "chat" },
        { op: "node.add", id: "A", title: "A" },
        { op: "node.add", id: "B", title: "B" },
        { op: "node.add", id: "C", title: "C" },
        { op: "node.add", id: "P", title: "Parent" },
        { op: "node.add", id: "PC", parentId: "P", title: "Child" },
        { op: "node.add", id: "P2", title: "Parent two" },
        { op: "node.add", id: "PC2", parentId: "P2", title: "Child two" },
      ]),
    );
    store.apply(
      batch(2, [
        { op: "dependency.add", prerequisiteId: "A", dependentId: "B", inputId: "U-1" },
        { op: "dependency.add", prerequisiteId: "B", dependentId: "C", inputId: "U-1" },
      ]),
    );
    store.apply(
      batch(3, [
        { op: "dependency.add", prerequisiteId: "C", dependentId: "A", inputId: "U-1" },
        {
          op: "dependency.remove",
          prerequisiteId: "C",
          dependentId: "A",
          inputId: "U-1",
          reason: "temporary cycle removed",
        },
      ]),
    );
    assert.throws(
      () =>
        store.apply(
          batch(4, [
            { op: "dependency.add", prerequisiteId: "C", dependentId: "A", inputId: "U-1" },
          ]),
        ),
      expectCode("DEPENDENCY_CYCLE"),
    );
    assert.throws(
      () =>
        store.apply(
          batch(4, [
            { op: "dependency.add", prerequisiteId: "A", dependentId: "A", inputId: "U-1" },
          ]),
        ),
      expectCode("DEPENDENCY_CYCLE"),
    );
    assert.throws(
      () =>
        store.apply(
          batch(4, [
            { op: "dependency.add", prerequisiteId: "P", dependentId: "PC", inputId: "U-1" },
          ]),
        ),
      expectCode("INVALID_STATE"),
    );
    assert.throws(
      () =>
        store.apply(
          batch(4, [
            { op: "dependency.add", prerequisiteId: "PC2", dependentId: "P2", inputId: "U-1" },
          ]),
        ),
      expectCode("INVALID_STATE"),
    );

    store.apply(
      batch(4, [
        { op: "dependency.add", prerequisiteId: "P", dependentId: "PC", inputId: "U-1" },
        { op: "node.update", id: "PC", patch: { parentId: null } },
      ]),
    );
    assert.throws(
      () =>
        store.apply(
          batch(5, [{ op: "node.update", id: "PC", patch: { parentId: "P" } }]),
        ),
      expectCode("INVALID_STATE"),
    );
    assert.equal(store.tree({ rootId: "PC" })[0].parentId, null);

    store.apply(
      batch(5, [
        { op: "node.update", id: "B", patch: { parentId: "A" } },
        { op: "node.update", id: "B", patch: { parentId: null } },
      ]),
    );
    assert.equal(store.info().revision, 6);
  } finally {
    store.close();
  }
});

test("stored reads use one WAL snapshot and concurrent writes still enforce STALE_REVISION", (t) => {
  const { project } = temporaryProject(t, "pm-dependency-snapshot-");
  seedSimpleDependencyProject(project);
  const modeDb = new DatabaseSync(projectDatabasePath(project));
  modeDb.exec("PRAGMA journal_mode = WAL");
  modeDb.close();

  const reader = new ProjectStore(project);
  const writer = new ProjectStore(project);
  const originalPrepare = DatabaseSync.prototype.prepare;
  try {
    let injected = false;
    DatabaseSync.prototype.prepare = function prepareWithWrite(sql) {
      if (
        !injected &&
        typeof sql === "string" &&
        /SELECT id, parent_id, title, state\s+FROM pm_project_nodes/.test(sql)
      ) {
        injected = true;
        writer.apply(
          batch(2, [
            {
              op: "node.update",
              id: "A",
              patch: { state: "done", evidence: "accepted in concurrent write" },
            },
          ]),
        );
      }
      return Reflect.apply(originalPrepare, this, [sql]);
    };
    const before = reader.dependencies();
    assert.equal(injected, true);
    assert.equal(before.revision, 2);
    assert.deepEqual(before.waiting[0].waitingFor, [metadata("A", "Task A", "planned")]);
    const after = reader.dependencies();
    assert.equal(after.revision, 3);
    assert.deepEqual(after.ready, [metadata("B", "Task B", "planned")]);
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
  }

  try {
    assert.throws(
      () =>
        reader.apply(
          batch(2, [
            { op: "node.add", id: "STALE", title: "Must not be written" },
          ]),
        ),
      expectCode("STALE_REVISION"),
    );
    assert.equal(reader.info().revision, 3);
    assert.throws(() => reader.input("STALE"), expectCode("NOT_FOUND"));
  } finally {
    reader.close();
    writer.close();
  }
});

test("CLI stored mode is a valueless exclusive source and preserves project errors", (t) => {
  const { project } = temporaryProject(t, "pm-dependency-cli-stored-");
  seedSimpleDependencyProject(project);

  const help = parseSuccess(runCli(["--help"]));
  assert.equal(help.commands["dependencies --stored"], "--project ROOT --stored");
  assert.equal(
    help.commands["impact --stored"],
    "--project ROOT --stored --changed ID[,ID...]",
  );

  assert.deepEqual(
    parseSuccess(runCli(["dependencies", "--project", project, "--stored"])),
    {
      revision: 2,
      edges: [{ prerequisiteId: "A", dependentId: "B", inputId: "U-DEP" }],
      topologicalOrder: [
        metadata("A", "Task A", "planned"),
        metadata("B", "Task B", "planned"),
      ],
      ready: [metadata("A", "Task A", "planned")],
      waiting: [
        {
          node: metadata("B", "Task B", "planned"),
          waitingFor: [metadata("A", "Task A", "planned")],
        },
      ],
    },
  );
  assert.deepEqual(
    parseSuccess(
      runCli([
        "impact",
        "--project",
        project,
        "--stored",
        "--changed",
        "A",
      ]),
    ),
    {
      revision: 2,
      changedNodes: [metadata("A", "Task A", "planned")],
      impactedNodes: [metadata("B", "Task B", "planned")],
    },
  );

  const graphPath = join(project, "graph.json");
  writeFileSync(
    graphPath,
    JSON.stringify({
      contract: "pm.dependency-graph",
      version: 1,
      nodeIds: [],
      edges: [],
    }),
  );
  for (const args of [
    ["dependencies", "--project", project],
    ["dependencies", "--project", project, "--stored", "--file", graphPath],
    ["dependencies", "--project", project, "--stored", "true"],
    ["impact", "--project", project, "--changed", "A"],
    ["impact", "--project", project, "--stored", "--changed", "A,A"],
  ]) {
    parseFailure(runCli(args), "INVALID_ARGUMENT");
  }
  parseFailure(
    runCli([
      "impact",
      "--project",
      project,
      "--stored",
      "--changed",
      "MISSING",
    ]),
    "NOT_FOUND",
  );
});

test("edge and involved-node limits are checked only on the final batch state", { timeout: 60_000 }, (t) => {
  const edgeFixture = temporaryProject(t, "pm-dependency-edge-limit-");
  const edgeStore = new ProjectStore(edgeFixture.project);
  try {
    const nodeIds = Array.from({ length: 101 }, (_, index) =>
      `N${String(index).padStart(3, "0")}`,
    );
    let revision = edgeStore.apply(
      batch(1, [
        { op: "input.add", id: "U-LIMIT", kind: "user", text: "all edges", source: "test" },
        ...nodeIds.map((id) => ({ op: "node.add", id, title: id })),
      ]),
    ).revision;
    const edges = [];
    for (let left = 0; left < nodeIds.length; left += 1) {
      for (let right = left + 1; right < nodeIds.length; right += 1) {
        edges.push({
          op: "dependency.add",
          prerequisiteId: nodeIds[left],
          dependentId: nodeIds[right],
          inputId: "U-LIMIT",
        });
      }
    }
    revision = applyChunks(edgeStore, revision, edges.slice(0, 5000));
    assert.equal(edgeStore.dependencies().edges.length, 5000);
    edgeStore.apply(
      batch(revision, [
        edges[5000],
        {
          op: "dependency.remove",
          prerequisiteId: edges[5000].prerequisiteId,
          dependentId: edges[5000].dependentId,
          inputId: "U-LIMIT",
          reason: "temporary 5001st edge",
        },
      ]),
    );
    revision += 1;
    assert.equal(edgeStore.dependencies().edges.length, 5000);
    assert.throws(
      () => edgeStore.apply(batch(revision, [edges[5000]])),
      expectCode("INVALID_STATE"),
    );
    assert.equal(edgeStore.info().revision, revision);
  } finally {
    edgeStore.close();
  }

  const nodeFixture = temporaryProject(t, "pm-dependency-node-limit-");
  const nodeStore = new ProjectStore(nodeFixture.project);
  try {
    const nodeIds = Array.from({ length: 1001 }, (_, index) =>
      `M${String(index).padStart(4, "0")}`,
    );
    let revision = applyChunks(
      nodeStore,
      1,
      [
        { op: "input.add", id: "U-NODES", kind: "user", text: "node limit", source: "test" },
        ...nodeIds.map((id) => ({ op: "node.add", id, title: id })),
      ],
    );
    const firstThousandNodes = nodeIds.slice(1, 1000).map((dependentId) => ({
      op: "dependency.add",
      prerequisiteId: nodeIds[0],
      dependentId,
      inputId: "U-NODES",
    }));
    revision = applyChunks(nodeStore, revision, firstThousandNodes);
    assert.equal(nodeStore.dependencies().topologicalOrder.length, 1000);
    const extra = {
      op: "dependency.add",
      prerequisiteId: nodeIds[0],
      dependentId: nodeIds[1000],
      inputId: "U-NODES",
    };
    nodeStore.apply(
      batch(revision, [
        extra,
        {
          op: "dependency.remove",
          prerequisiteId: extra.prerequisiteId,
          dependentId: extra.dependentId,
          inputId: "U-NODES",
          reason: "temporary 1001st node",
        },
      ]),
    );
    revision += 1;
    assert.throws(
      () => nodeStore.apply(batch(revision, [extra])),
      expectCode("INVALID_STATE"),
    );
    assert.equal(nodeStore.info().revision, revision);
  } finally {
    nodeStore.close();
  }
});

test("future, partial, malformed, dangling, cyclic, ancestor, and illegal rows are rejected", async (t) => {
  async function damaged(label, mutate, code = "INVALID_STATE") {
    await t.test(label, () => {
      const { project } = temporaryProject(t, `pm-dependency-damaged-${label}-`);
      seedSimpleDependencyProject(project);
      const open = new ProjectStore(project);
      const db = new DatabaseSync(projectDatabasePath(project));
      try {
        db.exec("PRAGMA foreign_keys = OFF");
        mutate(db);
      } finally {
        db.close();
      }
      assert.throws(() => open.dependencies(), expectCode(code));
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
    (db) => db.exec("UPDATE pm_project_dependency_schema SET version = 99 WHERE id = 1"),
    "UNSUPPORTED_SCHEMA_VERSION",
  );
  await damaged("missing-table", (db) => db.exec("DROP TABLE pm_project_dependency_edges"));
  await damaged("extra-table", (db) => db.exec("CREATE TABLE pm_project_dependency_extra (value TEXT)"));
  await damaged("missing-constraints", (db) => {
    const row = db.prepare("SELECT * FROM pm_project_dependency_edges").get();
    db.exec(`
      DROP TABLE pm_project_dependency_edges;
      CREATE TABLE pm_project_dependency_edges (
        prerequisite_id TEXT,
        dependent_id TEXT,
        input_id TEXT,
        added_revision INTEGER
      );
    `);
    db.prepare("INSERT INTO pm_project_dependency_edges VALUES (?, ?, ?, ?)").run(
      row.prerequisite_id,
      row.dependent_id,
      row.input_id,
      row.added_revision,
    );
  });
  await damaged("dangling-input", (db) =>
    db.exec("UPDATE pm_project_dependency_edges SET input_id = 'MISSING'"),
  );
  await damaged("cycle", (db) =>
    db.exec(`
      INSERT INTO pm_project_dependency_edges
        (prerequisite_id, dependent_id, input_id, added_revision)
      VALUES ('B', 'A', 'U-DEP', 2)
    `),
  );
  await damaged("ancestor", (db) =>
    db.exec("UPDATE pm_project_nodes SET parent_id = 'A' WHERE id = 'B'"),
  );
  await damaged("future-added-revision", (db) =>
    db.exec("UPDATE pm_project_dependency_edges SET added_revision = 999"),
  );
});

test("backup, check, and restore preserve dependencies and classify damaged extensions", (t) => {
  const source = temporaryProject(t, "pm-dependency-backup-source-");
  seedSimpleDependencyProject(source.project);
  const backupPath = join(source.root, "dependency-backup.sqlite");
  const backup = backupProject(source.project, { out: backupPath });
  assert.equal(checkBackup(backup.out).revision, 2);

  const backupDb = new DatabaseSync(backup.out, { readOnly: true });
  try {
    assert.deepEqual(
      backupDb
        .prepare(`
          SELECT prerequisite_id, dependent_id, input_id, added_revision
          FROM pm_project_dependency_edges
        `)
        .all()
        .map((row) => ({ ...row })),
      [
        {
          prerequisite_id: "A",
          dependent_id: "B",
          input_id: "U-DEP",
          added_revision: 2,
        },
      ],
    );
  } finally {
    backupDb.close();
  }

  const restoredProject = join(source.root, "restored");
  mkdirSync(restoredProject);
  restoreProject(restoredProject, backup.out);
  const restored = new ProjectStore(restoredProject);
  try {
    assert.deepEqual(restored.dependencies().edges, [
      { prerequisiteId: "A", dependentId: "B", inputId: "U-DEP" },
    ]);
  } finally {
    restored.close();
  }

  const future = join(source.root, "future.sqlite");
  copyFileSync(backup.out, future);
  const futureDb = new DatabaseSync(future);
  futureDb.exec("UPDATE pm_project_dependency_schema SET version = 2 WHERE id = 1");
  futureDb.close();
  assert.throws(() => checkBackup(future), expectCode("UNSUPPORTED_SCHEMA_VERSION"));

  const cyclic = join(source.root, "cyclic.sqlite");
  copyFileSync(backup.out, cyclic);
  const cyclicDb = new DatabaseSync(cyclic);
  cyclicDb.exec("PRAGMA foreign_keys = OFF");
  cyclicDb.exec(`
    INSERT INTO pm_project_dependency_edges
      (prerequisite_id, dependent_id, input_id, added_revision)
    VALUES ('B', 'A', 'U-DEP', 2)
  `);
  cyclicDb.close();
  assert.throws(() => checkBackup(cyclic), expectCode("INVALID_BACKUP"));

  const liveDb = new DatabaseSync(projectDatabasePath(source.project));
  liveDb.exec("PRAGMA foreign_keys = OFF");
  liveDb.exec(`
    INSERT INTO pm_project_dependency_edges
      (prerequisite_id, dependent_id, input_id, added_revision)
    VALUES ('B', 'A', 'U-DEP', 2)
  `);
  liveDb.close();
  assert.throws(
    () => backupProject(source.project, { out: join(source.root, "second.sqlite") }),
    expectCode("INVALID_BACKUP"),
  );
});

test("closed stores reject dependency APIs", (t) => {
  const { project } = temporaryProject(t, "pm-dependency-closed-");
  const store = new ProjectStore(project);
  store.close();
  assert.throws(() => store.dependencies(), expectCode("CLOSED"));
  assert.throws(() => store.dependencyImpact([]), expectCode("CLOSED"));
  assert.equal(existsSync(projectDatabasePath(project)), true);
});
