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

function freshProject(t, prefix = "pm-intake-store-acceptance-") {
  const root = temporaryRoot(t, prefix);
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  return { root, project };
}

function initializeProject(t, prefix = "pm-intake-store-acceptance-") {
  const fixture = freshProject(t, prefix);
  ProjectStore.initialize(fixture.project, {
    name: "Synthetic intake-store acceptance project",
    objective: "Exercise only the frozen T-056 intake contract",
  });
  return fixture;
}

function initializeEncodedProject(t, encoding, prefix) {
  const fixture = freshProject(t, prefix);
  mkdirSync(join(fixture.project, ".pm"));
  const db = new DatabaseSync(projectDatabasePath(fixture.project));
  db.exec(`
    PRAGMA encoding = '${encoding}';
    CREATE TABLE synthetic_encoding_anchor (value TEXT);
  `);
  db.close();
  ProjectStore.initialize(fixture.project, {
    name: `Synthetic ${encoding} intake-store acceptance project`,
    objective: "Verify intake reasons use ordinary SQLite TEXT",
  });
  return fixture;
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "independent-intake-store-tester",
    reason: "exercise frozen T-056 acceptance behavior",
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
    source: "synthetic T-056 acceptance source",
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
  reason = `Synthetic ${disposition} disposition for ${requestId}`,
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

function ownerSet(nodeId, owner, inputId) {
  return { op: "owner.set", nodeId, owner, inputId };
}

function ownerClear(nodeId, inputId, reason = "Synthetic owner clear") {
  return { op: "owner.clear", nodeId, inputId, reason };
}

function propose(id, nodeId, points, rationale = `Synthetic estimate ${id}`) {
  return { op: "workload.propose", id, nodeId, points, rationale };
}

function confirm(id, inputId) {
  return { op: "workload.confirm", id, inputId };
}

function dependencyAdd(prerequisiteId, dependentId, inputId) {
  return { op: "dependency.add", prerequisiteId, dependentId, inputId };
}

function dependencyRemove(
  prerequisiteId,
  dependentId,
  inputId,
  reason = "Synthetic dependency replacement",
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

function assertThrowsCode(operation, code, label = code) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, code, `${label}: error code`);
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

function asciiIdentifierKey(name) {
  let result = "";
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    result +=
      code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : name[index];
  }
  return result;
}

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function intakeTableNames(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name)
      .filter((name) =>
        asciiIdentifierKey(name).startsWith("pm_project_intake"),
      );
  } finally {
    db.close();
  }
}

function intakeRows(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const table = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pm_project_intake' COLLATE NOCASE",
      )
      .get();
    if (!table) return [];
    return db
      .prepare(`
        SELECT request_id, disposition, reason, input_id, set_revision
        FROM ${quoteIdentifier(table.name)}
        ORDER BY request_id
      `)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

function intakeNodeRows(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const table = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pm_project_intake_nodes' COLLATE NOCASE",
      )
      .get();
    if (!table) return [];
    return db
      .prepare(`
        SELECT request_id, node_id
        FROM ${quoteIdentifier(table.name)}
        ORDER BY request_id, node_id
      `)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

function extensionSnapshot(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const readIfPresent = (table, orderBy) => {
      const present = db
        .prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(table);
      if (!present) return null;
      return db
        .prepare(`SELECT * FROM ${quoteIdentifier(table)} ${orderBy}`)
        .all()
        .map((row) => ({ ...row }));
    };
    return {
      inputs: readIfPresent("pm_project_inputs", "ORDER BY id"),
      nodes: readIfPresent("pm_project_nodes", "ORDER BY id"),
      nodeQuestions: readIfPresent(
        "pm_project_node_questions",
        "ORDER BY node_id, position",
      ),
      workloadSchema: readIfPresent(
        "pm_project_workload_schema",
        "ORDER BY id",
      ),
      workloadProposals: readIfPresent(
        "pm_project_workload_proposals",
        "ORDER BY id",
      ),
      dependencySchema: readIfPresent(
        "pm_project_dependency_schema",
        "ORDER BY id",
      ),
      dependencyEdges: readIfPresent(
        "pm_project_dependency_edges",
        "ORDER BY prerequisite_id, dependent_id",
      ),
      ownerSchema: readIfPresent("pm_project_owner_schema", "ORDER BY id"),
      owners: readIfPresent("pm_project_owners", "ORDER BY node_id"),
      unrelated: readIfPresent(
        "synthetic_unrelated_intake_data",
        "ORDER BY id",
      ),
    };
  } finally {
    db.close();
  }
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

function createBaseCorruptionFixture(t, prefix) {
  const fixture = initializeProject(t, prefix);
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-CORRUPT", "user"),
      input("U-OTHER", "user"),
      input("O-CORRUPT", "observation"),
      node("A-CORRUPT"),
      node("B-CORRUPT"),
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

function withoutRevision(value) {
  const { revision: _revision, ...rest } = value;
  return rest;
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
        process.send({ type: "failure", code: error?.code ?? null }, () => process.disconnect());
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
        `intake worker exited before reporting (${code}/${signal}): ${stderr}`,
      );
      readyReject(error);
      resultReject(error);
    }
  });
  ready.catch(() => {});
  result.catch(() => {});
  return { child, ready, result };
}

function insertIntakeRow(
  db,
  {
    requestId = "U-CORRUPT",
    disposition = "pending",
    reason = "valid synthetic reason",
    inputId = "U-CORRUPT",
    setRevision = 2,
  } = {},
) {
  db.prepare(`
    INSERT INTO pm_project_intake (
      request_id, disposition, reason, input_id, set_revision
    ) VALUES (?, ?, ?, ?, ?)
  `).run(requestId, disposition, reason, inputId, setRevision);
}

test("unused intake storage stays absent and a read-only query reports every unrecorded user input", (t) => {
  const fixture = initializeProject(t, "pm-intake-optional-empty-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-Z", "user", "RAW-USER-TEXT-MUST-NOT-LEAK"),
      input("O-A", "observation"),
      input("U-A", "user"),
      node("N-A"),
      { op: "project.update", patch: { name: "Still no intake extension" } },
    ]);
    assert.deepEqual(intakeTableNames(fixture.project), []);
    const revision = store.info().revision;
    const history = store.history();
    const expected = {
      revision,
      disposition: null,
      counts: { pending: 0, accepted: 0, deferred: 0, unrecorded: 2 },
      items: [],
      unrecorded: ["U-A", "U-Z"],
    };
    assert.deepEqual(store.intake(), expected);
    assert.deepEqual(store.intake({}), expected);
    assert.deepEqual(store.intake({ disposition: "pending" }), {
      ...expected,
      disposition: "pending",
      unrecorded: [],
    });
    assert.equal(JSON.stringify(expected).includes("RAW-USER-TEXT-MUST-NOT-LEAK"), false);
    assert.equal(store.info().revision, revision);
    assert.deepEqual(store.history(), history);
    assert.deepEqual(intakeTableNames(fixture.project), []);
  } finally {
    store.close();
  }
});

test("intake.set has closed required fields, strict dispositions, dense unique node sets, and workload-style reasons", (t) => {
  const fixture = initializeProject(t, "pm-intake-validation-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [input("U-REQUEST"), node("N-BASE")]);
    const pristineRevision = store.info().revision;
    const valid = intakeSet(
      "U-REQUEST",
      "accepted",
      ["N-BASE"],
      "U-REQUEST",
      "valid reason",
    );

    for (const key of [
      "op",
      "requestId",
      "disposition",
      "nodeIds",
      "reason",
      "inputId",
    ]) {
      const invalid = { ...valid };
      delete invalid[key];
      assertThrowsCode(
        () => applyNext(store, [invalid]),
        "INVALID_ARGUMENT",
        `intake.set missing ${key}`,
      );
    }

    const sparse = ["N-BASE", "N-GAP"];
    delete sparse[1];
    const extraArray = ["N-BASE"];
    extraArray.extra = true;
    const symbolArray = ["N-BASE"];
    symbolArray[Symbol("hidden")] = true;
    const invalidChanges = [
      { ...valid, extra: true },
      { ...valid, requestId: "bad id" },
      { ...valid, inputId: "bad id" },
      { ...valid, disposition: "unknown" },
      { ...valid, disposition: " accepted " },
      { ...valid, disposition: 1 },
      { ...valid, nodeIds: null },
      { ...valid, nodeIds: "N-BASE" },
      { ...valid, nodeIds: sparse },
      { ...valid, nodeIds: extraArray },
      { ...valid, nodeIds: symbolArray },
      { ...valid, nodeIds: ["N-BASE", "N-BASE"] },
      { ...valid, nodeIds: ["bad id"] },
      intakeSet("U-REQUEST", "accepted", []),
      intakeSet("U-REQUEST", "pending", ["N-BASE"]),
      intakeSet("U-REQUEST", "deferred", ["N-BASE"]),
      { ...valid, reason: "" },
      { ...valid, reason: " \n\t " },
      { ...valid, reason: "contains\0nul" },
      { ...valid, reason: "\uD800" },
      { ...valid, reason: "\uDC00" },
      { ...valid, reason: "x".repeat(4001) },
      { ...valid, reason: 1 },
      { ...valid, nodeIds: Array.from({ length: 101 }, (_, index) => `N${index}`) },
    ];
    for (const invalid of invalidChanges) {
      assertThrowsCode(
        () => applyNext(store, [invalid]),
        "INVALID_ARGUMENT",
        `invalid intake change ${JSON.stringify(invalid)}`,
      );
    }

    const accessor = { ...valid };
    let getterCalls = 0;
    Object.defineProperty(accessor, "reason", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "must not be read";
      },
    });
    assertThrowsCode(
      () => applyNext(store, [accessor]),
      "INVALID_ARGUMENT",
      "intake accessor",
    );
    assert.equal(getterCalls, 0);

    const symbolChange = { ...valid };
    symbolChange[Symbol("hidden")] = "not ignored";
    assertThrowsCode(
      () => applyNext(store, [symbolChange]),
      "INVALID_ARGUMENT",
      "intake symbol property",
    );
    assert.equal(store.info().revision, pristineRevision);
    assert.deepEqual(intakeTableNames(fixture.project), []);

    const hundredNodes = Array.from({ length: 100 }, (_, index) =>
      `N${String(index).padStart(3, "0")}`,
    );
    applyNext(store, [
      ...hundredNodes.map((id) => node(id)),
      intakeSet(
        "U-REQUEST",
        "accepted",
        hundredNodes,
        "U-REQUEST",
        `  ${"r".repeat(4000)}  `,
      ),
    ]);
    const result = store.intake();
    assert.equal(result.items[0].reason, "r".repeat(4000));
    assert.deepEqual(
      result.items[0].nodes.map(({ id }) => id),
      hundredNodes,
    );
  } finally {
    store.close();
  }
});

test("UTF-16LE and UTF-16BE intake reasons read back, conflict when repeated, and survive backup restore", (t) => {
  for (const encoding of ["UTF-16le", "UTF-16be"]) {
    const source = initializeEncodedProject(
      t,
      encoding,
      `pm-intake-acceptance-${encoding.toLowerCase()}-`,
    );
    const reason = `ordinary ${encoding} TEXT 中文 🙂`;
    const change = intakeSet("U-ENCODED", "pending", [], "U-ENCODED", reason);
    const sourceStore = new ProjectStore(source.project);
    let expected;
    try {
      sourceStore.apply(batch(1, [input("U-ENCODED"), change]));
      expected = sourceStore.intake();
      assert.equal(expected.items[0].reason, reason, `${encoding} read back`);
      assertThrowsCode(
        () => sourceStore.apply(batch(2, [change])),
        "CONFLICT",
        `${encoding} identical disposition`,
      );
      assert.equal(sourceStore.info().revision, 2, `${encoding} conflict rollback`);
    } finally {
      sourceStore.close();
    }

    const sourceDb = new DatabaseSync(projectDatabasePath(source.project), {
      readOnly: true,
    });
    try {
      assert.equal(
        Object.values(sourceDb.prepare("PRAGMA encoding").get())[0],
        encoding,
      );
      assert.deepEqual(
        {
          ...sourceDb
            .prepare(
              "SELECT typeof(reason) AS storageClass, reason FROM pm_project_intake",
            )
            .get(),
        },
        { storageClass: "text", reason },
      );
    } finally {
      sourceDb.close();
    }

    const backup = join(source.root, `${encoding}-intake.sqlite`);
    assert.equal(backupProject(source.project, { out: backup }).out, backup);
    assert.equal(checkBackup(backup).revision, 2);
    const restored = freshProject(
      t,
      `pm-intake-acceptance-${encoding.toLowerCase()}-restored-`,
    );
    restoreProject(restored.project, backup);
    const restoredStore = new ProjectStore(restored.project);
    try {
      assert.deepEqual(restoredStore.intake(), expected);
    } finally {
      restoredStore.close();
    }
  }
});

test("first set creates the exact optional schema; replacement, set semantics, audit normalization, and later node state changes are visible", (t) => {
  const fixture = initializeProject(t, "pm-intake-storage-lifecycle-");
  const store = new ProjectStore(fixture.project);
  try {
    const firstChanges = [
      input("U-REQUEST", "user", "Original request text is read only through input"),
      node("Z-NODE", { state: "cancelled" }),
      node("A-NODE", {
        state: "done",
        acceptance: "Accepted synthetic completed node",
        evidence: "Verified synthetic completed node",
      }),
      node("M-NODE"),
      intakeSet(
        "U-REQUEST",
        "accepted",
        ["Z-NODE", "A-NODE", "M-NODE"],
        "U-REQUEST",
        "  accepted into the synthetic plan  ",
      ),
    ];
    assert.deepEqual(store.apply(batch(1, firstChanges)), {
      revision: 2,
      applied: 5,
    });
    assert.deepEqual(intakeTableNames(fixture.project), [
      "pm_project_intake",
      "pm_project_intake_nodes",
      "pm_project_intake_schema",
    ]);

    const db = new DatabaseSync(projectDatabasePath(fixture.project));
    try {
      assert.equal(
        db.prepare("SELECT version FROM pm_project_schema WHERE id = 1").get()
          .version,
        1,
      );
      assert.deepEqual(
        db.prepare("PRAGMA table_info(pm_project_intake_schema)").all()
          .map(({ name }) => name),
        ["id", "version"],
      );
      const intakeColumns = db.prepare("PRAGMA table_info(pm_project_intake)").all();
      assert.deepEqual(intakeColumns.map(({ name }) => name), [
        "request_id",
        "disposition",
        "reason",
        "input_id",
        "set_revision",
      ]);
      assert.deepEqual(
        intakeColumns.filter(({ pk }) => pk > 0).map(({ name, pk }) => ({ name, pk })),
        [{ name: "request_id", pk: 1 }],
      );
      const nodeColumns = db
        .prepare("PRAGMA table_info(pm_project_intake_nodes)")
        .all();
      assert.deepEqual(nodeColumns.map(({ name }) => name), [
        "request_id",
        "node_id",
      ]);
      assert.deepEqual(
        nodeColumns.filter(({ pk }) => pk > 0).map(({ name, pk }) => ({ name, pk })),
        [
          { name: "request_id", pk: 1 },
          { name: "node_id", pk: 2 },
        ],
      );
      assert.deepEqual(
        db.prepare("PRAGMA foreign_key_list(pm_project_intake)").all()
          .map(({ table, from, to }) => `${from}->${table}.${to}`)
          .sort(),
        [
          "input_id->pm_project_inputs.id",
          "request_id->pm_project_inputs.id",
        ],
      );
      assert.deepEqual(
        db.prepare("PRAGMA foreign_key_list(pm_project_intake_nodes)").all()
          .map(({ table, from, to }) => `${from}->${table}.${to}`)
          .sort(),
        [
          "node_id->pm_project_nodes.id",
          "request_id->pm_project_intake.request_id",
        ],
      );
      assert.deepEqual(
        db.prepare("SELECT id, version FROM pm_project_intake_schema").all()
          .map((row) => ({ ...row })),
        [{ id: 1, version: 1 }],
      );
    } finally {
      db.close();
    }

    assert.deepEqual(intakeRows(fixture.project), [
      {
        request_id: "U-REQUEST",
        disposition: "accepted",
        reason: "accepted into the synthetic plan",
        input_id: "U-REQUEST",
        set_revision: 2,
      },
    ]);
    assert.deepEqual(intakeNodeRows(fixture.project), [
      { request_id: "U-REQUEST", node_id: "A-NODE" },
      { request_id: "U-REQUEST", node_id: "M-NODE" },
      { request_id: "U-REQUEST", node_id: "Z-NODE" },
    ]);
    assert.deepEqual(store.intake(), {
      revision: 2,
      disposition: null,
      counts: { pending: 0, accepted: 1, deferred: 0, unrecorded: 0 },
      items: [
        {
          requestId: "U-REQUEST",
          disposition: "accepted",
          reason: "accepted into the synthetic plan",
          inputId: "U-REQUEST",
          setRevision: 2,
          nodes: [
            { id: "A-NODE", title: "Synthetic task A-NODE", state: "done" },
            { id: "M-NODE", title: "Synthetic task M-NODE", state: "planned" },
            { id: "Z-NODE", title: "Synthetic task Z-NODE", state: "cancelled" },
          ],
        },
      ],
      unrecorded: [],
    });

    const latest = store.history({ after: 1, limit: 1 })[0].changes.at(-1);
    exactKeys(
      latest,
      ["op", "requestId", "disposition", "nodeIds", "reason", "inputId"],
      "intake history change",
    );
    assert.equal(latest.reason, "accepted into the synthetic plan");
    assert.deepEqual([...latest.nodeIds].sort(), ["A-NODE", "M-NODE", "Z-NODE"]);

    assertThrowsCode(
      () =>
        applyNext(store, [
          intakeSet(
            "U-REQUEST",
            "accepted",
            ["M-NODE", "Z-NODE", "A-NODE"],
            "U-REQUEST",
            " accepted into the synthetic plan ",
          ),
        ]),
      "CONFLICT",
      "same normalized disposition with reordered node set",
    );

    applyNext(store, [
      { op: "node.update", id: "M-NODE", patch: { state: "cancelled" } },
    ]);
    const afterCancellation = store.intake();
    assert.equal(afterCancellation.items[0].setRevision, 2);
    assert.equal(
      afterCancellation.items[0].nodes.find(({ id }) => id === "M-NODE").state,
      "cancelled",
    );

    applyNext(store, [
      input("U-DISPOSITION", "user"),
      intakeSet(
        "U-REQUEST",
        "deferred",
        [],
        "U-DISPOSITION",
        "  wait for a later synthetic decision  ",
      ),
    ]);
    assert.deepEqual(intakeRows(fixture.project), [
      {
        request_id: "U-REQUEST",
        disposition: "deferred",
        reason: "wait for a later synthetic decision",
        input_id: "U-DISPOSITION",
        set_revision: 4,
      },
    ]);
    assert.deepEqual(intakeNodeRows(fixture.project), []);
    assert.deepEqual(store.intake(), {
      revision: 4,
      disposition: null,
      counts: { pending: 0, accepted: 0, deferred: 1, unrecorded: 1 },
      items: [
        {
          requestId: "U-REQUEST",
          disposition: "deferred",
          reason: "wait for a later synthetic decision",
          inputId: "U-DISPOSITION",
          setRevision: 4,
          nodes: [],
        },
      ],
      unrecorded: ["U-DISPOSITION"],
    });
  } finally {
    store.close();
  }
});

test("reference order, user-source rules, later failures, and audit failures roll back the entire intake batch including first DDL", (t) => {
  const fixture = initializeProject(t, "pm-intake-atomic-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-VALID", "user"),
      input("O-INVALID", "observation"),
      node("A"),
      node("B"),
    ]);
    const pristineRevision = store.info().revision;
    const pristineHistory = store.history();

    const cases = [
      [
        "request must precede intake.set",
        [intakeSet("U-LATE", "pending", [], "U-VALID"), input("U-LATE")],
        "NOT_FOUND",
      ],
      [
        "input must precede intake.set",
        [intakeSet("U-VALID", "pending", [], "U-LATE"), input("U-LATE")],
        "NOT_FOUND",
      ],
      [
        "node must precede intake.set",
        [intakeSet("U-VALID", "accepted", ["N-LATE"]), node("N-LATE")],
        "NOT_FOUND",
      ],
      [
        "missing request",
        [intakeSet("U-MISSING", "pending", [], "U-VALID")],
        "NOT_FOUND",
      ],
      [
        "missing decision input",
        [intakeSet("U-VALID", "pending", [], "U-MISSING")],
        "NOT_FOUND",
      ],
      [
        "missing accepted node",
        [intakeSet("U-VALID", "accepted", ["MISSING"], "U-VALID")],
        "NOT_FOUND",
      ],
      [
        "request is observation",
        [intakeSet("O-INVALID", "pending", [], "U-VALID")],
        "INVALID_STATE",
      ],
      [
        "decision input is observation",
        [intakeSet("U-VALID", "pending", [], "O-INVALID")],
        "INVALID_STATE",
      ],
      [
        "later failure after first intake DDL",
        [
          intakeSet("U-VALID", "accepted", ["A"], "U-VALID"),
          node("NEVER", { inputId: "U-MISSING" }),
        ],
        "NOT_FOUND",
      ],
    ];
    for (const [label, changes, code] of cases) {
      assertThrowsCode(() => applyNext(store, changes), code, label);
    }
    assert.equal(store.info().revision, pristineRevision);
    assert.deepEqual(store.history(), pristineHistory);
    assert.deepEqual(intakeTableNames(fixture.project), []);

    applyNext(store, [
      input("U-SAME-BATCH", "user"),
      node("N-SAME-BATCH"),
      intakeSet(
        "U-SAME-BATCH",
        "accepted",
        ["N-SAME-BATCH"],
        "U-SAME-BATCH",
      ),
    ]);
    const assignedRevision = store.info().revision;
    const assignedHistory = store.history();
    const assignedRows = intakeRows(fixture.project);
    const assignedNodes = intakeNodeRows(fixture.project);
    assertThrowsCode(
      () =>
        applyNext(store, [
          intakeSet("U-SAME-BATCH", "deferred", [], "U-VALID", "temporary"),
          node("NEVER-REPLACE", { inputId: "U-MISSING" }),
        ]),
      "NOT_FOUND",
      "failed replacement rollback",
    );
    assert.equal(store.info().revision, assignedRevision);
    assert.deepEqual(store.history(), assignedHistory);
    assert.deepEqual(intakeRows(fixture.project), assignedRows);
    assert.deepEqual(intakeNodeRows(fixture.project), assignedNodes);
  } finally {
    store.close();
  }

  const audit = initializeProject(t, "pm-intake-audit-rollback-");
  const setup = new ProjectStore(audit.project);
  applyNext(setup, [input("U-AUDIT"), node("N-AUDIT")]);
  const before = setup.info();
  const historyBefore = setup.history();
  setup.close();
  const db = new DatabaseSync(projectDatabasePath(audit.project));
  db.exec(`
    CREATE TRIGGER pm_intake_acceptance_fail_history
    BEFORE INSERT ON pm_project_history
    BEGIN
      SELECT RAISE(ABORT, 'forced synthetic intake audit failure');
    END
  `);
  db.close();
  const audited = new ProjectStore(audit.project);
  try {
    assert.throws(() =>
      applyNext(audited, [
        intakeSet("U-AUDIT", "accepted", ["N-AUDIT"], "U-AUDIT"),
      ]),
    );
    assert.deepEqual(audited.info(), before);
    assert.deepEqual(audited.history(), historyBefore);
    assert.deepEqual(intakeTableNames(audit.project), []);
  } finally {
    audited.close();
  }
});

test("intake query returns exact fields, deterministic sorting, whole-database counts, filters, and unrecorded user IDs without input text", (t) => {
  const fixture = initializeProject(t, "pm-intake-query-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-E", "user", "RAW-E-MUST-NOT-LEAK"),
      input("U-C", "user", "RAW-C-MUST-NOT-LEAK"),
      input("O-A", "observation", "RAW-O-MUST-NOT-LEAK"),
      input("U-A", "user", "RAW-A-MUST-NOT-LEAK"),
      input("U-D", "user", "RAW-D-MUST-NOT-LEAK"),
      input("U-B", "user", "RAW-B-MUST-NOT-LEAK"),
      node("N-Z", { title: "中文 Z", state: "blocked" }),
      node("N-A", { title: "中文 A", state: "in_progress", acceptance: "Ready" }),
      intakeSet("U-C", "pending", [], "U-C", "pending reason"),
      intakeSet("U-A", "accepted", ["N-Z", "N-A"], "U-D", "accepted reason"),
      intakeSet("U-B", "deferred", [], "U-B", "deferred reason"),
    ]);
    const revision = store.info().revision;
    const result = store.intake();
    exactKeys(
      result,
      ["revision", "disposition", "counts", "items", "unrecorded"],
      "intake result",
    );
    exactKeys(
      result.counts,
      ["pending", "accepted", "deferred", "unrecorded"],
      "intake counts",
    );
    assert.deepEqual(result, {
      revision,
      disposition: null,
      counts: { pending: 1, accepted: 1, deferred: 1, unrecorded: 2 },
      items: [
        {
          requestId: "U-A",
          disposition: "accepted",
          reason: "accepted reason",
          inputId: "U-D",
          setRevision: revision,
          nodes: [
            { id: "N-A", title: "中文 A", state: "in_progress" },
            { id: "N-Z", title: "中文 Z", state: "blocked" },
          ],
        },
        {
          requestId: "U-B",
          disposition: "deferred",
          reason: "deferred reason",
          inputId: "U-B",
          setRevision: revision,
          nodes: [],
        },
        {
          requestId: "U-C",
          disposition: "pending",
          reason: "pending reason",
          inputId: "U-C",
          setRevision: revision,
          nodes: [],
        },
      ],
      unrecorded: ["U-D", "U-E"],
    });
    for (const item of result.items) {
      exactKeys(
        item,
        ["requestId", "disposition", "reason", "inputId", "setRevision", "nodes"],
        `intake item ${item.requestId}`,
      );
      for (const entry of item.nodes) {
        exactKeys(entry, ["id", "title", "state"], `intake node ${entry.id}`);
      }
    }
    const serialized = JSON.stringify(result);
    for (const secret of ["RAW-A", "RAW-B", "RAW-C", "RAW-D", "RAW-E", "RAW-O"]) {
      assert.equal(serialized.includes(secret), false, `${secret} leaked`);
    }

    for (const disposition of ["pending", "accepted", "deferred"]) {
      const filtered = store.intake({ disposition });
      assert.equal(filtered.revision, revision);
      assert.equal(filtered.disposition, disposition);
      assert.deepEqual(filtered.counts, result.counts);
      assert.deepEqual(
        filtered.items,
        result.items.filter((item) => item.disposition === disposition),
      );
      assert.deepEqual(filtered.unrecorded, []);
    }
  } finally {
    store.close();
  }
});

test("ProjectStore.intake has strict options and follows the normal CLOSED contract", (t) => {
  const fixture = initializeProject(t, "pm-intake-options-");
  const store = new ProjectStore(fixture.project);
  for (const invalid of [
    null,
    [],
    { extra: true },
    { disposition: 1 },
    { disposition: "unknown" },
    { disposition: " pending " },
    { disposition: undefined },
  ]) {
    assertThrowsCode(
      () => store.intake(invalid),
      "INVALID_ARGUMENT",
      `invalid intake options ${String(invalid)}`,
    );
  }
  assert.deepEqual(store.intake(), store.intake({}));
  store.close();
  store.close();
  assertThrowsCode(() => store.intake(), "CLOSED", "closed intake store");
});

test("intake CLI is strict, prevalidates apply files, supports Unicode paths, emits exact JSON, and help adds only the intake key", (t) => {
  const absent = freshProject(t, "pm-intake-cli-absent-");
  const invalidFile = writeJson(
    absent.root,
    "invalid intake batch.json",
    batch(1, [
      {
        ...intakeSet("U-CLI", "pending", [], "U-CLI"),
        privateToken: "intake-cli-secret-MUST-NOT-LEAK",
      },
    ]),
  );
  const invalidApply = runProjectCli([
    "apply",
    "--project",
    absent.project,
    "--file",
    invalidFile,
  ]);
  const invalidPayload = assertCliFailure(
    invalidApply,
    "INVALID_ARGUMENT",
    "invalid intake apply",
  );
  assert.equal(
    JSON.stringify(invalidPayload).includes("intake-cli-secret-MUST-NOT-LEAK"),
    false,
  );
  assert.equal(existsSync(join(absent.project, ".pm")), false);

  const validFile = writeJson(
    absent.root,
    "valid intake batch.json",
    batch(1, [intakeSet("U-CLI", "pending", [], "U-CLI")]),
  );
  assertCliFailure(
    runProjectCli([
      "apply",
      "--project",
      absent.project,
      "--file",
      validFile,
    ]),
    "NOT_INITIALIZED",
    "valid intake apply against absent project",
  );
  assert.equal(existsSync(join(absent.project, ".pm")), false);
  assertCliFailure(
    runProjectCli(["intake", "--project", absent.project]),
    "NOT_INITIALIZED",
    "intake absent project",
  );
  assert.equal(existsSync(join(absent.project, ".pm")), false);

  const strictCases = [
    ["intake missing project", ["intake"]],
    [
      "intake disposition missing value",
      ["intake", "--project", absent.project, "--disposition"],
    ],
    [
      "intake duplicate disposition",
      [
        "intake",
        "--project",
        absent.project,
        "--disposition",
        "pending",
        "--disposition",
        "pending",
      ],
    ],
    [
      "intake invalid disposition",
      ["intake", "--project", absent.project, "--disposition", "unknown"],
    ],
    ["intake unknown option", ["intake", "--project", absent.project, "--id", "U"]],
    ["intake positional", ["intake", "--project", absent.project, "extra"]],
  ];
  for (const [label, args] of strictCases) {
    assertCliFailure(runProjectCli(args), "INVALID_ARGUMENT", label);
  }
  assert.equal(existsSync(join(absent.project, ".pm")), false);

  const fixture = freshProject(t, "pm-intake-cli-unicode-");
  const initialized = runProjectCli([
    "init",
    "--project",
    fixture.project,
    "--name",
    "中文收件处置项目",
    "--objective",
    "合成 intake CLI 验收",
  ]);
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.equal(initialized.stderr, "");
  const initializedPayload = parseSingleJsonLine(
    initialized.stdout,
    "intake CLI init",
  );
  exactKeys(
    initializedPayload,
    ["id", "name", "objective", "revision", "createdAt", "updatedAt", "dbPath", "gitIgnored"],
    "intake CLI init",
  );
  assert.equal(initializedPayload.revision, 1);

  const applyPath = writeJson(
    fixture.root,
    "收件处置 批次.json",
    batch(1, [
      input("U-CLI", "user", "用户原始需求不应出现在 intake 查询中"),
      node("N-CLI", { title: "中文 任务" }),
      intakeSet(
        "U-CLI",
        "accepted",
        ["N-CLI"],
        "U-CLI",
        "  已纳入合成任务  ",
      ),
    ]),
  );
  assertCliSuccess(
    runProjectCli(["apply", "--project", fixture.project, "--file", applyPath]),
    { revision: 2, applied: 3 },
    "intake CLI apply",
  );
  const expected = {
    revision: 2,
    disposition: null,
    counts: { pending: 0, accepted: 1, deferred: 0, unrecorded: 0 },
    items: [
      {
        requestId: "U-CLI",
        disposition: "accepted",
        reason: "已纳入合成任务",
        inputId: "U-CLI",
        setRevision: 2,
        nodes: [{ id: "N-CLI", title: "中文 任务", state: "planned" }],
      },
    ],
    unrecorded: [],
  };
  assertCliSuccess(
    runProjectCli(["intake", "--project", fixture.project]),
    expected,
    "intake CLI query",
  );
  assertCliSuccess(
    runProjectCli([
      "intake",
      "--project",
      fixture.project,
      "--disposition",
      "accepted",
    ]),
    { ...expected, disposition: "accepted" },
    "intake CLI disposition filter",
  );
  assertCliSuccess(
    runProjectCli([
      "intake",
      "--project",
      fixture.project,
      "--disposition",
      "pending",
    ]),
    { ...expected, disposition: "pending", items: [], unrecorded: [] },
    "intake CLI empty filter",
  );

  const helpResult = runProjectCli(["--help"]);
  assert.equal(helpResult.status, 0, helpResult.stderr);
  assert.equal(helpResult.stderr, "");
  const help = parseSingleJsonLine(helpResult.stdout, "intake CLI help");
  assert.deepEqual(Object.keys(help).sort(), ["commands", "examples", "usage"]);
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
  assert.deepEqual(help.examples, {
    dependencies:
      "node src/project-cli.js dependencies --project /path/to/project --file /path/to/dependency-graph.json",
    impact:
      "node src/project-cli.js impact --project /path/to/project --file /path/to/dependency-graph.json --changed BUILD,TEST",
  });
});

test("intake writes preserve base, workload, dependency, owner, and unrelated data; progress changes only revision; later extension writes preserve intake", (t) => {
  const fixture = initializeProject(t, "pm-intake-coexist-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-COEXIST", "user"),
      input("O-COEXIST", "observation"),
      node("A-COEXIST", {
        state: "done",
        acceptance: "Accepted A",
        evidence: "Verified A",
      }),
      node("B-COEXIST"),
      propose("W-A-COEXIST", "A-COEXIST", 2),
      confirm("W-A-COEXIST", "U-COEXIST"),
      propose("W-B-COEXIST", "B-COEXIST", 3),
      confirm("W-B-COEXIST", "U-COEXIST"),
      dependencyAdd("A-COEXIST", "B-COEXIST", "O-COEXIST"),
      ownerSet("B-COEXIST", "Maintainer", "U-COEXIST"),
    ]);
  } finally {
    store.close();
  }

  let db = new DatabaseSync(projectDatabasePath(fixture.project));
  db.exec(`
    CREATE TABLE synthetic_unrelated_intake_data (
      id INTEGER PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT INTO synthetic_unrelated_intake_data (id, value)
    VALUES (1, 'keep intake writes isolated');
  `);
  db.close();

  const treeBefore = runProjectCli(["tree", "--project", fixture.project]).stdout;
  const inputBefore = runProjectCli([
    "input",
    "--project",
    fixture.project,
    "--id",
    "U-COEXIST",
  ]).stdout;
  const workloadBefore = runProjectCli([
    "workload",
    "--project",
    fixture.project,
    "--id",
    "B-COEXIST",
  ]).stdout;

  const intakeStore = new ProjectStore(fixture.project);
  try {
    const progressBefore = intakeStore.progress();
    const dependenciesBefore = intakeStore.dependencies();
    const ownersBefore = intakeStore.owners();
    const beforeIntake = extensionSnapshot(fixture.project);

    applyNext(intakeStore, [
      intakeSet(
        "U-COEXIST",
        "accepted",
        ["B-COEXIST", "A-COEXIST"],
        "U-COEXIST",
        "link request to existing synthetic work",
      ),
    ]);
    assert.deepEqual(extensionSnapshot(fixture.project), beforeIntake);
    assert.equal(
      runProjectCli(["tree", "--project", fixture.project]).stdout,
      treeBefore,
    );
    assert.equal(
      runProjectCli([
        "input",
        "--project",
        fixture.project,
        "--id",
        "U-COEXIST",
      ]).stdout,
      inputBefore,
    );
    assert.equal(
      runProjectCli([
        "workload",
        "--project",
        fixture.project,
        "--id",
        "B-COEXIST",
      ]).stdout,
      workloadBefore,
    );
    const tree = parseSingleJsonLine(treeBefore, "tree before intake");
    assert.equal(Object.hasOwn(tree[0], "disposition"), false);
    assert.equal(Object.hasOwn(tree[0], "intake"), false);

    const progressAfter = intakeStore.progress();
    assert.equal(progressAfter.revision, progressBefore.revision + 1);
    assert.deepEqual(withoutRevision(progressAfter), withoutRevision(progressBefore));
    const dependenciesAfter = intakeStore.dependencies();
    assert.equal(dependenciesAfter.revision, dependenciesBefore.revision + 1);
    assert.deepEqual(
      withoutRevision(dependenciesAfter),
      withoutRevision(dependenciesBefore),
    );
    const ownersAfter = intakeStore.owners();
    assert.equal(ownersAfter.revision, ownersBefore.revision + 1);
    assert.deepEqual(withoutRevision(ownersAfter), withoutRevision(ownersBefore));

    const intakeBeforeOtherExtensions = {
      rows: intakeRows(fixture.project),
      nodes: intakeNodeRows(fixture.project),
    };
    applyNext(intakeStore, [
      dependencyRemove(
        "A-COEXIST",
        "B-COEXIST",
        "U-COEXIST",
        "replace the synthetic dependency source",
      ),
      dependencyAdd("A-COEXIST", "B-COEXIST", "U-COEXIST"),
      ownerClear("B-COEXIST", "U-COEXIST", "replace owner assignment"),
      ownerSet("B-COEXIST", "Replacement", "U-COEXIST"),
      propose("W-B-PENDING", "B-COEXIST", 5),
    ]);
    assert.deepEqual(intakeRows(fixture.project), intakeBeforeOtherExtensions.rows);
    assert.deepEqual(intakeNodeRows(fixture.project), intakeBeforeOtherExtensions.nodes);
  } finally {
    intakeStore.close();
  }

  db = new DatabaseSync(projectDatabasePath(fixture.project));
  assert.equal(
    db.prepare("SELECT value FROM synthetic_unrelated_intake_data WHERE id = 1").get()
      .value,
    "keep intake writes isolated",
  );
  db.close();
});

test("stale instances and separate processes cannot overwrite an intake revision", { timeout: 30_000 }, async (t) => {
  const fixture = initializeProject(t, "pm-intake-stale-");
  const setup = new ProjectStore(fixture.project);
  applyNext(setup, [
    input("U-A", "user"),
    input("U-B", "user"),
    node("N-A"),
    node("N-B"),
  ]);
  setup.close();

  const first = new ProjectStore(fixture.project);
  const stale = new ProjectStore(fixture.project);
  try {
    assert.deepEqual(
      first.apply(
        batch(2, [intakeSet("U-A", "accepted", ["N-A"], "U-A", "first")]),
      ),
      { revision: 3, applied: 1 },
    );
    assertThrowsCode(
      () =>
        stale.apply(
          batch(2, [intakeSet("U-B", "accepted", ["N-B"], "U-B", "stale")]),
        ),
      "STALE_REVISION",
      "stale intake writer",
    );
    assert.deepEqual(first.intake().items.map(({ requestId }) => requestId), ["U-A"]);
  } finally {
    first.close();
    stale.close();
  }

  const race = initializeProject(t, "pm-intake-process-race-");
  const raceSetup = new ProjectStore(race.project);
  applyNext(raceSetup, [input("U-RACE"), node("N-RACE")]);
  const expectedRevision = raceSetup.info().revision;
  raceSetup.close();

  const workers = Array.from({ length: 4 }, (_, index) =>
    startApplyWorker(
      race.project,
      batch(expectedRevision, [
        intakeSet(
          "U-RACE",
          "accepted",
          ["N-RACE"],
          "U-RACE",
          `worker-${index + 1}`,
        ),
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

  const verify = new ProjectStore(race.project);
  try {
    const result = verify.intake();
    assert.equal(result.revision, expectedRevision + 1);
    assert.equal(result.items.length, 1);
    assert.match(result.items[0].reason, /^worker-[1-4]$/u);
    assert.equal(verify.history().length, expectedRevision + 1);
  } finally {
    verify.close();
  }
});

test("intake reads expose one consistent WAL snapshot while disposition and node data change together", { timeout: 30_000 }, async (t) => {
  const fixture = initializeProject(t, "pm-intake-snapshot-");
  const setup = new ProjectStore(fixture.project);
  applyNext(setup, [
    input("U-REQUEST", "user"),
    input("U-ON", "user"),
    input("U-OFF", "user"),
    node("N-SNAPSHOT", { title: "OFF-2", state: "planned" }),
    intakeSet(
      "U-REQUEST",
      "accepted",
      ["N-SNAPSHOT"],
      "U-OFF",
      "OFF",
    ),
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
          actor: "intake-snapshot-writer",
          reason: "toggle intake on",
          changes: [
            { op: "node.update", id: "N-SNAPSHOT", patch: { title: "ON-" + revision, state: "blocked" } },
            { op: "intake.set", requestId: "U-REQUEST", disposition: "accepted", nodeIds: ["N-SNAPSHOT"], reason: "ON", inputId: "U-ON" },
          ],
        });
        if (cycle === 0) process.send({ type: "started", revision });
        sleep(10);
        revision = store.info().revision + 1;
        store.apply({
          expectedRevision: revision - 1,
          actor: "intake-snapshot-writer",
          reason: "toggle intake off",
          changes: [
            { op: "node.update", id: "N-SNAPSHOT", patch: { title: "OFF-" + revision, state: "planned" } },
            { op: "intake.set", requestId: "U-REQUEST", disposition: "accepted", nodeIds: ["N-SNAPSHOT"], reason: "OFF", inputId: "U-OFF" },
          ],
        });
        sleep(10);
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
      const error = new Error(`intake snapshot writer failed with ${message.code}`);
      error.code = message.code;
      startedReject(error);
      doneReject(error);
    }
  });
  child.on("error", (error) => {
    startedReject(error);
    doneReject(error);
  });
  let completed = false;
  child.on("message", (message) => {
    if (message?.type === "done") completed = true;
  });
  // 用 close 而不是 exit：exit 可能早于最后的 IPC 消息送达（Windows 上常见）
  child.on("close", (code, signal) => {
    if (!completed || code !== 0 || signal !== null) {
      const error = new Error(
        `intake snapshot writer exited ${code}/${signal}: ${stderr}`,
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
  for (let index = 0; index < 300; index += 1) {
    const result = reader.intake();
    assert.equal(result.items.length, 1);
    const item = result.items[0];
    assert.equal(item.disposition, "accepted");
    assert.equal(item.setRevision, result.revision);
    assert.equal(item.nodes.length, 1);
    const entry = item.nodes[0];
    if (result.revision % 2 === 0) {
      evenSnapshots += 1;
      assert.equal(item.reason, "OFF");
      assert.equal(item.inputId, "U-OFF");
      assert.equal(entry.title, `OFF-${result.revision}`);
      assert.equal(entry.state, "planned");
    } else {
      oddSnapshots += 1;
      assert.equal(item.reason, "ON");
      assert.equal(item.inputId, "U-ON");
      assert.equal(entry.title, `ON-${result.revision}`);
      assert.equal(entry.state, "blocked");
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  }
  const completion = await done;
  assert.equal(completion.revision, 22);
  assert.ok(oddSnapshots > 0, "expected at least one committed odd intake snapshot");
  assert.ok(evenSnapshots > 0, "expected at least one committed even intake snapshot");
  const final = reader.intake();
  assert.equal(final.revision, 22);
  assert.equal(final.items[0].reason, "OFF");
  assert.equal(final.items[0].nodes[0].title, "OFF-22");
});

test("a manually created exact valid intake schema is accepted before corruption cases are exercised", (t) => {
  const fixture = createBaseCorruptionFixture(
    t,
    "pm-intake-valid-corruption-fixture-",
  );
  const db = new DatabaseSync(projectDatabasePath(fixture.project));
  createExactIntakeTables(db);
  insertIntakeRow(db, {
    requestId: "U-CORRUPT",
    disposition: "accepted",
    reason: "valid stored disposition",
    inputId: "U-OTHER",
  });
  db.prepare(`
    INSERT INTO pm_project_intake_nodes (request_id, node_id)
    VALUES ('U-CORRUPT', 'A-CORRUPT')
  `).run();
  db.close();

  const store = new ProjectStore(fixture.project);
  try {
    assert.deepEqual(store.intake(), {
      revision: 2,
      disposition: null,
      counts: { pending: 0, accepted: 1, deferred: 0, unrecorded: 1 },
      items: [
        {
          requestId: "U-CORRUPT",
          disposition: "accepted",
          reason: "valid stored disposition",
          inputId: "U-OTHER",
          setRevision: 2,
          nodes: [
            {
              id: "A-CORRUPT",
              title: "Synthetic task A-CORRUPT",
              state: "planned",
            },
          ],
        },
      ],
      unrecorded: ["U-OTHER"],
    });
  } finally {
    store.close();
  }
});

test("future intake schemas are rejected on open, pre-opened reads and writes, and initialization without repair", (t) => {
  const future = createBaseCorruptionFixture(t, "pm-intake-future-open-");
  let db = new DatabaseSync(projectDatabasePath(future.project));
  createExactIntakeTables(db, 99);
  db.close();
  assertThrowsCode(() => {
    const invalidStore = new ProjectStore(future.project);
    invalidStore.close();
  }, "UNSUPPORTED_SCHEMA_VERSION", "future intake schema open");
  db = new DatabaseSync(projectDatabasePath(future.project));
  assert.equal(
    db.prepare("SELECT version FROM pm_project_intake_schema WHERE id = 1").get()
      .version,
    99,
  );
  db.close();

  const preopenedFixture = initializeProject(t, "pm-intake-future-preopened-");
  const preopened = new ProjectStore(preopenedFixture.project);
  db = new DatabaseSync(projectDatabasePath(preopenedFixture.project));
  createExactIntakeTables(db, 99);
  db.close();
  try {
    assertThrowsCode(
      () => preopened.intake(),
      "UNSUPPORTED_SCHEMA_VERSION",
      "pre-opened intake query future schema",
    );
    assertThrowsCode(
      () => applyNext(preopened, [node("NEVER")]),
      "UNSUPPORTED_SCHEMA_VERSION",
      "pre-opened intake write future schema",
    );
    assert.equal(preopened.info().revision, 1);
  } finally {
    preopened.close();
  }

  const initializeGuard = freshProject(t, "pm-intake-future-initialize-");
  mkdirSync(join(initializeGuard.project, ".pm"));
  db = new DatabaseSync(projectDatabasePath(initializeGuard.project));
  createExactIntakeTables(db, 99);
  db.close();
  assertThrowsCode(
    () =>
      ProjectStore.initialize(initializeGuard.project, {
        name: "Must not overwrite future intake schema",
        objective: "Future intake extension remains untouched",
      }),
    "UNSUPPORTED_SCHEMA_VERSION",
    "intake future schema initialize guard",
  );
  db = new DatabaseSync(projectDatabasePath(initializeGuard.project));
  assert.equal(
    db.prepare("SELECT version FROM pm_project_intake_schema WHERE id = 1").get()
      .version,
    99,
  );
  assert.equal(
    db.prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'pm_project_schema'",
    ).get().count,
    0,
  );
  db.close();
});

test("missing, extra, wrong-column, illegal-row, dangling, source-invalid, and disposition/node-invalid intake extensions are rejected without repair", (t) => {
  const cases = [
    {
      label: "missing intake data tables",
      configure(db) {
        db.exec(`
          CREATE TABLE pm_project_intake_schema (
            id INTEGER PRIMARY KEY,
            version INTEGER NOT NULL
          );
          INSERT INTO pm_project_intake_schema (id, version) VALUES (1, 1);
        `);
      },
    },
    {
      label: "intake data tables without schema",
      configure(db) {
        db.exec(`
          CREATE TABLE pm_project_intake (
            request_id TEXT PRIMARY KEY REFERENCES pm_project_inputs(id),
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
      },
    },
    {
      label: "extra reserved intake table",
      configure(db) {
        createExactIntakeTables(db);
        db.exec("CREATE TABLE PM_PROJECT_INTAKE_EXTRA (value TEXT)");
      },
    },
    {
      label: "wrong intake columns",
      configure(db) {
        db.exec(`
          CREATE TABLE pm_project_intake_schema (id INTEGER, version INTEGER);
          INSERT INTO pm_project_intake_schema (id, version) VALUES (1, 1);
          CREATE TABLE pm_project_intake (
            request_id TEXT,
            disposition TEXT,
            reason TEXT,
            input_id TEXT,
            wrong_revision INTEGER
          );
          CREATE TABLE pm_project_intake_nodes (
            request_id TEXT,
            wrong_node_id TEXT
          );
        `);
      },
    },
    {
      label: "multiple intake schema rows",
      configure(db) {
        db.exec(`
          CREATE TABLE pm_project_intake_schema (id INTEGER, version INTEGER);
          INSERT INTO pm_project_intake_schema (id, version) VALUES (1, 1), (2, 1);
          CREATE TABLE pm_project_intake (
            request_id TEXT PRIMARY KEY REFERENCES pm_project_inputs(id),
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
      },
    },
    {
      label: "invalid stored disposition",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { disposition: "unknown" });
      },
    },
    {
      label: "unnormalized stored reason",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { reason: " padded " });
      },
    },
    {
      label: "empty stored reason",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { reason: "" });
      },
    },
    {
      label: "overlong stored reason",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { reason: "x".repeat(4001) });
      },
    },
    {
      label: "stored reason contains NUL",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { reason: "valid\0invalid" });
      },
    },
    {
      label: "stored reason is not TEXT",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { reason: Uint8Array.of(0x76, 0x61, 0x6c, 0x69, 0x64) });
      },
    },
    {
      label: "stored reason contains a lone surrogate",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db);
        db.exec(
          "UPDATE pm_project_intake SET reason = CAST(X'EDA080' AS TEXT)",
        );
      },
    },
    {
      label: "intake revision zero",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { setRevision: 0 });
      },
    },
    {
      label: "intake revision from future",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { setRevision: 3 });
      },
    },
    {
      label: "dangling intake request",
      configure(db) {
        createExactIntakeTables(db);
        db.exec("PRAGMA foreign_keys = OFF");
        insertIntakeRow(db, { requestId: "U-MISSING" });
      },
    },
    {
      label: "dangling intake decision input",
      configure(db) {
        createExactIntakeTables(db);
        db.exec("PRAGMA foreign_keys = OFF");
        insertIntakeRow(db, { inputId: "U-MISSING" });
      },
    },
    {
      label: "intake request is observation",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, {
          requestId: "O-CORRUPT",
          inputId: "U-CORRUPT",
        });
      },
    },
    {
      label: "intake decision input is observation",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { inputId: "O-CORRUPT" });
      },
    },
    {
      label: "accepted intake has no nodes",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { disposition: "accepted" });
      },
    },
    {
      label: "pending intake has a node",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { disposition: "pending" });
        db.prepare(`
          INSERT INTO pm_project_intake_nodes (request_id, node_id)
          VALUES ('U-CORRUPT', 'A-CORRUPT')
        `).run();
      },
    },
    {
      label: "deferred intake has a node",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { disposition: "deferred" });
        db.prepare(`
          INSERT INTO pm_project_intake_nodes (request_id, node_id)
          VALUES ('U-CORRUPT', 'A-CORRUPT')
        `).run();
      },
    },
    {
      label: "dangling intake node",
      configure(db) {
        createExactIntakeTables(db);
        insertIntakeRow(db, { disposition: "accepted" });
        db.exec("PRAGMA foreign_keys = OFF");
        db.prepare(`
          INSERT INTO pm_project_intake_nodes (request_id, node_id)
          VALUES ('U-CORRUPT', 'MISSING-NODE')
        `).run();
      },
    },
    {
      label: "dangling intake-node request",
      configure(db) {
        createExactIntakeTables(db);
        db.exec("PRAGMA foreign_keys = OFF");
        db.prepare(`
          INSERT INTO pm_project_intake_nodes (request_id, node_id)
          VALUES ('U-MISSING', 'A-CORRUPT')
        `).run();
      },
    },
  ];

  for (const entry of cases) {
    const fixture = createBaseCorruptionFixture(
      t,
      `pm-intake-malformed-${entry.label.replaceAll(" ", "-")}-`,
    );
    const db = new DatabaseSync(projectDatabasePath(fixture.project));
    entry.configure(db);
    db.close();
    assertThrowsCode(() => {
      const invalidStore = new ProjectStore(fixture.project);
      invalidStore.close();
    }, "INVALID_STATE", entry.label);
    assert.ok(
      intakeTableNames(fixture.project).length > 0,
      `${entry.label}: malformed intake extension was unexpectedly repaired`,
    );
    assertThrowsCode(
      () => checkBackup(projectDatabasePath(fixture.project)),
      "INVALID_BACKUP",
      `${entry.label} backup check`,
    );
  }

  const tooMany = createBaseCorruptionFixture(t, "pm-intake-malformed-too-many-");
  let db = new DatabaseSync(projectDatabasePath(tooMany.project));
  createExactIntakeTables(db);
  insertIntakeRow(db, { disposition: "accepted" });
  const insertNode = db.prepare(`
    INSERT INTO pm_project_nodes (
      id, parent_id, title, description, category, state, acceptance,
      evidence, input_id, created_revision, created_index
    ) VALUES (?, NULL, ?, '', 'general', 'planned', '', '', NULL, 2, ?)
  `);
  const insertLink = db.prepare(`
    INSERT INTO pm_project_intake_nodes (request_id, node_id)
    VALUES ('U-CORRUPT', ?)
  `);
  for (let index = 0; index < 101; index += 1) {
    const id = `X${String(index).padStart(3, "0")}`;
    insertNode.run(id, `Synthetic extra ${id}`, 100 + index);
    insertLink.run(id);
  }
  db.close();
  assertThrowsCode(() => {
    const invalidStore = new ProjectStore(tooMany.project);
    invalidStore.close();
  }, "INVALID_STATE", "accepted intake has more than 100 nodes");
  assertThrowsCode(
    () => checkBackup(projectDatabasePath(tooMany.project)),
    "INVALID_BACKUP",
    "accepted intake with too many nodes backup check",
  );

  const preopenedFixture = initializeProject(t, "pm-intake-malformed-preopened-");
  const preopened = new ProjectStore(preopenedFixture.project);
  const revision = preopened.info().revision;
  db = new DatabaseSync(projectDatabasePath(preopenedFixture.project));
  db.exec("CREATE TABLE pm_project_intake_orphan (value TEXT)");
  db.close();
  try {
    assertThrowsCode(
      () => preopened.intake(),
      "INVALID_STATE",
      "pre-opened malformed intake query",
    );
    assertThrowsCode(
      () => applyNext(preopened, [node("NEVER")]),
      "INVALID_STATE",
      "pre-opened malformed intake write",
    );
    assert.equal(preopened.info().revision, revision);
  } finally {
    preopened.close();
  }
});

test("backup, check, and restore round-trip intake and reject future or invalid intake extensions with owner-style codes", (t) => {
  const source = initializeProject(t, "pm-intake-backup-source-");
  const sourceStore = new ProjectStore(source.project);
  try {
    applyNext(sourceStore, [
      input("U-A", "user"),
      input("U-B", "user"),
      input("U-C", "user"),
      input("U-D", "user"),
      input("O-A", "observation"),
      node("A-BACKUP", { state: "cancelled" }),
      node("B-BACKUP"),
      intakeSet("U-A", "accepted", ["B-BACKUP", "A-BACKUP"], "U-D", "accepted"),
      intakeSet("U-B", "pending", [], "U-B", "pending"),
      intakeSet("U-C", "deferred", [], "U-C", "deferred"),
    ]);
  } finally {
    sourceStore.close();
  }
  const expectedStore = new ProjectStore(source.project);
  const expected = expectedStore.intake();
  expectedStore.close();

  const files = temporaryRoot(t, "pm-intake-backup-files-");
  const backup = join(files, "valid intake backup.sqlite");
  const backedUp = backupProject(source.project, { out: backup });
  assert.equal(backedUp.out, backup);
  assert.equal(checkBackup(backup).revision, expected.revision);
  const backupDb = new DatabaseSync(backup, { readOnly: true });
  assert.deepEqual(
    backupDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name)
      .filter((name) =>
        asciiIdentifierKey(name).startsWith("pm_project_intake"),
      ),
    [
      "pm_project_intake",
      "pm_project_intake_nodes",
      "pm_project_intake_schema",
    ],
  );
  backupDb.close();

  const restored = freshProject(t, "pm-intake-backup-restored-");
  restoreProject(restored.project, backup);
  const restoredStore = new ProjectStore(restored.project);
  try {
    assert.deepEqual(restoredStore.intake(), expected);
  } finally {
    restoredStore.close();
  }

  const future = join(files, "future intake.sqlite");
  copyFileSync(backup, future);
  let db = new DatabaseSync(future);
  db.prepare("UPDATE pm_project_intake_schema SET version = 99 WHERE id = 1").run();
  db.close();
  assertThrowsCode(
    () => checkBackup(future),
    "UNSUPPORTED_SCHEMA_VERSION",
    "future intake backup check",
  );
  const futureRestore = freshProject(t, "pm-intake-future-restore-");
  assertThrowsCode(
    () => restoreProject(futureRestore.project, future),
    "UNSUPPORTED_SCHEMA_VERSION",
    "future intake restore",
  );
  const futureSource = copyDatabaseIntoProject(
    t,
    future,
    "pm-intake-future-backup-source-",
  );
  const futureOut = join(files, "future intake out.sqlite");
  assertThrowsCode(
    () => backupProject(futureSource.project, { out: futureOut }),
    "UNSUPPORTED_SCHEMA_VERSION",
    "future intake backup source",
  );
  assert.equal(existsSync(futureOut), false);

  const invalid = join(files, "invalid intake.sqlite");
  copyFileSync(backup, invalid);
  db = new DatabaseSync(invalid);
  db.prepare(`
    UPDATE pm_project_intake
    SET input_id = 'O-A'
    WHERE request_id = 'U-A'
  `).run();
  db.close();
  assertThrowsCode(
    () => checkBackup(invalid),
    "INVALID_BACKUP",
    "non-user intake backup check",
  );
  const invalidRestore = freshProject(t, "pm-intake-invalid-restore-");
  assertThrowsCode(
    () => restoreProject(invalidRestore.project, invalid),
    "INVALID_BACKUP",
    "non-user intake restore",
  );
  const invalidSource = copyDatabaseIntoProject(
    t,
    invalid,
    "pm-intake-invalid-backup-source-",
  );
  const invalidOut = join(files, "invalid intake out.sqlite");
  assertThrowsCode(
    () => backupProject(invalidSource.project, { out: invalidOut }),
    "INVALID_BACKUP",
    "non-user intake backup source",
  );
  assert.equal(existsSync(invalidOut), false);
});
