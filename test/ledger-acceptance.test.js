import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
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
import test, { after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { validateBatch } from "../src/project-validation.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const projectStoreUrl = new URL("../src/project-store.js", import.meta.url).href;
const runtimeExamplePath = fileURLToPath(
  new URL("../config/runtime.example.json", import.meta.url),
);
const warningEnvironmentKeys = [
  "NODE_OPTIONS",
  "NODE_NO_WARNINGS",
  "NODE_REDIRECT_WARNINGS",
  "NODE_PENDING_DEPRECATION",
];
const ledgerPrefix = "pm_project_ledger_";
const temporaryDirectories = new Set();

after(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

function freshDirectory(prefix = "pm-ledger-SYNTHETIC-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.add(directory);
  return directory;
}

function freshProject(prefix = "pm-ledger-SYNTHETIC-") {
  const parent = freshDirectory(prefix);
  const project = join(parent, "project");
  mkdirSync(project);
  return project;
}

function initializeProject(prefix = "pm-ledger-SYNTHETIC-") {
  const project = freshProject(prefix);
  ProjectStore.initialize(project, {
    name: "SYNTHETIC ledger acceptance project",
    objective: "SYNTHETIC data only; verify the frozen T-005 contract",
  });
  return project;
}

function cleanEnvironment(overrides = {}) {
  const env = { ...process.env };
  for (const key of warningEnvironmentKeys) delete env[key];
  return { ...env, ...overrides };
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "ledger-acceptance-tester",
    reason: "SYNTHETIC T-005 acceptance action",
    changes,
    ...overrides,
  };
}

function input(id, kind = "user", text = `SYNTHETIC source ${id}`) {
  return {
    op: "input.add",
    id,
    kind,
    text,
    source: "SYNTHETIC ledger acceptance source",
  };
}

function node(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `SYNTHETIC task ${id}`,
    ...overrides,
  };
}

function ledgerAdd(id, kind, title, inputId, overrides = {}) {
  return { op: "ledger.add", id, kind, title, inputId, ...overrides };
}

function ledgerUpdate(id, inputId, patch) {
  return { op: "ledger.update", id, inputId, patch };
}

function ledgerClose(id, inputId, conclusion = "SYNTHETIC conclusion", evidence = "SYNTHETIC evidence") {
  return { op: "ledger.close", id, inputId, conclusion, evidence };
}

function propose(id, nodeId, points) {
  return {
    op: "workload.propose",
    id,
    nodeId,
    points,
    rationale: `SYNTHETIC estimate for ${id}`,
  };
}

function confirm(id, inputId) {
  return { op: "workload.confirm", id, inputId };
}

function applyNext(store, changes, overrides) {
  return store.apply(batch(store.info().revision, changes, overrides));
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function assertThrowsWithout(code, secret, operation) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, code);
    assert.equal(String(error?.message).includes(secret), false);
    return true;
  });
}

function exactKeys(value, expected, path) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${path} has unexpected or missing fields`,
  );
}

function assertRecordShape(value, path = "record") {
  exactKeys(
    value,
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
    path,
  );
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.ok(Array.isArray(value.nodeIds));
  if (value.closure !== null) {
    exactKeys(value.closure, ["conclusion", "evidence", "inputId", "revision"], `${path}.closure`);
    assert.equal(Object.getPrototypeOf(value.closure), Object.prototype);
  }
}

function assertRecordsShape(value, path = "records") {
  exactKeys(
    value,
    ["projectId", "revision", "filters", "afterId", "limit", "items", "nextAfterId"],
    path,
  );
  exactKeys(value.filters, ["kind", "state"], `${path}.filters`);
  value.items.forEach((item, index) => assertRecordShape(item, `${path}.items[${index}]`));
}

function asciiIdentifierKey(value) {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    result += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value[index];
  }
  return result;
}

function ledgerObjects(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    return db
      .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
      .all()
      .filter(({ name }) => asciiIdentifierKey(name).startsWith(ledgerPrefix));
  } finally {
    db.close();
  }
}

function ledgerTableNames(project) {
  return ledgerObjects(project)
    .filter(({ type }) => type === "table")
    .map(({ name }) => asciiIdentifierKey(name))
    .toSorted();
}

function parseSingleJsonLine(text) {
  assert.match(text, /^[^\r\n]+\n$/);
  return JSON.parse(text);
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [projectCliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 20000,
    env: cleanEnvironment(options.env),
  });
}

function assertCliSuccess(result) {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return parseSingleJsonLine(result.stdout);
}

function assertCliFailure(result, code) {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function enableWal(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const result = db.prepare("PRAGMA journal_mode = WAL").get();
    assert.equal(String(result.journal_mode).toLowerCase(), "wal");
  } finally {
    db.close();
  }
}

function withPrepareHook(hook, operation) {
  const originalPrepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function hookedPrepare(sql, ...args) {
    hook({ db: this, sql: String(sql), originalPrepare });
    return Reflect.apply(originalPrepare, this, [sql, ...args]);
  };
  try {
    return operation();
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
  }
}

function createValidLedger(store, overrides = {}) {
  applyNext(store, [
    input("U-LEDGER"),
    node("N-LEDGER"),
    ledgerAdd("L-LEDGER", "issue", "SYNTHETIC ledger row", "U-LEDGER", {
      description: "SYNTHETIC description",
      nodeIds: ["N-LEDGER"],
      ...overrides,
    }),
  ]);
}

function concurrentLedgerAdder(project, index, expectedRevision) {
  const script = `
    import { ProjectStore } from ${JSON.stringify(projectStoreUrl)};
    const store = new ProjectStore(process.env.PM_SYNTHETIC_PROJECT);
    process.send({ type: "ready" });
    process.once("message", () => {
      try {
        const result = store.apply(JSON.parse(process.env.PM_SYNTHETIC_BATCH));
        store.close();
        process.send({ type: "result", result }, () => process.disconnect());
      } catch (error) {
        try { store.close(); } catch {}
        process.send({
          type: "failure",
          code: error?.code ?? null,
          message: error?.message ?? "operation failed",
        }, () => process.disconnect());
      }
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repositoryRoot,
    env: cleanEnvironment({
      PM_SYNTHETIC_PROJECT: project,
      PM_SYNTHETIC_BATCH: JSON.stringify(
        batch(expectedRevision, [
          ledgerAdd(
            `L-PROCESS-${index}`,
            index % 2 === 0 ? "risk" : "issue",
            `SYNTHETIC process record ${index}`,
            "U-RACE",
            { nodeIds: ["N-RACE"] },
          ),
        ]),
      ),
    }),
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
  child.on("exit", (code) => {
    if (!reported) {
      const error = new Error(`SYNTHETIC ledger worker exited (${code}): ${stderr}`);
      readyReject(error);
      resultReject(error);
    }
  });
  ready.catch(() => {});
  result.catch(() => {});
  return { child, ready, result };
}

test("ledger validation is strict, normalized, detached, bounded, and getter-safe", () => {
  const original = batch(1, [
    ledgerAdd("L:VALID", "risk", "  SYNTHETIC title  ", "U:SOURCE", {
      description: "  SYNTHETIC description  ",
      nodeIds: ["N:ONE", "N:TWO"],
    }),
    ledgerUpdate("L:VALID", "U:SOURCE", {
      title: "  SYNTHETIC updated  ",
      description: "   ",
      nodeIds: [],
    }),
    ledgerClose("L:VALID", "U:SOURCE", "  SYNTHETIC conclusion  ", "  SYNTHETIC evidence  "),
  ]);
  const checked = validateBatch(original);
  assert.notEqual(checked, original);
  assert.notEqual(checked.changes, original.changes);
  assert.notEqual(checked.changes[0].nodeIds, original.changes[0].nodeIds);
  assert.equal(checked.changes[0].title, "SYNTHETIC title");
  assert.equal(checked.changes[0].description, "SYNTHETIC description");
  assert.equal(checked.changes[1].patch.title, "SYNTHETIC updated");
  assert.equal(checked.changes[1].patch.description, "");
  assert.equal(checked.changes[2].conclusion, "SYNTHETIC conclusion");
  assert.equal(checked.changes[2].evidence, "SYNTHETIC evidence");
  original.changes[0].nodeIds.push("N:MUTATED");
  assert.deepEqual(checked.changes[0].nodeIds, ["N:ONE", "N:TWO"]);

  const secret = "SYNTHETIC-SECRET-MUST-NOT-ECHO";
  const invalidChanges = [
    { ...ledgerAdd("L-BAD", "issue", "x", "U-1"), unknown: secret },
    ledgerAdd("bad id", "issue", secret, "U-1"),
    ledgerAdd(`L${"x".repeat(80)}`, "issue", secret, "U-1"),
    ledgerAdd("L-BAD", "Issue", secret, "U-1"),
    ledgerAdd("L-BAD", "problem", secret, "U-1"),
    ledgerAdd("L-BAD", "issue", " ", "U-1"),
    ledgerAdd("L-BAD", "issue", "x".repeat(301), "U-1"),
    ledgerAdd("L-BAD", "issue", "x", " U-1"),
    ledgerAdd("L-BAD", "issue", "x", "U-1", { description: "x".repeat(20001) }),
    ledgerAdd("L-BAD", "issue", "x", "U-1", { nodeIds: "N-1" }),
    ledgerAdd("L-BAD", "issue", "x", "U-1", { nodeIds: ["N-1", "N-1"] }),
    ledgerAdd("L-BAD", "issue", "x", "U-1", {
      nodeIds: Array.from({ length: 101 }, (_, index) => `N-${index}`),
    }),
    { op: "ledger.update", id: "L-BAD", inputId: "U-1", patch: {} },
    ledgerUpdate("L-BAD", "U-1", { kind: "risk" }),
    ledgerUpdate("L-BAD", "U-1", { id: "L-OTHER" }),
    ledgerUpdate("L-BAD", "U-1", { title: "x".repeat(301) }),
    ledgerUpdate("L-BAD", "U-1", { description: "x".repeat(20001) }),
    { ...ledgerUpdate("L-BAD", "U-1", { title: "x" }), unknown: secret },
    { op: "ledger.reopen", id: "L-BAD", inputId: "U-1" },
    { op: "ledger.close", id: "L-BAD", inputId: "U-1", conclusion: "x" },
    ledgerClose("L-BAD", "U-1", " ", "x"),
    ledgerClose("L-BAD", "U-1", "x", " "),
    ledgerClose("L-BAD", "U-1", "x".repeat(4001), "x"),
    ledgerClose("L-BAD", "U-1", "x", "x".repeat(4001)),
    ledgerClose("L-BAD", "U-1", { secret }, "x"),
  ];
  for (const change of invalidChanges) {
    assertThrowsWithout("INVALID_ARGUMENT", secret, () => validateBatch(batch(1, [change])));
  }

  const sparse = new Array(1);
  const extra = ["N-1"];
  extra.extra = true;
  const symbol = ["N-1"];
  symbol[Symbol("SYNTHETIC")] = true;
  let getterCalls = 0;
  const accessor = [];
  Object.defineProperty(accessor, "0", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return "N-1";
    },
  });
  let ownMapCalls = 0;
  const ownMap = ["N-1"];
  ownMap.map = () => {
    ownMapCalls += 1;
    return [];
  };
  for (const nodeIds of [sparse, extra, symbol, accessor, ownMap]) {
    assert.throws(
      () => validateBatch(batch(1, [ledgerAdd("L-ARRAY", "issue", "SYNTHETIC", "U-1", { nodeIds })])),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  assert.equal(getterCalls, 0);
  assert.equal(ownMapCalls, 0);

  const accessorChange = ledgerAdd("L-GETTER", "issue", "SYNTHETIC", "U-1");
  Object.defineProperty(accessorChange, "title", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return "SYNTHETIC";
    },
  });
  assert.throws(() => validateBatch(batch(1, [accessorChange])), expectCode("INVALID_ARGUMENT"));
  assert.equal(getterCalls, 0);

  const inherited = Object.create({ hidden: secret });
  Object.assign(inherited, ledgerAdd("L-INHERITED", "issue", "SYNTHETIC", "U-1"));
  assertThrowsWithout("INVALID_ARGUMENT", secret, () => validateBatch(batch(1, [inherited])));
});

test("add supports both kinds, defaults, provenance, many-to-many links, same-batch references, namespaces, and colon ids", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-core-");
  const store = new ProjectStore(project);
  try {
    const expectedRevision = 2;
    assert.deepEqual(
      store.apply(
        batch(1, [
          input("U:USER", "user"),
          input("O:TOOL", "observation"),
          node("SAME"),
          node("N:A"),
          node("N:B"),
          node("C"),
          node("B:C"),
          ledgerAdd("SAME", "issue", "  SYNTHETIC issue  ", "U:USER"),
          ledgerAdd("RISK:ONE", "risk", "SYNTHETIC risk", "O:TOOL", {
            description: "  SYNTHETIC details  ",
            nodeIds: ["N:B", "N:A"],
          }),
          ledgerAdd("A:B", "issue", "SYNTHETIC colon one", "U:USER", { nodeIds: ["C"] }),
          ledgerAdd("A", "risk", "SYNTHETIC colon two", "U:USER", { nodeIds: ["B:C"] }),
        ]),
      ),
      { revision: expectedRevision, applied: 11 },
    );

    const issue = store.record("SAME");
    assertRecordShape(issue);
    assert.deepEqual(issue, {
      id: "SAME",
      kind: "issue",
      title: "SYNTHETIC issue",
      description: "",
      state: "open",
      inputId: "U:USER",
      createdRevision: expectedRevision,
      updatedRevision: expectedRevision,
      updatedInputId: "U:USER",
      nodeIds: [],
      closure: null,
    });
    const risk = store.record("RISK:ONE");
    assert.equal(risk.kind, "risk");
    assert.equal(risk.inputId, "O:TOOL");
    assert.equal(risk.description, "SYNTHETIC details");
    assert.deepEqual(risk.nodeIds, ["N:A", "N:B"]);
    assert.deepEqual(store.record("A:B").nodeIds, ["C"]);
    assert.deepEqual(store.record("A").nodeIds, ["B:C"]);
    assert.equal(store.tree({ rootId: "SAME" })[0].id, "SAME");

    const history = store.history({ after: 1, limit: 1 });
    assert.equal(history.length, 1);
    assert.equal(history[0].revision, expectedRevision);
    assert.equal(history[0].changes.length, 11);
    assert.equal(history[0].changes[7].title, "SYNTHETIC issue");
  } finally {
    store.close();
  }
});

test("updates replace or clear links, preserve omitted fields, and same-revision add-update-close uses operation order", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-lifecycle-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [input("U-ADD"), input("U-UPDATE"), input("U-CLOSE"), node("N-1"), node("N-2")]);
    const revision = store.info().revision + 1;
    applyNext(store, [
      ledgerAdd("L-LIFE", "risk", "SYNTHETIC original", "U-ADD", {
        description: "SYNTHETIC original description",
        nodeIds: ["N-1"],
      }),
      ledgerUpdate("L-LIFE", "U-UPDATE", { title: "SYNTHETIC final", nodeIds: ["N-2"] }),
      ledgerUpdate("L-LIFE", "U-UPDATE", { nodeIds: [] }),
      ledgerClose("L-LIFE", "U-CLOSE", "SYNTHETIC resolved", "SYNTHETIC command output"),
    ]);
    const value = store.record("L-LIFE");
    assert.deepEqual(value, {
      id: "L-LIFE",
      kind: "risk",
      title: "SYNTHETIC final",
      description: "SYNTHETIC original description",
      state: "closed",
      inputId: "U-ADD",
      createdRevision: revision,
      updatedRevision: revision,
      updatedInputId: "U-CLOSE",
      nodeIds: [],
      closure: {
        conclusion: "SYNTHETIC resolved",
        evidence: "SYNTHETIC command output",
        inputId: "U-CLOSE",
        revision,
      },
    });

    const before = store.info();
    for (const change of [
      ledgerUpdate("L-LIFE", "U-UPDATE", { title: "SYNTHETIC forbidden" }),
      ledgerClose("L-LIFE", "U-CLOSE", "SYNTHETIC again", "SYNTHETIC again"),
    ]) {
      assert.throws(() => store.apply(batch(before.revision, [change])), expectCode("INVALID_STATE"));
      assert.deepEqual(store.info(), before);
    }
  } finally {
    store.close();
  }
});

test("valid boundaries are accepted while missing sources/nodes, duplicate ids, and invalid states roll back", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-boundary-");
  const store = new ProjectStore(project);
  try {
    const eightyCharacterId = `L${"x".repeat(79)}`;
    const nodes = Array.from({ length: 100 }, (_, index) => `N-${String(index).padStart(3, "0")}`);
    applyNext(store, [input("U-BOUNDARY"), ...nodes.map((id) => node(id))]);
    applyNext(store, [
      ledgerAdd(eightyCharacterId, "issue", "t".repeat(300), "U-BOUNDARY", {
        description: "d".repeat(20000),
        nodeIds: nodes,
      }),
    ]);
    let boundary = store.record(eightyCharacterId);
    assert.equal(boundary.id.length, 80);
    assert.equal(boundary.title.length, 300);
    assert.equal(boundary.description.length, 20000);
    assert.equal(boundary.nodeIds.length, 100);
    applyNext(store, [
      ledgerClose(eightyCharacterId, "U-BOUNDARY", "c".repeat(4000), "e".repeat(4000)),
    ]);
    boundary = store.record(eightyCharacterId);
    assert.equal(boundary.closure.conclusion.length, 4000);
    assert.equal(boundary.closure.evidence.length, 4000);

    const before = store.info();
    const historyBefore = store.history();
    const invalidCases = [
      { change: ledgerAdd("L-MISSING-SOURCE", "issue", "SYNTHETIC", "U-MISSING"), code: "NOT_FOUND" },
      {
        change: ledgerAdd("L-MISSING-NODE", "issue", "SYNTHETIC", "U-BOUNDARY", { nodeIds: ["N-MISSING"] }),
        code: "NOT_FOUND",
      },
      { change: ledgerAdd(eightyCharacterId, "issue", "SYNTHETIC duplicate", "U-BOUNDARY"), code: "CONFLICT" },
      { change: ledgerUpdate("L-MISSING", "U-BOUNDARY", { title: "SYNTHETIC" }), code: "NOT_FOUND" },
      { change: ledgerClose("L-MISSING", "U-BOUNDARY"), code: "NOT_FOUND" },
    ];
    for (const { change, code } of invalidCases) {
      assert.throws(() => store.apply(batch(before.revision, [change])), expectCode(code));
      assert.deepEqual(store.info(), before);
      assert.deepEqual(store.history(), historyBefore);
    }
  } finally {
    store.close();
  }
});

test("task done/cancelled never closes ledger records; ledger close never changes tasks or repeats workload points", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-separation-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-SEPARATION"),
      input("U-WEIGHT"),
      input("U-CLOSE"),
      node("N-DONE", { acceptance: "SYNTHETIC acceptance" }),
      node("N-CANCELLED"),
      ledgerAdd("L-ISSUE", "issue", "SYNTHETIC issue", "U-SEPARATION", { nodeIds: ["N-DONE"] }),
      ledgerAdd("L-RISK", "risk", "SYNTHETIC risk", "U-SEPARATION", { nodeIds: ["N-DONE", "N-CANCELLED"] }),
      propose("W-DONE", "N-DONE", 3),
      confirm("W-DONE", "U-WEIGHT"),
    ]);
    applyNext(store, [
      { op: "node.update", id: "N-DONE", patch: { state: "done", evidence: "SYNTHETIC verified" } },
      { op: "node.update", id: "N-CANCELLED", patch: { state: "cancelled" } },
    ]);
    assert.equal(store.record("L-ISSUE").state, "open");
    assert.equal(store.record("L-RISK").state, "open");
    const progressBeforeClose = store.progress();
    assert.equal(progressBeforeClose.status, "ready");
    assert.equal(progressBeforeClose.totalPoints, 3);
    assert.equal(progressBeforeClose.completedPoints, 3);
    assert.equal(progressBeforeClose.percentage, 100);
    assert.deepEqual(progressBeforeClose.includedLeafIds, ["N-DONE"]);
    assert.deepEqual(progressBeforeClose.cancelledLeafIds, ["N-CANCELLED"]);
    const treeBeforeClose = store.tree();
    const workloadBeforeClose = store.workload("N-DONE");

    applyNext(store, [ledgerClose("L-ISSUE", "U-CLOSE")]);
    assert.equal(store.record("L-ISSUE").state, "closed");
    assert.equal(store.record("L-RISK").state, "open");
    assert.deepEqual(store.tree(), treeBeforeClose);
    assert.deepEqual(store.workload("N-DONE"), workloadBeforeClose);
    assert.deepEqual(store.progress(), {
      ...progressBeforeClose,
      revision: progressBeforeClose.revision + 1,
    });
  } finally {
    store.close();
  }
});

test("old databases read as empty without creating ledger tables and all ledger methods close with the store", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-readonly-old-");
  const store = new ProjectStore(project);
  try {
    assert.deepEqual(ledgerObjects(project), []);
    const beforeInfo = store.info();
    const beforeHistory = store.history();
    const result = store.records();
    assertRecordsShape(result);
    assert.deepEqual(result, {
      projectId: beforeInfo.id,
      revision: beforeInfo.revision,
      filters: { kind: null, state: null },
      afterId: null,
      limit: 20,
      items: [],
      nextAfterId: null,
    });
    assert.throws(() => store.record("L-MISSING"), expectCode("NOT_FOUND"));
    assert.deepEqual(store.info(), beforeInfo);
    assert.deepEqual(store.history(), beforeHistory);
    assert.deepEqual(ledgerObjects(project), []);
  } finally {
    store.close();
  }
  store.close();
  assert.throws(() => store.record("L-MISSING"), expectCode("CLOSED"));
  assert.throws(() => store.records(), expectCode("CLOSED"));
});

test("records validates plain options without getters and provides BINARY sorting, filtering, complete cursors, and empty pages", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-pagination-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-PAGE"),
      node("N-PAGE-A"),
      node("N-PAGE-B"),
      ledgerAdd("A-ISSUE-OPEN", "issue", "SYNTHETIC A", "U-PAGE", { nodeIds: ["N-PAGE-B", "N-PAGE-A"] }),
      ledgerAdd("B-RISK-CLOSED", "risk", "SYNTHETIC B", "U-PAGE", { nodeIds: ["N-PAGE-B"] }),
      ledgerClose("B-RISK-CLOSED", "U-PAGE"),
      ledgerAdd("Z-RISK-OPEN", "risk", "SYNTHETIC Z", "U-PAGE"),
      ledgerAdd("a-ISSUE-CLOSED", "issue", "SYNTHETIC a", "U-PAGE"),
      ledgerClose("a-ISSUE-CLOSED", "U-PAGE"),
      ledgerAdd("b-ISSUE-OPEN", "issue", "SYNTHETIC b", "U-PAGE"),
    ]);

    let page = store.records({ limit: 2 });
    assertRecordsShape(page);
    assert.deepEqual(page.filters, { kind: null, state: null });
    assert.equal(page.afterId, null);
    assert.equal(page.limit, 2);
    assert.deepEqual(page.items.map(({ id }) => id), ["A-ISSUE-OPEN", "B-RISK-CLOSED"]);
    assert.deepEqual(page.items[0].nodeIds, ["N-PAGE-A", "N-PAGE-B"]);
    assert.deepEqual(page.items[1].nodeIds, ["N-PAGE-B"]);
    assert.equal(page.nextAfterId, "B-RISK-CLOSED");

    page = store.records({ afterId: page.nextAfterId, limit: 2 });
    assert.deepEqual(page.items.map(({ id }) => id), ["Z-RISK-OPEN", "a-ISSUE-CLOSED"]);
    assert.equal(page.nextAfterId, "a-ISSUE-CLOSED");
    page = store.records({ afterId: page.nextAfterId, limit: 2 });
    assert.deepEqual(page.items.map(({ id }) => id), ["b-ISSUE-OPEN"]);
    assert.equal(page.nextAfterId, null);

    assert.deepEqual(
      store.records({ kind: "issue" }).items.map(({ id }) => id),
      ["A-ISSUE-OPEN", "a-ISSUE-CLOSED", "b-ISSUE-OPEN"],
    );
    assert.deepEqual(
      store.records({ state: "closed" }).items.map(({ id }) => id),
      ["B-RISK-CLOSED", "a-ISSUE-CLOSED"],
    );
    assert.deepEqual(
      store.records({ kind: "risk", state: "open" }).items.map(({ id }) => id),
      ["Z-RISK-OPEN"],
    );
    const empty = store.records({ kind: "risk", state: "closed", afterId: "Z-ZZZ", limit: 1 });
    assert.deepEqual(empty.items, []);
    assert.equal(empty.nextAfterId, null);
    assert.equal(empty.afterId, "Z-ZZZ");

    let getterCalls = 0;
    const accessor = {};
    Object.defineProperty(accessor, "kind", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "issue";
      },
    });
    const invalid = [
      null,
      [],
      new Date(),
      { extra: null },
      { kind: undefined },
      { state: undefined },
      { afterId: undefined },
      { limit: undefined },
      { kind: "Issue" },
      { state: "active" },
      { afterId: "bad id" },
      { limit: 0 },
      { limit: 51 },
      { limit: 1.5 },
      accessor,
    ];
    for (const options of invalid) {
      assert.throws(() => store.records(options), expectCode("INVALID_ARGUMENT"));
    }
    assert.equal(getterCalls, 0);
  } finally {
    store.close();
  }
});

test("first DDL, mature mutations, and audit failures roll back ledger data, links, revision, history, and schema", () => {
  const firstProject = initializeProject("pm-ledger-SYNTHETIC-first-rollback-");
  const first = new ProjectStore(firstProject);
  try {
    applyNext(first, [input("U-FIRST"), node("N-FIRST")]);
    const before = first.info();
    const historyBefore = first.history();
    assert.throws(
      () => first.apply(batch(before.revision, [
        ledgerAdd("L-FIRST", "issue", "SYNTHETIC rollback", "U-FIRST", { nodeIds: ["N-FIRST"] }),
        ledgerAdd("L-BAD", "risk", "SYNTHETIC missing node", "U-FIRST", { nodeIds: ["N-MISSING"] }),
      ])),
      expectCode("NOT_FOUND"),
    );
    assert.deepEqual(first.info(), before);
    assert.deepEqual(first.history(), historyBefore);
    assert.deepEqual(ledgerObjects(firstProject), []);
    assert.throws(() => first.record("L-FIRST"), expectCode("NOT_FOUND"));
  } finally {
    first.close();
  }

  const auditProject = initializeProject("pm-ledger-SYNTHETIC-audit-rollback-");
  const setup = new ProjectStore(auditProject);
  applyNext(setup, [input("U-AUDIT"), node("N-AUDIT")]);
  setup.close();
  let db = new DatabaseSync(projectDatabasePath(auditProject));
  db.exec(`
    CREATE TRIGGER pm_ledger_SYNTHETIC_fail_history
    BEFORE INSERT ON pm_project_history
    BEGIN
      SELECT RAISE(ABORT, 'forced SYNTHETIC ledger audit failure');
    END
  `);
  db.close();
  const auditStore = new ProjectStore(auditProject);
  try {
    const before = auditStore.info();
    const historyBefore = auditStore.history();
    assert.throws(() => applyNext(auditStore, [ledgerAdd("L-AUDIT", "issue", "SYNTHETIC audit", "U-AUDIT")]));
    assert.deepEqual(auditStore.info(), before);
    assert.deepEqual(auditStore.history(), historyBefore);
    assert.deepEqual(ledgerObjects(auditProject), []);
  } finally {
    auditStore.close();
  }
  db = new DatabaseSync(projectDatabasePath(auditProject));
  db.exec("DROP TRIGGER pm_ledger_SYNTHETIC_fail_history");
  db.close();

  const mature = new ProjectStore(auditProject);
  try {
    applyNext(mature, [ledgerAdd("L-MATURE", "issue", "SYNTHETIC mature", "U-AUDIT", { nodeIds: ["N-AUDIT"] })]);
    const before = mature.info();
    const historyBefore = mature.history();
    const recordBefore = mature.record("L-MATURE");
    assert.throws(
      () => mature.apply(batch(before.revision, [
        ledgerUpdate("L-MATURE", "U-AUDIT", { title: "SYNTHETIC must roll back", nodeIds: [] }),
        ledgerAdd("L-MATURE-BAD", "risk", "SYNTHETIC bad", "U-AUDIT", { nodeIds: ["N-MISSING"] }),
      ])),
      expectCode("NOT_FOUND"),
    );
    assert.deepEqual(mature.info(), before);
    assert.deepEqual(mature.history(), historyBefore);
    assert.deepEqual(mature.record("L-MATURE"), recordBefore);
  } finally {
    mature.close();
  }

  db = new DatabaseSync(projectDatabasePath(auditProject));
  db.exec(`
    CREATE TRIGGER pm_ledger_SYNTHETIC_fail_mature_history
    BEFORE INSERT ON pm_project_history
    BEGIN
      SELECT RAISE(ABORT, 'forced SYNTHETIC mature ledger audit failure');
    END
  `);
  db.close();
  const matureAudit = new ProjectStore(auditProject);
  try {
    const before = matureAudit.info();
    const historyBefore = matureAudit.history();
    const recordBefore = matureAudit.record("L-MATURE");
    assert.throws(() => applyNext(matureAudit, [
      ledgerUpdate("L-MATURE", "U-AUDIT", { title: "SYNTHETIC mature audit rollback", nodeIds: [] }),
    ]));
    assert.deepEqual(matureAudit.info(), before);
    assert.deepEqual(matureAudit.history(), historyBefore);
    assert.deepEqual(matureAudit.record("L-MATURE"), recordBefore);
  } finally {
    matureAudit.close();
  }
});

test("concurrent ledger writers serialize one revision and report only STALE_REVISION losers", { timeout: 20000 }, async (t) => {
  const project = initializeProject("pm-ledger-SYNTHETIC-race-");
  const setup = new ProjectStore(project);
  applyNext(setup, [input("U-RACE"), node("N-RACE")]);
  const expectedRevision = setup.info().revision;
  setup.close();

  const workers = Array.from({ length: 4 }, (_, index) =>
    concurrentLedgerAdder(project, index + 1, expectedRevision),
  );
  t.after(() => {
    for (const { child } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  });
  await Promise.all(workers.map(({ ready }) => ready));
  for (const { child } of workers) child.send("go");
  const results = await Promise.all(workers.map(({ result }) => result));
  const successes = results.filter(({ type }) => type === "result");
  const failures = results.filter(({ type }) => type === "failure");
  assert.equal(successes.length, 1);
  assert.deepEqual(successes[0].result, { revision: expectedRevision + 1, applied: 1 });
  assert.equal(failures.length, 3);
  assert.deepEqual(new Set(failures.map(({ code }) => code)), new Set(["STALE_REVISION"]));

  const verify = new ProjectStore(project);
  try {
    assert.equal(verify.info().revision, expectedRevision + 1);
    assert.equal(verify.records().items.length, 1);
    assert.match(verify.records().items[0].id, /^L-PROCESS-/);
    assert.equal(verify.history().length, expectedRevision + 1);
  } finally {
    verify.close();
  }
});

test("ledger schema v1 has exact columns and valid open/closed storage invariants", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-schema-shape-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-SCHEMA"),
      node("N-SCHEMA"),
      ledgerAdd("L-OPEN", "issue", "SYNTHETIC open", "U-SCHEMA", { nodeIds: ["N-SCHEMA"] }),
      ledgerAdd("L-CLOSED", "risk", "SYNTHETIC closed", "U-SCHEMA"),
      ledgerClose("L-CLOSED", "U-SCHEMA", "SYNTHETIC result", "SYNTHETIC proof"),
    ]);
    assert.deepEqual(ledgerTableNames(project), [
      "pm_project_ledger_nodes",
      "pm_project_ledger_records",
      "pm_project_ledger_schema",
    ]);
  } finally {
    store.close();
  }

  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name);
    assert.deepEqual(columns("pm_project_ledger_schema"), ["id", "version"]);
    assert.deepEqual(columns("pm_project_ledger_records"), [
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
    ]);
    assert.deepEqual(columns("pm_project_ledger_nodes"), ["record_id", "node_id"]);
    assert.deepEqual({ ...db.prepare("SELECT id, version FROM pm_project_ledger_schema").get() }, { id: 1, version: 1 });
    const open = db.prepare(`
      SELECT state, conclusion, evidence, closed_input_id, closed_revision
      FROM pm_project_ledger_records WHERE id = 'L-OPEN'
    `).get();
    assert.deepEqual({ ...open }, {
      state: "open",
      conclusion: null,
      evidence: null,
      closed_input_id: null,
      closed_revision: null,
    });
    const closed = db.prepare(`
      SELECT state, updated_input_id, conclusion, evidence, closed_input_id, closed_revision, updated_revision
      FROM pm_project_ledger_records WHERE id = 'L-CLOSED'
    `).get();
    assert.equal(closed.state, "closed");
    assert.equal(closed.updated_input_id, "U-SCHEMA");
    assert.equal(closed.closed_input_id, "U-SCHEMA");
    assert.equal(closed.closed_revision, closed.updated_revision);
    assert.equal(closed.conclusion, "SYNTHETIC result");
    assert.equal(closed.evidence, "SYNTHETIC proof");
  } finally {
    db.close();
  }
});

test("future, partial, unversioned, multi-version, wrong-column, and reserved view schemas are rejected without repair", () => {
  const cases = [
    {
      prefix: "future",
      setup(db) {
        db.exec(`
          CREATE TABLE pm_project_ledger_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
          INSERT INTO pm_project_ledger_schema (id, version) VALUES (1, 99);
        `);
      },
      code: "UNSUPPORTED_SCHEMA_VERSION",
    },
    {
      prefix: "partial",
      setup(db) {
        db.exec(`
          CREATE TABLE pm_project_ledger_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
          INSERT INTO pm_project_ledger_schema (id, version) VALUES (1, 1);
        `);
      },
      code: "INVALID_STATE",
    },
    {
      prefix: "unversioned",
      setup(db) {
        db.exec("CREATE TABLE pm_project_ledger_orphan (value TEXT)");
      },
      code: "INVALID_STATE",
    },
    {
      prefix: "multi-version",
      setup(db) {
        db.exec(`
          CREATE TABLE pm_project_ledger_schema (id INTEGER, version INTEGER);
          INSERT INTO pm_project_ledger_schema (id, version) VALUES (1, 1), (1, 1);
        `);
      },
      code: "INVALID_STATE",
    },
    {
      prefix: "wrong-column",
      setup(db) {
        db.exec(`
          CREATE TABLE pm_project_ledger_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
          INSERT INTO pm_project_ledger_schema (id, version) VALUES (1, 1);
          CREATE TABLE pm_project_ledger_records (id TEXT, wrong TEXT);
          CREATE TABLE pm_project_ledger_nodes (record_id TEXT, node_id TEXT);
        `);
      },
      code: "INVALID_STATE",
    },
  ];

  for (const schemaCase of cases) {
    const project = initializeProject(`pm-ledger-SYNTHETIC-${schemaCase.prefix}-`);
    const db = new DatabaseSync(projectDatabasePath(project));
    schemaCase.setup(db);
    db.close();
    assert.throws(() => new ProjectStore(project), expectCode(schemaCase.code), schemaCase.prefix);
    const verify = new DatabaseSync(projectDatabasePath(project));
    try {
      assert.ok(
        verify.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name LIKE 'pm_project_ledger_%'").get().count > 0,
      );
    } finally {
      verify.close();
    }
  }

  const viewProject = initializeProject("pm-ledger-SYNTHETIC-reserved-view-");
  const viewStore = new ProjectStore(viewProject);
  createValidLedger(viewStore);
  viewStore.close();
  const viewDb = new DatabaseSync(projectDatabasePath(viewProject));
  viewDb.exec("CREATE VIEW PM_PROJECT_LEDGER_EXTRA AS SELECT 1 AS value");
  viewDb.close();
  assert.throws(() => new ProjectStore(viewProject), expectCode("INVALID_STATE"));
});

test("invalid stored rows, dangling links, duplicate links, and old connections are rechecked by reads and ordinary writes", () => {
  const illegalProject = initializeProject("pm-ledger-SYNTHETIC-illegal-row-");
  const illegalStore = new ProjectStore(illegalProject);
  createValidLedger(illegalStore);
  illegalStore.close();
  let db = new DatabaseSync(projectDatabasePath(illegalProject));
  db.exec("PRAGMA ignore_check_constraints = ON");
  db.prepare("UPDATE pm_project_ledger_records SET state = 'broken' WHERE id = 'L-LEDGER'").run();
  db.close();
  assert.throws(() => new ProjectStore(illegalProject), expectCode("INVALID_STATE"));

  const danglingProject = initializeProject("pm-ledger-SYNTHETIC-dangling-");
  const dangling = new ProjectStore(danglingProject);
  createValidLedger(dangling);
  db = new DatabaseSync(projectDatabasePath(danglingProject));
  db.exec("PRAGMA foreign_keys = OFF");
  db.prepare("UPDATE pm_project_ledger_nodes SET node_id = 'N-MISSING'").run();
  db.close();
  try {
    assert.throws(() => dangling.record("L-LEDGER"), expectCode("INVALID_STATE"));
    assert.throws(() => dangling.records(), expectCode("INVALID_STATE"));
    assert.throws(
      () => dangling.apply(batch(dangling.info().revision, [{ op: "project.update", patch: { name: "SYNTHETIC blocked" } }])),
      expectCode("INVALID_STATE"),
    );
  } finally {
    dangling.close();
  }

  const sourceProject = initializeProject("pm-ledger-SYNTHETIC-dangling-source-");
  const sourceStore = new ProjectStore(sourceProject);
  createValidLedger(sourceStore);
  sourceStore.close();
  db = new DatabaseSync(projectDatabasePath(sourceProject));
  db.exec("PRAGMA foreign_keys = OFF");
  db.prepare("UPDATE pm_project_ledger_records SET updated_input_id = 'U-MISSING'").run();
  db.close();
  assert.throws(() => new ProjectStore(sourceProject), expectCode("INVALID_STATE"));

  const duplicateProject = initializeProject("pm-ledger-SYNTHETIC-duplicate-links-");
  const duplicateStore = new ProjectStore(duplicateProject);
  createValidLedger(duplicateStore);
  duplicateStore.close();
  db = new DatabaseSync(projectDatabasePath(duplicateProject));
  db.exec(`
    ALTER TABLE pm_project_ledger_nodes RENAME TO pm_project_ledger_nodes_old;
    CREATE TABLE pm_project_ledger_nodes (record_id TEXT, node_id TEXT);
    INSERT INTO pm_project_ledger_nodes SELECT record_id, node_id FROM pm_project_ledger_nodes_old;
    INSERT INTO pm_project_ledger_nodes SELECT record_id, node_id FROM pm_project_ledger_nodes_old;
    DROP TABLE pm_project_ledger_nodes_old;
  `);
  db.close();
  assert.throws(() => new ProjectStore(duplicateProject), expectCode("INVALID_STATE"));

  const futureProject = initializeProject("pm-ledger-SYNTHETIC-old-connection-future-");
  const futureOpen = new ProjectStore(futureProject);
  createValidLedger(futureOpen);
  db = new DatabaseSync(projectDatabasePath(futureProject));
  db.prepare("UPDATE pm_project_ledger_schema SET version = 99 WHERE id = 1").run();
  db.close();
  try {
    assert.throws(() => futureOpen.record("L-LEDGER"), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
    assert.throws(() => futureOpen.records(), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
    assert.throws(
      () => futureOpen.apply(batch(futureOpen.info().revision, [{ op: "project.update", patch: { name: "SYNTHETIC blocked future" } }])),
      expectCode("UNSUPPORTED_SCHEMA_VERSION"),
    );
  } finally {
    futureOpen.close();
  }
});

test("initialize validates a pre-existing bad ledger extension inside its transaction and rolls back base project DDL", () => {
  const project = freshProject("pm-ledger-SYNTHETIC-init-rollback-");
  mkdirSync(join(project, ".pm"));
  const dbPath = join(project, ".pm", "project.sqlite");
  let db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE pm_project_ledger_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
    INSERT INTO pm_project_ledger_schema (id, version) VALUES (1, 99);
    CREATE TABLE unrelated_SYNTHETIC_guard (value TEXT NOT NULL);
    INSERT INTO unrelated_SYNTHETIC_guard (value) VALUES ('keep-SYNTHETIC');
  `);
  db.close();

  assert.throws(
    () => ProjectStore.initialize(project, { name: "SYNTHETIC rejected", objective: "SYNTHETIC future extension" }),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  db = new DatabaseSync(dbPath);
  try {
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'pm_project_schema'").get().count,
      0,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'pm_project_meta'").get().count,
      0,
    );
    assert.equal(db.prepare("SELECT version FROM pm_project_ledger_schema WHERE id = 1").get().version, 99);
    assert.equal(db.prepare("SELECT value FROM unrelated_SYNTHETIC_guard").get().value, "keep-SYNTHETIC");
  } finally {
    db.close();
  }
});

test("reserved prefix matching is literal and ASCII-case-insensitive while LIKE-shaped and Unicode lookalikes remain unrelated", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-prefix-");
  const unicodeTable = "pm_project_led\u212Aer_notes";
  let db = new DatabaseSync(projectDatabasePath(project));
  db.exec(`
    CREATE TABLE pmXprojectXledgerXnotes (value TEXT NOT NULL);
    INSERT INTO pmXprojectXledgerXnotes (value) VALUES ('keep-like-SYNTHETIC');
    CREATE TABLE "pm_project_led\u212Aer_notes" (value TEXT NOT NULL);
    INSERT INTO "pm_project_led\u212Aer_notes" (value) VALUES ('keep-unicode-SYNTHETIC');
    CREATE VIEW unrelated_ledger_SYNTHETIC_view AS SELECT 'keep-view-SYNTHETIC' AS value;
  `);
  db.close();

  const store = new ProjectStore(project);
  try {
    createValidLedger(store);
    assert.equal(store.record("L-LEDGER").state, "open");
  } finally {
    store.close();
  }
  db = new DatabaseSync(projectDatabasePath(project));
  try {
    assert.equal(db.prepare("SELECT value FROM pmXprojectXledgerXnotes").get().value, "keep-like-SYNTHETIC");
    assert.equal(db.prepare(`SELECT value FROM "${unicodeTable}"`).get().value, "keep-unicode-SYNTHETIC");
    assert.equal(db.prepare("SELECT value FROM unrelated_ledger_SYNTHETIC_view").get().value, "keep-view-SYNTHETIC");
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = ? COLLATE NOCASE").get("pm_project_ledger_notes").count,
      0,
    );
  } finally {
    db.close();
  }

  const futureProject = initializeProject("pm-ledger-SYNTHETIC-prefix-case-");
  db = new DatabaseSync(projectDatabasePath(futureProject));
  db.exec(`
    CREATE TABLE Pm_PrOjEcT_LeDgEr_ScHeMa (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
    INSERT INTO Pm_PrOjEcT_LeDgEr_ScHeMa (id, version) VALUES (1, 99);
  `);
  db.close();
  assert.throws(() => new ProjectStore(futureProject), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
});

test("ledger extension preserves runtime, workload, unrelated tables, brief/tree shapes, and workload values", () => {
  const project = freshProject("pm-ledger-SYNTHETIC-coexist-");
  const dbPath = join(project, ".pm", "project.sqlite");
  const runtime = new RuntimeStore(dbPath);
  const runtimeProfile = runtime.propose(JSON.parse(readFileSync(runtimeExamplePath, "utf8")));
  runtime.close();
  let db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE unrelated_ledger_SYNTHETIC (value TEXT NOT NULL)");
  db.prepare("INSERT INTO unrelated_ledger_SYNTHETIC (value) VALUES (?)").run("keep-SYNTHETIC");
  db.close();

  ProjectStore.initialize(project, {
    name: "SYNTHETIC coexistence project",
    objective: "SYNTHETIC preserve independent owners",
  });
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-COEXIST"),
      node("N-COEXIST", { acceptance: "SYNTHETIC accepted" }),
      propose("W-COEXIST", "N-COEXIST", 5),
      confirm("W-COEXIST", "U-COEXIST"),
    ]);
    const briefBefore = store.brief();
    const treeBefore = store.tree();
    const workloadBefore = store.workload("N-COEXIST");
    const progressBefore = store.progress();
    applyNext(store, [
      ledgerAdd("L-COEXIST", "risk", "SYNTHETIC coexistence risk", "U-COEXIST", { nodeIds: ["N-COEXIST"] }),
      ledgerClose("L-COEXIST", "U-COEXIST"),
    ]);
    assert.deepEqual(store.tree(), treeBefore);
    assert.deepEqual(store.workload("N-COEXIST"), workloadBefore);
    assert.deepEqual(store.progress(), { ...progressBefore, revision: progressBefore.revision + 1 });
    const briefAfter = store.brief();
    exactKeys(briefAfter, ["project", "counts", "facts", "nodes", "nextQuestion", "truncated"], "brief");
    assert.deepEqual(briefAfter.counts, briefBefore.counts);
    assert.equal(Object.hasOwn(briefAfter, "ledger"), false);
    assert.equal(Object.hasOwn(briefAfter.counts, "ledger"), false);
  } finally {
    store.close();
  }

  const runtimeAgain = new RuntimeStore(dbPath);
  assert.deepEqual(runtimeAgain.get(), runtimeProfile);
  runtimeAgain.close();
  db = new DatabaseSync(dbPath);
  try {
    assert.equal(db.prepare("SELECT value FROM unrelated_ledger_SYNTHETIC").get().value, "keep-SYNTHETIC");
  } finally {
    db.close();
  }
});

test("records holds one WAL snapshot across project revision, record rows, and links; read failures release transactions", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-snapshot-");
  const setup = new ProjectStore(project);
  applyNext(setup, [
    input("U-SNAPSHOT"),
    node("N-OLD"),
    node("N-NEW"),
    ledgerAdd("L-SNAPSHOT", "issue", "SYNTHETIC old title", "U-SNAPSHOT", { nodeIds: ["N-OLD"] }),
  ]);
  const oldRevision = setup.info().revision;
  setup.close();
  enableWal(project);

  const reader = new ProjectStore(project);
  const writer = new ProjectStore(project);
  let relatedSelects = 0;
  let injected = false;
  try {
    const result = withPrepareHook(
      ({ sql, originalPrepare }) => {
        if (!/^\s*SELECT/i.test(sql)) return;
        if (!/pm_project_meta|pm_project_ledger_records|pm_project_ledger_nodes/i.test(sql)) return;
        relatedSelects += 1;
        if (!injected && relatedSelects === 2) {
          injected = true;
          DatabaseSync.prototype.prepare = originalPrepare;
          applyNext(writer, [
            ledgerUpdate("L-SNAPSHOT", "U-SNAPSHOT", {
              title: "SYNTHETIC new title",
              nodeIds: ["N-NEW"],
            }),
          ]);
        }
      },
      () => reader.records(),
    );
    assert.equal(injected, true, "expected a controlled commit between related records SELECTs");
    assert.equal(result.revision, oldRevision);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].title, "SYNTHETIC old title");
    assert.deepEqual(result.items[0].nodeIds, ["N-OLD"]);
    assert.equal(writer.info().revision, oldRevision + 1);
    assert.equal(writer.record("L-SNAPSHOT").title, "SYNTHETIC new title");
    assert.deepEqual(writer.record("L-SNAPSHOT").nodeIds, ["N-NEW"]);
  } finally {
    reader.close();
    writer.close();
  }

  const exceptionStore = new ProjectStore(project);
  let faultInjected = false;
  assert.throws(
    () => withPrepareHook(
      ({ sql, originalPrepare }) => {
        if (!faultInjected && /^\s*SELECT/i.test(sql) && /pm_project_ledger_(records|nodes)/i.test(sql)) {
          faultInjected = true;
          DatabaseSync.prototype.prepare = originalPrepare;
          throw new Error("forced SYNTHETIC ledger read failure");
        }
      },
      () => exceptionStore.records(),
    ),
    /forced SYNTHETIC ledger read failure/,
  );
  try {
    assert.equal(faultInjected, true);
    assert.equal(exceptionStore.records().items[0].title, "SYNTHETIC new title");
    assert.equal(
      applyNext(exceptionStore, [ledgerAdd("L-AFTER-ERROR", "risk", "SYNTHETIC after error", "U-SNAPSHOT")]).revision,
      oldRevision + 2,
    );
  } finally {
    exceptionStore.close();
  }
});

test("CLI help, prevalidation, record/records success and failure use strict one-line JSON in Chinese paths with spaces and isolate projects", () => {
  const absent = freshProject("pm-ledger-SYNTHETIC-cli-absent-");
  let result = runCli(["--help"]);
  const help = assertCliSuccess(result);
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
  assert.equal(typeof help.commands.record, "string");
  assert.equal(typeof help.commands.records, "string");
  assert.equal(existsSync(join(absent, ".pm")), false);

  const strictCases = [
    ["record", "--project", absent],
    ["record", "--project", absent, "--id"],
    ["record", "--project", absent, "--id", "bad id"],
    ["record", "--project", absent, "--id", "L-1", "--id", "L-2"],
    ["records", "--project", absent, "--kind", "Issue"],
    ["records", "--project", absent, "--state", "active"],
    ["records", "--project", absent, "--after", "bad id"],
    ["records", "--project", absent, "--limit", "0"],
    ["records", "--project", absent, "--limit", "51"],
    ["records", "--project", absent, "--limit", "01"],
    ["records", "--project", absent, "--unknown", "x"],
    ["records", "--project", absent, "extra"],
  ];
  for (const args of strictCases) assertCliFailure(runCli(args), "INVALID_ARGUMENT");
  assert.equal(existsSync(join(absent, ".pm")), false);

  result = runCli(["records", "--project", absent]);
  assertCliFailure(result, "NOT_INITIALIZED");
  assert.equal(existsSync(join(absent, ".pm")), false);

  const parent = freshDirectory("pm-ledger-SYNTHETIC-cli-中文 空格-");
  const project = join(parent, "中文 项目 空格");
  const isolated = join(parent, "隔离 项目");
  mkdirSync(project);
  mkdirSync(isolated);
  assert.equal(
    assertCliSuccess(runCli([
      "init",
      "--project",
      project,
      "--name",
      "SYNTHETIC 中文台账项目",
      "--objective",
      "SYNTHETIC 中文、空格与 JSON 协议",
    ])).revision,
    1,
  );
  assert.equal(
    assertCliSuccess(runCli([
      "init",
      "--project",
      isolated,
      "--name",
      "SYNTHETIC 隔离项目",
      "--objective",
      "SYNTHETIC 不共享台账",
    ])).revision,
    1,
  );

  const applyFile = join(parent, "SYNTHETIC 台账 批次.json");
  writeFileSync(
    applyFile,
    JSON.stringify(
      batch(1, [
        input("U-CLI", "user", "SYNTHETIC 用户原话包含中文与空格"),
        node("N-CLI", { title: "SYNTHETIC 中文处理任务" }),
        ledgerAdd("L:CLI", "risk", "SYNTHETIC 中文 风险", "U-CLI", {
          description: "SYNTHETIC 描述",
          nodeIds: ["N-CLI"],
        }),
      ]),
    ),
  );
  assert.deepEqual(
    assertCliSuccess(runCli(["apply", "--project", project, "--file", applyFile])),
    { revision: 2, applied: 3 },
  );

  const record = assertCliSuccess(runCli(["record", "--project", project, "--id", "L:CLI"]));
  assertRecordShape(record, "CLI record");
  assert.equal(record.title, "SYNTHETIC 中文 风险");
  assert.deepEqual(record.nodeIds, ["N-CLI"]);

  const records = assertCliSuccess(runCli([
    "records",
    "--project",
    project,
    "--kind",
    "risk",
    "--state",
    "open",
    "--after",
    "A",
    "--limit",
    "1",
  ]));
  assertRecordsShape(records, "CLI records");
  assert.deepEqual(records.items.map(({ id }) => id), ["L:CLI"]);
  assert.deepEqual(records.filters, { kind: "risk", state: "open" });
  assert.equal(records.afterId, "A");
  assert.equal(records.limit, 1);

  assertCliFailure(runCli(["record", "--project", project, "--id", "L-MISSING"]), "NOT_FOUND");
  assertCliFailure(runCli(["record", "--project", isolated, "--id", "L:CLI"]), "NOT_FOUND");
  const isolatedRecords = assertCliSuccess(runCli(["records", "--project", isolated]));
  assert.deepEqual(isolatedRecords.items, []);

  const invalidProject = freshProject("pm-ledger-SYNTHETIC-cli-invalid-");
  const invalidFile = join(parent, "SYNTHETIC 非法 台账.json");
  const secret = "SYNTHETIC-CLI-SECRET-MUST-NOT-ECHO";
  writeFileSync(
    invalidFile,
    JSON.stringify(batch(1, [{ ...ledgerAdd("L-BAD", "issue", "SYNTHETIC", "U-1"), privateToken: secret }])),
  );
  const invalid = runCli(["apply", "--project", invalidProject, "--file", invalidFile]);
  assertCliFailure(invalid, "INVALID_ARGUMENT");
  assert.equal(invalid.stderr.includes(secret), false);
  assert.equal(invalid.stdout.includes(secret), false);
  assert.equal(existsSync(join(invalidProject, ".pm")), false);
});

function executeSyntheticSql(project, sql) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function assertConstructorFailure(project, code) {
  let unexpectedStore;
  try {
    assert.throws(() => {
      unexpectedStore = new ProjectStore(project);
    }, expectCode(code));
  } finally {
    unexpectedStore?.close();
  }
}

function writeSyntheticBatchFile(prefix, payload) {
  const directory = freshDirectory(prefix);
  const path = join(directory, "SYNTHETIC batch.json");
  writeFileSync(path, JSON.stringify(payload));
  return path;
}

test("wide and malformed ledger schema versions keep stable constructor, read, write, and CLI classifications", () => {
  const classificationCases = [
    { label: "future-small", sql: "2", code: "UNSUPPORTED_SCHEMA_VERSION" },
    { label: "zero", sql: "0", code: "INVALID_STATE" },
    { label: "negative", sql: "-1", code: "INVALID_STATE" },
    { label: "real", sql: "1.5", code: "INVALID_STATE" },
    { label: "text", sql: "'SYNTHETIC-invalid'", code: "INVALID_STATE" },
    {
      label: "future-sqlite-max",
      sql: "9223372036854775807",
      code: "UNSUPPORTED_SCHEMA_VERSION",
    },
  ];
  for (const schemaCase of classificationCases) {
    const project = initializeProject(`pm-ledger-SYNTHETIC-schema-${schemaCase.label}-`);
    const setup = new ProjectStore(project);
    createValidLedger(setup);
    setup.close();
    executeSyntheticSql(
      project,
      `
        PRAGMA ignore_check_constraints = ON;
        UPDATE pm_project_ledger_schema SET version = ${schemaCase.sql} WHERE id = 1;
        PRAGMA ignore_check_constraints = OFF;
      `,
    );
    assertConstructorFailure(project, schemaCase.code);
  }

  const project = initializeProject("pm-ledger-SYNTHETIC-schema-open-max-");
  const store = new ProjectStore(project);
  try {
    createValidLedger(store);
    const beforeInfo = store.info();
    const beforeHistory = store.history();
    const beforeRecord = store.record("L-LEDGER");
    executeSyntheticSql(
      project,
      "UPDATE pm_project_ledger_schema SET version = 9223372036854775807 WHERE id = 1",
    );

    assert.throws(() => store.record("L-LEDGER"), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
    assert.throws(() => store.records(), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
    assert.throws(
      () => store.apply(batch(beforeInfo.revision, [
        { op: "project.update", patch: { name: "SYNTHETIC blocked by future ledger schema" } },
      ])),
      expectCode("UNSUPPORTED_SCHEMA_VERSION"),
    );
    assertCliFailure(
      runCli(["record", "--project", project, "--id", "L-LEDGER"]),
      "UNSUPPORTED_SCHEMA_VERSION",
    );
    assertCliFailure(runCli(["records", "--project", project]), "UNSUPPORTED_SCHEMA_VERSION");
    const applyFile = writeSyntheticBatchFile(
      "pm-ledger-SYNTHETIC-schema-cli-",
      batch(beforeInfo.revision, [
        { op: "project.update", patch: { objective: "SYNTHETIC CLI write must be blocked" } },
      ]),
    );
    assertCliFailure(
      runCli(["apply", "--project", project, "--file", applyFile]),
      "UNSUPPORTED_SCHEMA_VERSION",
    );
    assert.deepEqual(store.info(), beforeInfo);
    assert.deepEqual(store.history(), beforeHistory);

    executeSyntheticSql(project, "UPDATE pm_project_ledger_schema SET version = 1 WHERE id = 1");
    assert.deepEqual(store.record("L-LEDGER"), beforeRecord);
    assert.equal(
      store.apply(batch(beforeInfo.revision, [
        { op: "project.update", patch: { name: "SYNTHETIC recovered after schema error" } },
      ])).revision,
      beforeInfo.revision + 1,
    );
  } finally {
    store.close();
  }
});

test("wide stored created and updated revisions are INVALID_STATE without leaking native integer errors", () => {
  const constructorCases = [
    {
      label: "created",
      sql: `
        PRAGMA ignore_check_constraints = ON;
        UPDATE pm_project_ledger_records
        SET created_revision = 9223372036854775807,
            updated_revision = 9223372036854775807
        WHERE id = 'L-LEDGER';
      `,
    },
    {
      label: "updated",
      sql: `
        UPDATE pm_project_ledger_records
        SET updated_revision = 9223372036854775807
        WHERE id = 'L-LEDGER';
      `,
    },
  ];
  for (const revisionCase of constructorCases) {
    const project = initializeProject(`pm-ledger-SYNTHETIC-wide-${revisionCase.label}-`);
    const setup = new ProjectStore(project);
    createValidLedger(setup);
    setup.close();
    executeSyntheticSql(project, revisionCase.sql);
    assertConstructorFailure(project, "INVALID_STATE");
    assertCliFailure(
      runCli(["record", "--project", project, "--id", "L-LEDGER"]),
      "INVALID_STATE",
    );
  }

  const project = initializeProject("pm-ledger-SYNTHETIC-wide-open-");
  const store = new ProjectStore(project);
  try {
    createValidLedger(store);
    const beforeInfo = store.info();
    const beforeHistory = store.history();
    const beforeRecord = store.record("L-LEDGER");
    executeSyntheticSql(project, `
      UPDATE pm_project_ledger_records
      SET updated_revision = 9223372036854775807
      WHERE id = 'L-LEDGER';
    `);

    assert.throws(() => store.record("L-LEDGER"), expectCode("INVALID_STATE"));
    assert.throws(() => store.records(), expectCode("INVALID_STATE"));
    assert.throws(
      () => store.apply(batch(beforeInfo.revision, [
        { op: "project.update", patch: { objective: "SYNTHETIC blocked wide row" } },
      ])),
      expectCode("INVALID_STATE"),
    );
    assertCliFailure(runCli(["records", "--project", project]), "INVALID_STATE");
    assert.deepEqual(store.info(), beforeInfo);
    assert.deepEqual(store.history(), beforeHistory);

    executeSyntheticSql(project, `
      UPDATE pm_project_ledger_records
      SET updated_revision = created_revision
      WHERE id = 'L-LEDGER';
    `);
    assert.deepEqual(store.record("L-LEDGER"), beforeRecord);
    assert.equal(
      store.apply(batch(beforeInfo.revision, [
        { op: "project.update", patch: { objective: "SYNTHETIC recovered after wide row" } },
      ])).revision,
      beforeInfo.revision + 1,
    );
  } finally {
    store.close();
  }
});

test("stored node-link cardinality is capped at 100 per record rather than across the ledger", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-link-cap-");
  const store = new ProjectStore(project);
  const firstNodes = Array.from({ length: 100 }, (_, index) => `N-A-${String(index).padStart(3, "0")}`);
  const secondNodes = Array.from({ length: 100 }, (_, index) => `N-B-${String(index).padStart(3, "0")}`);
  const extraNode = "N-A-EXTRA";
  try {
    applyNext(store, [input("U-LINK-CAP"), ...firstNodes.map((id) => node(id)), node(extraNode)]);
    applyNext(store, secondNodes.map((id) => node(id)));
    applyNext(store, [
      ledgerAdd("L-LINK-A", "issue", "SYNTHETIC first 100 links", "U-LINK-CAP", { nodeIds: firstNodes }),
      ledgerAdd("L-LINK-B", "risk", "SYNTHETIC second 100 links", "U-LINK-CAP", { nodeIds: secondNodes }),
    ]);
    assert.equal(store.record("L-LINK-A").nodeIds.length, 100);
    assert.equal(store.record("L-LINK-B").nodeIds.length, 100);
    assert.deepEqual(
      store.records({ limit: 2 }).items.map(({ nodeIds }) => nodeIds.length),
      [100, 100],
    );

    const beforeInfo = store.info();
    const beforeHistory = store.history();
    executeSyntheticSql(project, `
      INSERT INTO pm_project_ledger_nodes (record_id, node_id)
      VALUES ('L-LINK-A', '${extraNode}');
    `);
    assertConstructorFailure(project, "INVALID_STATE");
    assert.throws(() => store.record("L-LINK-A"), expectCode("INVALID_STATE"));
    assert.throws(() => store.records(), expectCode("INVALID_STATE"));
    assert.throws(
      () => store.apply(batch(beforeInfo.revision, [
        { op: "project.update", patch: { name: "SYNTHETIC blocked 101 links" } },
      ])),
      expectCode("INVALID_STATE"),
    );
    assertCliFailure(
      runCli(["record", "--project", project, "--id", "L-LINK-A"]),
      "INVALID_STATE",
    );
    assert.deepEqual(store.info(), beforeInfo);
    assert.deepEqual(store.history(), beforeHistory);

    executeSyntheticSql(project, `
      DELETE FROM pm_project_ledger_nodes
      WHERE record_id = 'L-LINK-A' AND node_id = '${extraNode}';
    `);
    assert.equal(store.record("L-LINK-A").nodeIds.length, 100);
    assert.equal(
      store.apply(batch(beforeInfo.revision, [
        { op: "project.update", patch: { name: "SYNTHETIC recovered after link repair" } },
      ])).revision,
      beforeInfo.revision + 1,
    );
  } finally {
    store.close();
  }
});

test("leading NUL text survives add, update, close, reads, rollback, and CLI JSON round-trips", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-nul-");
  const store = new ProjectStore(project);
  const addTitle = `\0${"a".repeat(299)}`;
  const updatedTitle = `\0${"u".repeat(299)}`;
  const conclusion = `\0${"c".repeat(3999)}`;
  const evidence = `\0${"e".repeat(3999)}`;
  try {
    applyNext(store, [input("U-NUL"), node("N-NUL")]);
    const beforeRollback = store.info();
    const historyBeforeRollback = store.history();
    assert.throws(
      () => store.apply(batch(beforeRollback.revision, [
        ledgerAdd("L-NUL-ROLLBACK", "issue", addTitle, "U-NUL", { nodeIds: ["N-NUL"] }),
        ledgerAdd("L-NUL-BAD", "risk", "SYNTHETIC later failure", "U-NUL", { nodeIds: ["N-MISSING"] }),
      ])),
      expectCode("NOT_FOUND"),
    );
    assert.deepEqual(store.info(), beforeRollback);
    assert.deepEqual(store.history(), historyBeforeRollback);
    assert.throws(() => store.record("L-NUL-ROLLBACK"), expectCode("NOT_FOUND"));

    applyNext(store, [ledgerAdd("L-NUL", "issue", addTitle, "U-NUL", { nodeIds: ["N-NUL"] })]);
    assert.equal(store.record("L-NUL").title, addTitle);
    applyNext(store, [ledgerUpdate("L-NUL", "U-NUL", { title: updatedTitle })]);
    assert.equal(store.record("L-NUL").title, updatedTitle);
    applyNext(store, [ledgerClose("L-NUL", "U-NUL", conclusion, evidence)]);
    const closed = store.record("L-NUL");
    assert.equal(closed.title, updatedTitle);
    assert.equal(closed.closure.conclusion, conclusion);
    assert.equal(closed.closure.evidence, evidence);

    for (const invalid of [
      ledgerAdd("L-NUL-EMPTY", "issue", "", "U-NUL"),
      ledgerAdd("L-NUL-BLANK", "issue", " \t\n", "U-NUL"),
      ledgerAdd("L-NUL-LONG", "issue", `\0${"x".repeat(300)}`, "U-NUL"),
      ledgerClose("L-NUL", "U-NUL", "", "x"),
      ledgerClose("L-NUL", "U-NUL", "x", " \t\n"),
      ledgerClose("L-NUL", "U-NUL", `\0${"x".repeat(4000)}`, "x"),
      ledgerClose("L-NUL", "U-NUL", "x", `\0${"x".repeat(4000)}`),
    ]) {
      assert.throws(() => validateBatch(batch(store.info().revision, [invalid])), expectCode("INVALID_ARGUMENT"));
    }
  } finally {
    store.close();
  }

  const cliTitle = "\0SYNTHETIC CLI updated title";
  const cliConclusion = "\0SYNTHETIC CLI conclusion";
  const cliEvidence = "\0SYNTHETIC CLI evidence";
  const revision = new ProjectStore(project);
  let expectedRevision;
  try {
    expectedRevision = revision.info().revision;
  } finally {
    revision.close();
  }
  const applyFile = writeSyntheticBatchFile(
    "pm-ledger-SYNTHETIC-nul-cli-",
    batch(expectedRevision, [
      ledgerAdd("L-NUL-CLI", "risk", "\0SYNTHETIC CLI add title", "U-NUL"),
      ledgerUpdate("L-NUL-CLI", "U-NUL", { title: cliTitle }),
      ledgerClose("L-NUL-CLI", "U-NUL", cliConclusion, cliEvidence),
    ]),
  );
  assert.deepEqual(
    assertCliSuccess(runCli(["apply", "--project", project, "--file", applyFile])),
    { revision: expectedRevision + 1, applied: 3 },
  );
  const cliRecord = assertCliSuccess(
    runCli(["record", "--project", project, "--id", "L-NUL-CLI"]),
  );
  assert.equal(cliRecord.title, cliTitle);
  assert.equal(cliRecord.closure.conclusion, cliConclusion);
  assert.equal(cliRecord.closure.evidence, cliEvidence);
});

test("UTF-8, UTF-16le, and UTF-16be ledgers preserve valid NUL, Chinese, and emoji text across APIs and CLI", () => {
  for (const encoding of ["UTF-8", "UTF-16le", "UTF-16be"]) {
    const project = freshProject(`pm-ledger-SYNTHETIC-${encoding}-中文 空格-`);
    mkdirSync(join(project, ".pm"));
    let db = new DatabaseSync(projectDatabasePath(project));
    db.exec(`
      PRAGMA encoding = '${encoding}';
      CREATE TABLE unrelated_encoding_guard (value TEXT NOT NULL);
    `);
    db.prepare("INSERT INTO unrelated_encoding_guard (value) VALUES (?)")
      .run(`SYNTHETIC 无关数据 😀 ${encoding}`);
    assert.equal(db.prepare("PRAGMA encoding").get().encoding, encoding);
    db.close();
    db = null;

    ProjectStore.initialize(project, {
      name: `SYNTHETIC ${encoding} 中文项目 😀`,
      objective: "SYNTHETIC 三编码台账兼容性",
    });
    const store = new ProjectStore(project);
    const addTitle = "\0SYNTHETIC 初始标题 中文 😀";
    const finalTitle = "SYNTHETIC 更新\0标题 中文 😀";
    const description = "SYNTHETIC 描述\0中文 😀";
    const conclusion = "\0SYNTHETIC 结论 中文 😀";
    const evidence = "SYNTHETIC 依据\0中文 😀";
    try {
      applyNext(store, [input("U-ENCODING"), node("N-ENCODING")]);
      applyNext(store, [ledgerAdd("L-ENCODING", "risk", addTitle, "U-ENCODING", {
        description,
        nodeIds: ["N-ENCODING"],
      })]);
      applyNext(store, [
        ledgerUpdate("L-ENCODING", "U-ENCODING", { title: finalTitle }),
        ledgerClose("L-ENCODING", "U-ENCODING", conclusion, evidence),
      ]);

      const expected = {
        id: "L-ENCODING",
        kind: "risk",
        title: finalTitle,
        description,
        state: "closed",
        inputId: "U-ENCODING",
        createdRevision: 3,
        updatedRevision: 4,
        updatedInputId: "U-ENCODING",
        nodeIds: ["N-ENCODING"],
        closure: {
          conclusion,
          evidence,
          inputId: "U-ENCODING",
          revision: 4,
        },
      };
      assert.deepEqual(store.record("L-ENCODING"), expected);
      assert.deepEqual(store.records().items, [expected]);

      const reopened = new ProjectStore(project);
      try {
        assert.deepEqual(reopened.record("L-ENCODING"), expected);
      } finally {
        reopened.close();
      }
      const cliRecord = assertCliSuccess(
        runCli(["record", "--project", project, "--id", "L-ENCODING"]),
      );
      assert.deepEqual(cliRecord, expected);
      const cliRecords = assertCliSuccess(runCli(["records", "--project", project]));
      assert.deepEqual(cliRecords.items, [expected]);

      db = new DatabaseSync(projectDatabasePath(project));
      assert.equal(db.prepare("PRAGMA encoding").get().encoding, encoding);
      assert.equal(
        db.prepare("SELECT value FROM unrelated_encoding_guard").get().value,
        `SYNTHETIC 无关数据 😀 ${encoding}`,
      );
      db.close();
      db = null;
    } finally {
      db?.close();
      store.close();
    }
  }
});

test("stored BOM and malformed text are rejected without normalization and failed reads recover", () => {
  const invalidBytes = new Map([
    ["UTF-8", "80"],
    ["UTF-16le", "00D8"],
    ["UTF-16be", "D800"],
  ]);
  for (const [encoding, bytes] of invalidBytes) {
    const project = freshProject(`pm-ledger-SYNTHETIC-${encoding}-stored-text-`);
    mkdirSync(join(project, ".pm"));
    let db = new DatabaseSync(projectDatabasePath(project));
    db.exec(`PRAGMA encoding = '${encoding}'`);
    db.close();
    db = null;

    ProjectStore.initialize(project, {
      name: "SYNTHETIC stored text validation",
      objective: `SYNTHETIC ${encoding} BOM and malformed text`,
    });
    const store = new ProjectStore(project);
    try {
      applyNext(store, [
        input("U-STORED-TEXT"),
        ledgerAdd("L-STORED-TEXT", "issue", "SYNTHETIC 原标题 中文 😀", "U-STORED-TEXT"),
      ]);
      const beforeInfo = store.info();
      const beforeHistory = store.history({ limit: 50 });
      const beforeRecord = store.record("L-STORED-TEXT");
      db = new DatabaseSync(projectDatabasePath(project));

      db.prepare("UPDATE pm_project_ledger_records SET title = ? WHERE id = ?")
        .run("\uFEFFSYNTHETIC 非规范标题 中文 😀", "L-STORED-TEXT");
      assertConstructorFailure(project, "INVALID_STATE");
      assert.throws(() => store.record("L-STORED-TEXT"), expectCode("INVALID_STATE"));
      assert.throws(() => store.records(), expectCode("INVALID_STATE"));
      assert.throws(
        () => store.apply(batch(beforeInfo.revision, [
          { op: "project.update", patch: { name: "SYNTHETIC blocked BOM write" } },
        ])),
        expectCode("INVALID_STATE"),
      );
      assertCliFailure(
        runCli(["record", "--project", project, "--id", "L-STORED-TEXT"]),
        "INVALID_STATE",
      );
      assert.deepEqual(store.info(), beforeInfo);
      assert.deepEqual(store.history({ limit: 50 }), beforeHistory);
      db.prepare("UPDATE pm_project_ledger_records SET title = ? WHERE id = ?")
        .run(beforeRecord.title, "L-STORED-TEXT");
      assert.deepEqual(store.record("L-STORED-TEXT"), beforeRecord);

      db.exec(`
        PRAGMA ignore_check_constraints = ON;
        UPDATE pm_project_ledger_records
        SET title = CAST(X'${bytes}' AS TEXT)
        WHERE id = 'L-STORED-TEXT';
        PRAGMA ignore_check_constraints = OFF;
      `);
      assertConstructorFailure(project, "INVALID_STATE");
      assert.throws(() => store.records(), expectCode("INVALID_STATE"));
      assertCliFailure(runCli(["records", "--project", project]), "INVALID_STATE");
      assert.deepEqual(store.info(), beforeInfo);
      assert.deepEqual(store.history({ limit: 50 }), beforeHistory);

      db.prepare("UPDATE pm_project_ledger_records SET title = ? WHERE id = ?")
        .run(beforeRecord.title, "L-STORED-TEXT");
      assert.deepEqual(store.record("L-STORED-TEXT"), beforeRecord);
      assert.equal(
        store.apply(batch(beforeInfo.revision, [
          { op: "project.update", patch: { name: `SYNTHETIC recovered ${encoding}` } },
        ])).revision,
        beforeInfo.revision + 1,
      );
      db.close();
      db = null;
    } finally {
      db?.close();
      store.close();
    }
  }
});

test("stored ledger identifiers, links, and referenced source or node ids reject NUL suffix aliases", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-stored-identifiers-");
  const store = new ProjectStore(project);
  let db;
  try {
    applyNext(store, [
      input("U-ADD"),
      input("U-UPDATE", "observation"),
      input("U-CLOSE", "observation"),
      node("N-LINK"),
      ledgerAdd("L-OPEN", "risk", "SYNTHETIC 开放记录 😀", "U-ADD", {
        description: "SYNTHETIC 合法自由文本\0中文 😀",
        nodeIds: ["N-LINK"],
      }),
      ledgerUpdate("L-OPEN", "U-UPDATE", { title: "SYNTHETIC 更新记录 😀" }),
      ledgerAdd("L-CLOSED", "issue", "SYNTHETIC 关闭记录 😀", "U-ADD"),
      ledgerClose(
        "L-CLOSED",
        "U-CLOSE",
        "SYNTHETIC 结论\0中文 😀",
        "SYNTHETIC 依据\0中文 😀",
      ),
    ]);
    const expectedOpen = store.record("L-OPEN");
    const expectedClosed = store.record("L-CLOSED");
    const beforeInfo = store.info();
    const beforeHistory = store.history({ limit: 50 });
    assert.equal(expectedOpen.description, "SYNTHETIC 合法自由文本\0中文 😀");
    assert.equal(expectedClosed.closure.evidence, "SYNTHETIC 依据\0中文 😀");

    db = new DatabaseSync(projectDatabasePath(project));
    db.exec("PRAGMA foreign_keys = OFF");
    const replace = (sql, value, key) => db.prepare(sql).run(value, key);
    const corruptions = [
      {
        name: "record id",
        damage: () => replace(
          "UPDATE pm_project_ledger_records SET id = ? WHERE id = ?",
          "L-OPEN\0非法😀",
          "L-OPEN",
        ),
        restore: () => replace(
          "UPDATE pm_project_ledger_records SET id = ? WHERE id = ?",
          "L-OPEN",
          "L-OPEN\0非法😀",
        ),
      },
      ...[
        ["record kind", "kind", "risk\0非法😀", "risk"],
        ["record state", "state", "open\0非法😀", "open"],
        ["registration source", "input_id", "U-ADD\0非法😀", "U-ADD"],
        ["update source", "updated_input_id", "U-UPDATE\0非法😀", "U-UPDATE"],
      ].map(([name, column, damaged, restored]) => ({
        name,
        damage: () => replace(
          `UPDATE pm_project_ledger_records SET ${column} = ? WHERE id = ?`,
          damaged,
          "L-OPEN",
        ),
        restore: () => replace(
          `UPDATE pm_project_ledger_records SET ${column} = ? WHERE id = ?`,
          restored,
          "L-OPEN",
        ),
      })),
      {
        name: "closure source",
        damage: () => replace(
          "UPDATE pm_project_ledger_records SET closed_input_id = ? WHERE id = ?",
          "U-CLOSE\0非法😀",
          "L-CLOSED",
        ),
        restore: () => replace(
          "UPDATE pm_project_ledger_records SET closed_input_id = ? WHERE id = ?",
          "U-CLOSE",
          "L-CLOSED",
        ),
      },
      {
        name: "link record id",
        damage: () => replace(
          "UPDATE pm_project_ledger_nodes SET record_id = ? WHERE record_id = ?",
          "L-OPEN\0非法😀",
          "L-OPEN",
        ),
        restore: () => replace(
          "UPDATE pm_project_ledger_nodes SET record_id = ? WHERE record_id = ?",
          "L-OPEN",
          "L-OPEN\0非法😀",
        ),
      },
      {
        name: "link node id",
        damage: () => replace(
          "UPDATE pm_project_ledger_nodes SET node_id = ? WHERE node_id = ?",
          "N-LINK\0非法😀",
          "N-LINK",
        ),
        restore: () => replace(
          "UPDATE pm_project_ledger_nodes SET node_id = ? WHERE node_id = ?",
          "N-LINK",
          "N-LINK\0非法😀",
        ),
      },
      ...[
        ["referenced registration input", "U-ADD"],
        ["referenced update input", "U-UPDATE"],
        ["referenced closure input", "U-CLOSE"],
      ].map(([name, id]) => ({
        name,
        damage: () => replace(
          "UPDATE pm_project_inputs SET id = ? WHERE id = ?",
          `${id}\0非法😀`,
          id,
        ),
        restore: () => replace(
          "UPDATE pm_project_inputs SET id = ? WHERE id = ?",
          id,
          `${id}\0非法😀`,
        ),
      })),
      {
        name: "referenced base node",
        damage: () => replace(
          "UPDATE pm_project_nodes SET id = ? WHERE id = ?",
          "N-LINK\0非法😀",
          "N-LINK",
        ),
        restore: () => replace(
          "UPDATE pm_project_nodes SET id = ? WHERE id = ?",
          "N-LINK",
          "N-LINK\0非法😀",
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
        assertConstructorFailure(project, "INVALID_STATE");
        assert.throws(() => store.record("L-OPEN"), expectCode("INVALID_STATE"));
        assert.throws(() => store.records(), expectCode("INVALID_STATE"));
        assert.throws(
          () => store.apply(batch(beforeInfo.revision, [node("N-BLOCKED")])),
          expectCode("INVALID_STATE"),
        );
        assertCliFailure(runCli(["records", "--project", project]), "INVALID_STATE");
        assert.deepEqual(store.info(), beforeInfo, corruption.name);
        assert.deepEqual(store.history({ limit: 50 }), beforeHistory, corruption.name);
      } finally {
        db.exec("PRAGMA ignore_check_constraints = ON");
        try {
          corruption.restore();
        } finally {
          db.exec("PRAGMA ignore_check_constraints = OFF");
        }
      }
      assert.deepEqual(store.record("L-OPEN"), expectedOpen, corruption.name);
      assert.deepEqual(store.record("L-CLOSED"), expectedClosed, corruption.name);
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

test("ledger schema version CHECK rejects non-positive normal writes without rejecting future versions", () => {
  const project = initializeProject("pm-ledger-SYNTHETIC-schema-check-");
  const setup = new ProjectStore(project);
  createValidLedger(setup);
  setup.close();

  let db = new DatabaseSync(projectDatabasePath(project));
  try {
    const schemaSql = db.prepare(`
      SELECT sql FROM sqlite_master
      WHERE type = 'table' AND name = 'pm_project_ledger_schema'
    `).get()?.sql;

    const updateVersion = db.prepare(
      "UPDATE pm_project_ledger_schema SET version = ? WHERE id = 1",
    );
    const readVersion = () => db.prepare(
      "SELECT version FROM pm_project_ledger_schema WHERE id = 1",
    ).get().version;

    for (const invalidVersion of [0, -1]) {
      assert.throws(() => updateVersion.run(invalidVersion), (error) => {
        assert.equal(error?.code, "ERR_SQLITE_ERROR");
        assert.match(String(error?.message), /CHECK constraint failed/i);
        return true;
      });
      assert.equal(readVersion(), 1);
    }
    assert.match(schemaSql, /CHECK\s*\(\s*version\s*>\s*0\s*\)/i);

    assert.equal(updateVersion.run(2).changes, 1);
    assert.equal(readVersion(), 2);
  } finally {
    db.close();
  }

  assertConstructorFailure(project, "UNSUPPORTED_SCHEMA_VERSION");

  db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.exec("PRAGMA ignore_check_constraints = ON");
    try {
      db.prepare("UPDATE pm_project_ledger_schema SET version = 0 WHERE id = 1").run();
    } finally {
      db.exec("PRAGMA ignore_check_constraints = OFF");
    }
    assert.equal(
      db.prepare("SELECT version FROM pm_project_ledger_schema WHERE id = 1").get().version,
      0,
    );
  } finally {
    db.close();
  }

  assertConstructorFailure(project, "INVALID_STATE");
});

test("the constructor checks one WAL snapshot at every read, then follows later commits, releases resources, and still rejects bad data", { timeout: 120000 }, async () => {
  const { StatementSync } = await import("node:sqlite");
  const originalPrepare = DatabaseSync.prototype.prepare;
  const originalReads = Object.fromEntries(
    ["get", "all", "iterate"].map((name) => [name, StatementSync.prototype[name]]),
  );
  const restoreHooks = () => {
    DatabaseSync.prototype.prepare = originalPrepare;
    Object.assign(StatementSync.prototype, originalReads);
  };
  const assertHooksRestored = () => {
    assert.equal(DatabaseSync.prototype.prepare, originalPrepare);
    for (const [name, method] of Object.entries(originalReads)) {
      assert.equal(StatementSync.prototype[name], method);
    }
  };

  // Construct a store and call onPoint(n) just before the n-th prepare or read it makes.
  // The hooks are off while onPoint runs, so work done by other connections is never counted.
  const constructWithHook = (project, onPoint) => {
    const seen = { points: 0, connections: new Set(), store: null, error: null };
    const reach = () => {
      seen.points += 1;
      restoreHooks();
      onPoint(seen.points);
      installHooks();
    };
    const installHooks = () => {
      DatabaseSync.prototype.prepare = function hookedPrepare(...args) {
        seen.connections.add(this);
        reach();
        return Reflect.apply(originalPrepare, this, args);
      };
      for (const [name, method] of Object.entries(originalReads)) {
        StatementSync.prototype[name] = function hookedRead(...args) {
          reach();
          return Reflect.apply(method, this, args);
        };
      }
    };
    try {
      installHooks();
      seen.store = new ProjectStore(project);
    } catch (error) {
      seen.error = error;
    } finally {
      restoreHooks();
    }
    assertHooksRestored();
    assert.equal(seen.connections.size, 1, "the constructor must use one connection");
    return seen;
  };
  const assertConnectionsClosed = (seen) => {
    for (const db of seen.connections) {
      assert.throws(() => db.prepare("SELECT 1"), /not open/i);
    }
  };
  // TRUNCATE reports busy = 1 while any other connection still holds a read snapshot.
  const assertNoRetainedSnapshot = (project) => {
    const db = new DatabaseSync(projectDatabasePath(project));
    try {
      db.exec("PRAGMA busy_timeout = 0");
      assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 0);
    } finally {
      db.close();
    }
  };
  const walProject = (label, withLedger) => {
    const project = initializeProject(`pm-ledger-SYNTHETIC-constructor-${label}-`);
    const setup = new ProjectStore(project);
    try {
      if (withLedger) createValidLedger(setup);
      else applyNext(setup, [input("U-LEDGER"), node("N-LEDGER")]);
    } finally {
      setup.close();
    }
    enableWal(project);
    return project;
  };

  const mixedSnapshots = [];
  for (const withLedger of [true, false]) {
    const label = withLedger ? "mature" : "first-ddl";
    const dryRun = constructWithHook(walProject(label, withLedger), () => {});
    assert.equal(dryRun.error, null);
    dryRun.store.close();
    assertConnectionsClosed(dryRun);
    assert.ok(dryRun.points >= 4, "expected several constructor reads to interleave with");

    for (let target = 1; target <= dryRun.points; target += 1) {
      const project = walProject(label, withLedger);
      const writer = new ProjectStore(project);
      let seen;
      try {
        const oldRevision = writer.info().revision;
        const commits = [];
        seen = constructWithHook(project, (point) => {
          if (point !== target) return;
          commits.push(writer.apply(batch(oldRevision, [
            input("U-CONCURRENT"),
            node("N-CONCURRENT"),
            ledgerAdd("L-CONCURRENT", "risk", "SYNTHETIC concurrent record", "U-CONCURRENT", {
              nodeIds: ["N-CONCURRENT"],
            }),
            propose("W-CONCURRENT", "N-CONCURRENT", 2),
            confirm("W-CONCURRENT", "U-CONCURRENT"),
            ...(withLedger ? [ledgerUpdate("L-LEDGER", "U-CONCURRENT", { nodeIds: ["N-CONCURRENT"] })] : []),
          ])));
        });
        assert.deepEqual(commits, [{ revision: oldRevision + 1, applied: withLedger ? 6 : 5 }]);
        assert.equal(writer.record("L-CONCURRENT").inputId, "U-CONCURRENT");

        if (seen.error !== null) {
          // Only a healthy database wrongly reported as damaged counts as a mixed snapshot.
          assert.equal(seen.error.code, "INVALID_STATE", String(seen.error.stack));
          assertConnectionsClosed(seen);
          const healthy = new ProjectStore(project);
          try {
            assert.deepEqual(healthy.records(), writer.records());
          } finally {
            healthy.close();
          }
          mixedSnapshots.push(`${label}: INVALID_STATE for healthy data, commit before read point ${target}`);
          continue;
        }

        const store = seen.store;
        assertNoRetainedSnapshot(project);
        assert.equal(store.info().revision, oldRevision + 1);
        assert.deepEqual(store.record("L-CONCURRENT").nodeIds, ["N-CONCURRENT"]);
        assert.deepEqual(store.records(), writer.records());
        assert.equal(store.progress().totalPoints, writer.progress().totalPoints);
        applyNext(writer, [ledgerClose("L-CONCURRENT", "U-CONCURRENT")]);
        assert.equal(store.info().revision, oldRevision + 2);
        assert.equal(store.record("L-CONCURRENT").state, "closed");
        assert.equal(applyNext(store, [node("N-AFTER")]).revision, oldRevision + 3);
        assert.equal(writer.info().revision, oldRevision + 3);
        assertNoRetainedSnapshot(project);
      } finally {
        seen?.store?.close();
        writer.close();
      }
      assertConnectionsClosed(seen);
    }
  }

  // A failure at any read keeps its own error and leaves neither a connection nor a snapshot behind.
  const faultProject = walProject("fault", true);
  const observer = new ProjectStore(faultProject);
  try {
    let points = 1;
    for (let target = 1; target <= points; target += 1) {
      const forced = new Error("forced SYNTHETIC constructor read failure");
      const seen = constructWithHook(faultProject, (point) => {
        if (point === target) throw forced;
      });
      seen.store?.close();
      assert.equal(seen.error, forced);
      assertConnectionsClosed(seen);
      assertNoRetainedSnapshot(faultProject);
      if (target === 1) {
        const complete = constructWithHook(faultProject, () => {});
        assert.equal(complete.error, null);
        complete.store.close();
        points = complete.points;
      }
    }
    assert.ok(points >= 4);
    applyNext(observer, [node("N-AFTER-FAULTS")]);
  } finally {
    observer.close();
  }

  // Damage and future versions are rejected at rest and, when committed mid-construction, at the next read.
  for (const { label, sql, code } of [
    {
      label: "dangling-source",
      sql: "UPDATE pm_project_ledger_records SET updated_input_id = 'U-MISSING'",
      code: "INVALID_STATE",
    },
    {
      label: "revision-ahead",
      sql: "UPDATE pm_project_ledger_records SET updated_revision = 99",
      code: "INVALID_STATE",
    },
    {
      label: "future-version",
      sql: "UPDATE pm_project_ledger_schema SET version = 2",
      code: "UNSUPPORTED_SCHEMA_VERSION",
    },
  ]) {
    const damage = `PRAGMA foreign_keys = OFF; ${sql};`;
    const restingProject = walProject(label, true);
    executeSyntheticSql(restingProject, damage);
    const resting = constructWithHook(restingProject, () => {});
    resting.store?.close();
    assert.equal(resting.error?.code, code, label);
    assertConnectionsClosed(resting);
    assertNoRetainedSnapshot(restingProject);

    const dryRun = constructWithHook(walProject(label, true), () => {});
    assert.equal(dryRun.error, null);
    dryRun.store.close();
    for (const target of [1, Math.ceil(dryRun.points / 2), dryRun.points]) {
      const project = walProject(label, true);
      let damaged = 0;
      const seen = constructWithHook(project, (point) => {
        if (point !== target) return;
        executeSyntheticSql(project, damage);
        damaged += 1;
      });
      try {
        assert.equal(damaged, 1);
        if (seen.error !== null) {
          assert.equal(seen.error.code, code, label);
        } else {
          assert.throws(() => seen.store.records(), expectCode(code), label);
          assert.throws(() => applyNext(seen.store, [node("N-BLOCKED")]), expectCode(code), label);
        }
        assertConstructorFailure(project, code);
      } finally {
        seen.store?.close();
      }
      assertConnectionsClosed(seen);
    }
  }

  assertHooksRestored();
  assert.deepEqual(mixedSnapshots, []);
});
