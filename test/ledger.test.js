import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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
import { validateBatch } from "../src/project-validation.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const warningVariables = [
  "NODE_OPTIONS",
  "NODE_NO_WARNINGS",
  "NODE_REDIRECT_WARNINGS",
  "NODE_PENDING_DEPRECATION",
];

function temporaryProject(t, prefix = "pm-ledger-中文 空格-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(directory, {
    name: "Synthetic ledger project",
    objective: "Exercise the frozen T-005 contract",
  });
  return directory;
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "ledger-implementer-test",
    reason: "synthetic ledger test",
    changes,
    ...overrides,
  };
}

function applyNext(store, changes) {
  return store.apply(batch(store.info().revision, changes));
}

function input(id, kind = "user") {
  return {
    op: "input.add",
    id,
    kind,
    text: `Synthetic ${kind} source ${id}`,
    source: "synthetic ledger test",
  };
}

function node(id, overrides = {}) {
  return { op: "node.add", id, title: `Synthetic task ${id}`, ...overrides };
}

function add(id, kind, title, inputId, overrides = {}) {
  return { op: "ledger.add", id, kind, title, inputId, ...overrides };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function ledgerTables(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    return db
      .prepare(`
        SELECT name FROM sqlite_master
        WHERE type IN ('table', 'view')
        ORDER BY name
      `)
      .all()
      .map(({ name }) => name)
      .filter((name) => {
        let folded = "";
        for (const character of name) {
          const code = character.charCodeAt(0);
          folded += code >= 65 && code <= 90
            ? String.fromCharCode(code + 32)
            : character;
        }
        return folded.startsWith("pm_project_ledger_");
      });
  } finally {
    db.close();
  }
}

function cleanEnvironment() {
  const env = { ...process.env };
  for (const name of warningVariables) delete env[name];
  return env;
}

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 20000,
    env: cleanEnvironment(),
  });
}

function parseLine(text) {
  assert.match(text, /^[^\r\n]+\n$/);
  return JSON.parse(text);
}

function assertCliFailure(result, code) {
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(parseLine(result.stderr).error.code, code);
}

test("ledger changes validate strictly, normalize text, detach arrays, and never invoke getters", () => {
  const candidate = batch(1, [
    add("I:1", "issue", "  Issue title  ", "U-1", {
      description: "  detail  ",
      nodeIds: ["N-2", "N-1"],
    }),
    {
      op: "ledger.update",
      id: "I:1",
      inputId: "O-1",
      patch: { title: "  Updated  ", description: "  ", nodeIds: [] },
    },
    {
      op: "ledger.close",
      id: "I:1",
      inputId: "U-1",
      conclusion: "  resolved  ",
      evidence: "  verified  ",
    },
  ]);
  const checked = validateBatch(candidate);
  assert.equal(checked.changes[0].title, "Issue title");
  assert.equal(checked.changes[0].description, "detail");
  assert.deepEqual(checked.changes[0].nodeIds, ["N-2", "N-1"]);
  assert.equal(checked.changes[1].patch.description, "");
  assert.equal(checked.changes[2].conclusion, "resolved");
  candidate.changes[0].nodeIds.push("N-3");
  assert.deepEqual(checked.changes[0].nodeIds, ["N-2", "N-1"]);

  const invalid = [
    add("bad id", "issue", "x", "U-1"),
    add("I-1", "problem", "x", "U-1"),
    add("I-1", "issue", " ", "U-1"),
    { ...add("I-1", "issue", "x", "U-1"), extra: "secret" },
    { op: "ledger.update", id: "I-1", inputId: "U-1", patch: {} },
    { op: "ledger.update", id: "I-1", inputId: "U-1", patch: { kind: "risk" } },
    { op: "ledger.close", id: "I-1", inputId: "U-1", conclusion: " ", evidence: "x" },
    { op: "ledger.close", id: "I-1", inputId: "U-1", conclusion: "x", evidence: {} },
  ];
  for (const change of invalid) {
    assert.throws(() => validateBatch(batch(1, [change])), expectCode("INVALID_ARGUMENT"));
  }

  for (const nodeIds of [new Array(1), ["N-1", "N-1"]]) {
    assert.throws(
      () => validateBatch(batch(1, [add("I-1", "issue", "x", "U-1", { nodeIds })])),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  const accessor = [];
  let getterCalls = 0;
  Object.defineProperty(accessor, "0", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return "N-1";
    },
  });
  assert.throws(
    () => validateBatch(batch(1, [add("I-1", "issue", "x", "U-1", { nodeIds: accessor })])),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(getterCalls, 0);
});

test("queries on an old database are read-only and a failed first add rolls back extension DDL", (t) => {
  const project = temporaryProject(t);
  const store = new ProjectStore(project);
  try {
    const before = store.info();
    const history = store.history();
    assert.deepEqual(store.records(), {
      projectId: before.id,
      revision: 1,
      filters: { kind: null, state: null },
      afterId: null,
      limit: 20,
      items: [],
      nextAfterId: null,
    });
    assert.throws(() => store.record("I-404"), expectCode("NOT_FOUND"));
    assert.deepEqual(ledgerTables(project), []);
    assert.deepEqual(store.info(), before);
    assert.deepEqual(store.history(), history);

    assert.throws(
      () => applyNext(store, [add("I-ROLLBACK", "issue", "rollback", "U-MISSING")]),
      expectCode("NOT_FOUND"),
    );
    assert.deepEqual(ledgerTables(project), []);
    assert.deepEqual(store.info(), before);
    assert.deepEqual(store.history(), history);
  } finally {
    store.close();
  }
});

test("add, update, and close in one batch preserve provenance, sorted links, and separate namespaces", (t) => {
  const project = temporaryProject(t);
  const store = new ProjectStore(project);
  try {
    assert.deepEqual(
      applyNext(store, [
        input("U-SOURCE"),
        input("O-UPDATE", "observation"),
        node("I:1"),
        node("N-Z"),
        node("N-A"),
        add("I:1", "risk", "  Risk title  ", "U-SOURCE", {
          nodeIds: ["N-Z", "I:1", "N-A"],
        }),
        {
          op: "ledger.update",
          id: "I:1",
          inputId: "O-UPDATE",
          patch: { description: "  Updated detail  ", nodeIds: ["N-Z", "N-A"] },
        },
        {
          op: "ledger.close",
          id: "I:1",
          inputId: "U-SOURCE",
          conclusion: "  Risk accepted  ",
          evidence: "  Review note  ",
        },
      ]),
      { revision: 2, applied: 8 },
    );
    assert.deepEqual(store.record("I:1"), {
      id: "I:1",
      kind: "risk",
      title: "Risk title",
      description: "Updated detail",
      state: "closed",
      inputId: "U-SOURCE",
      createdRevision: 2,
      updatedRevision: 2,
      updatedInputId: "U-SOURCE",
      nodeIds: ["N-A", "N-Z"],
      closure: {
        conclusion: "Risk accepted",
        evidence: "Review note",
        inputId: "U-SOURCE",
        revision: 2,
      },
    });
    assert.equal(store.tree({ rootId: "I:1" })[0].state, "planned");
    assert.equal(store.history({ after: 1, limit: 1 })[0].changes.length, 8);
    assert.deepEqual(ledgerTables(project), [
      "pm_project_ledger_nodes",
      "pm_project_ledger_records",
      "pm_project_ledger_schema",
    ]);
  } finally {
    store.close();
  }
});

test("links can be empty or replaced, while task completion and ledger closure never change each other", (t) => {
  const project = temporaryProject(t);
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-SOURCE"),
      node("N-DONE", { acceptance: "accepted" }),
      add("I-OPEN", "issue", "Open issue", "U-SOURCE"),
      add("R-OPEN", "risk", "Open risk", "U-SOURCE", { nodeIds: ["N-DONE"] }),
    ]);
    applyNext(store, [
      {
        op: "node.update",
        id: "N-DONE",
        patch: { state: "done", evidence: "verified" },
      },
    ]);
    assert.equal(store.record("R-OPEN").state, "open");
    applyNext(store, [
      {
        op: "ledger.update",
        id: "I-OPEN",
        inputId: "U-SOURCE",
        patch: { nodeIds: ["N-DONE"] },
      },
      {
        op: "ledger.update",
        id: "R-OPEN",
        inputId: "U-SOURCE",
        patch: { nodeIds: [] },
      },
      {
        op: "ledger.close",
        id: "I-OPEN",
        inputId: "U-SOURCE",
        conclusion: "Handled independently",
        evidence: "Explicit ledger evidence",
      },
    ]);
    assert.deepEqual(store.record("I-OPEN").nodeIds, ["N-DONE"]);
    assert.deepEqual(store.record("R-OPEN").nodeIds, []);
    assert.equal(store.tree({ rootId: "N-DONE" })[0].state, "done");
    assert.equal(store.record("R-OPEN").state, "open");
  } finally {
    store.close();
  }
});

test("missing references, conflicts, invalid transitions, and stale revisions are atomic", (t) => {
  const project = temporaryProject(t);
  const first = new ProjectStore(project);
  const stale = new ProjectStore(project);
  try {
    applyNext(first, [input("U-SOURCE"), node("N-1"), add("I-1", "issue", "Issue", "U-SOURCE")]);
    const before = first.info();
    const history = first.history();

    const failures = [
      [add("I-1", "risk", "Duplicate", "U-SOURCE"), "CONFLICT"],
      [add("I-2", "issue", "Missing source", "U-MISSING"), "NOT_FOUND"],
      [add("I-2", "issue", "Missing node", "U-SOURCE", { nodeIds: ["N-MISSING"] }), "NOT_FOUND"],
      [{ op: "ledger.update", id: "I-MISSING", inputId: "U-SOURCE", patch: { title: "x" } }, "NOT_FOUND"],
      [{ op: "ledger.close", id: "I-MISSING", inputId: "U-SOURCE", conclusion: "x", evidence: "y" }, "NOT_FOUND"],
    ];
    for (const [change, code] of failures) {
      assert.throws(() => first.apply(batch(before.revision, [change])), expectCode(code));
      assert.deepEqual(first.info(), before);
      assert.deepEqual(first.history(), history);
    }

    applyNext(first, [{
      op: "ledger.close",
      id: "I-1",
      inputId: "U-SOURCE",
      conclusion: "closed",
      evidence: "evidence",
    }]);
    assert.throws(
      () => applyNext(first, [{ op: "ledger.update", id: "I-1", inputId: "U-SOURCE", patch: { title: "again" } }]),
      expectCode("INVALID_STATE"),
    );
    assert.throws(
      () => applyNext(first, [{ op: "ledger.close", id: "I-1", inputId: "U-SOURCE", conclusion: "again", evidence: "again" }]),
      expectCode("INVALID_STATE"),
    );
    assert.throws(
      () => stale.apply(batch(1, [input("U-STALE")])),
      expectCode("STALE_REVISION"),
    );
  } finally {
    first.close();
    stale.close();
  }
});

test("records provides exact defaults, filters, binary ordering, cursors, and strict options", (t) => {
  const project = temporaryProject(t);
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-SOURCE"),
      add("A-low", "issue", "Record A-low", "U-SOURCE"),
      add("A:colon", "risk", "Record A:colon", "U-SOURCE"),
      add("B-UP", "issue", "Record B-UP", "U-SOURCE"),
      add("a-lower", "risk", "Record a-lower", "U-SOURCE"),
      {
        op: "ledger.close",
        id: "A:colon",
        inputId: "U-SOURCE",
        conclusion: "closed",
        evidence: "evidence",
      },
    ]);
    const first = store.records({ limit: 2 });
    assert.deepEqual(first.items.map(({ id }) => id), ["A-low", "A:colon"]);
    assert.equal(first.nextAfterId, "A:colon");
    assert.deepEqual(first.filters, { kind: null, state: null });
    const second = store.records({ afterId: first.nextAfterId, limit: 2 });
    assert.deepEqual(second.items.map(({ id }) => id), ["B-UP", "a-lower"]);
    assert.equal(second.nextAfterId, null);
    assert.deepEqual(
      store.records({ kind: "risk", state: "closed" }).items.map(({ id }) => id),
      ["A:colon"],
    );
    assert.deepEqual(
      store.records({ afterId: "Z-NOT-REQUIRED" }).items.map(({ id }) => id),
      ["a-lower"],
    );

    const invalid = [
      null,
      [],
      { kind: undefined },
      { state: "active" },
      { afterId: "bad id" },
      { limit: 0 },
      { limit: 51 },
      { extra: true },
    ];
    for (const options of invalid) {
      assert.throws(() => store.records(options), expectCode("INVALID_ARGUMENT"));
    }
    let getterCalls = 0;
    const accessor = {};
    Object.defineProperty(accessor, "kind", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "issue";
      },
    });
    assert.throws(() => store.records(accessor), expectCode("INVALID_ARGUMENT"));
    assert.equal(getterCalls, 0);
  } finally {
    store.close();
  }
});

test("first extension creation rolls back with later failures and audit failures", (t) => {
  const project = temporaryProject(t);
  const setup = new ProjectStore(project);
  applyNext(setup, [input("U-SOURCE")]);
  setup.close();

  let db = new DatabaseSync(projectDatabasePath(project));
  db.exec(`
    CREATE TRIGGER pm_ledger_test_fail_history
    BEFORE INSERT ON pm_project_history
    BEGIN
      SELECT RAISE(ABORT, 'forced synthetic history failure');
    END
  `);
  db.close();

  const store = new ProjectStore(project);
  try {
    const before = store.info();
    assert.throws(() => applyNext(store, [add("I-AUDIT", "issue", "Audit", "U-SOURCE")]));
    assert.deepEqual(store.info(), before);
    assert.deepEqual(ledgerTables(project), []);
  } finally {
    store.close();
  }

  db = new DatabaseSync(projectDatabasePath(project));
  db.exec("DROP TRIGGER pm_ledger_test_fail_history");
  db.close();

  const retry = new ProjectStore(project);
  try {
    assert.throws(
      () => applyNext(retry, [
        add("I-LATER", "issue", "Later failure", "U-SOURCE"),
        node("N-BAD", { inputId: "U-MISSING" }),
      ]),
      expectCode("NOT_FOUND"),
    );
    assert.deepEqual(ledgerTables(project), []);
    assert.throws(() => retry.record("I-LATER"), expectCode("NOT_FOUND"));
  } finally {
    retry.close();
  }
});

test("future, partial, extra, view, row, and link corruption are rejected without repair", (t) => {
  const future = temporaryProject(t, "pm-ledger-future-");
  let db = new DatabaseSync(projectDatabasePath(future));
  db.exec(`
    CREATE TABLE PM_PROJECT_LEDGER_SCHEMA (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
    INSERT INTO PM_PROJECT_LEDGER_SCHEMA (id, version) VALUES (1, 99);
  `);
  db.close();
  assert.throws(() => new ProjectStore(future), expectCode("UNSUPPORTED_SCHEMA_VERSION"));

  const partial = temporaryProject(t, "pm-ledger-partial-");
  db = new DatabaseSync(projectDatabasePath(partial));
  db.exec("CREATE TABLE pm_project_ledger_orphan (value TEXT)");
  db.close();
  assert.throws(() => new ProjectStore(partial), expectCode("INVALID_STATE"));

  const viewProject = temporaryProject(t, "pm-ledger-view-");
  db = new DatabaseSync(projectDatabasePath(viewProject));
  db.exec("CREATE VIEW pm_project_ledger_notes AS SELECT 1 AS value");
  db.close();
  assert.throws(() => new ProjectStore(viewProject), expectCode("INVALID_STATE"));

  const corrupt = temporaryProject(t, "pm-ledger-corrupt-");
  const setup = new ProjectStore(corrupt);
  applyNext(setup, [input("U-SOURCE"), node("N-1"), add("I-1", "issue", "Issue", "U-SOURCE", { nodeIds: ["N-1"] })]);
  setup.close();
  db = new DatabaseSync(projectDatabasePath(corrupt));
  db.prepare("UPDATE pm_project_ledger_records SET updated_revision = 999 WHERE id = 'I-1'").run();
  db.close();
  assert.throws(() => new ProjectStore(corrupt), expectCode("INVALID_STATE"));

  const dangling = temporaryProject(t, "pm-ledger-dangling-");
  const danglingSetup = new ProjectStore(dangling);
  applyNext(danglingSetup, [input("U-SOURCE"), add("I-1", "issue", "Issue", "U-SOURCE")]);
  danglingSetup.close();
  db = new DatabaseSync(projectDatabasePath(dangling));
  db.exec("PRAGMA foreign_keys = OFF");
  db.prepare("INSERT INTO pm_project_ledger_nodes (record_id, node_id) VALUES ('I-1', 'N-MISSING')").run();
  db.close();
  assert.throws(() => new ProjectStore(dangling), expectCode("INVALID_STATE"));
});

test("initialize and already-open stores recheck later ledger schemas", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "pm-ledger-init-guard-"));
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(join(parent, ".pm"));
  let db = new DatabaseSync(join(parent, ".pm", "project.sqlite"));
  db.exec(`
    CREATE TABLE pm_project_ledger_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
    INSERT INTO pm_project_ledger_schema (id, version) VALUES (1, 99);
  `);
  db.close();
  assert.throws(
    () => ProjectStore.initialize(parent, { name: "No overwrite", objective: "Future ledger" }),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  db = new DatabaseSync(join(parent, ".pm", "project.sqlite"));
  assert.equal(db.prepare("SELECT version FROM pm_project_ledger_schema").get().version, 99);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'pm_project_meta'").get().count,
    0,
  );
  db.close();

  const project = temporaryProject(t, "pm-ledger-open-recheck-");
  const open = new ProjectStore(project);
  db = new DatabaseSync(projectDatabasePath(project));
  db.exec(`
    CREATE TABLE pm_project_ledger_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
    INSERT INTO pm_project_ledger_schema (id, version) VALUES (1, 99);
  `);
  db.close();
  try {
    assert.throws(() => open.records(), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
    assert.throws(
      () => open.apply(batch(1, [input("U-NEVER")])),
      expectCode("UNSUPPORTED_SCHEMA_VERSION"),
    );
  } finally {
    open.close();
  }
});

test("literal ASCII reserved-prefix matching ignores LIKE-shaped and Unicode-fold lookalikes", (t) => {
  const project = temporaryProject(t, "pm-ledger-prefix-");
  const unicodeName = "pm_project_ledKer_notes";
  let db = new DatabaseSync(projectDatabasePath(project));
  db.exec(`
    CREATE TABLE pmXprojectXledgerXnotes (value TEXT NOT NULL);
    INSERT INTO pmXprojectXledgerXnotes (value) VALUES ('keep-like');
    CREATE TABLE "${unicodeName}" (value TEXT NOT NULL);
    INSERT INTO "${unicodeName}" (value) VALUES ('keep-unicode');
  `);
  db.close();

  const store = new ProjectStore(project);
  try {
    applyNext(store, [input("U-SOURCE"), add("I-1", "issue", "Issue", "U-SOURCE")]);
    assert.equal(store.record("I-1").state, "open");
  } finally {
    store.close();
  }

  db = new DatabaseSync(projectDatabasePath(project));
  assert.equal(db.prepare("SELECT value FROM pmXprojectXledgerXnotes").get().value, "keep-like");
  assert.equal(db.prepare(`SELECT value FROM "${unicodeName}"`).get().value, "keep-unicode");
  db.close();
});

test("records reads project revision, records, and links from one WAL snapshot and releases failed reads", (t) => {
  const project = temporaryProject(t, "pm-ledger-snapshot-");
  const setup = new ProjectStore(project);
  applyNext(setup, [
    input("U-SOURCE"),
    node("N-OLD"),
    node("N-NEW"),
    add("I-1", "issue", "Issue", "U-SOURCE", { nodeIds: ["N-OLD"] }),
  ]);
  setup.close();
  const wal = new DatabaseSync(projectDatabasePath(project));
  wal.prepare("PRAGMA journal_mode = WAL").get();
  wal.close();

  const reader = new ProjectStore(project);
  const writer = new ProjectStore(project);
  const originalPrepare = DatabaseSync.prototype.prepare;
  let injected = false;
  DatabaseSync.prototype.prepare = function injectBetweenLedgerSelects(sql, ...args) {
    const text = String(sql);
    if (
      !injected &&
      /FROM\s+pm_project_ledger_nodes/i.test(text) &&
      /ORDER\s+BY\s+record_id/i.test(text)
    ) {
      injected = true;
      DatabaseSync.prototype.prepare = originalPrepare;
      applyNext(writer, [{
        op: "ledger.update",
        id: "I-1",
        inputId: "U-SOURCE",
        patch: { nodeIds: ["N-NEW"] },
      }]);
    }
    return Reflect.apply(originalPrepare, this, [sql, ...args]);
  };
  try {
    const page = reader.records();
    assert.equal(injected, true);
    assert.equal(page.revision, 2);
    assert.deepEqual(page.items[0].nodeIds, ["N-OLD"]);
    assert.equal(writer.info().revision, 3);
    assert.deepEqual(writer.record("I-1").nodeIds, ["N-NEW"]);
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
  }
  try {
    assert.throws(() => reader.record("I-MISSING"), expectCode("NOT_FOUND"));
    assert.equal(applyNext(reader, [node("N-AFTER-READ-ERROR")]).revision, 4);
  } finally {
    reader.close();
    writer.close();
  }
});

test("CLI record and records are strict one-line JSON and prevalidate without side effects", (t) => {
  const absent = mkdtempSync(join(tmpdir(), "pm-ledger-cli-absent-"));
  t.after(() => rmSync(absent, { recursive: true, force: true, maxRetries: 5 }));
  for (const args of [
    ["record", "--project", absent],
    ["record", "--project", absent, "--id", "bad id"],
    ["records", "--project", absent, "--kind", "problem"],
    ["records", "--project", absent, "--state", "active"],
    ["records", "--project", absent, "--after", "bad id"],
    ["records", "--project", absent, "--limit", "0"],
    ["records", "--project", absent, "--limit", "51"],
    ["records", "--project", absent, "--limit", "01"],
  ]) {
    assertCliFailure(runCli(args), "INVALID_ARGUMENT");
  }
  assert.equal(existsSync(join(absent, ".pm")), false);

  const project = temporaryProject(t, "pm-ledger-cli-中文 空格-");
  const file = join(project, "台账 批次.json");
  writeFileSync(file, JSON.stringify(batch(1, [
    input("U-CLI"),
    add("R:CLI", "risk", "CLI risk", "U-CLI"),
  ])));
  let result = runCli(["apply", "--project", project, "--file", file]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseLine(result.stdout), { revision: 2, applied: 2 });

  result = runCli(["record", "--project", project, "--id", "R:CLI"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(parseLine(result.stdout).kind, "risk");

  result = runCli([
    "records",
    "--project",
    project,
    "--kind",
    "risk",
    "--state",
    "open",
    "--after",
    "A-START",
    "--limit",
    "1",
  ]);
  assert.equal(result.status, 0, result.stderr);
  const page = parseLine(result.stdout);
  assert.deepEqual(page.filters, { kind: "risk", state: "open" });
  assert.equal(page.items[0].id, "R:CLI");

  const help = runCli(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  const helpValue = parseLine(help.stdout);
  assert.equal(typeof helpValue.commands.record, "string");
  assert.equal(typeof helpValue.commands.records, "string");
});

test("closed stores reject both ledger query methods", (t) => {
  const project = temporaryProject(t);
  const store = new ProjectStore(project);
  store.close();
  assert.throws(() => store.record("I-1"), expectCode("CLOSED"));
  assert.throws(() => store.records(), expectCode("CLOSED"));
});

test("wide and malformed ledger integers have stable public classifications", (t) => {
  const project = temporaryProject(t, "pm-ledger-wide-integers-");
  const store = new ProjectStore(project);
  applyNext(store, [
    input("U-SOURCE"),
    add("I-OPEN", "issue", "Open integer fixture", "U-SOURCE"),
    add("I-CLOSED", "risk", "Closed integer fixture", "U-SOURCE"),
    {
      op: "ledger.close",
      id: "I-CLOSED",
      inputId: "U-SOURCE",
      conclusion: "closed",
      evidence: "verified",
    },
  ]);
  const db = new DatabaseSync(projectDatabasePath(project));
  const assertCurrentCode = (code) => {
    assert.throws(() => new ProjectStore(project), expectCode(code));
    assert.throws(() => store.record("I-OPEN"), expectCode(code));
    assert.throws(() => store.records(), expectCode(code));
    assert.throws(
      () => store.apply(batch(store.info().revision, [node("N-BLOCKED")])),
      expectCode(code),
    );
  };
  try {
    db.exec("UPDATE pm_project_ledger_schema SET version = 9223372036854775807");
    assertCurrentCode("UNSUPPORTED_SCHEMA_VERSION");
    db.exec("UPDATE pm_project_ledger_schema SET version = 1");

    db.exec(`
      PRAGMA ignore_check_constraints = ON;
      UPDATE pm_project_ledger_schema SET version = 0;
      PRAGMA ignore_check_constraints = OFF;
    `);
    assertCurrentCode("INVALID_STATE");
    db.exec("UPDATE pm_project_ledger_schema SET version = 1");

    db.exec(`
      PRAGMA ignore_check_constraints = ON;
      UPDATE pm_project_ledger_schema SET id = 9223372036854775807;
      PRAGMA ignore_check_constraints = OFF;
    `);
    assertCurrentCode("INVALID_STATE");
    db.exec("UPDATE pm_project_ledger_schema SET id = 1");

    db.exec(`
      UPDATE pm_project_ledger_records
      SET created_revision = 9223372036854775807,
          updated_revision = 9223372036854775807
      WHERE id = 'I-OPEN'
    `);
    assertCurrentCode("INVALID_STATE");
    db.exec(`
      UPDATE pm_project_ledger_records
      SET created_revision = 2, updated_revision = 2
      WHERE id = 'I-OPEN'
    `);

    db.exec(`
      PRAGMA ignore_check_constraints = ON;
      UPDATE pm_project_ledger_records
      SET closed_revision = 9223372036854775807
      WHERE id = 'I-CLOSED';
      PRAGMA ignore_check_constraints = OFF;
    `);
    assertCurrentCode("INVALID_STATE");
    db.exec(`
      UPDATE pm_project_ledger_records
      SET closed_revision = 2
      WHERE id = 'I-CLOSED'
    `);

    assert.equal(store.record("I-OPEN").createdRevision, 2);
    assert.equal(store.record("I-CLOSED").closure.revision, 2);
  } finally {
    db.close();
    store.close();
  }
});

test("stored link limits are enforced per record rather than across the table", (t) => {
  const project = temporaryProject(t, "pm-ledger-stored-link-limit-");
  const store = new ProjectStore(project);
  const nodeIds = Array.from(
    { length: 101 },
    (_, index) => `N-${String(index).padStart(3, "0")}`,
  );
  try {
    applyNext(store, [
      input("U-SOURCE"),
      ...nodeIds.map((id) => node(id)),
      add("I-HUNDRED", "issue", "Hundred links", "U-SOURCE", {
        nodeIds: nodeIds.slice(0, 100),
      }),
      add("I-EXTRA", "risk", "Extra table link", "U-SOURCE", {
        nodeIds: [nodeIds[100]],
      }),
    ]);
    assert.equal(store.record("I-HUNDRED").nodeIds.length, 100);
    assert.equal(store.record("I-EXTRA").nodeIds.length, 1);

    const db = new DatabaseSync(projectDatabasePath(project));
    try {
      db.prepare(`
        INSERT INTO pm_project_ledger_nodes (record_id, node_id) VALUES (?, ?)
      `).run("I-HUNDRED", nodeIds[100]);
    } finally {
      db.close();
    }

    assert.throws(() => new ProjectStore(project), expectCode("INVALID_STATE"));
    assert.throws(() => store.record("I-HUNDRED"), expectCode("INVALID_STATE"));
    assert.throws(() => store.records(), expectCode("INVALID_STATE"));
    assert.throws(
      () => applyNext(store, [node("N-BLOCKED")]),
      expectCode("INVALID_STATE"),
    );
  } finally {
    store.close();
  }
});

test("title and description preserve lone UTF-16 surrogates", (t) => {
  const project = temporaryProject(t, "pm-ledger-surrogate-record-text-");
  const store = new ProjectStore(project);
  try {
    const addedTitle = "\uD800";
    const addedDescription = "\uDC00";
    const updatedTitle = "updated \uDC00 title";
    const updatedDescription = "updated \uD800 description";
    applyNext(store, [
      input("U-SOURCE"),
      add("I-SURROGATE", "issue", addedTitle, "U-SOURCE", {
        description: addedDescription,
      }),
    ]);

    assert.equal(store.record("I-SURROGATE").title, addedTitle);
    assert.equal(store.record("I-SURROGATE").description, addedDescription);

    applyNext(store, [{
      op: "ledger.update",
      id: "I-SURROGATE",
      inputId: "U-SOURCE",
      patch: { title: updatedTitle, description: updatedDescription },
    }]);

    assert.equal(store.record("I-SURROGATE").title, updatedTitle);
    assert.equal(store.record("I-SURROGATE").description, updatedDescription);
    assert.equal(store.records().items[0].title, updatedTitle);
    assert.equal(store.records().items[0].description, updatedDescription);
  } finally {
    store.close();
  }
});

test("closure text preserves lone UTF-16 surrogates", (t) => {
  const project = temporaryProject(t, "pm-ledger-surrogate-text-");
  const store = new ProjectStore(project);
  try {
    const conclusion = "\uD800";
    const evidence = "low \uDC00 surrogate";
    applyNext(store, [
      input("U-SOURCE"),
      add("I-SURROGATE", "issue", "Synthetic issue", "U-SOURCE"),
      {
        op: "ledger.close",
        id: "I-SURROGATE",
        inputId: "U-SOURCE",
        conclusion,
        evidence,
      },
    ]);

    assert.deepEqual(store.record("I-SURROGATE").closure, {
      conclusion,
      evidence,
      inputId: "U-SOURCE",
      revision: 2,
    });
    assert.deepEqual(store.records().items[0].closure, {
      conclusion,
      evidence,
      inputId: "U-SOURCE",
      revision: 2,
    });
  } finally {
    store.close();
  }
});

test("NUL text in titles and closure fields round-trips without weakening text rules", (t) => {
  const project = temporaryProject(t, "pm-ledger-nul-text-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-SOURCE"),
      add("I-LEADING", "issue", "\u0000legal JS title", "U-SOURCE"),
      add("I-INNER", "risk", "legal\u0000JS title", "U-SOURCE"),
      {
        op: "ledger.close",
        id: "I-LEADING",
        inputId: "U-SOURCE",
        conclusion: "\u0000leading conclusion",
        evidence: "\u0000leading evidence",
      },
      {
        op: "ledger.close",
        id: "I-INNER",
        inputId: "U-SOURCE",
        conclusion: "inner\u0000conclusion",
        evidence: "inner\u0000evidence",
      },
    ]);

    assert.equal(store.record("I-LEADING").title, "\u0000legal JS title");
    assert.deepEqual(store.record("I-LEADING").closure, {
      conclusion: "\u0000leading conclusion",
      evidence: "\u0000leading evidence",
      inputId: "U-SOURCE",
      revision: 2,
    });
    assert.equal(store.record("I-INNER").title, "legal\u0000JS title");
    assert.deepEqual(store.record("I-INNER").closure, {
      conclusion: "inner\u0000conclusion",
      evidence: "inner\u0000evidence",
      inputId: "U-SOURCE",
      revision: 2,
    });
    assert.deepEqual(
      store.records().items.map(({ id, title, closure }) => ({ id, title, closure })),
      [
        {
          id: "I-INNER",
          title: "legal\u0000JS title",
          closure: {
            conclusion: "inner\u0000conclusion",
            evidence: "inner\u0000evidence",
            inputId: "U-SOURCE",
            revision: 2,
          },
        },
        {
          id: "I-LEADING",
          title: "\u0000legal JS title",
          closure: {
            conclusion: "\u0000leading conclusion",
            evidence: "\u0000leading evidence",
            inputId: "U-SOURCE",
            revision: 2,
          },
        },
      ],
    );

    for (const title of ["", " ", "x".repeat(301)]) {
      assert.throws(
        () => applyNext(store, [add("I-BAD", "issue", title, "U-SOURCE")]),
        expectCode("INVALID_ARGUMENT"),
      );
    }
  } finally {
    store.close();
  }
});

test("ledger text follows the SQLite encoding without hiding BOM or weakening coexistence", (t) => {
  const runtimeConfig = {
    schemaVersion: 1,
    host: "pi",
    dispatchMode: "host",
    scheduler: { provider: "synthetic", model: "scheduler" },
    implementer: { provider: "synthetic", model: "implementer" },
    tester: { provider: "synthetic", model: "tester" },
    compaction: { threshold: 0.7, capability: "unknown" },
  };
  const invalidTextBytes = new Map([
    ["UTF-8", "80"],
    ["UTF-16le", "00D8"],
    ["UTF-16be", "D800"],
  ]);

  for (const encoding of invalidTextBytes.keys()) {
    const project = mkdtempSync(join(tmpdir(), `pm-ledger-${encoding}-中文 空格-`));
    t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 5 }));
    mkdirSync(join(project, ".pm"));
    const dbPath = join(project, ".pm", "project.sqlite");
    let db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA encoding = '${encoding}';
      CREATE TABLE unrelated_text_fixture (value TEXT NOT NULL);
    `);
    db.prepare("INSERT INTO unrelated_text_fixture (value) VALUES (?)")
      .run(`SYNTHETIC 无关表 😀 ${encoding}`);
    assert.equal(db.prepare("PRAGMA encoding").get().encoding, encoding);
    db.close();

    const runtime = new RuntimeStore(dbPath);
    let runtimeBefore;
    try {
      runtimeBefore = runtime.propose(runtimeConfig);
    } finally {
      runtime.close();
    }
    ProjectStore.initialize(project, {
      name: `SYNTHETIC ${encoding} 中文项目 😀`,
      objective: "SYNTHETIC encoding compatibility only",
    });

    const store = new ProjectStore(project);
    const title = "\u0000SYNTHETIC 标题 😀";
    const description = "SYNTHETIC 描述\u0000中文 😀";
    const conclusion = "\u0000SYNTHETIC 关闭结论 😀";
    const evidence = "SYNTHETIC 依据\u0000中文 😀";
    try {
      applyNext(store, [
        input("U-ENCODING"),
        node("N-ENCODING", {
          title: "SYNTHETIC 计划任务 中文 😀",
          acceptance: "SYNTHETIC accepted",
        }),
        {
          op: "workload.propose",
          id: "W-ENCODING",
          nodeId: "N-ENCODING",
          points: 3,
          rationale: "SYNTHETIC encoding coexistence",
        },
        {
          op: "workload.confirm",
          id: "W-ENCODING",
          inputId: "U-ENCODING",
        },
      ]);
      const inputBefore = store.input("U-ENCODING");
      const treeBefore = store.tree();
      const workloadBefore = store.workload("N-ENCODING");
      const progressBefore = store.progress();

      applyNext(store, [
        add("R-ENCODING", "risk", title, "U-ENCODING", {
          description,
          nodeIds: ["N-ENCODING"],
        }),
        {
          op: "ledger.close",
          id: "R-ENCODING",
          inputId: "U-ENCODING",
          conclusion,
          evidence,
        },
      ]);

      assert.deepEqual(store.record("R-ENCODING"), {
        id: "R-ENCODING",
        kind: "risk",
        title,
        description,
        state: "closed",
        inputId: "U-ENCODING",
        createdRevision: 3,
        updatedRevision: 3,
        updatedInputId: "U-ENCODING",
        nodeIds: ["N-ENCODING"],
        closure: {
          conclusion,
          evidence,
          inputId: "U-ENCODING",
          revision: 3,
        },
      });
      assert.equal(store.records().items[0].title, title);
      assert.equal(store.records().items[0].description, description);
      assert.deepEqual(store.input("U-ENCODING"), inputBefore);
      assert.deepEqual(store.tree(), treeBefore);
      assert.deepEqual(store.workload("N-ENCODING"), workloadBefore);
      assert.deepEqual(store.progress(), {
        ...progressBefore,
        revision: progressBefore.revision + 1,
      });

      db = new DatabaseSync(dbPath);
      assert.equal(db.prepare("PRAGMA encoding").get().encoding, encoding);
      assert.equal(
        db.prepare("SELECT value FROM unrelated_text_fixture").get().value,
        `SYNTHETIC 无关表 😀 ${encoding}`,
      );

      db.prepare("UPDATE pm_project_ledger_records SET title = ? WHERE id = ?")
        .run("\uFEFFSYNTHETIC damaged title", "R-ENCODING");
      assert.throws(() => store.record("R-ENCODING"), expectCode("INVALID_STATE"));
      db.prepare("UPDATE pm_project_ledger_records SET title = ? WHERE id = ?")
        .run(title, "R-ENCODING");

      db.exec(`
        PRAGMA ignore_check_constraints = ON;
        UPDATE pm_project_ledger_records
        SET description = X'00'
        WHERE id = 'R-ENCODING';
        PRAGMA ignore_check_constraints = OFF;
      `);
      assert.throws(() => store.records(), expectCode("INVALID_STATE"));
      db.prepare("UPDATE pm_project_ledger_records SET description = ? WHERE id = ?")
        .run(description, "R-ENCODING");

      db.exec(`
        PRAGMA ignore_check_constraints = ON;
        UPDATE pm_project_ledger_records
        SET evidence = CAST(X'${invalidTextBytes.get(encoding)}' AS TEXT)
        WHERE id = 'R-ENCODING';
        PRAGMA ignore_check_constraints = OFF;
      `);
      assert.throws(() => store.record("R-ENCODING"), expectCode("INVALID_STATE"));
      db.prepare("UPDATE pm_project_ledger_records SET evidence = ? WHERE id = ?")
        .run(evidence, "R-ENCODING");
      assert.equal(store.record("R-ENCODING").closure.evidence, evidence);
      db.close();
      db = null;

      const runtimeAfter = new RuntimeStore(dbPath);
      try {
        assert.deepEqual(runtimeAfter.get(), runtimeBefore);
      } finally {
        runtimeAfter.close();
      }
    } finally {
      db?.close();
      store.close();
    }
  }
});

test("stored ledger identifiers and references never collapse illegal suffixes into aliases", (t) => {
  const project = temporaryProject(t, "pm-ledger-identifier-integrity-");
  const store = new ProjectStore(project);
  let db;
  try {
    applyNext(store, [
      input("U-ADD"),
      input("U-UPDATE", "observation"),
      input("U-CLOSE", "observation"),
      node("N-LINK"),
      add("R-OPEN", "risk", "SYNTHETIC 开放记录 😀", "U-ADD", {
        description: "SYNTHETIC 合法文本\u0000保真 😀",
        nodeIds: ["N-LINK"],
      }),
      {
        op: "ledger.update",
        id: "R-OPEN",
        inputId: "U-UPDATE",
        patch: { title: "SYNTHETIC 更新记录 😀" },
      },
      add("R-CLOSED", "issue", "SYNTHETIC 关闭记录 😀", "U-ADD"),
      {
        op: "ledger.close",
        id: "R-CLOSED",
        inputId: "U-CLOSE",
        conclusion: "SYNTHETIC 结论\u0000保真 😀",
        evidence: "SYNTHETIC 依据\u0000保真 😀",
      },
    ]);

    const expectedOpen = store.record("R-OPEN");
    const expectedClosed = store.record("R-CLOSED");
    const beforeInfo = store.info();
    const beforeHistory = store.history({ limit: 50 });
    assert.equal(expectedOpen.updatedInputId, "U-UPDATE");
    assert.equal(expectedClosed.closure.inputId, "U-CLOSE");
    assert.equal(expectedOpen.description, "SYNTHETIC 合法文本\u0000保真 😀");

    for (const change of [
      add("R-OPEN\u0000alias", "risk", "x", "U-ADD"),
      add("R-BAD-KIND", "risk\u0000alias", "x", "U-ADD"),
      add("R-BAD-INPUT", "risk", "x", "U-ADD\u0000alias"),
      add("R-BAD-NODE", "risk", "x", "U-ADD", {
        nodeIds: ["N-LINK\u0000alias"],
      }),
      {
        op: "ledger.update",
        id: "R-OPEN",
        inputId: "U-UPDATE\u0000alias",
        patch: { title: "x" },
      },
      {
        op: "ledger.close",
        id: "R-OPEN",
        inputId: "U-CLOSE\u0000alias",
        conclusion: "x",
        evidence: "y",
      },
    ]) {
      assert.throws(
        () => validateBatch(batch(beforeInfo.revision, [change])),
        expectCode("INVALID_ARGUMENT"),
      );
    }
    assert.throws(() => store.record("R-OPEN\u0000alias"), expectCode("INVALID_ARGUMENT"));
    assert.throws(
      () => store.records({ afterId: "R-OPEN\u0000alias" }),
      expectCode("INVALID_ARGUMENT"),
    );
    assert.throws(
      () => store.records({ kind: "risk\u0000alias" }),
      expectCode("INVALID_ARGUMENT"),
    );
    assert.throws(
      () => store.records({ state: "open\u0000alias" }),
      expectCode("INVALID_ARGUMENT"),
    );

    db = new DatabaseSync(projectDatabasePath(project));
    db.exec("PRAGMA foreign_keys = OFF");
    const replace = (sql, value, key) => {
      db.prepare(sql).run(value, key);
    };
    const corruptions = [
      {
        name: "record id",
        damage: () => replace(
          "UPDATE pm_project_ledger_records SET id = ? WHERE id = ?",
          "R-OPEN\u0000非法😀",
          "R-OPEN",
        ),
        restore: () => replace(
          "UPDATE pm_project_ledger_records SET id = ? WHERE id = ?",
          "R-OPEN",
          "R-OPEN\u0000非法😀",
        ),
      },
      ...[
        ["record kind", "kind", "risk\u0000非法😀"],
        ["record state", "state", "open\u0000非法😀"],
        ["registration source", "input_id", "U-ADD\u0000非法😀"],
        ["update source", "updated_input_id", "U-UPDATE\u0000非法😀"],
      ].map(([name, column, damaged]) => ({
        name,
        damage: () => replace(
          `UPDATE pm_project_ledger_records SET ${column} = ? WHERE id = ?`,
          damaged,
          "R-OPEN",
        ),
        restore: () => replace(
          `UPDATE pm_project_ledger_records SET ${column} = ? WHERE id = ?`,
          column === "input_id"
            ? "U-ADD"
            : column === "updated_input_id"
              ? "U-UPDATE"
              : column === "kind"
                ? "risk"
                : "open",
          "R-OPEN",
        ),
      })),
      {
        name: "closure source",
        damage: () => replace(
          "UPDATE pm_project_ledger_records SET closed_input_id = ? WHERE id = ?",
          "U-CLOSE\u0000非法😀",
          "R-CLOSED",
        ),
        restore: () => replace(
          "UPDATE pm_project_ledger_records SET closed_input_id = ? WHERE id = ?",
          "U-CLOSE",
          "R-CLOSED",
        ),
      },
      {
        name: "link record id",
        damage: () => replace(
          "UPDATE pm_project_ledger_nodes SET record_id = ? WHERE record_id = ?",
          "R-OPEN\u0000非法😀",
          "R-OPEN",
        ),
        restore: () => replace(
          "UPDATE pm_project_ledger_nodes SET record_id = ? WHERE record_id = ?",
          "R-OPEN",
          "R-OPEN\u0000非法😀",
        ),
      },
      {
        name: "link node id",
        damage: () => replace(
          "UPDATE pm_project_ledger_nodes SET node_id = ? WHERE node_id = ?",
          "N-LINK\u0000非法😀",
          "N-LINK",
        ),
        restore: () => replace(
          "UPDATE pm_project_ledger_nodes SET node_id = ? WHERE node_id = ?",
          "N-LINK",
          "N-LINK\u0000非法😀",
        ),
      },
      ...[
        ["referenced registration input id", "U-ADD"],
        ["referenced update input id", "U-UPDATE"],
        ["referenced closure input id", "U-CLOSE"],
      ].map(([name, id]) => ({
        name,
        damage: () => replace(
          "UPDATE pm_project_inputs SET id = ? WHERE id = ?",
          `${id}\u0000非法😀`,
          id,
        ),
        restore: () => replace(
          "UPDATE pm_project_inputs SET id = ? WHERE id = ?",
          id,
          `${id}\u0000非法😀`,
        ),
      })),
      {
        name: "referenced base node id",
        damage: () => replace(
          "UPDATE pm_project_nodes SET id = ? WHERE id = ?",
          "N-LINK\u0000非法😀",
          "N-LINK",
        ),
        restore: () => replace(
          "UPDATE pm_project_nodes SET id = ? WHERE id = ?",
          "N-LINK",
          "N-LINK\u0000非法😀",
        ),
      },
    ];

    for (const corruption of corruptions) {
      db.exec("PRAGMA ignore_check_constraints = ON");
      try {
        corruption.damage();
      } finally {
        db.exec("PRAGMA ignore_check_constraints = OFF");
      }
      try {
        assert.throws(
          () => new ProjectStore(project),
          expectCode("INVALID_STATE"),
          corruption.name,
        );
        assert.throws(
          () => store.record("R-OPEN"),
          expectCode("INVALID_STATE"),
          corruption.name,
        );
        assert.throws(
          () => store.records(),
          expectCode("INVALID_STATE"),
          corruption.name,
        );
        assert.throws(
          () => store.apply(batch(beforeInfo.revision, [node("N-BLOCKED")])),
          expectCode("INVALID_STATE"),
          corruption.name,
        );
        assertCliFailure(
          runCli(["record", "--project", project, "--id", "R-OPEN"]),
          "INVALID_STATE",
        );
        assertCliFailure(
          runCli(["records", "--project", project]),
          "INVALID_STATE",
        );
        assert.deepEqual(store.info(), beforeInfo, corruption.name);
        assert.deepEqual(store.history({ limit: 50 }), beforeHistory, corruption.name);
        assert.equal(
          db.prepare("SELECT COUNT(*) AS count FROM pm_project_nodes WHERE id = 'N-BLOCKED'").get().count,
          0,
          corruption.name,
        );
      } finally {
        db.exec("PRAGMA ignore_check_constraints = ON");
        try {
          corruption.restore();
        } finally {
          db.exec("PRAGMA ignore_check_constraints = OFF");
        }
      }
      assert.deepEqual(store.record("R-OPEN"), expectedOpen, corruption.name);
      assert.deepEqual(store.record("R-CLOSED"), expectedClosed, corruption.name);
    }

    assert.deepEqual(store.records().items, [expectedClosed, expectedOpen]);
    assert.deepEqual(store.info(), beforeInfo);
    assert.deepEqual(store.history({ limit: 50 }), beforeHistory);
    assert.deepEqual(
      applyNext(store, [node("N-AFTER-IDENTIFIER-RECOVERY")]),
      { revision: beforeInfo.revision + 1, applied: 1 },
    );
  } finally {
    db?.close();
    store.close();
  }
});

test("ledger schema version keeps positive SQL protection and stable classifications", () => {
  const project = mkdtempSync(join(tmpdir(), "pm-ledger-schema-version-SYNTHETIC-"));
  let store;
  let db;
  try {
    ProjectStore.initialize(project, {
      name: "SYNTHETIC schema version project",
      objective: "SYNTHETIC SQL constraint verification only",
    });
    store = new ProjectStore(project);
    applyNext(store, [
      input("U-SCHEMA"),
      add("I-SCHEMA", "issue", "SYNTHETIC schema record", "U-SCHEMA"),
    ]);
    const beforeInfo = store.info();
    const beforeHistory = store.history({ limit: 50 });
    db = new DatabaseSync(projectDatabasePath(project));

    assert.equal(
      db.prepare("PRAGMA ignore_check_constraints").get().ignore_check_constraints,
      0,
    );
    for (const version of [0, -1]) {
      assert.throws(
        () => db.prepare(
          "UPDATE pm_project_ledger_schema SET version = ? WHERE id = 1",
        ).run(version),
        (error) => error?.code === "ERR_SQLITE_ERROR",
      );
      assert.equal(
        db.prepare("SELECT version FROM pm_project_ledger_schema WHERE id = 1").get().version,
        1,
      );
    }

    db.prepare("UPDATE pm_project_ledger_schema SET version = 2 WHERE id = 1").run();
    assert.throws(
      () => new ProjectStore(project),
      expectCode("UNSUPPORTED_SCHEMA_VERSION"),
    );
    assert.throws(
      () => store.records(),
      expectCode("UNSUPPORTED_SCHEMA_VERSION"),
    );
    db.prepare("UPDATE pm_project_ledger_schema SET version = 1 WHERE id = 1").run();

    for (const version of [0, -1]) {
      db.exec("PRAGMA ignore_check_constraints = ON");
      try {
        db.prepare(
          "UPDATE pm_project_ledger_schema SET version = ? WHERE id = 1",
        ).run(version);
      } finally {
        db.exec("PRAGMA ignore_check_constraints = OFF");
      }
      assert.throws(() => new ProjectStore(project), expectCode("INVALID_STATE"));
      assert.throws(() => store.record("I-SCHEMA"), expectCode("INVALID_STATE"));
      assert.throws(
        () => store.apply(batch(beforeInfo.revision, [node("N-BLOCKED")])),
        expectCode("INVALID_STATE"),
      );
      assert.deepEqual(store.info(), beforeInfo);
      assert.deepEqual(store.history({ limit: 50 }), beforeHistory);
      assert.equal(
        db.prepare(
          "SELECT COUNT(*) AS count FROM pm_project_nodes WHERE id = 'N-BLOCKED'",
        ).get().count,
        0,
      );
      db.prepare("UPDATE pm_project_ledger_schema SET version = 1 WHERE id = 1").run();
      assert.equal(store.record("I-SCHEMA").state, "open");
    }
  } finally {
    db?.close();
    store?.close();
    rmSync(project, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("constructor integrity checks share one WAL snapshot and release failed attempts", (t) => {
  const project = temporaryProject(t, "pm-ledger-constructor-snapshot-SYNTHETIC-");
  let writer;
  let reader;
  let retry;
  let db;
  const originalPrepare = DatabaseSync.prototype.prepare;
  let injected = false;
  try {
    db = new DatabaseSync(projectDatabasePath(project));
    assert.equal(db.prepare("PRAGMA journal_mode = WAL").get().journal_mode, "wal");
    db.close();
    db = null;

    writer = new ProjectStore(project);
    applyNext(writer, [
      input("O-CONSTRUCTOR-1", "observation"),
      add("R-CONSTRUCTOR-1", "risk", "SYNTHETIC first record", "O-CONSTRUCTOR-1"),
    ]);

    DatabaseSync.prototype.prepare = function injectAfterInputSnapshot(sql, ...args) {
      const statement = Reflect.apply(originalPrepare, this, [sql, ...args]);
      if (!injected && /FROM\s+pm_project_inputs\s*$/i.test(String(sql))) {
        const originalAll = statement.all;
        statement.all = function commitAfterInputSnapshot(...parameters) {
          const rows = Reflect.apply(originalAll, this, parameters);
          if (!injected) {
            injected = true;
            applyNext(writer, [
              input("O-CONSTRUCTOR-2", "observation"),
              add(
                "R-CONSTRUCTOR-2",
                "issue",
                "SYNTHETIC concurrent record",
                "O-CONSTRUCTOR-2",
              ),
            ]);
          }
          return rows;
        };
      }
      return statement;
    };

    reader = new ProjectStore(project);
    DatabaseSync.prototype.prepare = originalPrepare;
    assert.equal(injected, true);
    assert.equal(reader.info().revision, 3);
    assert.deepEqual(
      reader.records().items.map(({ id, inputId }) => ({ id, inputId })),
      [
        { id: "R-CONSTRUCTOR-1", inputId: "O-CONSTRUCTOR-1" },
        { id: "R-CONSTRUCTOR-2", inputId: "O-CONSTRUCTOR-2" },
      ],
    );
    assert.equal(reader.input("O-CONSTRUCTOR-2").kind, "observation");
    reader.close();
    reader = null;
    writer.close();
    writer = null;

    db = new DatabaseSync(projectDatabasePath(project));
    db.prepare("UPDATE pm_project_ledger_schema SET version = 2 WHERE id = 1").run();
    assert.throws(
      () => new ProjectStore(project),
      expectCode("UNSUPPORTED_SCHEMA_VERSION"),
    );
    db.prepare("UPDATE pm_project_ledger_schema SET version = 1 WHERE id = 1").run();
    db.prepare(`
      UPDATE pm_project_ledger_records
      SET updated_revision = 999
      WHERE id = 'R-CONSTRUCTOR-1'
    `).run();
    assert.throws(() => new ProjectStore(project), expectCode("INVALID_STATE"));
    db.prepare(`
      UPDATE pm_project_ledger_records
      SET updated_revision = 2
      WHERE id = 'R-CONSTRUCTOR-1'
    `).run();
    db.close();
    db = null;

    retry = new ProjectStore(project);
    assert.equal(retry.record("R-CONSTRUCTOR-1").updatedRevision, 2);
    assert.deepEqual(
      applyNext(retry, [node("N-AFTER-CONSTRUCTOR-FAILURE")]),
      { revision: 4, applied: 1 },
    );
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
    db?.close();
    retry?.close();
    reader?.close();
    writer?.close();
  }
});
