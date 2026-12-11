import assert from "node:assert/strict";
import { POSIX_SIGNAL_SKIP } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { backupProject, restoreProject } from "../src/project-backup.js";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";
import {
  compareBaseline,
  compareScope,
} from "../src/scope-baseline.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const baselineCli = fileURLToPath(
  new URL("../src/baseline-cli.js", import.meta.url),
);

function temporaryDirectory(t, prefix = "pm-scope-baseline-test-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function syntheticProject(t, prefix = "pm-scope-baseline-project-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "project");
  mkdirSync(project);
  return { root, project };
}

function scopeNode(id, overrides = {}) {
  return {
    id,
    title: id,
    description: "",
    acceptance: "",
    category: "general",
    parentId: null,
    state: "planned",
    points: null,
    ...overrides,
  };
}

function scopeSide(revision, nodes, projectId = "PROJECT") {
  return { projectId, revision, nodes };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function logicalTables(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const names = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name);
    return Object.fromEntries(
      names.map((name) => [
        name,
        db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all(),
      ]),
    );
  } finally {
    db.close();
  }
}

function runCli(args, options = {}) {
  return spawnSync(
    process.execPath,
    [...(options.nodeArgs ?? []), baselineCli, ...args],
    {
      cwd: options.cwd ?? repositoryRoot,
      env: { ...process.env, ...(options.env ?? {}) },
      encoding: "utf8",
      timeout: options.timeout ?? 20_000,
    },
  );
}

function parseLine(text) {
  const value = text.trim();
  assert.notEqual(value, "");
  assert.equal(value.split("\n").length, 1);
  return JSON.parse(value);
}

function assertCliFailure(result, code) {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message.length, 0);
  return payload;
}

function initializeComparedProject(t, prefix = "pm-scope-baseline-integration-") {
  const fixture = syntheticProject(t, prefix);
  ProjectStore.initialize(fixture.project, {
    name: "Synthetic scope comparison",
    objective: "Compare one synthetic backup with its current plan",
  });
  const store = new ProjectStore(fixture.project);
  try {
    store.apply({
      expectedRevision: 1,
      actor: "scope-baseline-test",
      reason: "create baseline scope",
      changes: [
        {
          op: "input.add",
          id: "U-POINTS",
          kind: "user",
          text: "Confirm the synthetic point values.",
          source: "test fixture",
        },
        {
          op: "node.add",
          id: "ROOT",
          title: "Comparison root",
          description: "Synthetic root",
        },
        {
          op: "node.add",
          id: "A",
          parentId: "ROOT",
          title: "Finish A",
          acceptance: "A has synthetic evidence",
        },
        {
          op: "node.add",
          id: "B",
          parentId: "ROOT",
          title: "Cancel B",
        },
        {
          op: "workload.propose",
          id: "W-A",
          nodeId: "A",
          points: 2,
          rationale: "Synthetic estimate A",
        },
        { op: "workload.confirm", id: "W-A", inputId: "U-POINTS" },
        {
          op: "workload.propose",
          id: "W-B",
          nodeId: "B",
          points: 3,
          rationale: "Synthetic estimate B",
        },
        { op: "workload.confirm", id: "W-B", inputId: "U-POINTS" },
      ],
    });
  } finally {
    store.close();
  }
  const baseline = backupProject(fixture.project, {
    out: join(fixture.root, "baseline.sqlite"),
  });
  const current = new ProjectStore(fixture.project);
  try {
    current.apply({
      expectedRevision: 2,
      actor: "scope-baseline-test",
      reason: "change current scope",
      changes: [
        {
          op: "node.update",
          id: "A",
          patch: { state: "done", evidence: "Synthetic evidence" },
        },
        { op: "node.update", id: "B", patch: { state: "cancelled" } },
        {
          op: "node.add",
          id: "C",
          parentId: "ROOT",
          title: "New unestimated task",
        },
      ],
    });
  } finally {
    current.close();
  }
  return { ...fixture, baseline: baseline.out };
}

test("compareScope reports exact full-scope summaries and change lists", () => {
  const baseline = scopeSide(4, [
    scopeNode("ROOT"),
    scopeNode("OTHER"),
    scopeNode("A", { parentId: "ROOT", points: 3 }),
    scopeNode("CANCEL", { parentId: "ROOT", points: 2 }),
    scopeNode("RESTORE", { parentId: "ROOT", state: "cancelled" }),
    scopeNode("CHANGE", {
      parentId: "ROOT",
      title: "Old title",
      description: "old description",
      acceptance: "old acceptance",
      category: "old-category",
      points: 5,
    }),
    scopeNode("COMPLETE", {
      parentId: "ROOT",
      state: "in_progress",
      points: 1,
    }),
    scopeNode("REMOVE", { parentId: "ROOT", points: 2 }),
    scopeNode("STATE", { parentId: "ROOT", state: "blocked" }),
  ]);
  const current = scopeSide(7, [
    scopeNode("ROOT"),
    scopeNode("OTHER"),
    scopeNode("A", { parentId: "ROOT", points: 3 }),
    scopeNode("CANCEL", { parentId: "ROOT", state: "cancelled" }),
    scopeNode("RESTORE", { parentId: "ROOT", points: 1 }),
    scopeNode("CHANGE", {
      parentId: "OTHER",
      title: "New title",
      description: "new description",
      acceptance: "new acceptance",
      category: "new-category",
      points: 8,
    }),
    scopeNode("COMPLETE", { parentId: "ROOT", state: "done", points: 1 }),
    scopeNode("ADD", { parentId: "ROOT", points: 3 }),
    scopeNode("STATE", { parentId: "ROOT", state: "planned" }),
  ]);

  assert.deepEqual(compareScope(baseline, current), {
    projectId: "PROJECT",
    rootId: null,
    baseline: { revision: 4, leaves: 7, points: 13, missingPoints: 2 },
    current: { revision: 7, leaves: 6, points: 16, missingPoints: 1 },
    added: [
      { id: "ADD", title: "ADD", state: "planned", points: 3, elsewhere: false },
    ],
    removed: [
      {
        id: "REMOVE",
        title: "REMOVE",
        state: "planned",
        points: 2,
        elsewhere: false,
      },
    ],
    cancelled: [{ id: "CANCEL", title: "CANCEL" }],
    restored: [{ id: "RESTORE", title: "RESTORE" }],
    changed: [
      { id: "CANCEL", title: "CANCEL", fields: ["points"] },
      {
        id: "CHANGE",
        title: "New title",
        fields: [
          "title",
          "description",
          "acceptance",
          "category",
          "parentId",
          "points",
        ],
      },
      { id: "RESTORE", title: "RESTORE", fields: ["points"] },
    ],
    completed: [{ id: "COMPLETE", title: "COMPLETE" }],
    pointsDelta: null,
  });
});

test("root scopes are selected independently and mark moved nodes as elsewhere", () => {
  const baseline = scopeSide(2, [
    scopeNode("ROOT"),
    scopeNode("OUT"),
    scopeNode("MOVE-OUT", { parentId: "ROOT", points: 1 }),
    scopeNode("MOVE-IN", { parentId: "OUT", points: 2 }),
    scopeNode("OLD-ONLY", { parentId: "ROOT", points: 3 }),
    scopeNode("STAY", { parentId: "ROOT", points: 5 }),
  ]);
  const current = scopeSide(3, [
    scopeNode("ROOT"),
    scopeNode("OUT"),
    scopeNode("MOVE-OUT", { parentId: "OUT", points: 1 }),
    scopeNode("MOVE-IN", { parentId: "ROOT", points: 2 }),
    scopeNode("NEW-ONLY", { parentId: "ROOT", points: 8 }),
    scopeNode("STAY", { parentId: "ROOT", points: 5 }),
  ]);

  const result = compareScope(baseline, current, { rootId: "ROOT" });
  assert.deepEqual(result.baseline, {
    revision: 2,
    leaves: 3,
    points: 9,
    missingPoints: 0,
  });
  assert.deepEqual(result.current, {
    revision: 3,
    leaves: 3,
    points: 15,
    missingPoints: 0,
  });
  assert.deepEqual(result.added, [
    {
      id: "MOVE-IN",
      title: "MOVE-IN",
      state: "planned",
      points: 2,
      elsewhere: true,
    },
    {
      id: "NEW-ONLY",
      title: "NEW-ONLY",
      state: "planned",
      points: 8,
      elsewhere: false,
    },
  ]);
  assert.deepEqual(result.removed, [
    {
      id: "MOVE-OUT",
      title: "MOVE-OUT",
      state: "planned",
      points: 1,
      elsewhere: true,
    },
    {
      id: "OLD-ONLY",
      title: "OLD-ONLY",
      state: "planned",
      points: 3,
      elsewhere: false,
    },
  ]);
  assert.deepEqual(result.changed, []);
  assert.equal(result.pointsDelta, 6);
});

test("a root present on only one side gives an empty scope on the other side", () => {
  const baseline = scopeSide(1, [scopeNode("OLD", { points: 2 })]);
  const current = scopeSide(2, [
    scopeNode("NEW"),
    scopeNode("NEW-LEAF", { parentId: "NEW", points: 3 }),
  ]);
  const added = compareScope(baseline, current, { rootId: "NEW" });
  assert.deepEqual(added.baseline, {
    revision: 1,
    leaves: 0,
    points: 0,
    missingPoints: 0,
  });
  assert.deepEqual(added.current, {
    revision: 2,
    leaves: 1,
    points: 3,
    missingPoints: 0,
  });
  assert.deepEqual(
    added.added.map(({ id, elsewhere }) => ({ id, elsewhere })),
    [
      { id: "NEW", elsewhere: false },
      { id: "NEW-LEAF", elsewhere: false },
    ],
  );
  assert.equal(added.pointsDelta, 3);

  assert.throws(
    () => compareScope(baseline, current, { rootId: "MISSING" }),
    expectCode("NOT_FOUND"),
  );
});

test("lists use Unicode code-point order rather than locale or UTF-16 order", () => {
  const baseline = scopeSide(1, []);
  const current = scopeSide(1, [
    scopeNode("😀", { points: 1 }),
    scopeNode("A", { points: 1 }),
    scopeNode("\ue000", { points: 1 }),
  ]);
  assert.deepEqual(
    compareScope(baseline, current).added.map(({ id }) => id),
    ["A", "\ue000", "😀"],
  );
});

test("pointsDelta is calculated only when neither side has missing leaf points", () => {
  const complete = compareScope(
    scopeSide(1, [scopeNode("A", { points: 2 })]),
    scopeSide(2, [scopeNode("A", { points: 5 })]),
  );
  assert.equal(complete.pointsDelta, 3);
  assert.deepEqual(complete.changed, [
    { id: "A", title: "A", fields: ["points"] },
  ]);

  const missing = compareScope(
    scopeSide(1, [scopeNode("A", { points: null })]),
    scopeSide(2, [scopeNode("A", { points: 5 })]),
  );
  assert.equal(missing.pointsDelta, null);
});

test("project identity and revision errors use their exact public codes", () => {
  const node = scopeNode("A", { points: 1 });
  assert.throws(
    () => compareScope(scopeSide(1, [node], "A"), scopeSide(1, [node], "B")),
    expectCode("PROJECT_MISMATCH"),
  );
  assert.throws(
    () => compareScope(scopeSide(3, [node]), scopeSide(2, [node])),
    expectCode("BASELINE_NEWER"),
  );
});

test("pure inputs, options, arrays, states, points, parents, and cycles are strict", () => {
  const valid = scopeSide(1, [scopeNode("A", { points: 1 })]);
  const invalidCalls = [
    () => compareScope(valid, valid, null),
    () => compareScope(valid, valid, { extra: true }),
    () => compareScope(valid, valid, { rootId: 1 }),
    () => compareScope({ revision: 1, nodes: [] }, valid),
    () => compareScope({ ...valid, extra: true }, valid),
    () => compareScope({ ...valid, revision: 0 }, valid),
    () => compareScope({ ...valid, projectId: " " }, valid),
    () => compareScope({ ...valid, nodes: [scopeNode("A"), scopeNode("A")] }, valid),
    () => compareScope({ ...valid, nodes: [scopeNode("A", { state: "unknown" })] }, valid),
    () => compareScope({ ...valid, nodes: [scopeNode("A", { points: 4 })] }, valid),
    () => compareScope({ ...valid, nodes: [scopeNode("A", { parentId: "MISSING" })] }, valid),
    () => compareScope({ ...valid, nodes: [scopeNode("A", { title: "" })] }, valid),
    () => compareScope({ ...valid, nodes: [scopeNode("A", { extra: true })] }, valid),
    () =>
      compareScope(
        {
          ...valid,
          nodes: [scopeNode("A"), scopeNode("B", { parentId: "A" })].map(
            (node) => (node.id === "A" ? { ...node, parentId: "B" } : node),
          ),
        },
        valid,
      ),
    () =>
      compareScope(
        {
          ...valid,
          nodes: [
            scopeNode("P", { points: 1 }),
            scopeNode("C", { parentId: "P" }),
          ],
        },
        valid,
      ),
    () =>
      compareScope(
        { ...valid, nodes: [scopeNode("A", { state: "cancelled", points: 1 })] },
        valid,
      ),
  ];
  const sparse = [];
  sparse.length = 1;
  invalidCalls.push(() => compareScope({ ...valid, nodes: sparse }, valid));

  let getterCalled = false;
  const accessor = scopeNode("A");
  Object.defineProperty(accessor, "title", {
    enumerable: true,
    get() {
      getterCalled = true;
      return "secret";
    },
  });
  invalidCalls.push(() => compareScope({ ...valid, nodes: [accessor] }, valid));

  for (const call of invalidCalls) assert.throws(call, expectCode("INVALID_ARGUMENT"));
  assert.equal(getterCalled, false);
});

test("revoked proxies are INVALID_ARGUMENT for both scope comparison APIs", (t) => {
  function revoked(value) {
    const { proxy, revoke } = Proxy.revocable(value, {});
    revoke();
    return proxy;
  }

  const valid = scopeSide(1, []);
  const fixture = initializeComparedProject(t, "pm-scope-baseline-revoked-");
  const calls = [
    () => compareScope(valid, valid, revoked({})),
    () => compareScope(revoked(valid), valid),
    () => compareScope({ ...valid, nodes: revoked([]) }, valid),
    () => compareBaseline(fixture.project, fixture.baseline, revoked({})),
  ];
  for (const call of calls) {
    assert.throws(call, expectCode("INVALID_ARGUMENT"));
  }
});

test("compareScope is deterministic and does not mutate either input", () => {
  const baseline = scopeSide(1, [
    scopeNode("ROOT"),
    scopeNode("B", { parentId: "ROOT", points: 2 }),
    scopeNode("A", { parentId: "ROOT", points: 1 }),
  ]);
  const current = structuredClone(baseline);
  current.revision = 2;
  current.nodes.find(({ id }) => id === "A").title = "Changed A";
  const beforeBaseline = structuredClone(baseline);
  const beforeCurrent = structuredClone(current);

  const first = JSON.stringify(compareScope(baseline, current));
  const second = JSON.stringify(compareScope(baseline, current));
  assert.equal(second, first);
  assert.deepEqual(baseline, beforeBaseline);
  assert.deepEqual(current, beforeCurrent);
});

test("compareBaseline handles deep valid plans and reports deep backup cycles", { timeout: 30000 }, (t) => {
  const fixture = syntheticProject(t, "pm-scope-baseline-deep-");
  ProjectStore.initialize(fixture.project, {
    name: "Synthetic deep scope",
    objective: "Exercise iterative baseline traversal",
  });
  const count = 20_000;
  const nodeId = (value) => `N${String(value).padStart(5, "0")}`;
  const db = new DatabaseSync(projectDatabasePath(fixture.project));
  try {
    db.exec("BEGIN");
    const insert = db.prepare(`
      INSERT INTO pm_project_nodes (
        id, parent_id, title, description, category, state,
        acceptance, evidence, input_id, created_revision, created_index
      ) VALUES (?, ?, ?, '', 'general', 'planned', '', '', NULL, 1, ?)
    `);
    let parentId = null;
    let index = 0;
    for (let value = count; value >= 1; value -= 1) {
      const id = nodeId(value);
      insert.run(id, parentId, id, index);
      parentId = id;
      index += 1;
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  } finally {
    db.close();
  }

  const baseline = backupProject(fixture.project, {
    out: join(fixture.root, "deep.sqlite"),
  }).out;
  const result = compareBaseline(fixture.project, baseline);
  assert.deepEqual(result.baseline, {
    revision: 1,
    leaves: 1,
    points: 0,
    missingPoints: 1,
  });
  assert.deepEqual(result.current, result.baseline);
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.removed, []);

  const backupDb = new DatabaseSync(baseline);
  try {
    backupDb.prepare(
      "UPDATE pm_project_nodes SET parent_id = ? WHERE id = ?",
    ).run(nodeId(1), nodeId(count));
  } finally {
    backupDb.close();
  }
  assert.throws(() => compareBaseline(fixture.project, baseline), expectCode("TREE_CYCLE"));
});

test("compareBaseline restores privately, removes temporary directories, and preserves both inputs", (t) => {
  const fixture = initializeComparedProject(t);
  const dbPath = projectDatabasePath(fixture.project);
  const before = {
    backupBytes: readFileSync(fixture.baseline),
    dbBytes: readFileSync(dbPath),
    tables: logicalTables(dbPath),
    entries: readdirSync(join(fixture.project, ".pm")).sort(),
  };

  const originalMkdtempSync = fs.mkdtempSync;
  const originalChmodSync = fs.chmodSync;
  const created = [];
  const privateModes = [];
  fs.mkdtempSync = (prefix, ...args) => {
    const directory = originalMkdtempSync(prefix, ...args);
    if (String(prefix).includes("pm-scope-baseline-")) created.push(directory);
    return directory;
  };
  fs.chmodSync = (path, mode, ...args) => {
    if (created.includes(path)) privateModes.push(mode);
    return originalChmodSync(path, mode, ...args);
  };
  syncBuiltinESMExports();

  let result;
  try {
    result = compareBaseline(fixture.project, fixture.baseline, {
      rootId: "ROOT",
    });
  } finally {
    fs.mkdtempSync = originalMkdtempSync;
    fs.chmodSync = originalChmodSync;
    syncBuiltinESMExports();
  }

  assert.equal(created.length, 1);
  assert.deepEqual(privateModes, [0o700]);
  assert.equal(existsSync(created[0]), false);
  assert.deepEqual(result.baseline, {
    revision: 2,
    leaves: 2,
    points: 5,
    missingPoints: 0,
  });
  assert.deepEqual(result.current, {
    revision: 3,
    leaves: 2,
    points: 2,
    missingPoints: 1,
  });
  assert.deepEqual(result.added.map(({ id }) => id), ["C"]);
  assert.deepEqual(result.cancelled, [{ id: "B", title: "Cancel B" }]);
  assert.deepEqual(result.changed, [
    { id: "B", title: "Cancel B", fields: ["points"] },
  ]);
  assert.deepEqual(result.completed, [{ id: "A", title: "Finish A" }]);
  assert.equal(result.pointsDelta, null);

  assert.deepEqual(readFileSync(fixture.baseline), before.backupBytes);
  assert.deepEqual(readFileSync(dbPath), before.dbBytes);
  assert.deepEqual(logicalTables(dbPath), before.tables);
  assert.deepEqual(readdirSync(join(fixture.project, ".pm")).sort(), before.entries);
});

test("compareBaseline preserves a current main database and committed WAL left by a crashed writer", { skip: POSIX_SIGNAL_SKIP }, (t) => {
  const fixture = initializeComparedProject(t, "pm-scope-baseline-wal-");
  const dbPath = projectDatabasePath(fixture.project);
  const crashed = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      String.raw`
        import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync(process.argv[1]);
        db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
        db.exec("UPDATE pm_project_meta SET revision = revision + 1 WHERE id = 1");
        process.kill(process.pid, "SIGKILL");
      `,
      dbPath,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  const walPath = `${dbPath}-wal`;
  assert.equal(existsSync(walPath), true);
  const beforeMain = readFileSync(dbPath);
  const beforeWal = readFileSync(walPath);

  const result = compareBaseline(fixture.project, fixture.baseline);
  assert.equal(result.current.revision, 4);
  assert.deepEqual(readFileSync(dbPath), beforeMain);
  assert.deepEqual(readFileSync(walPath), beforeWal);
});

test("compareBaseline returns NOT_INITIALIZED when the current database appears after its existence check", (t) => {
  const fixture = syntheticProject(t, "pm-scope-baseline-publication-race-");
  ProjectStore.initialize(fixture.project, {
    name: "Synthetic publication source",
    objective: "Publish a current database during the read-anchor existence check",
  });
  const baseline = backupProject(fixture.project, {
    out: join(fixture.root, "baseline.sqlite"),
  }).out;
  const baselineBytes = Buffer.from(readFileSync(baseline));
  const current = join(fixture.root, "current");
  mkdirSync(current);
  const currentDb = projectDatabasePath(current);

  const originalExistsSync = fs.existsSync;
  const originalMkdtempSync = fs.mkdtempSync;
  const created = [];
  let published = false;
  let publishedBytes = null;
  fs.existsSync = (path, ...args) => {
    const exists = originalExistsSync(path, ...args);
    if (path === currentDb && !exists && !published) {
      published = true;
      restoreProject(current, baseline);
      publishedBytes = Buffer.from(readFileSync(currentDb));
    }
    return exists;
  };
  fs.mkdtempSync = (prefix, ...args) => {
    const directory = originalMkdtempSync(prefix, ...args);
    if (String(prefix).includes("pm-scope-baseline-")) created.push(directory);
    return directory;
  };
  syncBuiltinESMExports();

  let retry;
  try {
    assert.throws(
      () => compareBaseline(current, baseline),
      expectCode("NOT_INITIALIZED"),
    );
    fs.existsSync = originalExistsSync;
    syncBuiltinESMExports();
    retry = compareBaseline(current, baseline);
  } finally {
    fs.existsSync = originalExistsSync;
    fs.mkdtempSync = originalMkdtempSync;
    syncBuiltinESMExports();
  }

  assert.equal(published, true);
  assert.equal(retry.current.revision, 1);
  assert.equal(retry.baseline.revision, 1);
  assert.deepEqual(readFileSync(baseline), baselineBytes);
  assert.deepEqual(readFileSync(currentDb), publishedBytes);
  assert.equal(created.length, 2);
  for (const directory of created) assert.equal(existsSync(directory), false);
});

test("temporary restored projects are removed when baseline reading or current reading fails", (t) => {
  const fixture = initializeComparedProject(t, "pm-scope-baseline-cleanup-");
  const cyclic = join(fixture.root, "cyclic.sqlite");
  copyFileSync(fixture.baseline, cyclic);
  const db = new DatabaseSync(cyclic);
  try {
    db.prepare("UPDATE pm_project_nodes SET parent_id = 'A' WHERE id = 'ROOT'").run();
  } finally {
    db.close();
  }
  const cyclicHash = hashFile(cyclic);
  const uninitialized = join(fixture.root, "uninitialized-current");
  mkdirSync(uninitialized);

  const originalMkdtempSync = fs.mkdtempSync;
  const created = [];
  fs.mkdtempSync = (prefix, ...args) => {
    const directory = originalMkdtempSync(prefix, ...args);
    if (String(prefix).includes("pm-scope-baseline-")) created.push(directory);
    return directory;
  };
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => compareBaseline(fixture.project, cyclic),
      expectCode("TREE_CYCLE"),
    );
    assert.throws(
      () => compareBaseline(uninitialized, fixture.baseline),
      expectCode("NOT_INITIALIZED"),
    );
  } finally {
    fs.mkdtempSync = originalMkdtempSync;
    syncBuiltinESMExports();
  }

  assert.equal(created.length, 2);
  for (const directory of created) assert.equal(existsSync(directory), false);
  assert.equal(hashFile(cyclic), cyclicHash);
  assert.equal(existsSync(join(uninitialized, ".pm")), false);
});

test("baseline CLI help is lazy and strict failures use the backup CLI envelope", (t) => {
  for (const args of [["--help"], ["help"], ["compare", "--help"]]) {
    const result = runCli(args, { nodeArgs: ["--trace-warnings"] });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const payload = parseLine(result.stdout);
    assert.match(payload.usage, /baseline-cli\.js compare/u);
  }

  const root = temporaryDirectory(t, "pm-scope-baseline-cli-invalid-");
  for (const args of [
    [],
    ["unknown"],
    ["compare"],
    ["compare", "--project", root],
    ["compare", "--baseline", "x"],
    ["compare", "--project", root, "--baseline"],
    ["compare", "--project", root, "--baseline", "x", "--unknown", "y"],
    [
      "compare",
      "--project",
      root,
      "--baseline",
      "x",
      "--project",
      root,
    ],
    ["compare", "--project", root, "--baseline", "x", "extra"],
  ]) {
    assertCliFailure(runCli(args), "INVALID_ARGUMENT");
  }
});

test("baseline CLI emits one exact JSON line for success and stable comparison errors", (t) => {
  const fixture = initializeComparedProject(t, "pm-scope-baseline-cli-success-");
  const success = runCli([
    "compare",
    "--project",
    fixture.project,
    "--baseline",
    fixture.baseline,
    "--root",
    "ROOT",
  ]);
  assert.equal(success.error, undefined);
  assert.equal(success.signal, null);
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stderr, "");
  const payload = parseLine(success.stdout);
  assert.deepEqual(Object.keys(payload), [
    "projectId",
    "rootId",
    "baseline",
    "current",
    "added",
    "removed",
    "cancelled",
    "restored",
    "changed",
    "completed",
    "pointsDelta",
  ]);
  assert.equal(payload.rootId, "ROOT");

  const other = syntheticProject(t, "pm-scope-baseline-cli-mismatch-");
  ProjectStore.initialize(other.project, {
    name: "Other synthetic project",
    objective: "Exercise project mismatch",
  });
  assertCliFailure(
    runCli([
      "compare",
      "--project",
      other.project,
      "--baseline",
      fixture.baseline,
    ]),
    "PROJECT_MISMATCH",
  );
});
