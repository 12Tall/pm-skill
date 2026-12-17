import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { deflateSync } from "node:zlib";
import {
  backupProject,
  checkBackup,
  restoreProject,
} from "../src/project-backup.js";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";
import { upgradeProject } from "../src/schema-upgrade.js";
import { traceInput, unusedInputs } from "../src/trace.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const paths = Object.fromEntries(
  [
    "project-cli.js",
    "backup-cli.js",
    "trace-cli.js",
    "html-cli.js",
    "tree-table-cli.js",
    "forecast-cli.js",
    "baseline-cli.js",
    "evidence-cli.js",
  ].map((name) => [name, fileURLToPath(new URL(`../src/${name}`, import.meta.url))]),
);

const LEDGER_TABLES = [
  "pm_project_ledger_nodes",
  "pm_project_ledger_records",
  "pm_project_ledger_schema",
];
const RECORD_COLUMNS = [
  "id",
  "kind",
  "title",
  "description",
  "state",
  "input_id",
  "created_revision",
  "updated_revision",
  "updated_input_id",
  "conclusion",
  "evidence",
  "closed_input_id",
  "closed_revision",
];
const TRACE_KEYS = [
  "projectId",
  "revision",
  "input",
  "facts",
  "questions",
  "nodes",
  "workload",
  "dependencies",
  "history",
];

function temporaryDirectory(t, prefix = "pm-ledger-integration-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function temporaryProject(t, prefix = "pm-ledger-integration-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "synthetic project 中文 空格");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Synthetic ledger integration project",
    objective: "Exercise only the frozen T-005 and T-065 contracts",
  });
  return { root, project, dbPath: projectDatabasePath(project) };
}

function emptyProject(t, prefix = "pm-ledger-empty-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "synthetic project 中文 空格");
  mkdirSync(project);
  return { root, project };
}

function batch(expectedRevision, changes, reason = "T-065 independent acceptance") {
  return {
    expectedRevision,
    actor: "independent-ledger-integration-tester",
    reason,
    changes,
  };
}

function input(id, kind = "user", overrides = {}) {
  return {
    op: "input.add",
    id,
    kind,
    text: `Synthetic source text for ${id}`,
    source: "synthetic T-065 acceptance fixture",
    ...overrides,
  };
}

function node(id, overrides = {}) {
  return { op: "node.add", id, title: `Synthetic task ${id}`, ...overrides };
}

function ledgerAdd(id, kind, inputId, overrides = {}) {
  return {
    op: "ledger.add",
    id,
    kind,
    title: `Synthetic ${kind} ${id}`,
    inputId,
    ...overrides,
  };
}

function ledgerUpdate(id, inputId, patch) {
  return { op: "ledger.update", id, inputId, patch };
}

function ledgerClose(id, inputId, overrides = {}) {
  return {
    op: "ledger.close",
    id,
    inputId,
    conclusion: "Synthetic conclusion",
    evidence: "Synthetic evidence",
    ...overrides,
  };
}

function applyNext(store, changes, reason) {
  return store.apply(batch(store.info().revision, changes, reason));
}

function expectCode(code) {
  return (error) => {
    assert.equal(error?.code, code, error?.stack ?? error);
    return true;
  };
}

function exactKeys(value, expected, label = "value") {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected fields`,
  );
}

function assertNoLedgerFields(value, label) {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    assert.equal(key.toLowerCase().includes("ledger"), false, `${label}: unexpected field ${key}`);
    assertNoLedgerFields(child, label);
  }
}

function assertRecordShape(record, label = "record") {
  exactKeys(
    record,
    [
      "id",
      "kind",
      "title",
      "description",
      "state",
      "inputId",
      "createdRevision",
      "updatedRevision",
      "updatedInputId",
      "nodeIds",
      "closure",
    ],
    label,
  );
  assert.equal(Object.getPrototypeOf(record), Object.prototype, `${label}: prototype`);
  assert.equal(Array.isArray(record.nodeIds), true, `${label}.nodeIds`);
  if (record.closure !== null) {
    exactKeys(record.closure, ["conclusion", "evidence", "inputId", "revision"], `${label}.closure`);
    assert.equal(Object.getPrototypeOf(record.closure), Object.prototype);
  }
}

function assertRecordsShape(result, label = "records") {
  exactKeys(
    result,
    ["projectId", "revision", "filters", "afterId", "limit", "items", "nextAfterId"],
    label,
  );
  exactKeys(result.filters, ["kind", "state"], `${label}.filters`);
  assert.equal(Array.isArray(result.items), true);
  result.items.forEach((record, index) => assertRecordShape(record, `${label}.items[${index}]`));
}

function cleanEnvironment(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const name of [
    "NODE_OPTIONS",
    "NODE_NO_WARNINGS",
    "NODE_REDIRECT_WARNINGS",
    "NODE_PENDING_DEPRECATION",
  ]) {
    delete env[name];
  }
  return env;
}

function runNode(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
    env: cleanEnvironment(options.env),
  });
}

function runCli(name, args, options) {
  return runNode(paths[name], args, options);
}

function parseSingleJsonLine(text, label) {
  assert.equal(typeof text, "string", `${label}: output type`);
  assert.equal(text.endsWith("\n"), true, `${label}: final newline`);
  const line = text.slice(0, -1);
  assert.notEqual(line, "", `${label}: empty output`);
  assert.equal(line.includes("\n"), false, `${label}: multiple lines`);
  assert.equal(line.includes("\r"), false, `${label}: CR output`);
  return JSON.parse(line);
}

function cliSuccess(result, label = "CLI success") {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr`);
  return parseSingleJsonLine(result.stdout, `${label} stdout`);
}

function cliFailure(result, code, label = code) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout`);
  const payload = parseSingleJsonLine(result.stderr, `${label} stderr`);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(payload.error.code, code, `${label}: code`);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message.length, 0);
  return payload.error;
}

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function ledgerObjects(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare(`
        SELECT type, name
        FROM sqlite_schema
        WHERE lower(substr(name, 1, length('pm_project_ledger_'))) = 'pm_project_ledger_'
        ORDER BY name
      `)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

function tableColumns(project, table) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare(`PRAGMA table_xinfo(${quoteIdentifier(table)})`)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

function databaseState(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name);
    const rows = {};
    for (const table of tables) {
      rows[table] = db
        .prepare(`SELECT * FROM ${quoteIdentifier(table)}`)
        .all()
        .map((row) => ({ ...row }));
    }
    return {
      schema: db
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")
        .all()
        .map((row) => ({ ...row })),
      rows,
    };
  } finally {
    db.close();
  }
}

function addLedgerFixture(store) {
  applyNext(store, [
    input("U-ADD"),
    input("O-UPDATE", "observation"),
    input("U-CLOSE"),
    node("TASK:A"),
    node("TASK-B"),
    ledgerAdd("ISSUE:A", "issue", "U-ADD", {
      title: "  Initial issue title  ",
      description: "  Initial description  ",
      nodeIds: ["TASK-B", "TASK:A"],
    }),
    ledgerAdd("RISK-A", "risk", "O-UPDATE"),
  ]);
}

function logicalPlanWithoutRevision(store) {
  const brief = structuredClone(store.brief({ limit: 50 }));
  delete brief.project.revision;
  const snapshot = structuredClone(store.snapshot());
  delete snapshot.project.revision;
  delete snapshot.progress.revision;
  const progress = structuredClone(store.progress());
  delete progress.revision;
  return { brief, snapshot, progress };
}

function withOneShotPrepareInjection(matches, inject, operation) {
  const original = DatabaseSync.prototype.prepare;
  let injected = false;
  DatabaseSync.prototype.prepare = function prepareWithInjection(sql, ...args) {
    if (!injected && matches(String(sql))) {
      injected = true;
      DatabaseSync.prototype.prepare = original;
      inject();
    }
    return Reflect.apply(original, this, [sql, ...args]);
  };
  try {
    const result = operation();
    assert.equal(injected, true, "expected snapshot injection to run");
    return result;
  } finally {
    DatabaseSync.prototype.prepare = original;
  }
}

function writeGitObject(project, type, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const object = Buffer.concat([Buffer.from(`${type} ${body.length}\0`, "utf8"), body]);
  const hash = createHash("sha1").update(object).digest("hex");
  const directory = join(project, ".git", "objects", hash.slice(0, 2));
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, hash.slice(2)), deflateSync(object));
  return hash;
}

function makeSyntheticGitRepository(project) {
  mkdirSync(join(project, ".git", "objects", "info"), { recursive: true });
  mkdirSync(join(project, ".git", "refs", "heads"), { recursive: true });
  const tree = writeGitObject(project, "tree", Buffer.alloc(0));
  const commitBody = [
    `tree ${tree}`,
    "author Synthetic Tester <synthetic@example.invalid> 0 +0000",
    "committer Synthetic Tester <synthetic@example.invalid> 0 +0000",
    "",
    "synthetic acceptance fixture",
    "",
  ].join("\n");
  const commit = writeGitObject(project, "commit", commitBody);
  writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(project, ".git", "refs", "heads", "main"), `${commit}\n`);
  writeFileSync(
    join(project, ".git", "config"),
    "[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tfilemode = true\n",
  );
  return commit;
}

test("legacy projects keep exact public behavior and ledger reads are side-effect free", (t) => {
  const { project } = temporaryProject(t, "pm-ledger-legacy-");
  const before = databaseState(project);
  const store = new ProjectStore(project);
  try {
    const info = store.info();
    const brief = store.brief();
    const tree = store.snapshot();
    const progress = store.progress();

    assert.throws(() => store.record("MISSING"), expectCode("NOT_FOUND"));
    const records = store.records();
    assertRecordsShape(records);
    assert.deepEqual(records, {
      projectId: info.id,
      revision: info.revision,
      filters: { kind: null, state: null },
      afterId: null,
      limit: 20,
      items: [],
      nextAfterId: null,
    });
    assert.deepEqual(store.brief(), brief);
    assert.deepEqual(store.snapshot(), tree);
    assert.deepEqual(store.progress(), progress);
    store.close();
    assert.throws(() => store.record("MISSING"), expectCode("CLOSED"));
    assert.throws(() => store.records(), expectCode("CLOSED"));
    assertNoLedgerFields(brief, "brief");
    assertNoLedgerFields(tree, "tree");
    assertNoLedgerFields(progress, "progress");
  } finally {
    store.close();
  }

  assert.deepEqual(ledgerObjects(project), []);
  assert.deepEqual(databaseState(project), before);
  cliFailure(
    runCli("project-cli.js", ["record", "--project", project, "--id", "MISSING"]),
    "NOT_FOUND",
  );
  const listed = cliSuccess(
    runCli("project-cli.js", ["records", "--project", project]),
    "empty records CLI",
  );
  assert.deepEqual(listed.items, []);
  assert.deepEqual(ledgerObjects(project), []);
});

test("ledger add/update/close supports both kinds, exact shapes, namespaces, defaults, ordering, and one revision", (t) => {
  const { project } = temporaryProject(t, "pm-ledger-lifecycle-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U:SOURCE"),
      input("O:UPDATE", "observation"),
      input("U:CLOSE"),
      node("SAME:ID"),
      node("A-NODE"),
      node("z-node"),
      ledgerAdd("SAME:ID", "issue", "U:SOURCE", {
        title: "  Original issue  ",
        nodeIds: ["z-node", "A-NODE"],
      }),
      ledgerUpdate("SAME:ID", "O:UPDATE", {
        title: "  Updated issue  ",
        description: "  Updated description  ",
        nodeIds: ["z-node", "A-NODE"],
      }),
      ledgerClose("SAME:ID", "U:CLOSE", {
        conclusion: "  Closed with a decision  ",
        evidence: "  Synthetic checked evidence  ",
      }),
      ledgerAdd("RISK:1", "risk", "O:UPDATE"),
      ledgerAdd("CLEAR:LINKS", "issue", "U:SOURCE", { nodeIds: ["z-node", "A-NODE"] }),
      ledgerUpdate("CLEAR:LINKS", "O:UPDATE", { nodeIds: [] }),
    ]);

    const info = store.info();
    assert.equal(info.revision, 2);
    const issue = store.record("SAME:ID");
    assertRecordShape(issue);
    assert.deepEqual(issue, {
      id: "SAME:ID",
      kind: "issue",
      title: "Updated issue",
      description: "Updated description",
      state: "closed",
      inputId: "U:SOURCE",
      createdRevision: 2,
      updatedRevision: 2,
      updatedInputId: "U:CLOSE",
      nodeIds: ["A-NODE", "z-node"],
      closure: {
        conclusion: "Closed with a decision",
        evidence: "Synthetic checked evidence",
        inputId: "U:CLOSE",
        revision: 2,
      },
    });
    assert.deepEqual(store.record("RISK:1"), {
      id: "RISK:1",
      kind: "risk",
      title: "Synthetic risk RISK:1",
      description: "",
      state: "open",
      inputId: "O:UPDATE",
      createdRevision: 2,
      updatedRevision: 2,
      updatedInputId: "O:UPDATE",
      nodeIds: [],
      closure: null,
    });
    assert.deepEqual(store.record("CLEAR:LINKS").nodeIds, []);
    const latest = store.history({ after: 1, limit: 10 });
    assert.equal(latest.length, 1);
    assert.equal(latest[0].revision, 2);
    assert.deepEqual(
      latest[0].changes.map(({ op }) => op),
      [
        "input.add",
        "input.add",
        "input.add",
        "node.add",
        "node.add",
        "node.add",
        "ledger.add",
        "ledger.update",
        "ledger.close",
        "ledger.add",
        "ledger.add",
        "ledger.update",
      ],
    );
  } finally {
    store.close();
  }

  assert.deepEqual(
    ledgerObjects(project),
    LEDGER_TABLES.map((name) => ({ type: "table", name })).sort((a, b) => a.name.localeCompare(b.name)),
  );
  assert.deepEqual(tableColumns(project, "pm_project_ledger_schema").map(({ name }) => name), ["id", "version"]);
  assert.deepEqual(tableColumns(project, "pm_project_ledger_records").map(({ name }) => name), RECORD_COLUMNS);
  assert.deepEqual(tableColumns(project, "pm_project_ledger_nodes").map(({ name }) => name), ["record_id", "node_id"]);
  for (const table of LEDGER_TABLES) {
    assert.deepEqual(tableColumns(project, table).map(({ hidden }) => hidden), new Array(tableColumns(project, table).length).fill(0));
  }

  const cliRecord = cliSuccess(
    runCli("project-cli.js", ["record", "--project", project, "--id", "SAME:ID"]),
    "record CLI",
  );
  assert.equal(cliRecord.id, "SAME:ID");
  assert.equal(cliRecord.state, "closed");
});

test("strict validation rejects malformed ledger operations and options without getters or partial writes", (t) => {
  const { project } = temporaryProject(t, "pm-ledger-validation-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [input("U-VALID"), input("O-VALID", "observation"), node("N-VALID")]);
    const pristineRevision = store.info().revision;
    const pristineHistory = store.history();

    let nodeGetterCalls = 0;
    const accessorNodes = [];
    Object.defineProperty(accessorNodes, "0", {
      enumerable: true,
      get() {
        nodeGetterCalls += 1;
        return "N-VALID";
      },
    });
    const sparseNodes = ["N-VALID", "N-GAP"];
    delete sparseNodes[1];
    const extraNodes = ["N-VALID"];
    extraNodes.extra = true;
    const symbolNodes = ["N-VALID"];
    symbolNodes[Symbol("hidden")] = true;

    const invalidAdds = [
      { ...ledgerAdd("BAD", "issue", "U-VALID"), extra: true },
      ledgerAdd("bad id", "issue", "U-VALID"),
      ledgerAdd("BAD", "problem", "U-VALID"),
      ledgerAdd("BAD", "issue", "U-VALID", { title: " " }),
      ledgerAdd("BAD", "issue", "U-VALID", { title: "x".repeat(301) }),
      ledgerAdd("BAD", "issue", "U-VALID", { description: "x".repeat(20_001) }),
      ledgerAdd("BAD", "issue", "U-VALID", { nodeIds: ["N-VALID", "N-VALID"] }),
      ledgerAdd("BAD", "issue", "U-VALID", { nodeIds: sparseNodes }),
      ledgerAdd("BAD", "issue", "U-VALID", { nodeIds: extraNodes }),
      ledgerAdd("BAD", "issue", "U-VALID", { nodeIds: symbolNodes }),
      ledgerAdd("BAD", "issue", "U-VALID", { nodeIds: accessorNodes }),
      ledgerAdd("BAD", "issue", "U-VALID", { nodeIds: new Array(101).fill("N-VALID") }),
    ];
    for (const change of invalidAdds) {
      assert.throws(
        () => store.apply(batch(pristineRevision, [change], "reject malformed ledger.add")),
        expectCode("INVALID_ARGUMENT"),
      );
      assert.equal(store.info().revision, pristineRevision);
      assert.deepEqual(store.history(), pristineHistory);
      assert.deepEqual(ledgerObjects(project), []);
    }
    assert.equal(nodeGetterCalls, 0);

    assert.throws(
      () => store.apply(batch(pristineRevision, [ledgerAdd("MISSING-SOURCE", "issue", "U-MISSING")])),
      expectCode("NOT_FOUND"),
    );
    assert.throws(
      () => store.apply(batch(pristineRevision, [ledgerAdd("MISSING-NODE", "issue", "U-VALID", { nodeIds: ["N-MISSING"] })])),
      expectCode("NOT_FOUND"),
    );
    assert.throws(
      () =>
        store.apply(
          batch(pristineRevision, [
            ledgerAdd("ROLLBACK-DDL", "issue", "U-VALID"),
            { op: "node.update", id: "N-MISSING", patch: { title: "later failure" } },
          ]),
        ),
      expectCode("NOT_FOUND"),
    );
    assert.deepEqual(ledgerObjects(project), []);

    const boundaryNodes = ["N-VALID"];
    const boundaryChanges = [];
    for (let index = 0; index < 99; index += 1) {
      const id = `N-${String(index).padStart(2, "0")}`;
      boundaryNodes.push(id);
      boundaryChanges.push(node(id));
    }
    boundaryChanges.push(
      ledgerAdd("BOUNDARY", "issue", "O-VALID", {
        title: "t".repeat(300),
        description: "d".repeat(20_000),
        nodeIds: boundaryNodes,
      }),
    );
    store.apply(batch(pristineRevision, boundaryChanges));
    const revision = store.info().revision;
    assert.equal(store.record("BOUNDARY").title.length, 300);
    assert.equal(store.record("BOUNDARY").description.length, 20_000);
    assert.equal(store.record("BOUNDARY").nodeIds.length, 100);

    let patchGetterCalls = 0;
    const accessorPatch = {};
    Object.defineProperty(accessorPatch, "title", {
      enumerable: true,
      get() {
        patchGetterCalls += 1;
        return "must not be read";
      },
    });
    const inheritedPatch = Object.create({ title: "inherited" });
    inheritedPatch.description = "own";
    const invalidUpdates = [
      ledgerUpdate("BOUNDARY", "U-VALID", {}),
      ledgerUpdate("BOUNDARY", "U-VALID", { kind: "risk" }),
      ledgerUpdate("BOUNDARY", "U-VALID", { title: undefined }),
      ledgerUpdate("BOUNDARY", "U-VALID", accessorPatch),
      ledgerUpdate("BOUNDARY", "U-VALID", inheritedPatch),
      { ...ledgerUpdate("BOUNDARY", "U-VALID", { title: "x" }), extra: true },
    ];
    for (const change of invalidUpdates) {
      assert.throws(() => store.apply(batch(revision, [change])), expectCode("INVALID_ARGUMENT"));
      assert.equal(store.info().revision, revision);
    }
    assert.equal(patchGetterCalls, 0);

    for (const change of [
      ledgerClose("BOUNDARY", "U-VALID", { conclusion: " " }),
      ledgerClose("BOUNDARY", "U-VALID", { evidence: " " }),
      ledgerClose("BOUNDARY", "U-VALID", { conclusion: "x".repeat(4001) }),
      ledgerClose("BOUNDARY", "U-VALID", { evidence: "x".repeat(4001) }),
      ledgerClose("BOUNDARY", "U-VALID", { conclusion: { text: "not text" } }),
      ledgerClose("BOUNDARY", "U-VALID", { evidence: ["not text"] }),
      { ...ledgerClose("BOUNDARY", "U-VALID"), extra: true },
    ]) {
      assert.throws(() => store.apply(batch(revision, [change])), expectCode("INVALID_ARGUMENT"));
      assert.equal(store.info().revision, revision);
    }

    assert.throws(
      () => store.apply(batch(revision - 1, [ledgerUpdate("BOUNDARY", "U-VALID", { title: "stale" })])),
      expectCode("STALE_REVISION"),
    );
    assert.throws(
      () => store.apply(batch(revision, [ledgerAdd("BOUNDARY", "risk", "U-VALID")])),
      expectCode("CONFLICT"),
    );
    assert.throws(() => store.record("MISSING"), expectCode("NOT_FOUND"));
  } finally {
    store.close();
  }
});

test("records options and pagination are strict, filtered, ASCII ordered, and identical through CLI", (t) => {
  const { project } = temporaryProject(t, "pm-ledger-pagination-");
  const store = new ProjectStore(project);
  try {
    const changes = [input("U-PAGE")];
    for (let index = 0; index < 27; index += 1) {
      const id = `R-${String(index).padStart(2, "0")}`;
      changes.push(ledgerAdd(id, index % 2 === 0 ? "issue" : "risk", "U-PAGE"));
    }
    applyNext(store, changes);
    applyNext(store, [
      ledgerClose("R-00", "U-PAGE"),
      ledgerClose("R-02", "U-PAGE"),
      ledgerClose("R-03", "U-PAGE"),
    ]);

    const first = store.records();
    assertRecordsShape(first);
    assert.equal(first.items.length, 20);
    assert.deepEqual(first.items.map(({ id }) => id), Array.from({ length: 20 }, (_, index) => `R-${String(index).padStart(2, "0")}`));
    assert.equal(first.nextAfterId, "R-19");

    const second = store.records({ afterId: first.nextAfterId, limit: 10 });
    assert.deepEqual(second.items.map(({ id }) => id), ["R-20", "R-21", "R-22", "R-23", "R-24", "R-25", "R-26"]);
    assert.equal(second.nextAfterId, null);

    const filtered = store.records({ kind: "issue", state: "closed", afterId: "R-00", limit: 1 });
    assert.deepEqual(filtered.items.map(({ id }) => id), ["R-02"]);
    assert.equal(filtered.nextAfterId, null);
    assert.deepEqual(store.records({ state: "closed", afterId: "R-99", limit: 50 }).items, []);

    const viaCli = cliSuccess(
      runCli("project-cli.js", [
        "records",
        "--project",
        project,
        "--kind",
        "issue",
        "--state",
        "closed",
        "--after",
        "R-00",
        "--limit",
        "1",
      ]),
      "filtered records CLI",
    );
    assert.deepEqual(viaCli, filtered);

    let getterCalls = 0;
    const accessorOptions = {};
    Object.defineProperty(accessorOptions, "kind", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "issue";
      },
    });
    const inherited = Object.create({ kind: "issue" });
    const invalidOptions = [
      { kind: undefined },
      { state: undefined },
      { afterId: undefined },
      { limit: undefined },
      { kind: "problem" },
      { state: "active" },
      { afterId: "bad id" },
      { limit: 0 },
      { limit: 51 },
      { limit: 1.5 },
      { unknown: true },
      accessorOptions,
      inherited,
      [],
    ];
    for (const options of invalidOptions) {
      assert.throws(() => store.records(options), expectCode("INVALID_ARGUMENT"));
    }
    assert.equal(getterCalls, 0);
  } finally {
    store.close();
  }
});

test("all existing operations and ledger operations share one atomic batch and first-DDL rollback", (t) => {
  const { project } = temporaryProject(t, "pm-ledger-mixed-");
  const store = new ProjectStore(project);
  try {
    const revision = store.info().revision;
    const history = store.history();
    const mixed = [
      input("U-REQUEST"),
      input("U-DECISION"),
      {
        op: "fact.set",
        key: "fact.mixed",
        value: "mixed batch",
        certainty: "confirmed",
        inputId: "U-REQUEST",
      },
      { op: "question.add", id: "Q-MIXED", text: "Synthetic question", inputId: "U-REQUEST" },
      node("A", { inputId: "U-REQUEST" }),
      node("B", { inputId: "U-REQUEST" }),
      { op: "workload.propose", id: "W-A", nodeId: "A", points: 3, rationale: "Synthetic estimate" },
      { op: "workload.confirm", id: "W-A", inputId: "U-DECISION" },
      { op: "dependency.add", prerequisiteId: "A", dependentId: "B", inputId: "U-REQUEST" },
      { op: "owner.set", nodeId: "A", owner: "Synthetic owner", inputId: "U-DECISION" },
      {
        op: "intake.set",
        requestId: "U-REQUEST",
        disposition: "accepted",
        nodeIds: ["A"],
        reason: "Synthetic acceptance",
        inputId: "U-DECISION",
      },
      ledgerAdd("ISSUE-MIXED", "issue", "U-REQUEST", { nodeIds: ["A", "B"] }),
    ];

    assert.throws(
      () => store.apply(batch(revision, [...mixed, { op: "node.update", id: "MISSING", patch: { title: "fail" } }])),
      expectCode("NOT_FOUND"),
    );
    assert.equal(store.info().revision, revision);
    assert.deepEqual(store.history(), history);
    assert.deepEqual(ledgerObjects(project), []);
    assert.throws(() => store.input("U-REQUEST"), expectCode("NOT_FOUND"));

    store.apply(batch(revision, mixed));
    assert.equal(store.info().revision, revision + 1);
    assert.equal(store.history({ after: revision, limit: 5 }).length, 1);
    assert.equal(store.record("ISSUE-MIXED").nodeIds.length, 2);
    assert.equal(store.workload("A").effectivePoints, 3);
    assert.equal(store.dependencies({ stored: true }).edges.length, 1);
    assert.equal(store.owners().owners[0].owner, "Synthetic owner");
    assert.equal(store.intake().items[0].requestId, "U-REQUEST");
  } finally {
    store.close();
  }
});

test("台账只增加简报中的开放记录，不改变任务、点数、计划树或进度", (t) => {
  const { project } = temporaryProject(t, "pm-ledger-plan-isolation-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-SOURCE"),
      node("ROOT", { acceptance: "Synthetic root accepted" }),
      node("DONE", {
        parentId: "ROOT",
        acceptance: "Synthetic leaf accepted",
        evidence: "Synthetic evidence",
      }),
      node("CANCELLED", { parentId: "ROOT" }),
      { op: "workload.propose", id: "W-DONE", nodeId: "DONE", points: 5, rationale: "Synthetic" },
      { op: "workload.confirm", id: "W-DONE", inputId: "U-SOURCE" },
    ]);
    const before = logicalPlanWithoutRevision(store);
    applyNext(store, [
      ledgerAdd("ISSUE-ONE", "issue", "U-SOURCE", { nodeIds: ["DONE"] }),
      ledgerAdd("RISK-ONE", "risk", "U-SOURCE", { nodeIds: ["DONE", "CANCELLED"] }),
    ]);
    const afterAdds = logicalPlanWithoutRevision(store);
    assert.deepEqual(afterAdds, {
      ...before,
      brief: {
        ...before.brief,
        openRecords: [
          { id: "ISSUE-ONE", kind: "issue", title: "Synthetic issue ISSUE-ONE" },
          { id: "RISK-ONE", kind: "risk", title: "Synthetic risk RISK-ONE" },
        ],
      },
    });

    applyNext(store, [
      { op: "node.update", id: "DONE", patch: { state: "done" } },
      { op: "node.update", id: "CANCELLED", patch: { state: "cancelled" } },
    ]);
    assert.equal(store.record("ISSUE-ONE").state, "open");
    assert.equal(store.record("RISK-ONE").state, "open");
    const progressBeforeClose = store.progress();

    applyNext(store, [ledgerClose("ISSUE-ONE", "U-SOURCE")]);
    assert.equal(store.snapshot({ rootId: "DONE" }).nodes[0].state, "done");
    const progressAfterClose = store.progress();
    assert.equal(progressAfterClose.totalPoints, progressBeforeClose.totalPoints);
    assert.equal(progressAfterClose.completedPoints, progressBeforeClose.completedPoints);
    assert.throws(
      () => applyNext(store, [ledgerUpdate("ISSUE-ONE", "U-SOURCE", { title: "closed mutation" })]),
      expectCode("INVALID_STATE"),
    );
    assert.throws(
      () => applyNext(store, [ledgerClose("ISSUE-ONE", "U-SOURCE")]),
      expectCode("INVALID_STATE"),
    );
  } finally {
    store.close();
  }
});

test("ledger extension validation rejects generated columns, partial/future/prefixed objects, and corrupt rows", async (t) => {
  for (const [table, expression] of [
    ["pm_project_ledger_schema", "version"],
    ["pm_project_ledger_records", "length(id)"],
    ["pm_project_ledger_nodes", "length(record_id)"],
  ]) {
    await t.test(`extra generated column in ${table}`, (st) => {
      const { project, dbPath } = temporaryProject(st, `pm-ledger-gencol-${table}-`);
      const store = new ProjectStore(project);
      try {
        addLedgerFixture(store);
        const db = new DatabaseSync(dbPath);
        try {
          db.exec(`ALTER TABLE ${table} ADD COLUMN hidden_extra INTEGER GENERATED ALWAYS AS (${expression}) VIRTUAL`);
        } finally {
          db.close();
        }
        assert.throws(() => store.record("ISSUE:A"), expectCode("INVALID_STATE"));
        assert.throws(() => store.records(), expectCode("INVALID_STATE"));
        assert.throws(() => applyNext(store, [input("U-LATE")]), expectCode("INVALID_STATE"));
        assert.throws(() => new ProjectStore(project), expectCode("INVALID_STATE"));
        assert.throws(
          () => ProjectStore.initialize(project, { name: "again", objective: "again" }),
          expectCode("INVALID_STATE"),
        );
      } finally {
        store.close();
      }
    });
  }

  await t.test("partial extension", (st) => {
    const { project, dbPath } = temporaryProject(st, "pm-ledger-partial-");
    const store = new ProjectStore(project);
    addLedgerFixture(store);
    store.close();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("DROP TABLE pm_project_ledger_nodes");
    } finally {
      db.close();
    }
    assert.throws(() => new ProjectStore(project), expectCode("INVALID_STATE"));
  });

  await t.test("future ledger version", (st) => {
    const { project, dbPath } = temporaryProject(st, "pm-ledger-future-");
    const store = new ProjectStore(project);
    addLedgerFixture(store);
    store.close();
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE pm_project_ledger_schema SET version = 2 WHERE id = 1").run();
    } finally {
      db.close();
    }
    assert.throws(() => new ProjectStore(project), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
  });

  await t.test("ASCII case-insensitive reserved prefix", (st) => {
    const { project, dbPath } = temporaryProject(st, "pm-ledger-prefix-");
    const store = new ProjectStore(project);
    addLedgerFixture(store);
    store.close();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE VIEW PM_PROJECT_LEDGER_shadow AS SELECT 1 AS value");
    } finally {
      db.close();
    }
    assert.throws(() => new ProjectStore(project), expectCode("INVALID_STATE"));
  });

  await t.test("corrupt row invariant", (st) => {
    const { project, dbPath } = temporaryProject(st, "pm-ledger-row-corrupt-");
    const store = new ProjectStore(project);
    addLedgerFixture(store);
    store.close();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA ignore_check_constraints = ON");
      db.prepare("UPDATE pm_project_ledger_records SET state = 'broken' WHERE id = 'ISSUE:A'").run();
    } finally {
      db.close();
    }
    assert.throws(() => new ProjectStore(project), expectCode("INVALID_STATE"));
  });
});

test("record and records return one WAL snapshot during concurrent ledger changes", (t) => {
  const { project, dbPath } = temporaryProject(t, "pm-ledger-snapshot-");
  const setup = new ProjectStore(project);
  try {
    applyNext(setup, [input("U-SNAPSHOT"), ledgerAdd("RACE", "issue", "U-SNAPSHOT", { title: "OLD" })]);
  } finally {
    setup.close();
  }
  const wal = new DatabaseSync(dbPath);
  try {
    assert.equal(String(wal.prepare("PRAGMA journal_mode = WAL").get().journal_mode).toLowerCase(), "wal");
  } finally {
    wal.close();
  }

  function injectUpdate() {
    const writer = new ProjectStore(project);
    try {
      applyNext(writer, [ledgerUpdate("RACE", "U-SNAPSHOT", { title: "NEW" })]);
    } finally {
      writer.close();
    }
  }

  const reader = new ProjectStore(project);
  try {
    const one = withOneShotPrepareInjection(
      (sql) => /from\s+pm_project_ledger_records/iu.test(sql),
      injectUpdate,
      () => reader.record("RACE"),
    );
    assert.ok(
      (one.title === "OLD" && one.updatedRevision === 2) ||
        (one.title === "NEW" && one.updatedRevision === 3),
      `mixed record snapshot: ${JSON.stringify(one)}`,
    );

    const many = withOneShotPrepareInjection(
      (sql) => /from\s+pm_project_ledger_records/iu.test(sql),
      injectUpdate,
      () => reader.records({ limit: 5 }),
    );
    const item = many.items[0];
    assert.equal(item.title, "NEW");
    assert.equal(item.updatedRevision, many.revision);
  } finally {
    reader.close();
  }
});

test("backup/check/restore preserve ledger data, reject damaged/future/prefixed backups, and allow continued writes", (t) => {
  const { root, project } = temporaryProject(t, "pm-ledger-backup-");
  const store = new ProjectStore(project);
  try {
    addLedgerFixture(store);
    applyNext(store, [ledgerClose("ISSUE:A", "U-CLOSE")]);
  } finally {
    store.close();
  }

  const backup = backupProject(project, { out: join(root, "ledger.sqlite") });
  const checked = checkBackup(backup.out);
  assert.equal(checked.projectId, backup.projectId);
  assert.equal(checked.revision, backup.revision);
  const cliChecked = cliSuccess(
    runCli("backup-cli.js", ["check", "--file", backup.out]),
    "ledger backup check CLI",
  );
  assert.equal(cliChecked.sha256, checked.sha256);

  const restored = join(root, "restored project 中文");
  mkdirSync(restored);
  restoreProject(restored, backup.out);
  const restoredStore = new ProjectStore(restored);
  try {
    assert.equal(restoredStore.record("ISSUE:A").state, "closed");
    assert.equal(restoredStore.record("RISK-A").state, "open");
    applyNext(restoredStore, [ledgerUpdate("RISK-A", "O-UPDATE", { title: "continued after restore" })]);
    assert.equal(restoredStore.record("RISK-A").title, "continued after restore");
  } finally {
    restoredStore.close();
  }

  const cliBackupPath = join(root, "ledger-cli.sqlite");
  cliSuccess(
    runCli("backup-cli.js", ["backup", "--project", project, "--out", cliBackupPath]),
    "ledger backup CLI",
  );
  const cliRestored = join(root, "CLI restored 中文");
  mkdirSync(cliRestored);
  cliSuccess(
    runCli("backup-cli.js", ["restore", "--project", cliRestored, "--file", cliBackupPath]),
    "ledger restore CLI",
  );
  const cliRecord = cliSuccess(
    runCli("project-cli.js", ["record", "--project", cliRestored, "--id", "ISSUE:A"]),
    "record after CLI restore",
  );
  assert.equal(cliRecord.state, "closed");

  for (const [name, mutate, code] of [
    [
      "partial",
      (db) => db.exec("DROP TABLE pm_project_ledger_nodes"),
      "INVALID_BACKUP",
    ],
    [
      "future",
      (db) => db.prepare("UPDATE pm_project_ledger_schema SET version = 2 WHERE id = 1").run(),
      "UNSUPPORTED_SCHEMA_VERSION",
    ],
    [
      "prefix",
      (db) => db.exec("CREATE TABLE PM_PROJECT_LEDGER_extra(value INTEGER)"),
      "INVALID_BACKUP",
    ],
  ]) {
    const candidate = join(root, `${name}.sqlite`);
    copyFileSync(backup.out, candidate);
    const db = new DatabaseSync(candidate);
    try {
      mutate(db);
    } finally {
      db.close();
    }
    assert.throws(() => checkBackup(candidate), expectCode(code));
    cliFailure(runCli("backup-cli.js", ["check", "--file", candidate]), code, `${name} backup CLI`);
  }
});

test("trace input and unused count ledger source references without changing output shapes", (t) => {
  const { project } = temporaryProject(t, "pm-ledger-trace-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-ADD"),
      input("U-UPDATE"),
      input("U-CLOSE"),
      input("U-UNUSED"),
      ledgerAdd("TRACE-ISSUE", "issue", "U-ADD"),
    ]);
    applyNext(store, [ledgerUpdate("TRACE-ISSUE", "U-UPDATE", { title: "Updated" })]);
    applyNext(store, [ledgerClose("TRACE-ISSUE", "U-CLOSE")]);
  } finally {
    store.close();
  }

  for (const [id, op] of [
    ["U-ADD", "ledger.add"],
    ["U-UPDATE", "ledger.update"],
    ["U-CLOSE", "ledger.close"],
  ]) {
    const traced = traceInput(project, id);
    exactKeys(traced, TRACE_KEYS, `trace ${id}`);
    assert.equal(Object.hasOwn(traced, "ledger"), false);
    assert.equal(traced.history.some(({ ops }) => ops.includes(op)), true, `${id} missing ${op}`);
    const cli = cliSuccess(
      runCli("trace-cli.js", ["input", "--project", project, "--id", id]),
      `trace CLI ${id}`,
    );
    exactKeys(cli, TRACE_KEYS, `trace CLI ${id}`);
  }

  const unused = unusedInputs(project);
  exactKeys(unused, ["projectId", "revision", "kind", "inputs"], "unused API");
  assert.deepEqual(unused.inputs.map(({ id }) => id), ["U-UNUSED"]);
  const cliUnused = cliSuccess(
    runCli("trace-cli.js", ["unused", "--project", project]),
    "unused CLI",
  );
  assert.deepEqual(cliUnused, unused);
});

test("HTML, gantt, tree table, forecast, baseline, and evidence readers ignore ledger records", (t) => {
  const { root, project } = temporaryProject(t, "pm-ledger-readers-");
  makeSyntheticGitRepository(project);
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-READERS"),
      node("VISIBLE-TASK", { acceptance: "Synthetic acceptance" }),
      { op: "workload.propose", id: "W-VISIBLE", nodeId: "VISIBLE-TASK", points: 3, rationale: "Synthetic" },
      { op: "workload.confirm", id: "W-VISIBLE", inputId: "U-READERS" },
      ledgerAdd("HIDDEN-LEDGER-ID", "risk", "U-READERS", {
        title: "HIDDEN LEDGER TITLE",
        nodeIds: ["VISIBLE-TASK"],
      }),
    ]);
  } finally {
    store.close();
  }

  const baseline = backupProject(project, { out: join(root, "baseline.sqlite") });
  const planHtml = join(root, "plan.html");
  const ganttHtml = join(root, "gantt.html");
  const commands = [
    ["html-cli.js", ["export", "--project", project, "--out", planHtml]],
    ["html-cli.js", ["gantt", "--project", project, "--out", ganttHtml]],
    ["forecast-cli.js", ["forecast", "--project", project]],
    ["baseline-cli.js", ["compare", "--project", project, "--baseline", baseline.out]],
    ["evidence-cli.js", ["check", "--project", project]],
  ];
  for (const [name, args] of commands) {
    const result = runCli(name, args);
    const payload = cliSuccess(result, `${name} reader`);
    const serialized = JSON.stringify(payload);
    assert.equal(serialized.includes("HIDDEN-LEDGER-ID"), false, name);
    assert.equal(serialized.includes("HIDDEN LEDGER TITLE"), false, name);
  }

  const table = runCli("tree-table-cli.js", ["plan", "--project", project, "--format", "text"]);
  assert.equal(table.status, 0, table.stderr);
  assert.equal(table.stderr, "");
  assert.equal(table.stdout.includes("VISIBLE-TASK"), true);
  assert.equal(table.stdout.includes("HIDDEN-LEDGER-ID"), false);
  assert.equal(table.stdout.includes("HIDDEN LEDGER TITLE"), false);
  for (const html of [readFileSync(planHtml, "utf8"), readFileSync(ganttHtml, "utf8")]) {
    assert.equal(html.includes("VISIBLE-TASK"), true);
    assert.equal(html.includes("HIDDEN-LEDGER-ID"), false);
    assert.equal(html.includes("HIDDEN LEDGER TITLE"), false);
  }
});

test("an already-open store rejects record and records after a synthetic base schema upgrade", (t) => {
  const { project } = temporaryProject(t, "pm-ledger-old-connection-");
  const oldStore = new ProjectStore(project);
  addLedgerFixture(oldStore);
  const revision = oldStore.info().revision;

  const upgraded = upgradeProject(project, {
    migrations: [
      {
        from: 1,
        to: 2,
        up(db) {
          db.exec("CREATE TABLE synthetic_v2_marker(id INTEGER PRIMARY KEY)");
        },
        verify(db) {
          if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'synthetic_v2_marker'").get()) {
            throw new Error("synthetic v2 marker missing");
          }
        },
      },
    ],
  });
  assert.equal(upgraded.status, "upgraded");
  assert.equal(upgraded.from, 1);
  assert.equal(upgraded.to, 2);

  try {
    assert.throws(() => oldStore.record("ISSUE:A"), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
    assert.throws(() => oldStore.records(), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
    assert.throws(
      () => oldStore.apply(batch(revision, [ledgerUpdate("ISSUE:A", "O-UPDATE", { title: "must not write" })])),
      expectCode("UNSUPPORTED_SCHEMA_VERSION"),
    );
  } finally {
    oldStore.close();
  }
  assert.throws(() => new ProjectStore(project), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
});

test("project CLI help and argument prevalidation expose only record and records additions", (t) => {
  const help = cliSuccess(runCli("project-cli.js", ["--help"]), "project help");
  exactKeys(
    help.commands,
    [
      "init",
      "info",
      "apply",
      "capture",
      "input",
      "record",
      "records",
      "constraint",
      "constraints",
      "reviews",
      "security-review",
      "verifications",
      "docs",
      "doc",
      "doc-check",
      "tree",
      "next",
      "next-task",
      "brief",
      "history",
      "workload",
      "progress",
      "dependencies",
      "dependencies --stored",
      "impact",
      "impact --stored",
      "owners",
      "kind-apply",
      "kind-suggest",
      "kind-prepare",
      "kind-preview",
      "kind-confirm",
      "kinds",
      "labels",
      "intake",
    ],
    "help.commands",
  );

  const { project } = emptyProject(t, "pm-ledger-cli-validation-");
  const invalid = [
    ["record", "--project", project],
    ["record", "--project", project, "--id", "bad id"],
    ["record", "--project", project, "--id", "R", "--id", "R"],
    ["records", "--project", project, "--kind", "problem"],
    ["records", "--project", project, "--state", "active"],
    ["records", "--project", project, "--after", "bad id"],
    ["records", "--project", project, "--limit", "0"],
    ["records", "--project", project, "--limit", "51"],
    ["records", "--project", project, "--unknown", "x"],
  ];
  for (const args of invalid) {
    cliFailure(runCli("project-cli.js", args), "INVALID_ARGUMENT", args.join(" "));
  }
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("record and records work from a copied skill directory on a Unicode project path", (t) => {
  const root = temporaryDirectory(t, "pm-ledger-copy-run-");
  const skill = join(root, "copied skill 中文");
  mkdirSync(skill);
  cpSync(join(repositoryRoot, "src"), join(skill, "src"), { recursive: true });
  copyFileSync(join(repositoryRoot, "package.json"), join(skill, "package.json"));
  const cli = join(skill, "src", "project-cli.js");
  const project = join(root, "copied project 中文 空格");
  mkdirSync(project);

  cliSuccess(
    runNode(cli, ["init", "--project", project, "--name", "Copied", "--objective", "Copied run"], { cwd: skill }),
    "copied init",
  );
  const file = join(root, "batch.json");
  writeFileSync(
    file,
    `${JSON.stringify(
      batch(1, [input("U-COPY"), ledgerAdd("ISSUE-COPY", "issue", "U-COPY")], "copied CLI run"),
    )}\n`,
  );
  cliSuccess(runNode(cli, ["apply", "--project", project, "--file", file], { cwd: skill }), "copied apply");
  const one = cliSuccess(
    runNode(cli, ["record", "--project", project, "--id", "ISSUE-COPY"], { cwd: skill }),
    "copied record",
  );
  const many = cliSuccess(
    runNode(cli, ["records", "--project", project], { cwd: skill }),
    "copied records",
  );
  assert.equal(one.id, "ISSUE-COPY");
  assert.deepEqual(many.items, [one]);
});
