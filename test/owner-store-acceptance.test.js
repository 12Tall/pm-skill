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

function freshProject(t, prefix = "pm-owner-store-acceptance-") {
  const root = temporaryRoot(t, prefix);
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  return { root, project };
}

function initializeProject(t, prefix = "pm-owner-store-acceptance-") {
  const fixture = freshProject(t, prefix);
  ProjectStore.initialize(fixture.project, {
    name: "Synthetic owner-store acceptance project",
    objective: "Exercise only the frozen T-042 owner contract",
  });
  return fixture;
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "independent-owner-store-tester",
    reason: "exercise frozen T-042 acceptance behavior",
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
    source: "synthetic T-042 acceptance source",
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

function ownerSet(nodeId, owner, inputId) {
  return { op: "owner.set", nodeId, owner, inputId };
}

function ownerClear(
  nodeId,
  inputId,
  reason = "Synthetic owner assignment is no longer applicable",
) {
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

function ownerTableNames(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name)
      .filter((name) =>
        asciiIdentifierKey(name).startsWith("pm_project_owner"),
      );
  } finally {
    db.close();
  }
}

function ownerRows(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const table = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pm_project_owners' COLLATE NOCASE",
      )
      .get();
    if (!table) return [];
    return db
      .prepare(`
        SELECT node_id, owner, input_id, set_revision
        FROM ${quoteIdentifier(table.name)}
        ORDER BY node_id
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
      nodes: readIfPresent("pm_project_nodes", "ORDER BY id"),
      inputs: readIfPresent("pm_project_inputs", "ORDER BY id"),
      unrelated: readIfPresent("synthetic_unrelated_owner_data", "ORDER BY id"),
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

function createBaseCorruptionFixture(t, prefix) {
  const fixture = initializeProject(t, prefix);
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-CORRUPT", "user"),
      input("O-CORRUPT", "observation"),
      node("A-CORRUPT"),
      node("B-CORRUPT"),
    ]);
  } finally {
    store.close();
  }
  return fixture;
}

test("corruption fixtures start from an exact valid owner schema", (t) => {
  const fixture = createBaseCorruptionFixture(
    t,
    "pm-owner-valid-corruption-fixture-",
  );
  const db = new DatabaseSync(projectDatabasePath(fixture.project));
  createExactOwnerTables(db);
  db.close();

  const store = new ProjectStore(fixture.project);
  try {
    assert.deepEqual(store.owners().owners, []);
  } finally {
    store.close();
  }
});

function copyDatabaseIntoProject(t, source, prefix) {
  const fixture = freshProject(t, prefix);
  mkdirSync(join(fixture.project, ".pm"));
  copyFileSync(source, projectDatabasePath(fixture.project));
  return fixture;
}

function counts(overrides = {}) {
  return {
    planned: 0,
    in_progress: 0,
    blocked: 0,
    done: 0,
    cancelled: 0,
    ...overrides,
  };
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
        `owner worker exited before reporting (${code}/${signal}): ${stderr}`,
      );
      readyReject(error);
      resultReject(error);
    }
  });
  ready.catch(() => {});
  result.catch(() => {});
  return { child, ready, result };
}

test("the synthetic base fixture is valid before owner behavior is exercised", (t) => {
  const fixture = initializeProject(t, "pm-owner-fixture-sanity-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-FIXTURE", "user"),
      input("O-FIXTURE", "observation"),
      node("A-FIXTURE", {
        state: "done",
        acceptance: "Synthetic prerequisite accepted",
        evidence: "Synthetic prerequisite verified",
      }),
      node("B-FIXTURE"),
      propose("W-FIXTURE", "B-FIXTURE", 3),
      confirm("W-FIXTURE", "U-FIXTURE"),
      dependencyAdd("A-FIXTURE", "B-FIXTURE", "O-FIXTURE"),
    ]);
    assert.equal(store.info().revision, 2);
    assert.equal(store.workload("B-FIXTURE").effectivePoints, 3);
    assert.deepEqual(store.dependencies().edges, [
      {
        prerequisiteId: "A-FIXTURE",
        dependentId: "B-FIXTURE",
        inputId: "O-FIXTURE",
      },
    ]);
    assert.deepEqual(ownerTableNames(fixture.project), []);
  } finally {
    store.close();
  }
});

test("unused owner storage stays absent, queries are read-only, and labels are not inferred from actor, source, text, or parents", (t) => {
  const fixture = initializeProject(t, "pm-owner-optional-empty-");
  let store = new ProjectStore(fixture.project);
  try {
    applyNext(
      store,
      [
        input("U-LOOKS-LIKE-OWNER", "user", "Owner: Alice"),
        node("PARENT", {
          title: "Alice parent",
          inputId: "U-LOOKS-LIKE-OWNER",
        }),
        node("ACTIVE-LEAF", {
          parentId: "PARENT",
          title: "Alice child",
          inputId: "U-LOOKS-LIKE-OWNER",
        }),
        node("DONE-LEAF", {
          state: "done",
          acceptance: "Accepted",
          evidence: "Verified",
        }),
        node("CANCELLED-LEAF", { state: "cancelled" }),
      ],
      { actor: "Alice", reason: "actor and text do not create ownership" },
    );
    assert.deepEqual(ownerTableNames(fixture.project), []);
    const revision = store.info().revision;
    const history = store.history();
    const result = store.owners();
    assert.deepEqual(result, {
      revision,
      rootId: null,
      owners: [],
      unassigned: [
        {
          id: "ACTIVE-LEAF",
          title: "Alice child",
          parentId: "PARENT",
          state: "planned",
        },
      ],
    });
    assert.equal(store.info().revision, revision);
    assert.deepEqual(store.history(), history);
    assert.deepEqual(ownerTableNames(fixture.project), []);
    applyNext(store, [
      { op: "project.update", patch: { name: "Still no owner extension" } },
    ]);
    assert.deepEqual(ownerTableNames(fixture.project), []);
  } finally {
    store.close();
  }

  const db = new DatabaseSync(projectDatabasePath(fixture.project));
  db.exec(`
    CREATE TABLE pmXprojectXownerXnotes (
      id INTEGER PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT INTO pmXprojectXownerXnotes (id, value)
    VALUES (1, 'unrelated synthetic owner text');
  `);
  db.close();
  store = new ProjectStore(fixture.project);
  try {
    assert.deepEqual(store.owners().owners, []);
    assert.deepEqual(ownerTableNames(fixture.project), []);
  } finally {
    store.close();
  }
  const verify = new DatabaseSync(projectDatabasePath(fixture.project));
  assert.equal(
    verify.prepare("SELECT value FROM pmXprojectXownerXnotes WHERE id = 1").get()
      .value,
    "unrelated synthetic owner text",
  );
  verify.close();
});

test("owner changes have closed fields, normalize only surrounding whitespace, reject forbidden characters, and use workload-style clear reasons", (t) => {
  const fixture = initializeProject(t, "pm-owner-validation-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-OWNER", "user"),
      node("N-OWNER"),
    ]);

    const validSet = ownerSet("N-OWNER", "Team", "U-OWNER");
    for (const key of ["op", "nodeId", "owner", "inputId"]) {
      const invalid = { ...validSet };
      delete invalid[key];
      assertThrowsCode(
        () => applyNext(store, [invalid]),
        "INVALID_ARGUMENT",
        `owner.set missing ${key}`,
      );
    }
    const validClear = ownerClear("N-OWNER", "U-OWNER", "reason");
    for (const key of ["op", "nodeId", "inputId", "reason"]) {
      const invalid = { ...validClear };
      delete invalid[key];
      assertThrowsCode(
        () => applyNext(store, [invalid]),
        "INVALID_ARGUMENT",
        `owner.clear missing ${key}`,
      );
    }

    for (const invalid of [
      { ...validSet, extra: true },
      { ...validClear, extra: true },
      ownerSet("bad id", "Team", "U-OWNER"),
      ownerSet("N-OWNER", 1, "U-OWNER"),
      ownerSet("N-OWNER", "", "U-OWNER"),
      ownerSet("N-OWNER", "   \t ", "U-OWNER"),
      ownerSet("N-OWNER", "x".repeat(201), "U-OWNER"),
      ownerSet("N-OWNER", "line\nbreak", "U-OWNER"),
      ownerSet("N-OWNER", "carriage\rreturn", "U-OWNER"),
      ownerSet("N-OWNER", "tab\tcontrol", "U-OWNER"),
      ownerSet("N-OWNER", "nul\u0000control", "U-OWNER"),
      ownerSet("N-OWNER", "delete\u007fcontrol", "U-OWNER"),
      ownerSet("N-OWNER", "c1\u0085control", "U-OWNER"),
      ownerSet("N-OWNER", "arabic\u061cmark", "U-OWNER"),
      ownerSet("N-OWNER", "ltr\u200emark", "U-OWNER"),
      ownerSet("N-OWNER", "override\u202emark", "U-OWNER"),
      ownerSet("N-OWNER", "isolate\u2066mark", "U-OWNER"),
      ownerSet("N-OWNER", "separator\u2028line", "U-OWNER"),
      ownerSet("N-OWNER", "separator\u2029paragraph", "U-OWNER"),
      ownerClear("N-OWNER", "U-OWNER", ""),
      ownerClear("N-OWNER", "U-OWNER", " \n\t "),
      ownerClear("N-OWNER", "U-OWNER", "x".repeat(4001)),
      ownerClear("N-OWNER", "U-OWNER", 1),
    ]) {
      assertThrowsCode(
        () => applyNext(store, [invalid]),
        "INVALID_ARGUMENT",
        `invalid owner change ${JSON.stringify(invalid)}`,
      );
    }

    const accessor = ownerSet("N-OWNER", "Team", "U-OWNER");
    let getterCalls = 0;
    Object.defineProperty(accessor, "owner", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "Team";
      },
    });
    assertThrowsCode(
      () => applyNext(store, [accessor]),
      "INVALID_ARGUMENT",
      "owner accessor",
    );
    assert.equal(getterCalls, 0);

    const symbolChange = ownerSet("N-OWNER", "Team", "U-OWNER");
    symbolChange[Symbol("hidden")] = "not ignored";
    assertThrowsCode(
      () => applyNext(store, [symbolChange]),
      "INVALID_ARGUMENT",
      "owner symbol property",
    );

    applyNext(store, [ownerSet("N-OWNER", "x".repeat(200), "U-OWNER")]);
    applyNext(store, [ownerSet("N-OWNER", "  Team 中文  ", "U-OWNER")]);
    assert.equal(store.owners().owners[0].owner, "Team 中文");
    assertThrowsCode(
      () => applyNext(store, [ownerSet("N-OWNER", " Team 中文 ", "U-OWNER")]),
      "CONFLICT",
      "same normalized owner",
    );
    applyNext(store, [
      ownerClear("N-OWNER", "U-OWNER", `  ${"r".repeat(4000)}  `),
    ]);
    const latest = store.history({ after: store.info().revision - 1, limit: 1 })[0];
    assert.equal(latest.changes[0].reason, "r".repeat(4000));
  } finally {
    store.close();
  }
});

test("first set creates the exact optional schema, same-batch prior references work, replacement and clear are audited, and states are untouched", (t) => {
  const fixture = initializeProject(t, "pm-owner-storage-lifecycle-");
  const store = new ProjectStore(fixture.project);
  try {
    const firstChanges = [
      input("U-FIRST", "user"),
      node("N-FIRST", {
        state: "done",
        acceptance: "Accepted synthetic completed task",
        evidence: "Verified synthetic completed task",
      }),
      ownerSet("N-FIRST", "  Primary Owner  ", "U-FIRST"),
    ];
    assert.deepEqual(store.apply(batch(1, firstChanges)), {
      revision: 2,
      applied: 3,
    });
    assert.deepEqual(ownerTableNames(fixture.project), [
      "pm_project_owner_schema",
      "pm_project_owners",
    ]);

    const db = new DatabaseSync(projectDatabasePath(fixture.project));
    try {
      assert.equal(
        db.prepare("SELECT version FROM pm_project_schema WHERE id = 1").get()
          .version,
        1,
      );
      assert.deepEqual(
        db.prepare("PRAGMA table_info(pm_project_owner_schema)").all()
          .map(({ name }) => name),
        ["id", "version"],
      );
      const ownerColumns = db.prepare("PRAGMA table_info(pm_project_owners)").all();
      assert.deepEqual(ownerColumns.map(({ name }) => name), [
        "node_id",
        "owner",
        "input_id",
        "set_revision",
      ]);
      assert.deepEqual(
        ownerColumns.filter(({ pk }) => pk > 0).map(({ name, pk }) => ({ name, pk })),
        [{ name: "node_id", pk: 1 }],
      );
      assert.deepEqual(
        db.prepare("PRAGMA foreign_key_list(pm_project_owners)").all()
          .map(({ table, from, to }) => `${from}->${table}.${to}`)
          .sort(),
        [
          "input_id->pm_project_inputs.id",
          "node_id->pm_project_nodes.id",
        ],
      );
      assert.deepEqual(
        db.prepare("SELECT id, version FROM pm_project_owner_schema").all()
          .map((row) => ({ ...row })),
        [{ id: 1, version: 1 }],
      );
    } finally {
      db.close();
    }
    assert.deepEqual(ownerRows(fixture.project), [
      {
        node_id: "N-FIRST",
        owner: "Primary Owner",
        input_id: "U-FIRST",
        set_revision: 2,
      },
    ]);
    assert.equal(store.tree()[0].state, "done");
    assert.equal(Object.hasOwn(store.tree()[0], "owner"), false);
    assert.deepEqual(store.history({ after: 1, limit: 1 })[0].changes, [
      firstChanges[0],
      {
        ...firstChanges[1],
        parentId: null,
        description: "",
        category: "general",
        acceptance: "Accepted synthetic completed task",
        evidence: "Verified synthetic completed task",
        inputId: null,
        questionIds: [],
      },
      ownerSet("N-FIRST", "Primary Owner", "U-FIRST"),
    ]);

    applyNext(store, [
      input("U-REPLACE", "user"),
      ownerSet("N-FIRST", "Replacement", "U-REPLACE"),
    ]);
    assert.deepEqual(ownerRows(fixture.project), [
      {
        node_id: "N-FIRST",
        owner: "Replacement",
        input_id: "U-REPLACE",
        set_revision: 3,
      },
    ]);
    assertThrowsCode(
      () => applyNext(store, [ownerSet("N-FIRST", "Replacement", "U-FIRST")]),
      "CONFLICT",
      "setting the current owner",
    );

    applyNext(store, [
      ownerClear("N-FIRST", "U-FIRST", "  user removed assignment  "),
    ]);
    assert.deepEqual(ownerRows(fixture.project), []);
    assert.deepEqual(store.history({ after: 3, limit: 1 })[0].changes, [
      ownerClear("N-FIRST", "U-FIRST", "user removed assignment"),
    ]);
    assertThrowsCode(
      () => applyNext(store, [ownerClear("N-FIRST", "U-FIRST")]),
      "NOT_FOUND",
      "clearing an unassigned node",
    );
    assert.equal(store.tree()[0].state, "done");
  } finally {
    store.close();
  }
});

test("reference order, user-source rules, later failures, and audit failures roll back the entire owner batch including first DDL", (t) => {
  const fixture = initializeProject(t, "pm-owner-atomic-");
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

    assertThrowsCode(
      () =>
        applyNext(store, [
          ownerSet("A", "Alice", "U-LATE"),
          input("U-LATE", "user"),
        ]),
      "NOT_FOUND",
      "input must precede owner.set",
    );
    assertThrowsCode(
      () =>
        applyNext(store, [
          ownerSet("N-LATE", "Alice", "U-VALID"),
          node("N-LATE"),
        ]),
      "NOT_FOUND",
      "node must precede owner.set",
    );
    assertThrowsCode(
      () => applyNext(store, [ownerSet("MISSING", "Alice", "U-VALID")]),
      "NOT_FOUND",
      "missing owner node",
    );
    assertThrowsCode(
      () => applyNext(store, [ownerSet("A", "Alice", "U-MISSING")]),
      "NOT_FOUND",
      "missing owner input",
    );
    assertThrowsCode(
      () => applyNext(store, [ownerSet("A", "Alice", "O-INVALID")]),
      "INVALID_STATE",
      "owner.set observation source",
    );
    assertThrowsCode(
      () =>
        applyNext(store, [
          ownerSet("A", "Alice", "U-VALID"),
          node("NEVER", { inputId: "U-MISSING" }),
        ]),
      "NOT_FOUND",
      "later failure after first owner DDL",
    );
    assert.equal(store.info().revision, pristineRevision);
    assert.deepEqual(store.history(), pristineHistory);
    assert.deepEqual(ownerTableNames(fixture.project), []);

    applyNext(store, [ownerSet("A", "Alice", "U-VALID")]);
    const assignedRevision = store.info().revision;
    const assignedHistory = store.history();
    assertThrowsCode(
      () =>
        applyNext(store, [
          ownerSet("A", "Bob", "U-VALID"),
          node("NEVER-REPLACE", { inputId: "U-MISSING" }),
        ]),
      "NOT_FOUND",
      "failed replacement rollback",
    );
    assertThrowsCode(
      () =>
        applyNext(store, [
          ownerClear("A", "U-VALID", "temporary clear"),
          node("NEVER-CLEAR", { inputId: "U-MISSING" }),
        ]),
      "NOT_FOUND",
      "failed clear rollback",
    );
    assertThrowsCode(
      () => applyNext(store, [ownerClear("A", "O-INVALID", "tool source")]),
      "INVALID_STATE",
      "owner.clear observation source",
    );
    assertThrowsCode(
      () => applyNext(store, [ownerClear("A", "U-MISSING", "missing source")]),
      "NOT_FOUND",
      "owner.clear missing source",
    );
    assert.equal(store.info().revision, assignedRevision);
    assert.deepEqual(store.history(), assignedHistory);
    assert.deepEqual(ownerRows(fixture.project), [
      {
        node_id: "A",
        owner: "Alice",
        input_id: "U-VALID",
        set_revision: assignedRevision,
      },
    ]);
  } finally {
    store.close();
  }

  const audit = initializeProject(t, "pm-owner-audit-rollback-");
  const setup = new ProjectStore(audit.project);
  applyNext(setup, [input("U-AUDIT", "user"), node("N-AUDIT")]);
  const before = setup.info();
  const historyBefore = setup.history();
  setup.close();
  const db = new DatabaseSync(projectDatabasePath(audit.project));
  db.exec(`
    CREATE TRIGGER pm_owner_acceptance_fail_history
    BEFORE INSERT ON pm_project_history
    BEGIN
      SELECT RAISE(ABORT, 'forced synthetic owner audit failure');
    END
  `);
  db.close();
  const audited = new ProjectStore(audit.project);
  try {
    assert.throws(() =>
      applyNext(audited, [ownerSet("N-AUDIT", "Auditor", "U-AUDIT")]),
    );
    assert.deepEqual(audited.info(), before);
    assert.deepEqual(audited.history(), historyBefore);
    assert.deepEqual(ownerTableNames(audit.project), []);
  } finally {
    audited.close();
  }
});

test("owners query scopes direct assignments, counts every state, sums only valid non-cancelled leaf points, sorts deterministically, and reports active unassigned leaves", (t) => {
  const fixture = initializeProject(t, "pm-owner-query-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-WORK", "user"),
      input("U-OWNER", "user"),
      input("U-NODE-SOURCE", "user"),
      node("ROOT"),
      node("A-PARENT", { parentId: "ROOT" }),
      node("A-CHILD", { parentId: "A-PARENT" }),
      node("B-DONE", {
        parentId: "ROOT",
        state: "done",
        acceptance: "Accepted B",
        evidence: "Verified B",
      }),
      node("C-ACTIVE", {
        parentId: "ROOT",
        state: "in_progress",
        acceptance: "Accepted C",
        inputId: "U-NODE-SOURCE",
      }),
      node("D-MISSING", { parentId: "ROOT", state: "blocked" }),
      node("E-CANCEL", { parentId: "ROOT", state: "cancelled" }),
      node("F-LOWER", { parentId: "ROOT" }),
      node("G-UNASSIGNED", { parentId: "ROOT" }),
      node("H-DONE-UNASSIGNED", {
        parentId: "ROOT",
        state: "done",
        acceptance: "Accepted H",
        evidence: "Verified H",
      }),
      node("I-CANCEL-UNASSIGNED", {
        parentId: "ROOT",
        state: "cancelled",
      }),
      node("K-INVALID", { parentId: "ROOT", title: "Original K" }),
      node("M-BMP", { parentId: "ROOT" }),
      node("N-ASTRAL", { parentId: "ROOT" }),
      node("O-NFD", { parentId: "ROOT" }),
      node("P-NFC", { parentId: "ROOT" }),
      node("J-OUTSIDE"),
      propose("W-B", "B-DONE", 3),
      confirm("W-B", "U-WORK"),
      propose("W-C", "C-ACTIVE", 5),
      confirm("W-C", "U-WORK"),
      propose("W-F", "F-LOWER", 2),
      confirm("W-F", "U-WORK"),
      propose("W-K", "K-INVALID", 1),
      confirm("W-K", "U-WORK"),
      ownerSet("A-PARENT", "Alpha", "U-OWNER"),
      ownerSet("B-DONE", "Alpha", "U-OWNER"),
      ownerSet("C-ACTIVE", "Alpha", "U-OWNER"),
      ownerSet("D-MISSING", "Alpha", "U-OWNER"),
      ownerSet("E-CANCEL", "Alpha", "U-OWNER"),
      ownerSet("K-INVALID", "Alpha", "U-OWNER"),
      ownerSet("F-LOWER", "alpha", "U-OWNER"),
      ownerSet("O-NFD", "e\u0301", "U-OWNER"),
      ownerSet("P-NFC", "é", "U-OWNER"),
      ownerSet("M-BMP", "\uE000", "U-OWNER"),
      ownerSet("N-ASTRAL", "\u{10000}", "U-OWNER"),
      ownerSet("J-OUTSIDE", "Alpha", "U-OWNER"),
    ]);
    applyNext(store, [
      { op: "node.update", id: "K-INVALID", patch: { title: "Changed K" } },
    ]);

    const revision = store.info().revision;
    const result = store.owners({ rootId: "ROOT" });
    exactKeys(result, ["revision", "rootId", "owners", "unassigned"], "owners");
    assert.equal(result.revision, revision);
    assert.equal(result.rootId, "ROOT");
    assert.deepEqual(
      result.owners.map(({ owner }) => owner),
      ["Alpha", "alpha", "e\u0301", "é", "\uE000", "\u{10000}"],
      "owners must remain unnormalized and use Unicode code-point order rather than locale or UTF-16 order",
    );

    const alpha = result.owners[0];
    exactKeys(alpha, ["owner", "nodes", "counts", "points"], "Alpha owner");
    assert.equal(alpha.owner, "Alpha");
    assert.deepEqual(alpha.counts, counts({
      planned: 2,
      in_progress: 1,
      blocked: 1,
      done: 1,
      cancelled: 1,
    }));
    assert.deepEqual(alpha.points, {
      total: 8,
      completed: 3,
      missing: ["D-MISSING", "K-INVALID"],
    });
    exactKeys(alpha.points, ["total", "completed", "missing"], "Alpha points");
    assert.equal(Object.hasOwn(alpha.points, "percentage"), false);
    assert.deepEqual(alpha.nodes, [
      {
        id: "A-PARENT",
        title: "Synthetic task A-PARENT",
        parentId: "ROOT",
        state: "planned",
        inputId: "U-OWNER",
      },
      {
        id: "B-DONE",
        title: "Synthetic task B-DONE",
        parentId: "ROOT",
        state: "done",
        inputId: "U-OWNER",
      },
      {
        id: "C-ACTIVE",
        title: "Synthetic task C-ACTIVE",
        parentId: "ROOT",
        state: "in_progress",
        inputId: "U-OWNER",
      },
      {
        id: "D-MISSING",
        title: "Synthetic task D-MISSING",
        parentId: "ROOT",
        state: "blocked",
        inputId: "U-OWNER",
      },
      {
        id: "E-CANCEL",
        title: "Synthetic task E-CANCEL",
        parentId: "ROOT",
        state: "cancelled",
        inputId: "U-OWNER",
      },
      {
        id: "K-INVALID",
        title: "Changed K",
        parentId: "ROOT",
        state: "planned",
        inputId: "U-OWNER",
      },
    ]);
    for (const entry of alpha.nodes) {
      exactKeys(
        entry,
        ["id", "title", "parentId", "state", "inputId"],
        `owner node ${entry.id}`,
      );
    }

    assert.deepEqual(result.owners[1], {
      owner: "alpha",
      nodes: [
        {
          id: "F-LOWER",
          title: "Synthetic task F-LOWER",
          parentId: "ROOT",
          state: "planned",
          inputId: "U-OWNER",
        },
      ],
      counts: counts({ planned: 1 }),
      points: { total: 2, completed: 0, missing: [] },
    });
    assert.deepEqual(result.owners[2], {
      owner: "e\u0301",
      nodes: [
        {
          id: "O-NFD",
          title: "Synthetic task O-NFD",
          parentId: "ROOT",
          state: "planned",
          inputId: "U-OWNER",
        },
      ],
      counts: counts({ planned: 1 }),
      points: { total: 0, completed: 0, missing: ["O-NFD"] },
    });
    assert.deepEqual(result.owners[3], {
      owner: "é",
      nodes: [
        {
          id: "P-NFC",
          title: "Synthetic task P-NFC",
          parentId: "ROOT",
          state: "planned",
          inputId: "U-OWNER",
        },
      ],
      counts: counts({ planned: 1 }),
      points: { total: 0, completed: 0, missing: ["P-NFC"] },
    });
    assert.deepEqual(result.owners[4], {
      owner: "\uE000",
      nodes: [
        {
          id: "M-BMP",
          title: "Synthetic task M-BMP",
          parentId: "ROOT",
          state: "planned",
          inputId: "U-OWNER",
        },
      ],
      counts: counts({ planned: 1 }),
      points: { total: 0, completed: 0, missing: ["M-BMP"] },
    });
    assert.deepEqual(result.owners[5], {
      owner: "\u{10000}",
      nodes: [
        {
          id: "N-ASTRAL",
          title: "Synthetic task N-ASTRAL",
          parentId: "ROOT",
          state: "planned",
          inputId: "U-OWNER",
        },
      ],
      counts: counts({ planned: 1 }),
      points: { total: 0, completed: 0, missing: ["N-ASTRAL"] },
    });
    assert.deepEqual(result.unassigned, [
      {
        id: "A-CHILD",
        title: "Synthetic task A-CHILD",
        parentId: "A-PARENT",
        state: "planned",
      },
      {
        id: "G-UNASSIGNED",
        title: "Synthetic task G-UNASSIGNED",
        parentId: "ROOT",
        state: "planned",
      },
    ]);
    for (const entry of result.unassigned) {
      exactKeys(
        entry,
        ["id", "title", "parentId", "state"],
        `unassigned node ${entry.id}`,
      );
    }

    const filtered = store.owners({ rootId: "ROOT", owner: "Alpha" });
    assert.deepEqual(filtered.owners, [alpha]);
    assert.deepEqual(filtered.unassigned, []);
    assert.deepEqual(
      store.owners({ rootId: "ROOT", owner: "ALPHA" }),
      { revision, rootId: "ROOT", owners: [], unassigned: [] },
    );
    assert.deepEqual(store.owners({ rootId: "A-PARENT" }), {
      revision,
      rootId: "A-PARENT",
      owners: [
        {
          owner: "Alpha",
          nodes: [
            {
              id: "A-PARENT",
              title: "Synthetic task A-PARENT",
              parentId: "ROOT",
              state: "planned",
              inputId: "U-OWNER",
            },
          ],
          counts: counts({ planned: 1 }),
          points: { total: 0, completed: 0, missing: [] },
        },
      ],
      unassigned: [
        {
          id: "A-CHILD",
          title: "Synthetic task A-CHILD",
          parentId: "A-PARENT",
          state: "planned",
        },
      ],
    });
    assert.deepEqual(store.owners({ rootId: "A-CHILD" }), {
      revision,
      rootId: "A-CHILD",
      owners: [],
      unassigned: [
        {
          id: "A-CHILD",
          title: "Synthetic task A-CHILD",
          parentId: "A-PARENT",
          state: "planned",
        },
      ],
    });
    assertThrowsCode(
      () => store.owners({ rootId: "MISSING" }),
      "NOT_FOUND",
      "missing owner query root",
    );

    const globalAlpha = store.owners({ owner: "Alpha" });
    assert.equal(globalAlpha.rootId, null);
    assert.deepEqual(globalAlpha.unassigned, []);
    assert.deepEqual(globalAlpha.owners[0].counts, counts({
      planned: 3,
      in_progress: 1,
      blocked: 1,
      done: 1,
      cancelled: 1,
    }));
    assert.deepEqual(globalAlpha.owners[0].points, {
      total: 8,
      completed: 3,
      missing: ["D-MISSING", "J-OUTSIDE", "K-INVALID"],
    });

    applyNext(store, [ownerClear("F-LOWER", "U-OWNER", "remove lowercase owner")]);
    const afterClear = store.owners({ rootId: "ROOT" });
    assert.equal(
      afterClear.owners.some(({ owner }) => owner === "alpha"),
      false,
    );
    assert.deepEqual(
      afterClear.unassigned.map(({ id }) => id),
      ["A-CHILD", "F-LOWER", "G-UNASSIGNED"],
    );
  } finally {
    store.close();
  }
});

test("ProjectStore.owners has strict options and follows the normal CLOSED contract", (t) => {
  const fixture = initializeProject(t, "pm-owner-options-");
  const store = new ProjectStore(fixture.project);
  for (const invalid of [
    null,
    [],
    { extra: true },
    { rootId: 1 },
    { owner: 1 },
    { rootId: undefined },
  ]) {
    assertThrowsCode(
      () => store.owners(invalid),
      "INVALID_ARGUMENT",
      `invalid owners options ${String(invalid)}`,
    );
  }
  assert.deepEqual(store.owners(), store.owners({}));
  store.close();
  store.close();
  assertThrowsCode(() => store.owners(), "CLOSED", "closed owners store");
});

test("owners CLI is strict, prevalidates apply files, supports Unicode paths, emits exact JSON, and help adds only the owners key", (t) => {
  const absent = freshProject(t, "pm-owner-cli-absent-");
  const invalidFile = writeJson(
    absent.root,
    "invalid owner batch.json",
    batch(1, [
      {
        ...ownerSet("N-CLI", "Team", "U-CLI"),
        privateToken: "owner-cli-secret-MUST-NOT-LEAK",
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
    "invalid owner apply",
  );
  assert.equal(
    JSON.stringify(invalidPayload).includes("owner-cli-secret-MUST-NOT-LEAK"),
    false,
  );
  assert.equal(existsSync(join(absent.project, ".pm")), false);

  const validFile = writeJson(
    absent.root,
    "valid owner batch.json",
    batch(1, [ownerSet("N-CLI", "Team", "U-CLI")]),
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
    "valid owner apply against absent project",
  );
  assert.equal(existsSync(join(absent.project, ".pm")), false);
  assertCliFailure(
    runProjectCli(["owners", "--project", absent.project]),
    "NOT_INITIALIZED",
    "owners absent project",
  );
  assert.equal(existsSync(join(absent.project, ".pm")), false);

  const strictCases = [
    ["owners missing project", ["owners"]],
    ["owners root missing value", ["owners", "--project", absent.project, "--root"]],
    ["owners owner missing value", ["owners", "--project", absent.project, "--owner"]],
    [
      "owners duplicate root",
      ["owners", "--project", absent.project, "--root", "N", "--root", "N"],
    ],
    [
      "owners duplicate owner",
      ["owners", "--project", absent.project, "--owner", "A", "--owner", "A"],
    ],
    ["owners unknown option", ["owners", "--project", absent.project, "--id", "N"]],
    ["owners positional", ["owners", "--project", absent.project, "extra"]],
  ];
  for (const [label, args] of strictCases) {
    assertCliFailure(runProjectCli(args), "INVALID_ARGUMENT", label);
  }
  assert.equal(existsSync(join(absent.project, ".pm")), false);

  const fixture = freshProject(t, "pm-owner-cli-unicode-");
  const initialized = runProjectCli([
    "init",
    "--project",
    fixture.project,
    "--name",
    "中文负责人项目",
    "--objective",
    "合成 owner CLI 验收",
  ]);
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.equal(initialized.stderr, "");
  const initializedPayload = parseSingleJsonLine(
    initialized.stdout,
    "owner CLI init",
  );
  exactKeys(
    initializedPayload,
    ["id", "name", "objective", "revision", "createdAt", "updatedAt", "dbPath", "gitIgnored"],
    "owner CLI init",
  );
  assert.equal(initializedPayload.name, "中文负责人项目");
  assert.equal(initializedPayload.objective, "合成 owner CLI 验收");
  assert.equal(initializedPayload.revision, 1);

  const applyPath = writeJson(
    fixture.root,
    "负责人 批次.json",
    batch(1, [
      input("U-CLI", "user", "用户明确给出负责人标签"),
      node("ROOT-CLI"),
      node("N-CLI", { parentId: "ROOT-CLI", title: "中文 任务" }),
      ownerSet("N-CLI", "  Team 中文  ", "U-CLI"),
    ]),
  );
  assertCliSuccess(
    runProjectCli(["apply", "--project", fixture.project, "--file", applyPath]),
    { revision: 2, applied: 4 },
    "owner CLI apply",
  );
  const expected = {
    revision: 2,
    rootId: null,
    owners: [
      {
        owner: "Team 中文",
        nodes: [
          {
            id: "N-CLI",
            title: "中文 任务",
            parentId: "ROOT-CLI",
            state: "planned",
            inputId: "U-CLI",
          },
        ],
        counts: counts({ planned: 1 }),
        points: { total: 0, completed: 0, missing: ["N-CLI"] },
      },
    ],
    unassigned: [],
  };
  assertCliSuccess(
    runProjectCli(["owners", "--project", fixture.project]),
    expected,
    "owners CLI query",
  );
  assertCliSuccess(
    runProjectCli([
      "owners",
      "--project",
      fixture.project,
      "--root",
      "ROOT-CLI",
      "--owner",
      "Team 中文",
    ]),
    { ...expected, rootId: "ROOT-CLI" },
    "owners CLI root and owner filter",
  );
  assertCliSuccess(
    runProjectCli([
      "owners",
      "--project",
      fixture.project,
      "--owner",
      "team 中文",
    ]),
    { revision: 2, rootId: null, owners: [], unassigned: [] },
    "owners CLI case-sensitive miss",
  );

  const helpResult = runProjectCli(["--help"]);
  assert.equal(helpResult.status, 0, helpResult.stderr);
  assert.equal(helpResult.stderr, "");
  const help = parseSingleJsonLine(helpResult.stdout, "owner CLI help");
  assert.deepEqual(Object.keys(help).sort(), ["commands", "examples", "usage"]);
  assert.equal(
    help.commands.owners,
    "--project ROOT [--root ID] [--owner NAME]",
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

test("owner writes preserve workload, dependency, base, and unrelated data; existing command payloads do not gain owner fields; later extension writes preserve owners", (t) => {
  const fixture = initializeProject(t, "pm-owner-coexist-");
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
      propose("W-COEXIST", "B-COEXIST", 3),
      confirm("W-COEXIST", "U-COEXIST"),
      dependencyAdd("A-COEXIST", "B-COEXIST", "O-COEXIST"),
    ]);
  } finally {
    store.close();
  }
  let db = new DatabaseSync(projectDatabasePath(fixture.project));
  db.exec(`
    CREATE TABLE synthetic_unrelated_owner_data (
      id INTEGER PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT INTO synthetic_unrelated_owner_data (id, value)
    VALUES (1, 'keep owner writes isolated');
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
  const beforeOwner = extensionSnapshot(fixture.project);

  const ownerStore = new ProjectStore(fixture.project);
  try {
    applyNext(ownerStore, [
      ownerSet("A-COEXIST", "Maintainer", "U-COEXIST"),
    ]);
    assert.deepEqual(extensionSnapshot(fixture.project), beforeOwner);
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
    const tree = parseSingleJsonLine(treeBefore, "tree before owner");
    assert.equal(Object.hasOwn(tree[0], "owner"), false);

    const ownerBeforeOtherExtensions = ownerRows(fixture.project);
    applyNext(ownerStore, [
      dependencyRemove(
        "A-COEXIST",
        "B-COEXIST",
        "U-COEXIST",
        "replace the synthetic dependency source",
      ),
      dependencyAdd("A-COEXIST", "B-COEXIST", "U-COEXIST"),
      propose("W-COEXIST-PENDING", "B-COEXIST", 5),
    ]);
    assert.deepEqual(ownerRows(fixture.project), ownerBeforeOtherExtensions);

    const beforeClear = extensionSnapshot(fixture.project);
    applyNext(ownerStore, [
      ownerClear("A-COEXIST", "U-COEXIST", "clear after coexistence checks"),
    ]);
    assert.deepEqual(extensionSnapshot(fixture.project), beforeClear);
    assert.deepEqual(ownerRows(fixture.project), []);
  } finally {
    ownerStore.close();
  }

  db = new DatabaseSync(projectDatabasePath(fixture.project));
  assert.equal(
    db.prepare("SELECT value FROM synthetic_unrelated_owner_data WHERE id = 1").get()
      .value,
    "keep owner writes isolated",
  );
  db.close();
});

test("stale instances and separate processes cannot overwrite an owner revision", { timeout: 25_000 }, async (t) => {
  const fixture = initializeProject(t, "pm-owner-stale-");
  const setup = new ProjectStore(fixture.project);
  applyNext(setup, [
    input("U-STALE", "user"),
    node("A-STALE"),
    node("B-STALE"),
  ]);
  setup.close();

  const first = new ProjectStore(fixture.project);
  const stale = new ProjectStore(fixture.project);
  try {
    assert.deepEqual(
      first.apply(batch(2, [ownerSet("A-STALE", "First", "U-STALE")])),
      { revision: 3, applied: 1 },
    );
    assertThrowsCode(
      () => stale.apply(batch(2, [ownerSet("B-STALE", "Stale", "U-STALE")])),
      "STALE_REVISION",
      "stale owner writer",
    );
    assert.deepEqual(first.owners().owners.map(({ owner }) => owner), ["First"]);
  } finally {
    first.close();
    stale.close();
  }

  const race = initializeProject(t, "pm-owner-process-race-");
  const raceSetup = new ProjectStore(race.project);
  applyNext(raceSetup, [
    input("U-RACE", "user"),
    node("N-RACE"),
  ]);
  const expectedRevision = raceSetup.info().revision;
  raceSetup.close();

  const workers = Array.from({ length: 4 }, (_, index) =>
    startApplyWorker(
      race.project,
      batch(expectedRevision, [
        ownerSet("N-RACE", `Worker-${index + 1}`, "U-RACE"),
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
    const result = verify.owners();
    assert.equal(result.revision, expectedRevision + 1);
    assert.equal(result.owners.length, 1);
    assert.match(result.owners[0].owner, /^Worker-[1-4]$/u);
    assert.equal(verify.history().length, expectedRevision + 1);
  } finally {
    verify.close();
  }
});

test("owners reads expose one consistent WAL snapshot while owner and node data change together", { timeout: 25_000 }, async (t) => {
  const fixture = initializeProject(t, "pm-owner-snapshot-");
  const setup = new ProjectStore(fixture.project);
  applyNext(setup, [
    input("U-SNAPSHOT", "user"),
    node("N-SNAPSHOT", { title: "OFF-2" }),
    ownerSet("N-SNAPSHOT", "OFF", "U-SNAPSHOT"),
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
          actor: "owner-snapshot-writer",
          reason: "toggle owner on",
          changes: [
            { op: "node.update", id: "N-SNAPSHOT", patch: { title: "ON-" + revision } },
            { op: "owner.set", nodeId: "N-SNAPSHOT", owner: "ON", inputId: "U-SNAPSHOT" },
          ],
        });
        if (cycle === 0) process.send({ type: "started", revision });
        sleep(5);
        revision = store.info().revision + 1;
        store.apply({
          expectedRevision: revision - 1,
          actor: "owner-snapshot-writer",
          reason: "toggle owner off",
          changes: [
            { op: "node.update", id: "N-SNAPSHOT", patch: { title: "OFF-" + revision } },
            { op: "owner.set", nodeId: "N-SNAPSHOT", owner: "OFF", inputId: "U-SNAPSHOT" },
          ],
        });
        sleep(5);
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
      const error = new Error(`owner snapshot writer failed with ${message.code}`);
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
        `owner snapshot writer exited ${code}/${signal}: ${stderr}`,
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
  for (let index = 0; index < 250; index += 1) {
    const result = reader.owners();
    assert.equal(result.owners.length, 1);
    const entry = result.owners[0];
    assert.equal(entry.nodes.length, 1);
    if (result.revision % 2 === 0) {
      evenSnapshots += 1;
      assert.equal(entry.owner, "OFF");
      assert.equal(entry.nodes[0].title, `OFF-${result.revision}`);
    } else {
      oddSnapshots += 1;
      assert.equal(entry.owner, "ON");
      assert.equal(entry.nodes[0].title, `ON-${result.revision}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  }
  const completion = await done;
  assert.equal(completion.revision, 22);
  assert.ok(oddSnapshots > 0, "expected at least one committed odd owner snapshot");
  assert.ok(evenSnapshots > 0, "expected at least one committed even owner snapshot");
  const final = reader.owners();
  assert.equal(final.revision, 22);
  assert.equal(final.owners[0].owner, "OFF");
  assert.equal(final.owners[0].nodes[0].title, "OFF-22");
});

test("future owner schemas are rejected on open, pre-opened reads and writes, and initialization without repair", (t) => {
  const future = createBaseCorruptionFixture(t, "pm-owner-future-open-");
  let db = new DatabaseSync(projectDatabasePath(future.project));
  createExactOwnerTables(db, 99);
  db.close();
  assertThrowsCode(() => {
    const invalidStore = new ProjectStore(future.project);
    invalidStore.close();
  }, "UNSUPPORTED_SCHEMA_VERSION", "future owner schema open");
  db = new DatabaseSync(projectDatabasePath(future.project));
  assert.equal(
    db.prepare("SELECT version FROM pm_project_owner_schema WHERE id = 1").get()
      .version,
    99,
  );
  db.close();

  const preopenedFixture = initializeProject(t, "pm-owner-future-preopened-");
  const preopened = new ProjectStore(preopenedFixture.project);
  db = new DatabaseSync(projectDatabasePath(preopenedFixture.project));
  createExactOwnerTables(db, 99);
  db.close();
  try {
    assertThrowsCode(
      () => preopened.owners(),
      "UNSUPPORTED_SCHEMA_VERSION",
      "pre-opened owner query future schema",
    );
    assertThrowsCode(
      () => applyNext(preopened, [node("NEVER")]),
      "UNSUPPORTED_SCHEMA_VERSION",
      "pre-opened owner write future schema",
    );
    assert.equal(preopened.info().revision, 1);
  } finally {
    preopened.close();
  }

  const initializeGuard = freshProject(t, "pm-owner-future-initialize-");
  mkdirSync(join(initializeGuard.project, ".pm"));
  db = new DatabaseSync(projectDatabasePath(initializeGuard.project));
  createExactOwnerTables(db, 99);
  db.close();
  assertThrowsCode(
    () =>
      ProjectStore.initialize(initializeGuard.project, {
        name: "Must not overwrite future owner schema",
        objective: "Future owner extension remains untouched",
      }),
    "UNSUPPORTED_SCHEMA_VERSION",
    "owner future schema initialize guard",
  );
  db = new DatabaseSync(projectDatabasePath(initializeGuard.project));
  assert.equal(
    db.prepare("SELECT version FROM pm_project_owner_schema WHERE id = 1").get()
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

test("owner primary keys with non-binary collation are rejected before reads, writes, or backup use", (t) => {
  const fixture = initializeProject(t, "pm-owner-nocase-primary-key-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-OWNER-COLLATION", "user"),
      node("A"),
      node("a"),
      ownerSet("A", "Alice", "U-OWNER-COLLATION"),
    ]);
    const revision = store.info().revision;
    const rows = ownerRows(fixture.project);

    const db = new DatabaseSync(projectDatabasePath(fixture.project));
    try {
      db.exec(`
        ALTER TABLE pm_project_owners RENAME TO saved_owner_rows;
        CREATE TABLE pm_project_owners (
          node_id TEXT COLLATE NOCASE NOT NULL PRIMARY KEY
            REFERENCES pm_project_nodes(id),
          owner TEXT NOT NULL,
          input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
          set_revision INTEGER NOT NULL
        );
        INSERT INTO pm_project_owners SELECT * FROM saved_owner_rows;
        DROP TABLE saved_owner_rows;
      `);
    } finally {
      db.close();
    }

    assertThrowsCode(() => {
      const reopened = new ProjectStore(fixture.project);
      reopened.close();
    }, "INVALID_STATE", "non-binary owner primary key reopen");
    assertThrowsCode(
      () => store.owners(),
      "INVALID_STATE",
      "pre-opened owner query with non-binary primary key",
    );
    assertThrowsCode(
      () => applyNext(store, [ownerSet("a", "Bob", "U-OWNER-COLLATION")]),
      "INVALID_STATE",
      "pre-opened owner write with non-binary primary key",
    );

    const verify = new DatabaseSync(projectDatabasePath(fixture.project));
    try {
      assert.equal(
        verify.prepare("SELECT revision FROM pm_project_meta WHERE id = 1").get()
          .revision,
        revision,
      );
    } finally {
      verify.close();
    }
    assert.deepEqual(ownerRows(fixture.project), rows);
    assertThrowsCode(
      () => checkBackup(projectDatabasePath(fixture.project)),
      "INVALID_BACKUP",
      "non-binary owner primary key backup check",
    );
  } finally {
    store.close();
  }
});

test("missing, extra, wrong-column, illegal-row, dangling, and non-user owner extensions are INVALID_STATE and INVALID_BACKUP without repair", (t) => {
  const cases = [
    {
      label: "missing owners table",
      configure(db) {
        db.exec(`
          CREATE TABLE pm_project_owner_schema (
            id INTEGER PRIMARY KEY,
            version INTEGER NOT NULL
          );
          INSERT INTO pm_project_owner_schema (id, version) VALUES (1, 1);
        `);
      },
    },
    {
      label: "owners table without schema",
      configure(db) {
        db.exec(`
          CREATE TABLE pm_project_owners (
            node_id TEXT PRIMARY KEY REFERENCES pm_project_nodes(id),
            owner TEXT NOT NULL,
            input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
            set_revision INTEGER NOT NULL
          );
        `);
      },
    },
    {
      label: "extra reserved owner table",
      configure(db) {
        createExactOwnerTables(db);
        db.exec("CREATE TABLE PM_PROJECT_OWNER_EXTRA (value TEXT)");
      },
    },
    {
      label: "wrong owner columns",
      configure(db) {
        db.exec(`
          CREATE TABLE pm_project_owner_schema (id INTEGER, version INTEGER);
          INSERT INTO pm_project_owner_schema (id, version) VALUES (1, 1);
          CREATE TABLE pm_project_owners (
            node_id TEXT,
            owner TEXT,
            input_id TEXT,
            wrong_revision INTEGER
          );
        `);
      },
    },
    {
      label: "multiple schema rows",
      configure(db) {
        db.exec(`
          CREATE TABLE pm_project_owner_schema (id INTEGER, version INTEGER);
          INSERT INTO pm_project_owner_schema (id, version) VALUES (1, 1), (2, 1);
          CREATE TABLE pm_project_owners (
            node_id TEXT PRIMARY KEY REFERENCES pm_project_nodes(id),
            owner TEXT NOT NULL,
            input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
            set_revision INTEGER NOT NULL
          );
        `);
      },
    },
    {
      label: "unnormalized owner row",
      configure(db) {
        createExactOwnerTables(db);
        db.prepare(`
          INSERT INTO pm_project_owners (node_id, owner, input_id, set_revision)
          VALUES ('A-CORRUPT', ' Alice ', 'U-CORRUPT', 2)
        `).run();
      },
    },
    {
      label: "control owner row",
      configure(db) {
        createExactOwnerTables(db);
        db.prepare(`
          INSERT INTO pm_project_owners (node_id, owner, input_id, set_revision)
          VALUES (?, ?, ?, ?)
        `).run("A-CORRUPT", "Alice\u202e", "U-CORRUPT", 2);
      },
    },
    {
      label: "owner row too long",
      configure(db) {
        createExactOwnerTables(db);
        db.prepare(`
          INSERT INTO pm_project_owners (node_id, owner, input_id, set_revision)
          VALUES (?, ?, ?, ?)
        `).run("A-CORRUPT", "x".repeat(201), "U-CORRUPT", 2);
      },
    },
    {
      label: "owner revision zero",
      configure(db) {
        createExactOwnerTables(db);
        db.prepare(`
          INSERT INTO pm_project_owners (node_id, owner, input_id, set_revision)
          VALUES ('A-CORRUPT', 'Alice', 'U-CORRUPT', 0)
        `).run();
      },
    },
    {
      label: "owner revision from future",
      configure(db) {
        createExactOwnerTables(db);
        db.prepare(`
          INSERT INTO pm_project_owners (node_id, owner, input_id, set_revision)
          VALUES ('A-CORRUPT', 'Alice', 'U-CORRUPT', 3)
        `).run();
      },
    },
    {
      label: "dangling owner node",
      configure(db) {
        createExactOwnerTables(db);
        db.exec("PRAGMA foreign_keys = OFF");
        db.prepare(`
          INSERT INTO pm_project_owners (node_id, owner, input_id, set_revision)
          VALUES ('MISSING-CORRUPT', 'Alice', 'U-CORRUPT', 2)
        `).run();
      },
    },
    {
      label: "dangling owner input",
      configure(db) {
        createExactOwnerTables(db);
        db.exec("PRAGMA foreign_keys = OFF");
        db.prepare(`
          INSERT INTO pm_project_owners (node_id, owner, input_id, set_revision)
          VALUES ('A-CORRUPT', 'Alice', 'MISSING-CORRUPT', 2)
        `).run();
      },
    },
    {
      label: "owner source is observation",
      configure(db) {
        createExactOwnerTables(db);
        db.prepare(`
          INSERT INTO pm_project_owners (node_id, owner, input_id, set_revision)
          VALUES ('A-CORRUPT', 'Alice', 'O-CORRUPT', 2)
        `).run();
      },
    },
  ];

  for (const entry of cases) {
    const fixture = createBaseCorruptionFixture(
      t,
      `pm-owner-malformed-${entry.label.replaceAll(" ", "-")}-`,
    );
    const db = new DatabaseSync(projectDatabasePath(fixture.project));
    entry.configure(db);
    db.close();
    assertThrowsCode(() => {
      const invalidStore = new ProjectStore(fixture.project);
      invalidStore.close();
    }, "INVALID_STATE", entry.label);
    assert.ok(
      ownerTableNames(fixture.project).length > 0,
      `${entry.label}: malformed owner extension was unexpectedly repaired`,
    );
    assertThrowsCode(
      () => checkBackup(projectDatabasePath(fixture.project)),
      "INVALID_BACKUP",
      `${entry.label} backup check`,
    );
  }

  const preopenedFixture = initializeProject(t, "pm-owner-malformed-preopened-");
  const preopened = new ProjectStore(preopenedFixture.project);
  const revision = preopened.info().revision;
  const db = new DatabaseSync(projectDatabasePath(preopenedFixture.project));
  db.exec("CREATE TABLE pm_project_owner_orphan (value TEXT)");
  db.close();
  try {
    assertThrowsCode(
      () => preopened.owners(),
      "INVALID_STATE",
      "pre-opened malformed owner query",
    );
    assertThrowsCode(
      () => applyNext(preopened, [node("NEVER")]),
      "INVALID_STATE",
      "pre-opened malformed owner write",
    );
    assert.equal(preopened.info().revision, revision);
  } finally {
    preopened.close();
  }
});

test("backup, check, and restore round-trip owners and reject future or invalid owner extensions with dependency-style codes", (t) => {
  const source = initializeProject(t, "pm-owner-backup-source-");
  const sourceStore = new ProjectStore(source.project);
  try {
    applyNext(sourceStore, [
      input("U-BACKUP", "user"),
      input("O-BACKUP", "observation"),
      node("ROOT-BACKUP"),
      node("A-BACKUP", { parentId: "ROOT-BACKUP" }),
      node("B-BACKUP", {
        parentId: "ROOT-BACKUP",
        state: "done",
        acceptance: "Accepted backup node",
        evidence: "Verified backup node",
      }),
      ownerSet("ROOT-BACKUP", "Lead", "U-BACKUP"),
      ownerSet("B-BACKUP", "Builder", "U-BACKUP"),
    ]);
  } finally {
    sourceStore.close();
  }
  const expectedStore = new ProjectStore(source.project);
  const expected = expectedStore.owners();
  expectedStore.close();

  const files = temporaryRoot(t, "pm-owner-backup-files-");
  const backup = join(files, "valid owner backup.sqlite");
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
        asciiIdentifierKey(name).startsWith("pm_project_owner"),
      ),
    ["pm_project_owner_schema", "pm_project_owners"],
  );
  backupDb.close();

  const restored = freshProject(t, "pm-owner-backup-restored-");
  restoreProject(restored.project, backup);
  const restoredStore = new ProjectStore(restored.project);
  try {
    assert.deepEqual(restoredStore.owners(), expected);
  } finally {
    restoredStore.close();
  }

  const future = join(files, "future owner.sqlite");
  copyFileSync(backup, future);
  let db = new DatabaseSync(future);
  db.prepare("UPDATE pm_project_owner_schema SET version = 99 WHERE id = 1").run();
  db.close();
  assertThrowsCode(
    () => checkBackup(future),
    "UNSUPPORTED_SCHEMA_VERSION",
    "future owner backup check",
  );
  const futureRestore = freshProject(t, "pm-owner-future-restore-");
  assertThrowsCode(
    () => restoreProject(futureRestore.project, future),
    "UNSUPPORTED_SCHEMA_VERSION",
    "future owner restore",
  );
  const futureSource = copyDatabaseIntoProject(
    t,
    future,
    "pm-owner-future-backup-source-",
  );
  const futureOut = join(files, "future owner out.sqlite");
  assertThrowsCode(
    () => backupProject(futureSource.project, { out: futureOut }),
    "UNSUPPORTED_SCHEMA_VERSION",
    "future owner backup source",
  );
  assert.equal(existsSync(futureOut), false);

  const invalid = join(files, "invalid owner.sqlite");
  copyFileSync(backup, invalid);
  db = new DatabaseSync(invalid);
  db.prepare(`
    UPDATE pm_project_owners
    SET input_id = 'O-BACKUP'
    WHERE node_id = 'B-BACKUP'
  `).run();
  db.close();
  assertThrowsCode(
    () => checkBackup(invalid),
    "INVALID_BACKUP",
    "non-user owner backup check",
  );
  const invalidRestore = freshProject(t, "pm-owner-invalid-restore-");
  assertThrowsCode(
    () => restoreProject(invalidRestore.project, invalid),
    "INVALID_BACKUP",
    "non-user owner restore",
  );
  const invalidSource = copyDatabaseIntoProject(
    t,
    invalid,
    "pm-owner-invalid-backup-source-",
  );
  const invalidOut = join(files, "invalid owner out.sqlite");
  assertThrowsCode(
    () => backupProject(invalidSource.project, { out: invalidOut }),
    "INVALID_BACKUP",
    "non-user owner backup source",
  );
  assert.equal(existsSync(invalidOut), false);
});
