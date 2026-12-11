import assert from "node:assert/strict";
import { onCleanup } from "./cleanup.js";
import { spawn, spawnSync } from "node:child_process";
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
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";
import { validateBatch } from "../src/project-validation.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCliPath = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const projectStoreUrl = new URL("../src/project-store.js", import.meta.url).href;

function temporaryRoot(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function freshProject(t, prefix = "pm-dependency-store-acceptance-") {
  const root = temporaryRoot(t, prefix);
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  return { root, project };
}

function initializeProject(t, prefix = "pm-dependency-store-acceptance-") {
  const fixture = freshProject(t, prefix);
  ProjectStore.initialize(fixture.project, {
    name: "Synthetic dependency-store acceptance project",
    objective: "Exercise only the frozen T-040 dependency-store contract",
  });
  return fixture;
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "independent-dependency-store-tester",
    reason: "exercise frozen T-040 acceptance behavior",
    changes,
    ...overrides,
  };
}

function input(id, kind = "observation", text = `Synthetic source ${id}`) {
  return {
    op: "input.add",
    id,
    kind,
    text,
    source: "synthetic T-040 acceptance source",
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

function dependencyAdd(prerequisiteId, dependentId, inputId) {
  return { op: "dependency.add", prerequisiteId, dependentId, inputId };
}

function dependencyRemove(
  prerequisiteId,
  dependentId,
  inputId,
  reason = "Synthetic dependency removal",
) {
  return {
    op: "dependency.remove",
    prerequisiteId,
    dependentId,
    inputId,
    reason,
  };
}

function applyNext(store, changes, overrides = {}) {
  return store.apply(batch(store.info().revision, changes, overrides));
}

function applyInChunks(store, changes, size = 200) {
  for (let offset = 0; offset < changes.length; offset += size) {
    applyNext(store, changes.slice(offset, offset + size));
  }
}

function assertThrowsCode(operation, code) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, code);
    return true;
  });
}

function exactKeys(value, expected, label) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected or missing fields`,
  );
}

function compareIds(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function dependencyTableNames(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    return db
      .prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'pm_project_dependency_%'
        ORDER BY name
      `)
      .all()
      .map(({ name }) => name);
  } finally {
    db.close();
  }
}

function dependencyRows(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const present = db
      .prepare(`
        SELECT 1 AS present FROM sqlite_master
        WHERE type = 'table' AND name = 'pm_project_dependency_edges'
      `)
      .get();
    if (!present) return [];
    return db
      .prepare(`
        SELECT prerequisite_id, dependent_id, input_id, added_revision
        FROM pm_project_dependency_edges
        ORDER BY prerequisite_id, dependent_id
      `)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

function workloadSnapshot(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const tables = db
      .prepare(`
        SELECT name, sql FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'pm_project_workload_%'
        ORDER BY name
      `)
      .all()
      .map((row) => ({ ...row }));
    const proposals = tables.some(
      ({ name }) => name === "pm_project_workload_proposals",
    )
      ? db
          .prepare("SELECT * FROM pm_project_workload_proposals ORDER BY id")
          .all()
          .map((row) => ({ ...row }))
      : [];
    return { tables, proposals };
  } finally {
    db.close();
  }
}

function compactNode(id, specifications) {
  const specification = specifications[id];
  return {
    id,
    title: specification.title ?? `Synthetic task ${id}`,
    state: specification.state ?? "planned",
  };
}

function topologicalIds(edges) {
  const ids = [...new Set(edges.flatMap(({ prerequisiteId, dependentId }) => [
    prerequisiteId,
    dependentId,
  ]))].sort();
  const indegree = new Map(ids.map((id) => [id, 0]));
  const outgoing = new Map(ids.map((id) => [id, []]));
  for (const { prerequisiteId, dependentId } of edges) {
    outgoing.get(prerequisiteId).push(dependentId);
    indegree.set(dependentId, indegree.get(dependentId) + 1);
  }
  const available = ids.filter((id) => indegree.get(id) === 0);
  const order = [];
  while (available.length > 0) {
    available.sort();
    const id = available.shift();
    order.push(id);
    for (const dependentId of outgoing.get(id)) {
      const next = indegree.get(dependentId) - 1;
      indegree.set(dependentId, next);
      if (next === 0) available.push(dependentId);
    }
  }
  assert.equal(order.length, ids.length, "test fixture must be acyclic");
  return order;
}

function runProjectCli(args, options = {}) {
  return spawnSync(process.execPath, [projectCliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function parseSingleJsonLine(text, label) {
  assert.equal(typeof text, "string", `${label}: output must be text`);
  assert.equal(text.endsWith("\n"), true, `${label}: output must end in newline`);
  const line = text.slice(0, -1);
  assert.notEqual(line, "", `${label}: output must not be empty`);
  assert.equal(line.includes("\n"), false, `${label}: output must be one line`);
  assert.equal(line.includes("\r"), false, `${label}: output must not contain CR`);
  return JSON.parse(line);
}

function assertCliSuccess(result, expected, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  const payload = parseSingleJsonLine(result.stdout, `${label} stdout`);
  assert.deepEqual(payload, expected, `${label}: payload`);
  assert.equal(result.stdout, `${JSON.stringify(expected)}\n`, `${label}: bytes`);
  return payload;
}

function assertCliFailure(result, code, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.notEqual(result.status, 0, `${label}: expected failure`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, `${label} stderr`);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(payload.error.code, code, `${label}: error code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  return payload;
}

function writeJson(root, name, value) {
  const path = join(root, name);
  writeFileSync(path, `${JSON.stringify(value)}\n`);
  return path;
}

function graph(nodeIds = [], edges = []) {
  return { contract: "pm.dependency-graph", version: 1, nodeIds, edges };
}

function createExactDependencyTables(db, version = 1) {
  db.exec(`
    CREATE TABLE pm_project_dependency_schema (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );
    CREATE TABLE pm_project_dependency_edges (
      prerequisite_id TEXT NOT NULL REFERENCES pm_project_nodes(id),
      dependent_id TEXT NOT NULL REFERENCES pm_project_nodes(id),
      input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
      added_revision INTEGER NOT NULL,
      PRIMARY KEY (prerequisite_id, dependent_id)
    );
  `);
  db.prepare(
    "INSERT INTO pm_project_dependency_schema (id, version) VALUES (1, ?)",
  ).run(version);
}

function createBaseCorruptionFixture(t, prefix, { ancestor = false } = {}) {
  const fixture = initializeProject(t, prefix);
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("O-CORRUPT"),
      node("A-CORRUPT"),
      node("B-CORRUPT", ancestor ? { parentId: "A-CORRUPT" } : {}),
    ]);
  } finally {
    store.close();
  }
  return fixture;
}

function copyDatabaseIntoProject(t, source, prefix) {
  const fixture = freshProject(t, prefix);
  mkdirSync(join(fixture.project, ".pm"));
  copyFileSync(source, projectDatabasePath(fixture.project));
  return fixture;
}

function startApplyWorker(project, workerBatch) {
  const script = `
    import { ProjectStore } from ${JSON.stringify(projectStoreUrl)};
    const store = new ProjectStore(process.env.PM_PROJECT);
    process.send({ type: "ready" });
    process.once("message", () => {
      try {
        const result = store.apply(JSON.parse(process.env.PM_BATCH));
        store.close();
        process.send({ type: "result", result }, () => process.disconnect());
      } catch (error) {
        try { store.close(); } catch {}
        process.send({
          type: "failure",
          code: error?.code ?? null,
        }, () => process.disconnect());
      }
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      PM_PROJECT: project,
      PM_BATCH: JSON.stringify(workerBatch),
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let readyResolve;
  let readyReject;
  let resultResolve;
  let resultReject;
  let reported = false;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const result = new Promise((resolve, reject) => {
    resultResolve = resolve;
    resultReject = reject;
  });
  child.on("message", (message) => {
    if (message?.type === "ready") readyResolve();
    if (message?.type === "result" || message?.type === "failure") {
      reported = true;
      resultResolve(message);
    }
  });
  child.on("error", (error) => {
    readyReject(error);
    resultReject(error);
  });
  child.on("exit", (code, signal) => {
    if (!reported) {
      const error = new Error(
        `dependency worker exited before reporting (${code}/${signal}): ${stderr}`,
      );
      readyReject(error);
      resultReject(error);
    }
  });
  ready.catch(() => {});
  result.catch(() => {});
  return { child, ready, result };
}

test("dependency changes have closed required fields and removal reasons use workload-style normalization", () => {
  const validated = validateBatch(
    batch(1, [
      dependencyAdd("A", "B", "O-SOURCE"),
      dependencyRemove("A", "B", "U-REMOVE", "  dependency no longer applies  "),
    ]),
  );
  assert.deepEqual(validated.changes, [
    dependencyAdd("A", "B", "O-SOURCE"),
    dependencyRemove("A", "B", "U-REMOVE", "dependency no longer applies"),
  ]);

  const maximum = validateBatch(
    batch(1, [dependencyRemove("A", "B", "U-REMOVE", "x".repeat(4000))]),
  );
  assert.equal(maximum.changes[0].reason.length, 4000);

  const validAdd = dependencyAdd("A", "B", "O-SOURCE");
  for (const key of ["op", "prerequisiteId", "dependentId", "inputId"]) {
    const invalid = { ...validAdd };
    delete invalid[key];
    assertThrowsCode(() => validateBatch(batch(1, [invalid])), "INVALID_ARGUMENT");
  }
  const validRemove = dependencyRemove("A", "B", "U-REMOVE", "reason");
  for (const key of [
    "op",
    "prerequisiteId",
    "dependentId",
    "inputId",
    "reason",
  ]) {
    const invalid = { ...validRemove };
    delete invalid[key];
    assertThrowsCode(() => validateBatch(batch(1, [invalid])), "INVALID_ARGUMENT");
  }
  for (const invalid of [
    { ...validAdd, extra: true },
    { ...validRemove, extra: true },
    dependencyRemove("A", "B", "U-REMOVE", ""),
    dependencyRemove("A", "B", "U-REMOVE", "   \n\t  "),
    dependencyRemove("A", "B", "U-REMOVE", "x".repeat(4001)),
    dependencyRemove("A", "B", "U-REMOVE", 1),
  ]) {
    assertThrowsCode(() => validateBatch(batch(1, [invalid])), "INVALID_ARGUMENT");
  }
});

test("unused dependency storage stays absent, infers no tree or text edges, and coexists with workload-only old libraries", (t) => {
  const fixture = initializeProject(t, "pm-dependency-optional-empty-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      node("PLAN"),
      node("PLAN.CHILD", {
        parentId: "PLAN",
        description: "Text says this depends on PLAN, but text is not an edge.",
      }),
    ]);
    assert.deepEqual(dependencyTableNames(fixture.project), []);
    const revision = store.info().revision;
    const history = store.history();
    const result = store.dependencies();
    exactKeys(
      result,
      ["revision", "edges", "topologicalOrder", "ready", "waiting"],
      "empty stored dependencies",
    );
    assert.deepEqual(result, {
      revision,
      edges: [],
      topologicalOrder: [],
      ready: [],
      waiting: [],
    });
    assert.equal(store.info().revision, revision);
    assert.deepEqual(store.history(), history);
    assert.deepEqual(dependencyTableNames(fixture.project), []);
    applyNext(store, [{ op: "project.update", patch: { name: "Still no dependencies" } }]);
    assert.deepEqual(dependencyTableNames(fixture.project), []);
  } finally {
    store.close();
  }

  const workloadFixture = initializeProject(t, "pm-dependency-optional-workload-");
  const workloadStore = new ProjectStore(workloadFixture.project);
  try {
    applyNext(workloadStore, [
      input("U-WORKLOAD", "user"),
      node("W-LEAF"),
      {
        op: "workload.propose",
        id: "W-PROPOSAL",
        nodeId: "W-LEAF",
        points: 3,
        rationale: "Synthetic existing workload extension",
      },
    ]);
    const before = workloadSnapshot(workloadFixture.project);
    assert.ok(before.tables.length > 0);
    assert.deepEqual(workloadStore.dependencies().edges, []);
    applyNext(workloadStore, [node("W-OTHER")]);
    assert.deepEqual(workloadSnapshot(workloadFixture.project), before);
    assert.deepEqual(dependencyTableNames(workloadFixture.project), []);
  } finally {
    workloadStore.close();
  }
});

test("first add creates the exact extension, records source and revision, preserves states, audits changes, and remove/re-add works", (t) => {
  const fixture = initializeProject(t, "pm-dependency-storage-");
  const store = new ProjectStore(fixture.project);
  try {
    const initialChanges = [
      input("O-EDGE"),
      node("A", {
        state: "done",
        acceptance: "Synthetic prerequisite accepted",
        evidence: "Synthetic prerequisite evidence",
      }),
      node("B"),
      dependencyAdd("A", "B", "O-EDGE"),
    ];
    assert.deepEqual(store.apply(batch(1, initialChanges)), {
      revision: 2,
      applied: initialChanges.length,
    });

    assert.deepEqual(dependencyTableNames(fixture.project), [
      "pm_project_dependency_edges",
      "pm_project_dependency_schema",
    ]);
    const db = new DatabaseSync(projectDatabasePath(fixture.project));
    try {
      assert.equal(
        db.prepare("SELECT version FROM pm_project_schema WHERE id = 1").get()
          .version,
        1,
      );
      assert.deepEqual(
        db.prepare("PRAGMA table_info(pm_project_dependency_schema)").all()
          .map(({ name }) => name),
        ["id", "version"],
      );
      const edgeColumns = db
        .prepare("PRAGMA table_info(pm_project_dependency_edges)")
        .all();
      assert.deepEqual(edgeColumns.map(({ name }) => name), [
        "prerequisite_id",
        "dependent_id",
        "input_id",
        "added_revision",
      ]);
      assert.deepEqual(
        edgeColumns.filter(({ pk }) => pk > 0).map(({ name, pk }) => ({ name, pk })),
        [
          { name: "prerequisite_id", pk: 1 },
          { name: "dependent_id", pk: 2 },
        ],
      );
      assert.deepEqual(
        db.prepare("PRAGMA foreign_key_list(pm_project_dependency_edges)").all()
          .map(({ table, from, to }) => `${from}->${table}.${to}`)
          .sort(),
        [
          "dependent_id->pm_project_nodes.id",
          "input_id->pm_project_inputs.id",
          "prerequisite_id->pm_project_nodes.id",
        ],
      );
      assert.deepEqual(
        db.prepare("SELECT id, version FROM pm_project_dependency_schema").all()
          .map((row) => ({ ...row })),
        [{ id: 1, version: 1 }],
      );
    } finally {
      db.close();
    }
    assert.deepEqual(dependencyRows(fixture.project), [
      {
        prerequisite_id: "A",
        dependent_id: "B",
        input_id: "O-EDGE",
        added_revision: 2,
      },
    ]);
    assert.deepEqual(
      store.history({ after: 1, limit: 1 })[0].changes.at(-1),
      dependencyAdd("A", "B", "O-EDGE"),
    );
    assert.deepEqual(
      store.tree().map(({ id, state }) => ({ id, state })),
      [
        { id: "A", state: "done" },
        { id: "B", state: "planned" },
      ],
    );

    const removeChanges = [
      input("U-REMOVE", "user"),
      dependencyRemove("A", "B", "U-REMOVE", "  superseded by review  "),
    ];
    assert.deepEqual(applyNext(store, removeChanges), { revision: 3, applied: 2 });
    assert.deepEqual(store.dependencies().edges, []);
    assert.deepEqual(store.history({ after: 2, limit: 1 })[0].changes, [
      removeChanges[0],
      dependencyRemove("A", "B", "U-REMOVE", "superseded by review"),
    ]);

    assert.deepEqual(applyNext(store, [dependencyAdd("A", "B", "U-REMOVE")]), {
      revision: 4,
      applied: 1,
    });
    assert.deepEqual(dependencyRows(fixture.project), [
      {
        prerequisite_id: "A",
        dependent_id: "B",
        input_id: "U-REMOVE",
        added_revision: 4,
      },
    ]);
    assert.deepEqual(
      store.tree().map(({ id, state }) => ({ id, state })),
      [
        { id: "A", state: "done" },
        { id: "B", state: "planned" },
      ],
    );
  } finally {
    store.close();
  }
});

test("references are registration-ordered and missing, duplicate, audit, and later-operation failures roll back the whole batch", (t) => {
  const fixture = initializeProject(t, "pm-dependency-atomic-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("O-EDGE"),
      node("A"),
      node("B"),
      node("C"),
      node("D"),
    ]);
    const pristineRevision = store.info().revision;
    const pristineHistory = store.history();

    assertThrowsCode(
      () =>
        store.apply(
          batch(pristineRevision, [
            dependencyAdd("A", "B", "O-EDGE"),
            dependencyAdd("B", "A", "O-EDGE"),
          ]),
        ),
      "DEPENDENCY_CYCLE",
    );
    assert.equal(store.info().revision, pristineRevision);
    assert.deepEqual(store.history(), pristineHistory);
    assert.deepEqual(dependencyTableNames(fixture.project), []);

    assertThrowsCode(
      () => applyNext(store, [dependencyAdd("A", "A", "O-EDGE")]),
      "DEPENDENCY_CYCLE",
    );
    assert.deepEqual(dependencyTableNames(fixture.project), []);

    assertThrowsCode(
      () =>
        applyNext(store, [
          dependencyAdd("A", "B", "O-LATE"),
          input("O-LATE"),
        ]),
      "NOT_FOUND",
    );
    assertThrowsCode(
      () =>
        applyNext(store, [
          dependencyAdd("A", "LATE-NODE", "O-EDGE"),
          node("LATE-NODE"),
        ]),
      "NOT_FOUND",
    );
    assertThrowsCode(
      () => applyNext(store, [dependencyAdd("MISSING", "B", "O-EDGE")]),
      "NOT_FOUND",
    );
    assertThrowsCode(
      () => applyNext(store, [dependencyAdd("A", "B", "MISSING-INPUT")]),
      "NOT_FOUND",
    );
    assert.equal(store.info().revision, pristineRevision);
    assert.deepEqual(store.history(), pristineHistory);
    assert.deepEqual(dependencyTableNames(fixture.project), []);

    applyNext(store, [dependencyAdd("A", "B", "O-EDGE")]);
    const committedRevision = store.info().revision;
    const committedHistory = store.history();
    assertThrowsCode(
      () => applyNext(store, [dependencyAdd("A", "B", "O-EDGE")]),
      "CONFLICT",
    );
    assertThrowsCode(
      () => applyNext(store, [dependencyRemove("A", "C", "O-EDGE")]),
      "NOT_FOUND",
    );
    assertThrowsCode(
      () => applyNext(store, [dependencyRemove("A", "B", "MISSING-INPUT")]),
      "NOT_FOUND",
    );
    assertThrowsCode(
      () => applyNext(store, [dependencyRemove("MISSING", "B", "O-EDGE")]),
      "NOT_FOUND",
    );
    assertThrowsCode(
      () =>
        applyNext(store, [
          dependencyRemove("A", "B", "O-EDGE", "temporary removal"),
          node("NEVER", { inputId: "MISSING-INPUT" }),
        ]),
      "NOT_FOUND",
    );
    assert.equal(store.info().revision, committedRevision);
    assert.deepEqual(store.history(), committedHistory);
    assert.deepEqual(store.dependencies().edges, [
      { prerequisiteId: "A", dependentId: "B", inputId: "O-EDGE" },
    ]);

    const db = new DatabaseSync(projectDatabasePath(fixture.project));
    db.exec(`
      CREATE TRIGGER pm_dependency_acceptance_fail_history
      BEFORE INSERT ON pm_project_history
      BEGIN
        SELECT RAISE(ABORT, 'forced synthetic dependency audit failure');
      END
    `);
    db.close();
    assert.throws(() => applyNext(store, [dependencyAdd("C", "D", "O-EDGE")]));
    assert.equal(store.info().revision, committedRevision);
    assert.deepEqual(store.history(), committedHistory);
    assert.deepEqual(store.dependencies().edges, [
      { prerequisiteId: "A", dependentId: "B", inputId: "O-EDGE" },
    ]);
  } finally {
    store.close();
  }
});

test("cycles and ancestor relations are judged from final batch state while self-loops and invalid final graphs fail", (t) => {
  const fixture = initializeProject(t, "pm-dependency-final-state-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("O-GRAPH"),
      node("A"),
      node("B"),
      node("C"),
      node("PARENT"),
      node("CHILD", { parentId: "PARENT" }),
    ]);

    applyNext(store, [
      dependencyAdd("A", "B", "O-GRAPH"),
      dependencyAdd("B", "A", "O-GRAPH"),
      dependencyRemove("B", "A", "O-GRAPH", "remove transient reverse edge"),
    ]);
    assert.deepEqual(store.dependencies().edges, [
      { prerequisiteId: "A", dependentId: "B", inputId: "O-GRAPH" },
    ]);

    const beforeCycle = store.info().revision;
    assertThrowsCode(
      () => applyNext(store, [dependencyAdd("B", "A", "O-GRAPH")]),
      "DEPENDENCY_CYCLE",
    );
    assertThrowsCode(
      () => applyNext(store, [dependencyAdd("C", "C", "O-GRAPH")]),
      "DEPENDENCY_CYCLE",
    );
    assert.equal(store.info().revision, beforeCycle);

    assertThrowsCode(
      () => applyNext(store, [dependencyAdd("PARENT", "CHILD", "O-GRAPH")]),
      "INVALID_STATE",
    );
    assertThrowsCode(
      () => applyNext(store, [dependencyAdd("CHILD", "PARENT", "O-GRAPH")]),
      "INVALID_STATE",
    );
    assertThrowsCode(
      () =>
        applyNext(store, [
          { op: "node.update", id: "B", patch: { parentId: "A" } },
        ]),
      "INVALID_STATE",
    );
    assert.equal(store.tree({ rootId: "B" })[0].parentId, null);

    applyNext(store, [
      dependencyAdd("PARENT", "CHILD", "O-GRAPH"),
      { op: "node.update", id: "CHILD", patch: { parentId: null } },
    ]);
    assert.deepEqual(store.dependencies().edges, [
      { prerequisiteId: "A", dependentId: "B", inputId: "O-GRAPH" },
      {
        prerequisiteId: "PARENT",
        dependentId: "CHILD",
        inputId: "O-GRAPH",
      },
    ]);
    const beforeInvalidMove = store.info().revision;
    assertThrowsCode(
      () =>
        applyNext(store, [
          { op: "node.update", id: "CHILD", patch: { parentId: "PARENT" } },
        ]),
      "INVALID_STATE",
    );
    assert.equal(store.info().revision, beforeInvalidMove);
    assert.equal(store.tree({ rootId: "CHILD" })[0].parentId, null);
  } finally {
    store.close();
  }
});

test("stored ProjectStore queries return exact explicit edges, topology, readiness, waiting causes, and transitive impact", (t) => {
  const fixture = initializeProject(t, "pm-dependency-query-");
  const specifications = {
    A: { state: "done" },
    B: { state: "planned" },
    C: { state: "blocked" },
    D: { state: "planned" },
    E: { state: "planned" },
    F: { state: "done" },
    G: { state: "done" },
    H: { state: "planned" },
    X: { state: "cancelled" },
  };
  const store = new ProjectStore(fixture.project);
  try {
    const nodeChanges = Object.entries(specifications).map(([id, specification]) =>
      node(id, {
        state: specification.state,
        ...(specification.state === "done"
          ? {
              acceptance: `Acceptance for ${id}`,
              evidence: `Evidence for ${id}`,
            }
          : {}),
      }),
    );
    const edges = [
      { prerequisiteId: "G", dependentId: "B" },
      { prerequisiteId: "A", dependentId: "C" },
      { prerequisiteId: "X", dependentId: "D" },
      { prerequisiteId: "E", dependentId: "F" },
      { prerequisiteId: "A", dependentId: "B" },
      { prerequisiteId: "C", dependentId: "D" },
      { prerequisiteId: "B", dependentId: "F" },
    ];
    applyNext(store, [
      input("O-QUERY"),
      ...nodeChanges,
      ...edges.map(({ prerequisiteId, dependentId }) =>
        dependencyAdd(prerequisiteId, dependentId, "O-QUERY"),
      ),
    ]);

    const beforeRevision = store.info().revision;
    const beforeHistory = store.history();
    const beforeRows = dependencyRows(fixture.project);
    const result = store.dependencies();
    exactKeys(
      result,
      ["revision", "edges", "topologicalOrder", "ready", "waiting"],
      "ProjectStore.dependencies",
    );
    const sortedEdges = edges
      .map((edge) => ({ ...edge, inputId: "O-QUERY" }))
      .sort(
        (left, right) =>
          compareIds(left.prerequisiteId, right.prerequisiteId) ||
          compareIds(left.dependentId, right.dependentId),
      );
    assert.equal(result.revision, beforeRevision);
    assert.deepEqual(result.edges, sortedEdges);
    const expectedOrder = topologicalIds(edges);
    assert.deepEqual(
      result.topologicalOrder,
      expectedOrder.map((id) => compactNode(id, specifications)),
    );
    assert.deepEqual(
      result.ready,
      expectedOrder
        .filter((id) => new Set(["B", "E"]).has(id))
        .map((id) => compactNode(id, specifications)),
    );
    assert.equal(result.waiting.length, 1);
    exactKeys(result.waiting[0], ["node", "waitingFor"], "waiting entry");
    assert.deepEqual(result.waiting[0].node, compactNode("D", specifications));
    assert.deepEqual(
      result.waiting[0].waitingFor.map(({ id }) => id).sort(),
      ["C", "X"],
    );
    for (const waitingFor of result.waiting[0].waitingFor) {
      assert.deepEqual(waitingFor, compactNode(waitingFor.id, specifications));
    }
    assert.equal(
      result.topologicalOrder.some(({ id }) => id === "H"),
      false,
      "nodes without an explicit edge must be absent",
    );

    const impact = store.dependencyImpact(["H", "A"]);
    exactKeys(
      impact,
      ["revision", "changedNodes", "impactedNodes"],
      "ProjectStore.dependencyImpact",
    );
    assert.deepEqual(impact, {
      revision: beforeRevision,
      changedNodes: [compactNode("A", specifications), compactNode("H", specifications)],
      impactedNodes: ["B", "C", "D", "F"].map((id) =>
        compactNode(id, specifications),
      ),
    });
    assert.deepEqual(store.dependencyImpact(["H"]), {
      revision: beforeRevision,
      changedNodes: [compactNode("H", specifications)],
      impactedNodes: [],
    });
    assertThrowsCode(
      () => store.dependencyImpact(["MISSING-NODE"]),
      "NOT_FOUND",
    );
    assert.equal(store.info().revision, beforeRevision);
    assert.deepEqual(store.history(), beforeHistory);
    assert.deepEqual(dependencyRows(fixture.project), beforeRows);
  } finally {
    store.close();
  }
});

test("existing --file dependency and impact CLI behavior remains exact and read-only", (t) => {
  const fixture = freshProject(t, "pm-dependency-file-baseline-");
  const initialized = runProjectCli([
    "init",
    "--project",
    fixture.project,
    "--name",
    "Synthetic file-mode dependency project",
    "--objective",
    "Verify frozen file-mode behavior remains unchanged",
  ]);
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.equal(parseSingleJsonLine(initialized.stdout, "init").revision, 1);

  const changes = [
    node("A", {
      title: "Prepare source",
      state: "done",
      acceptance: "Prepared",
      evidence: "Checked",
    }),
    node("B", { title: "Build output" }),
    node("OUTSIDE", { title: "Outside graph" }),
  ];
  const applyPath = writeJson(fixture.root, "baseline batch.json", batch(1, changes));
  assertCliSuccess(
    runProjectCli(["apply", "--project", fixture.project, "--file", applyPath]),
    { revision: 2, applied: changes.length },
    "baseline apply",
  );
  const graphPath = writeJson(
    fixture.root,
    "baseline graph.json",
    graph(["B", "A"], [{ prerequisiteId: "A", dependentId: "B" }]),
  );
  const expectedNodes = [
    { id: "A", title: "Prepare source", state: "done" },
    { id: "B", title: "Build output", state: "planned" },
  ];
  assertCliSuccess(
    runProjectCli([
      "dependencies",
      "--project",
      fixture.project,
      "--file",
      graphPath,
    ]),
    { topologicalOrder: expectedNodes },
    "file dependencies",
  );
  assertCliSuccess(
    runProjectCli([
      "impact",
      "--project",
      fixture.project,
      "--file",
      graphPath,
      "--changed",
      "A",
    ]),
    { changedNodes: [expectedNodes[0]], impactedNodes: [expectedNodes[1]] },
    "file impact",
  );

  const invalidPath = writeJson(fixture.root, "invalid graph.json", {
    contract: "wrong",
    version: 1,
    nodeIds: [],
    edges: [],
  });
  assertCliFailure(
    runProjectCli([
      "dependencies",
      "--project",
      fixture.project,
      "--file",
      invalidPath,
    ]),
    "INVALID_ARGUMENT",
    "invalid file graph",
  );
  const missingPath = writeJson(
    fixture.root,
    "missing node graph.json",
    graph(["A", "MISSING"], []),
  );
  assertCliFailure(
    runProjectCli([
      "impact",
      "--project",
      fixture.project,
      "--file",
      missingPath,
      "--changed",
      "A",
    ]),
    "NOT_FOUND",
    "file graph missing project node",
  );
  const info = parseSingleJsonLine(
    runProjectCli(["info", "--project", fixture.project]).stdout,
    "info after file queries",
  );
  assert.equal(info.revision, 2);
  assert.deepEqual(dependencyTableNames(fixture.project), []);
});

test("--help preserves file-mode dependency entries and publishes stored-mode arguments", () => {
  const result = runProjectCli(["--help"]);
  assert.equal(result.error, undefined, "dependency help: spawn error");
  assert.equal(result.signal, null, "dependency help: unexpected signal");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const help = parseSingleJsonLine(result.stdout, "dependency CLI help");

  assert.equal(help.commands.dependencies, "--project ROOT --file GRAPH_JSON");
  assert.equal(
    help.commands.impact,
    "--project ROOT --file GRAPH_JSON --changed ID[,ID...]",
  );
  assert.match(
    help.examples.dependencies,
    /^node src\/project-cli\.js dependencies --project \S+ --file \S+$/,
  );
  assert.match(
    help.examples.impact,
    /^node src\/project-cli\.js impact --project \S+ --file \S+ --changed \S+$/,
  );
  assert.equal(
    help.commands["dependencies --stored"],
    "--project ROOT --stored",
  );
  assert.equal(
    help.commands["impact --stored"],
    "--project ROOT --stored --changed ID[,ID...]",
  );
});

test("--stored is a no-value exclusive CLI switch and returns the stored query contracts without changing --file mode", (t) => {
  const fixture = freshProject(t, "pm-dependency-stored-cli-");
  const initialized = runProjectCli([
    "init",
    "--project",
    fixture.project,
    "--name",
    "Synthetic stored dependency CLI project",
    "--objective",
    "Exercise the T-040 stored CLI switch",
  ]);
  assert.equal(initialized.status, 0, initialized.stderr);

  const changes = [
    input("O-CLI"),
    node("A", {
      title: "CLI prerequisite",
      state: "done",
      acceptance: "Accepted",
      evidence: "Verified",
    }),
    node("B", { title: "CLI dependent" }),
    node("H", { title: "CLI node without an edge" }),
    dependencyAdd("A", "B", "O-CLI"),
  ];
  const applyPath = writeJson(fixture.root, "stored batch.json", batch(1, changes));
  assertCliSuccess(
    runProjectCli(["apply", "--project", fixture.project, "--file", applyPath]),
    { revision: 2, applied: changes.length },
    "stored dependency apply",
  );

  const a = { id: "A", title: "CLI prerequisite", state: "done" };
  const b = { id: "B", title: "CLI dependent", state: "planned" };
  const h = { id: "H", title: "CLI node without an edge", state: "planned" };
  assertCliSuccess(
    runProjectCli(["dependencies", "--project", fixture.project, "--stored"]),
    {
      revision: 2,
      edges: [{ prerequisiteId: "A", dependentId: "B", inputId: "O-CLI" }],
      topologicalOrder: [a, b],
      ready: [b],
      waiting: [],
    },
    "stored dependencies CLI",
  );
  assertCliSuccess(
    runProjectCli([
      "impact",
      "--project",
      fixture.project,
      "--stored",
      "--changed",
      "A",
    ]),
    { revision: 2, changedNodes: [a], impactedNodes: [b] },
    "stored impact CLI",
  );
  assertCliSuccess(
    runProjectCli([
      "impact",
      "--project",
      fixture.project,
      "--stored",
      "--changed",
      "H",
    ]),
    { revision: 2, changedNodes: [h], impactedNodes: [] },
    "stored impact for node without edges",
  );
  assertCliFailure(
    runProjectCli([
      "impact",
      "--project",
      fixture.project,
      "--stored",
      "--changed",
      "MISSING-NODE",
    ]),
    "NOT_FOUND",
    "stored impact missing node",
  );

  const reverseGraph = writeJson(
    fixture.root,
    "reverse file graph.json",
    graph(["A", "B"], [{ prerequisiteId: "B", dependentId: "A" }]),
  );
  assertCliSuccess(
    runProjectCli([
      "dependencies",
      "--project",
      fixture.project,
      "--file",
      reverseGraph,
    ]),
    { topologicalOrder: [b, a] },
    "file mode after stored data",
  );
  assertCliSuccess(
    runProjectCli([
      "impact",
      "--project",
      fixture.project,
      "--file",
      reverseGraph,
      "--changed",
      "B",
    ]),
    { changedNodes: [b], impactedNodes: [a] },
    "file impact after stored data",
  );

  const invalidCases = [
    [
      "dependencies both sources",
      [
        "dependencies",
        "--project",
        fixture.project,
        "--stored",
        "--file",
        reverseGraph,
      ],
    ],
    ["dependencies no source", ["dependencies", "--project", fixture.project]],
    [
      "stored takes no value",
      ["dependencies", "--project", fixture.project, "--stored", "value"],
    ],
    [
      "duplicate stored",
      [
        "dependencies",
        "--project",
        fixture.project,
        "--stored",
        "--stored",
      ],
    ],
    [
      "impact missing changed",
      ["impact", "--project", fixture.project, "--stored"],
    ],
    [
      "impact no source",
      ["impact", "--project", fixture.project, "--changed", "A"],
    ],
    [
      "impact both sources",
      [
        "impact",
        "--project",
        fixture.project,
        "--stored",
        "--file",
        reverseGraph,
        "--changed",
        "A",
      ],
    ],
  ];
  for (const [label, args] of invalidCases) {
    assertCliFailure(runProjectCli(args), "INVALID_ARGUMENT", label);
  }
});

test(
  "separate processes racing on one dependency revision produce one commit and STALE_REVISION losers",
  { timeout: 20_000 },
  async (t) => {
    const fixture = initializeProject(t, "pm-dependency-process-race-");
    const setup = new ProjectStore(fixture.project);
    applyNext(setup, [
      input("O-RACE"),
      node("P-RACE"),
      ...Array.from({ length: 4 }, (_, index) => node(`D-RACE-${index + 1}`)),
    ]);
    const expectedRevision = setup.info().revision;
    setup.close();

    const workers = Array.from({ length: 4 }, (_, index) =>
      startApplyWorker(
        fixture.project,
        batch(expectedRevision, [
          dependencyAdd("P-RACE", `D-RACE-${index + 1}`, "O-RACE"),
        ]),
      ),
    );
    onCleanup(t, () => {
      for (const { child } of workers) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
    });
    await Promise.all(workers.map(({ ready }) => ready));
    for (const { child } of workers) child.send("go");
    const outcomes = await Promise.all(workers.map(({ result }) => result));
    const successes = outcomes.filter(({ type }) => type === "result");
    const failures = outcomes.filter(({ type }) => type === "failure");
    assert.equal(successes.length, 1);
    assert.deepEqual(successes[0].result, {
      revision: expectedRevision + 1,
      applied: 1,
    });
    assert.equal(failures.length, 3);
    assert.deepEqual(
      new Set(failures.map(({ code }) => code)),
      new Set(["STALE_REVISION"]),
    );

    const verify = new ProjectStore(fixture.project);
    try {
      const result = verify.dependencies();
      assert.equal(result.revision, expectedRevision + 1);
      assert.equal(result.edges.length, 1);
      assert.equal(result.edges[0].prerequisiteId, "P-RACE");
      assert.match(result.edges[0].dependentId, /^D-RACE-[1-4]$/u);
      assert.equal(verify.history().length, expectedRevision + 1);
    } finally {
      verify.close();
    }
  },
);

test(
  "stored dependency reads expose one consistent WAL snapshot even when a pre-opened reader overlaps add/remove commits",
  { timeout: 20_000 },
  async (t) => {
    const fixture = initializeProject(t, "pm-dependency-snapshot-");
    const setup = new ProjectStore(fixture.project);
    applyNext(setup, [
      input("O-SNAPSHOT"),
      node("A"),
      node("B", { title: "OFF-2" }),
      node("C"),
      node("D"),
    ]);
    setup.close();
    const mode = new DatabaseSync(projectDatabasePath(fixture.project));
    assert.equal(
      String(mode.prepare("PRAGMA journal_mode = WAL").get().journal_mode).toLowerCase(),
      "wal",
    );
    mode.close();

    const reader = new ProjectStore(fixture.project);
    const script = `
      import { ProjectStore } from ${JSON.stringify(projectStoreUrl)};
      const store = new ProjectStore(process.env.PM_PROJECT);
      const sleep = (milliseconds) =>
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
      try {
        for (let cycle = 0; cycle < 10; cycle += 1) {
          let revision = store.info().revision + 1;
          store.apply({
            expectedRevision: revision - 1,
            actor: "snapshot-writer",
            reason: "toggle dependencies on",
            changes: [
              { op: "node.update", id: "B", patch: { title: "ON-" + revision } },
              { op: "dependency.add", prerequisiteId: "A", dependentId: "B", inputId: "O-SNAPSHOT" },
              { op: "dependency.add", prerequisiteId: "C", dependentId: "D", inputId: "O-SNAPSHOT" },
            ],
          });
          if (cycle === 0) process.send({ type: "started", revision });
          sleep(4);
          revision = store.info().revision + 1;
          store.apply({
            expectedRevision: revision - 1,
            actor: "snapshot-writer",
            reason: "toggle dependencies off",
            changes: [
              { op: "node.update", id: "B", patch: { title: "OFF-" + revision } },
              { op: "dependency.remove", prerequisiteId: "A", dependentId: "B", inputId: "O-SNAPSHOT", reason: "toggle off" },
              { op: "dependency.remove", prerequisiteId: "C", dependentId: "D", inputId: "O-SNAPSHOT", reason: "toggle off" },
            ],
          });
          sleep(4);
        }
        const revision = store.info().revision;
        store.close();
        process.send({ type: "done", revision }, () => process.disconnect());
      } catch (error) {
        try { store.close(); } catch {}
        process.send({ type: "failure", code: error?.code ?? null }, () => process.disconnect());
      }
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: repositoryRoot,
      env: { ...process.env, PM_PROJECT: fixture.project },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    onCleanup(t, () => {
      reader.close();
      if (child.exitCode === null && child.signalCode === null) child.kill();
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    let startedResolve;
    let startedReject;
    let doneResolve;
    let doneReject;
    const started = new Promise((resolve, reject) => {
      startedResolve = resolve;
      startedReject = reject;
    });
    const done = new Promise((resolve, reject) => {
      doneResolve = resolve;
      doneReject = reject;
    });
    child.on("message", (message) => {
      if (message?.type === "started") startedResolve(message);
      if (message?.type === "done") doneResolve(message);
      if (message?.type === "failure") {
        const error = new Error(`snapshot writer failed with ${message.code}`);
        error.code = message.code;
        startedReject(error);
        doneReject(error);
      }
    });
    child.on("error", (error) => {
      startedReject(error);
      doneReject(error);
    });
    child.on("exit", (code, signal) => {
      if (code !== 0 && signal === null) {
        const error = new Error(
          `snapshot writer exited ${code}/${signal}: ${stderr}`,
        );
        startedReject(error);
        doneReject(error);
      }
    });
    started.catch(() => {});
    done.catch(() => {});

    await started;
    let oddSnapshots = 0;
    let evenSnapshots = 0;
    for (let index = 0; index < 200; index += 1) {
      const result = reader.dependencies();
      if (result.revision % 2 === 0) {
        evenSnapshots += 1;
        assert.deepEqual(result.edges, []);
        assert.deepEqual(result.topologicalOrder, []);
        assert.deepEqual(result.ready, []);
        assert.deepEqual(result.waiting, []);
      } else {
        oddSnapshots += 1;
        assert.deepEqual(result.edges, [
          { prerequisiteId: "A", dependentId: "B", inputId: "O-SNAPSHOT" },
          { prerequisiteId: "C", dependentId: "D", inputId: "O-SNAPSHOT" },
        ]);
        const b = result.topologicalOrder.find(({ id }) => id === "B");
        assert.equal(b.title, `ON-${result.revision}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
    const completion = await done;
    assert.equal(completion.revision, 22);
    assert.ok(oddSnapshots > 0, "expected at least one committed odd snapshot");
    assert.ok(evenSnapshots > 0, "expected at least one committed even snapshot");
    assert.deepEqual(reader.dependencies(), {
      revision: 22,
      edges: [],
      topologicalOrder: [],
      ready: [],
      waiting: [],
    });
  },
);

test("future dependency schemas are rejected before initialization, opening, querying, or writing and are not repaired", (t) => {
  const future = createBaseCorruptionFixture(t, "pm-dependency-future-open-");
  let db = new DatabaseSync(projectDatabasePath(future.project));
  createExactDependencyTables(db, 99);
  db.close();
  assertThrowsCode(() => {
    const invalidStore = new ProjectStore(future.project);
    invalidStore.close();
  }, "UNSUPPORTED_SCHEMA_VERSION");
  db = new DatabaseSync(projectDatabasePath(future.project));
  assert.equal(
    db.prepare("SELECT version FROM pm_project_dependency_schema WHERE id = 1").get()
      .version,
    99,
  );
  db.close();

  const preopenedFixture = initializeProject(t, "pm-dependency-future-preopened-");
  const preopened = new ProjectStore(preopenedFixture.project);
  db = new DatabaseSync(projectDatabasePath(preopenedFixture.project));
  createExactDependencyTables(db, 99);
  db.close();
  try {
    assertThrowsCode(
      () => preopened.dependencies(),
      "UNSUPPORTED_SCHEMA_VERSION",
    );
    assertThrowsCode(
      () => applyNext(preopened, [node("NEVER")]),
      "UNSUPPORTED_SCHEMA_VERSION",
    );
    assert.equal(preopened.info().revision, 1);
  } finally {
    preopened.close();
  }

  const initializeGuard = freshProject(t, "pm-dependency-future-initialize-");
  mkdirSync(join(initializeGuard.project, ".pm"));
  db = new DatabaseSync(projectDatabasePath(initializeGuard.project));
  createExactDependencyTables(db, 99);
  db.close();
  assertThrowsCode(
    () =>
      ProjectStore.initialize(initializeGuard.project, {
        name: "Must not overwrite future dependency schema",
        objective: "Future extension remains untouched",
      }),
    "UNSUPPORTED_SCHEMA_VERSION",
  );
  db = new DatabaseSync(projectDatabasePath(initializeGuard.project));
  assert.equal(
    db.prepare("SELECT version FROM pm_project_dependency_schema WHERE id = 1").get()
      .version,
    99,
  );
  db.close();
});

test("partial, extra, wrong-column, illegal-row, dangling, cyclic, and ancestor dependency extensions are INVALID_STATE", (t) => {
  const cases = [
    {
      label: "missing edge table",
      configure(db) {
        db.exec(`
          CREATE TABLE pm_project_dependency_schema (
            id INTEGER PRIMARY KEY,
            version INTEGER NOT NULL
          );
          INSERT INTO pm_project_dependency_schema (id, version) VALUES (1, 1);
        `);
      },
    },
    {
      label: "extra reserved table",
      configure(db) {
        createExactDependencyTables(db);
        db.exec("CREATE TABLE pm_project_dependency_extra (value TEXT)");
      },
    },
    {
      label: "wrong columns",
      configure(db) {
        db.exec(`
          CREATE TABLE pm_project_dependency_schema (id INTEGER, version INTEGER);
          INSERT INTO pm_project_dependency_schema (id, version) VALUES (1, 1);
          CREATE TABLE pm_project_dependency_edges (
            prerequisite_id TEXT,
            dependent_id TEXT,
            input_id TEXT,
            wrong_revision INTEGER
          );
        `);
      },
    },
    {
      label: "illegal row",
      configure(db) {
        createExactDependencyTables(db);
        db.prepare(`
          INSERT INTO pm_project_dependency_edges
            (prerequisite_id, dependent_id, input_id, added_revision)
          VALUES ('A-CORRUPT', 'B-CORRUPT', 'O-CORRUPT', 0)
        `).run();
      },
    },
    {
      label: "dangling reference",
      configure(db) {
        createExactDependencyTables(db);
        db.exec("PRAGMA foreign_keys = OFF");
        db.prepare(`
          INSERT INTO pm_project_dependency_edges
            (prerequisite_id, dependent_id, input_id, added_revision)
          VALUES ('A-CORRUPT', 'MISSING-CORRUPT', 'O-CORRUPT', 2)
        `).run();
      },
    },
    {
      label: "stored cycle",
      configure(db) {
        createExactDependencyTables(db);
        const insert = db.prepare(`
          INSERT INTO pm_project_dependency_edges
            (prerequisite_id, dependent_id, input_id, added_revision)
          VALUES (?, ?, 'O-CORRUPT', 2)
        `);
        insert.run("A-CORRUPT", "B-CORRUPT");
        insert.run("B-CORRUPT", "A-CORRUPT");
      },
    },
    {
      label: "stored ancestor edge",
      ancestor: true,
      configure(db) {
        createExactDependencyTables(db);
        db.prepare(`
          INSERT INTO pm_project_dependency_edges
            (prerequisite_id, dependent_id, input_id, added_revision)
          VALUES ('A-CORRUPT', 'B-CORRUPT', 'O-CORRUPT', 2)
        `).run();
      },
    },
  ];

  for (const entry of cases) {
    const fixture = createBaseCorruptionFixture(
      t,
      `pm-dependency-malformed-${entry.label.replaceAll(" ", "-")}-`,
      { ancestor: entry.ancestor === true },
    );
    const db = new DatabaseSync(projectDatabasePath(fixture.project));
    entry.configure(db);
    db.close();
    assertThrowsCode(() => {
      const invalidStore = new ProjectStore(fixture.project);
      invalidStore.close();
    }, "INVALID_STATE");
    assert.ok(
      dependencyTableNames(fixture.project).length > 0,
      `${entry.label}: malformed extension was unexpectedly repaired`,
    );

    const malformedPath = projectDatabasePath(fixture.project);
    assertThrowsCode(() => checkBackup(malformedPath), "INVALID_BACKUP");
    const out = join(fixture.root, "must-not-appear.sqlite");
    assertThrowsCode(
      () => backupProject(fixture.project, { out }),
      "INVALID_BACKUP",
    );
    assert.equal(existsSync(out), false);
    const restoreTarget = freshProject(
      t,
      `pm-dependency-malformed-restore-${entry.label.replaceAll(" ", "-")}-`,
    );
    assertThrowsCode(
      () => restoreProject(restoreTarget.project, malformedPath),
      "INVALID_BACKUP",
    );
  }

  const preopenedFixture = initializeProject(t, "pm-dependency-malformed-preopened-");
  const preopened = new ProjectStore(preopenedFixture.project);
  const revision = preopened.info().revision;
  const db = new DatabaseSync(projectDatabasePath(preopenedFixture.project));
  db.exec("CREATE TABLE pm_project_dependency_orphan (value TEXT)");
  db.close();
  try {
    assertThrowsCode(() => preopened.dependencies(), "INVALID_STATE");
    assertThrowsCode(() => applyNext(preopened, [node("NEVER")]), "INVALID_STATE");
    assert.equal(preopened.info().revision, revision);
  } finally {
    preopened.close();
  }
});

test(
  "exactly 5000 stored edges are accepted and the 5001st edge is rejected atomically",
  { timeout: 60_000 },
  (t) => {
    const fixture = initializeProject(t, "pm-dependency-edge-limit-");
    const store = new ProjectStore(fixture.project);
    try {
      const nodeIds = Array.from(
        { length: 101 },
        (_, index) => `N${String(index).padStart(3, "0")}`,
      );
      applyNext(store, [input("O-LIMIT"), ...nodeIds.map((id) => node(id))]);
      const possibleEdges = [];
      for (let left = 0; left < nodeIds.length; left += 1) {
        for (let right = left + 1; right < nodeIds.length; right += 1) {
          possibleEdges.push(
            dependencyAdd(nodeIds[left], nodeIds[right], "O-LIMIT"),
          );
        }
      }
      assert.equal(possibleEdges.length, 5050);
      applyInChunks(store, possibleEdges.slice(0, 5000));
      assert.equal(store.dependencies().edges.length, 5000);
      const revision = store.info().revision;
      const history = store.history({ after: 0, limit: 50 });
      assertThrowsCode(
        () => applyNext(store, [possibleEdges[5000]]),
        "INVALID_STATE",
      );
      assert.equal(store.info().revision, revision);
      assert.deepEqual(store.history({ after: 0, limit: 50 }), history);
      assert.equal(store.dependencies().edges.length, 5000);
      assert.equal(dependencyRows(fixture.project).length, 5000);

      applyNext(store, [
        possibleEdges[5000],
        dependencyRemove(
          possibleEdges[0].prerequisiteId,
          possibleEdges[0].dependentId,
          "O-LIMIT",
          "keep the final edge count at the limit",
        ),
      ]);
      const finalEdges = store.dependencies().edges;
      assert.equal(finalEdges.length, 5000);
      assert.equal(
        finalEdges.some(
          ({ prerequisiteId, dependentId }) =>
            prerequisiteId === possibleEdges[0].prerequisiteId &&
            dependentId === possibleEdges[0].dependentId,
        ),
        false,
      );
      assert.equal(
        finalEdges.some(
          ({ prerequisiteId, dependentId }) =>
            prerequisiteId === possibleEdges[5000].prerequisiteId &&
            dependentId === possibleEdges[5000].dependentId,
        ),
        true,
      );
    } finally {
      store.close();
    }
  },
);

test(
  "exactly 1000 nodes may participate in stored edges and involving a 1001st node is rejected atomically",
  { timeout: 60_000 },
  (t) => {
    const fixture = initializeProject(t, "pm-dependency-node-limit-");
    const store = new ProjectStore(fixture.project);
    try {
      const nodeIds = Array.from(
        { length: 1001 },
        (_, index) => `N${String(index).padStart(4, "0")}`,
      );
      applyInChunks(store, [input("O-NODE-LIMIT"), ...nodeIds.map((id) => node(id))]);
      const firstThousandEdges = Array.from({ length: 999 }, (_, index) =>
        dependencyAdd(nodeIds[index], nodeIds[index + 1], "O-NODE-LIMIT"),
      );
      applyInChunks(store, firstThousandEdges);
      assert.equal(store.dependencies().edges.length, 999);
      const revision = store.info().revision;
      const finalEdge = dependencyAdd(nodeIds[999], nodeIds[1000], "O-NODE-LIMIT");
      assertThrowsCode(() => applyNext(store, [finalEdge]), "INVALID_STATE");
      assert.equal(store.info().revision, revision);
      assert.equal(store.dependencies().edges.length, 999);
      assert.equal(dependencyRows(fixture.project).length, 999);

      applyNext(store, [
        finalEdge,
        dependencyRemove(
          nodeIds[0],
          nodeIds[1],
          "O-NODE-LIMIT",
          "keep the final participating-node count at the limit",
        ),
      ]);
      const finalEdges = store.dependencies().edges;
      assert.equal(finalEdges.length, 999);
      assert.equal(
        finalEdges.some(
          ({ prerequisiteId, dependentId }) =>
            prerequisiteId === nodeIds[0] && dependentId === nodeIds[1],
        ),
        false,
      );
      assert.equal(
        finalEdges.some(
          ({ prerequisiteId, dependentId }) =>
            prerequisiteId === nodeIds[999] && dependentId === nodeIds[1000],
        ),
        true,
      );
    } finally {
      store.close();
    }
  },
);

test("backup, check, and restore preserve valid dependencies and reject future or invalid dependency extensions with workload-style codes", (t) => {
  const source = initializeProject(t, "pm-dependency-backup-source-");
  const sourceStore = new ProjectStore(source.project);
  try {
    applyNext(sourceStore, [
      input("O-BACKUP"),
      node("A"),
      node("B"),
      node("C"),
      dependencyAdd("A", "B", "O-BACKUP"),
      dependencyAdd("B", "C", "O-BACKUP"),
    ]);
  } finally {
    sourceStore.close();
  }
  const expectedStore = new ProjectStore(source.project);
  const expected = expectedStore.dependencies();
  expectedStore.close();

  const files = temporaryRoot(t, "pm-dependency-backup-files-");
  const backup = join(files, "valid.sqlite");
  const backedUp = backupProject(source.project, { out: backup });
  assert.equal(backedUp.out, backup);
  assert.equal(checkBackup(backup).revision, expected.revision);
  const backupDb = new DatabaseSync(backup, { readOnly: true });
  assert.deepEqual(
    backupDb
      .prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'pm_project_dependency_%'
        ORDER BY name
      `)
      .all()
      .map(({ name }) => name),
    ["pm_project_dependency_edges", "pm_project_dependency_schema"],
  );
  backupDb.close();

  const restored = freshProject(t, "pm-dependency-backup-restored-");
  restoreProject(restored.project, backup);
  const restoredStore = new ProjectStore(restored.project);
  try {
    assert.deepEqual(restoredStore.dependencies(), expected);
    assert.deepEqual(restoredStore.dependencyImpact(["A"]), {
      revision: expected.revision,
      changedNodes: [{ id: "A", title: "Synthetic task A", state: "planned" }],
      impactedNodes: [
        { id: "B", title: "Synthetic task B", state: "planned" },
        { id: "C", title: "Synthetic task C", state: "planned" },
      ],
    });
  } finally {
    restoredStore.close();
  }

  const future = join(files, "future.sqlite");
  copyFileSync(backup, future);
  let db = new DatabaseSync(future);
  db.prepare("UPDATE pm_project_dependency_schema SET version = 99 WHERE id = 1").run();
  db.close();
  assertThrowsCode(() => checkBackup(future), "UNSUPPORTED_SCHEMA_VERSION");
  const futureRestore = freshProject(t, "pm-dependency-future-restore-");
  assertThrowsCode(
    () => restoreProject(futureRestore.project, future),
    "UNSUPPORTED_SCHEMA_VERSION",
  );
  const futureSource = copyDatabaseIntoProject(
    t,
    future,
    "pm-dependency-future-backup-source-",
  );
  const futureOut = join(files, "future-out.sqlite");
  assertThrowsCode(
    () => backupProject(futureSource.project, { out: futureOut }),
    "UNSUPPORTED_SCHEMA_VERSION",
  );
  assert.equal(existsSync(futureOut), false);

  const cyclic = join(files, "cyclic.sqlite");
  copyFileSync(backup, cyclic);
  db = new DatabaseSync(cyclic);
  db.prepare(`
    INSERT INTO pm_project_dependency_edges
      (prerequisite_id, dependent_id, input_id, added_revision)
    VALUES ('C', 'A', 'O-BACKUP', ?)
  `).run(expected.revision);
  db.close();
  assertThrowsCode(() => checkBackup(cyclic), "INVALID_BACKUP");
  const cyclicRestore = freshProject(t, "pm-dependency-cyclic-restore-");
  assertThrowsCode(
    () => restoreProject(cyclicRestore.project, cyclic),
    "INVALID_BACKUP",
  );
  const cyclicSource = copyDatabaseIntoProject(
    t,
    cyclic,
    "pm-dependency-cyclic-backup-source-",
  );
  const cyclicOut = join(files, "cyclic-out.sqlite");
  assertThrowsCode(
    () => backupProject(cyclicSource.project, { out: cyclicOut }),
    "INVALID_BACKUP",
  );
  assert.equal(existsSync(cyclicOut), false);
});
