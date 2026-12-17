import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { validateBatch, validateProject } from "../src/project-validation.js";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCliPath = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const seedScriptPath = fileURLToPath(
  new URL("../scripts/seed-project.js", import.meta.url),
);
const projectStoreUrl = new URL("../src/project-store.js", import.meta.url).href;
const runtimeExamplePath = fileURLToPath(
  new URL("../config/runtime.example.json", import.meta.url),
);
const projectExamplePath = fileURLToPath(
  new URL("../examples/pm-skill-project.json", import.meta.url),
);

const temporaryDirectories = new Set();
after(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

function freshDirectory(prefix = "pm-project-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.add(directory);
  return directory;
}

function freshProject(prefix) {
  const parent = freshDirectory(prefix);
  const project = join(parent, "project");
  mkdirSync(project);
  return project;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function assertThrowsWithout(errorCode, secret, operation) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, errorCode);
    assert.equal(String(error?.message).includes(secret), false);
    return true;
  });
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "acceptance-tester",
    reason: "exercise the published project contract",
    changes,
    ...overrides,
  };
}

function runNode(scriptPath, args, options = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 15000,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function runCli(args, options) {
  return runNode(projectCliPath, args, options);
}

function runSeed(args, options) {
  return runNode(seedScriptPath, args, options);
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function assertCliFailure(result, code) {
  assert.notEqual(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function runtimeCandidate() {
  return JSON.parse(readFileSync(runtimeExamplePath, "utf8"));
}

function ownedTables(db) {
  return db
    .prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table' AND name LIKE 'pm_project_%'
      ORDER BY name
    `)
    .all()
    .map(({ name }) => name);
}

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function tableCounts(db) {
  return new Map(
    ownedTables(db).map((name) => [
      name,
      db.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(name)}`).get()
        .count,
    ]),
  );
}

function findSchemaTable(db) {
  const candidates = ownedTables(db).filter((name) =>
    db
      .prepare(`PRAGMA table_info(${quoteIdentifier(name)})`)
      .all()
      .some(({ name: column }) => column === "version"),
  );
  assert.equal(candidates.length, 1, "expected one owned schema-version table");
  return candidates[0];
}

function assertAllStringsAtMost(value, maximum, path = "brief") {
  if (typeof value === "string") {
    assert.ok(value.length <= maximum, `${path} exceeded ${maximum} characters`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      assertAllStringsAtMost(entry, maximum, `${path}[${index}]`),
    );
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      assertAllStringsAtMost(entry, maximum, `${path}.${key}`);
    }
  }
}

function assertExactObjectKeys(value, expected, path) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${path} contains an unexpected field`,
  );
}

function assertBriefHasNoDerivedProgressFields(brief) {
  assertExactObjectKeys(
    brief,
    ["project", "counts", "facts", "nodes", "nextQuestion", "truncated"],
    "brief",
  );
  assertExactObjectKeys(
    brief.project,
    ["id", "name", "objective", "revision"],
    "brief.project",
  );
  assertExactObjectKeys(
    brief.counts,
    [
      "inputs",
      "facts",
      "nodes",
      "openQuestions",
      "answeredQuestions",
      "nodesByState",
    ],
    "brief.counts",
  );
  assertExactObjectKeys(
    brief.counts.nodesByState,
    ["planned", "in_progress", "blocked", "done", "cancelled"],
    "brief.counts.nodesByState",
  );
  brief.facts.forEach((fact, index) =>
    assertExactObjectKeys(
      fact,
      ["key", "value", "certainty", "inputId"],
      `brief.facts[${index}]`,
    ),
  );
  brief.nodes.forEach((node, index) =>
    assertExactObjectKeys(
      node,
      ["id", "title", "parentId", "state"],
      `brief.nodes[${index}]`,
    ),
  );
  if (brief.nextQuestion !== null) {
    assertExactObjectKeys(
      brief.nextQuestion,
      ["id", "text", "inputId", "state", "answerInputId", "decision"],
      "brief.nextQuestion",
    );
  }
}

function withOneShotPrepareInjection(matches, inject, operation) {
  const originalPrepare = DatabaseSync.prototype.prepare;
  let injected = false;
  DatabaseSync.prototype.prepare = function prepareWithInjection(sql, ...args) {
    if (!injected && matches(String(sql))) {
      injected = true;
      DatabaseSync.prototype.prepare = originalPrepare;
      inject();
    }
    return Reflect.apply(originalPrepare, this, [sql, ...args]);
  };
  try {
    const result = operation();
    assert.equal(injected, true, "expected the SELECT-boundary injection to run");
    return result;
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
  }
}

function enableWal(projectDir) {
  const db = new DatabaseSync(projectDatabasePath(projectDir));
  try {
    const result = db.prepare("PRAGMA journal_mode = WAL").get();
    assert.equal(String(result.journal_mode).toLowerCase(), "wal");
  } finally {
    db.close();
  }
}

function concurrentApplier(projectDir, index) {
  const script = `
    import { ProjectStore } from ${JSON.stringify(projectStoreUrl)};
    const store = new ProjectStore(process.env.PM_PROJECT_DIR);
    process.send({ type: "ready" });
    process.once("message", () => {
      try {
        const result = store.apply(JSON.parse(process.env.PM_PROJECT_BATCH));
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
  const value = batch(1, [
    {
      op: "input.add",
      id: `U-PROCESS-${index}`,
      kind: "observation",
      text: `worker ${index}`,
      source: "acceptance concurrency test",
    },
  ]);
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      PM_PROJECT_DIR: projectDir,
      PM_PROJECT_BATCH: JSON.stringify(value),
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
  child.on("exit", (code) => {
    if (!reported) {
      const error = new Error(
        `concurrent worker exited before reporting (${code}): ${stderr}`,
      );
      readyReject(error);
      resultReject(error);
    }
  });
  ready.catch(() => {});
  result.catch(() => {});
  return { child, ready, result };
}

test("project and batch validation are strict, normalized, detached, and do not disclose rejected values", () => {
  const project = { name: "  Demo  ", objective: "  Ship safely  " };
  const validatedProject = validateProject(project);
  assert.deepEqual(validatedProject, { name: "Demo", objective: "Ship safely" });
  assert.notEqual(validatedProject, project);

  const originalText = "  preserve this input exactly  \n";
  const candidate = batch(1, [
    {
      op: "input.add",
      id: "U-001",
      kind: "user",
      text: originalText,
      source: "  conversation line 1  ",
    },
    {
      op: "node.add",
      id: "N-001",
      title: "  First node  ",
      questionIds: [],
    },
  ]);
  const validated = validateBatch(candidate);
  assert.notEqual(validated, candidate);
  assert.notEqual(validated.changes, candidate.changes);
  assert.notEqual(validated.changes[0], candidate.changes[0]);
  assert.equal(validated.changes[0].text, originalText);
  candidate.changes[1].questionIds.push("Q-MUTATED");
  assert.deepEqual(validated.changes[1].questionIds, []);

  const secret = "secret-value-MUST-NOT-BE-ECHOED";
  for (const invalid of [
    { ...project, token: secret },
    { name: " ", objective: secret },
    { ...batch(1, []), token: secret },
    batch(1, [{ op: "input.update", id: "U-001", text: secret }]),
    batch(1, [
      {
        op: "input.add",
        id: "bad id",
        kind: "user",
        text: secret,
        source: "source",
      },
    ]),
  ]) {
    const operation = Object.hasOwn(invalid, "name")
      ? () => validateProject(invalid)
      : () => validateBatch(invalid);
    assertThrowsWithout("INVALID_ARGUMENT", secret, operation);
  }

  const inherited = Object.create({ unexpected: secret });
  inherited.name = "demo";
  inherited.objective = "objective";
  assertThrowsWithout("INVALID_ARGUMENT", secret, () => validateProject(inherited));
});

test("sparse or exotic changes/questionIds arrays are rejected without getters, revisions, or audit changes", () => {
  const validChange = () => ({
    op: "node.add",
    id: "N-001",
    title: "must never be applied",
  });
  const arrayCases = [
    {
      name: "sparse changes",
      make() {
        return { value: batch(1, new Array(1)), getterCalls: () => 0 };
      },
    },
    {
      name: "changes with an extra own property",
      make() {
        const changes = [validChange()];
        changes.extra = true;
        return { value: batch(1, changes), getterCalls: () => 0 };
      },
    },
    {
      name: "changes with a Symbol property",
      make() {
        const changes = [validChange()];
        changes[Symbol("extra")] = true;
        return { value: batch(1, changes), getterCalls: () => 0 };
      },
    },
    {
      name: "changes with an accessor index",
      make() {
        let calls = 0;
        const changes = [];
        Object.defineProperty(changes, "0", {
          enumerable: true,
          get() {
            calls += 1;
            return validChange();
          },
        });
        return { value: batch(1, changes), getterCalls: () => calls };
      },
    },
    {
      name: "sparse questionIds",
      make() {
        return {
          value: batch(1, [{ ...validChange(), questionIds: new Array(1) }]),
          getterCalls: () => 0,
        };
      },
    },
    {
      name: "questionIds with an extra own property",
      make() {
        const questionIds = [];
        questionIds.extra = true;
        return {
          value: batch(1, [{ ...validChange(), questionIds }]),
          getterCalls: () => 0,
        };
      },
    },
    {
      name: "questionIds with a Symbol property",
      make() {
        const questionIds = [];
        questionIds[Symbol("extra")] = true;
        return {
          value: batch(1, [{ ...validChange(), questionIds }]),
          getterCalls: () => 0,
        };
      },
    },
    {
      name: "questionIds with an accessor index",
      make() {
        let calls = 0;
        const questionIds = [];
        Object.defineProperty(questionIds, "0", {
          enumerable: true,
          get() {
            calls += 1;
            return "Q-001";
          },
        });
        return {
          value: batch(1, [{ ...validChange(), questionIds }]),
          getterCalls: () => calls,
        };
      },
    },
  ];

  for (const arrayCase of arrayCases) {
    const validationCandidate = arrayCase.make();
    assert.throws(
      () => validateBatch(validationCandidate.value),
      expectCode("INVALID_ARGUMENT"),
      arrayCase.name,
    );
    assert.equal(
      validationCandidate.getterCalls(),
      0,
      `${arrayCase.name} validation must not invoke getters`,
    );

    const project = freshProject("pm-project-array-shape-");
    ProjectStore.initialize(project, {
      name: "array shape rejection",
      objective: arrayCase.name,
    });
    const store = new ProjectStore(project);
    try {
      const beforeInfo = store.info();
      const beforeHistory = store.history();
      const applyCandidate = arrayCase.make();
      assert.throws(
        () => store.apply(applyCandidate.value),
        expectCode("INVALID_ARGUMENT"),
        arrayCase.name,
      );
      assert.equal(
        applyCandidate.getterCalls(),
        0,
        `${arrayCase.name} apply must not invoke getters`,
      );
      assert.deepEqual(store.info(), beforeInfo, `${arrayCase.name} changed revision`);
      assert.deepEqual(
        store.history(),
        beforeHistory,
        `${arrayCase.name} changed audit history`,
      );
      assert.deepEqual(store.tree(), [], `${arrayCase.name} changed project data`);
    } finally {
      store.close();
    }
  }
});

test("path resolution and read operations never create a project; initialize validates first and close is idempotent", () => {
  const parent = freshDirectory();
  const project = join(parent, "existing project");
  mkdirSync(project);
  const expectedDbPath = join(realpathSync(project), ".pm", "project.sqlite");

  assert.equal(projectDatabasePath(project), expectedDbPath);
  assert.equal(existsSync(join(project, ".pm")), false);
  assert.throws(() => new ProjectStore(project), expectCode("NOT_INITIALIZED"));
  assert.equal(existsSync(join(project, ".pm")), false);

  const missing = join(parent, "missing");
  assert.throws(() => projectDatabasePath(missing), expectCode("INVALID_ARGUMENT"));
  assert.equal(existsSync(missing), false);

  assert.throws(
    () => ProjectStore.initialize(project, { name: " ", objective: "valid" }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(existsSync(join(project, ".pm")), false);

  const initialized = ProjectStore.initialize(project, {
    name: "  Demo Project  ",
    objective: "  Demonstrate initialization  ",
  });
  assert.equal(initialized.name, "Demo Project");
  assert.equal(initialized.objective, "Demonstrate initialization");
  assert.equal(initialized.revision, 1);
  assert.equal(initialized.dbPath, expectedDbPath);
  assert.match(initialized.id, /^[0-9a-f-]{20,}$/i);
  assert.equal(new Date(initialized.createdAt).toISOString(), initialized.createdAt);
  assert.equal(new Date(initialized.updatedAt).toISOString(), initialized.updatedAt);

  assert.throws(
    () => ProjectStore.initialize(project, { name: "Reset", objective: "No" }),
    expectCode("ALREADY_INITIALIZED"),
  );
  const store = new ProjectStore(project);
  assert.deepEqual(store.info(), initialized);
  store.close();
  store.close();
  for (const operation of [
    () => store.info(),
    () => store.tree(),
    () => store.nextQuestion(),
    () => store.brief(),
    () => store.history(),
    () => store.input("U-001"),
    () => store.apply(batch(1, [{ op: "project.update", patch: { name: "x" } }])),
  ]) {
    assert.throws(operation, expectCode("CLOSED"));
  }
});

test("projects are physically isolated while whole-project and database-only copies remain portable", () => {
  const parent = freshDirectory();
  const firstDir = join(parent, "first");
  const secondDir = join(parent, "second");
  mkdirSync(firstDir);
  mkdirSync(secondDir);
  const firstInfo = ProjectStore.initialize(firstDir, {
    name: "First",
    objective: "isolated first project",
  });
  const secondInfo = ProjectStore.initialize(secondDir, {
    name: "Second",
    objective: "isolated second project",
  });
  assert.notEqual(firstInfo.id, secondInfo.id);
  assert.notEqual(firstInfo.dbPath, secondInfo.dbPath);

  const first = new ProjectStore(firstDir);
  first.apply(
    batch(1, [
      {
        op: "input.add",
        id: "U-FIRST",
        kind: "user",
        text: "only in first",
        source: "first source",
      },
    ]),
  );
  first.close();
  const second = new ProjectStore(secondDir);
  assert.throws(() => second.input("U-FIRST"), expectCode("NOT_FOUND"));
  assert.equal(second.info().revision, 1);
  second.close();

  const wholeCopy = join(parent, "whole-copy");
  cpSync(firstDir, wholeCopy, { recursive: true });
  const wholeStore = new ProjectStore(wholeCopy);
  assert.equal(wholeStore.info().id, firstInfo.id);
  assert.equal(wholeStore.info().dbPath, projectDatabasePath(wholeCopy));
  assert.equal(wholeStore.input("U-FIRST").text, "only in first");
  wholeStore.close();

  const databaseCopy = join(parent, "database-copy");
  mkdirSync(join(databaseCopy, ".pm"), { recursive: true });
  cpSync(projectDatabasePath(firstDir), join(databaseCopy, ".pm", "project.sqlite"));
  const copiedStore = new ProjectStore(databaseCopy);
  assert.equal(copiedStore.info().id, firstInfo.id);
  assert.equal(copiedStore.info().dbPath, projectDatabasePath(databaseCopy));
  copiedStore.close();

  const alias = join(parent, "root-alias");
  symlinkSync(firstDir, alias, "dir");
  assert.equal(projectDatabasePath(alias), projectDatabasePath(firstDir));
  const aliasStore = new ProjectStore(alias);
  assert.equal(aliasStore.info().id, firstInfo.id);
  aliasStore.close();
});

test("symbolic .pm/database paths and hard-linked databases are rejected", () => {
  const parent = freshDirectory();

  const symlinkedPmProject = join(parent, "symlinked-pm-project");
  const externalPm = join(parent, "external-pm");
  mkdirSync(symlinkedPmProject);
  mkdirSync(externalPm);
  symlinkSync(externalPm, join(symlinkedPmProject, ".pm"), "dir");
  assert.throws(
    () =>
      ProjectStore.initialize(symlinkedPmProject, {
        name: "unsafe",
        objective: "must reject symlinked .pm",
      }),
    expectCode("UNSAFE_PROJECT_PATH"),
  );

  const source = join(parent, "source");
  mkdirSync(source);
  ProjectStore.initialize(source, { name: "source", objective: "safe source" });
  const sourceDb = projectDatabasePath(source);

  const symlinkedDbProject = join(parent, "symlinked-db-project");
  mkdirSync(join(symlinkedDbProject, ".pm"), { recursive: true });
  symlinkSync(sourceDb, join(symlinkedDbProject, ".pm", "project.sqlite"));
  assert.throws(
    () => new ProjectStore(symlinkedDbProject),
    expectCode("UNSAFE_PROJECT_PATH"),
  );

  const extraLink = join(parent, "second-hard-link.sqlite");
  linkSync(sourceDb, extraLink);
  assert.throws(() => new ProjectStore(source), expectCode("UNSAFE_PROJECT_PATH"));
  unlinkSync(extraLink);
  const safeAgain = new ProjectStore(source);
  safeAgain.close();
});

test("project initialization and mutations preserve runtime and unrelated tables in the shared database", () => {
  const project = freshProject();
  const dbPath = join(project, ".pm", "project.sqlite");
  const runtime = new RuntimeStore(dbPath);
  const runtimeProfile = runtime.propose(runtimeCandidate());
  runtime.close();

  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE unrelated_application_data (value TEXT NOT NULL)");
  db.prepare("INSERT INTO unrelated_application_data (value) VALUES (?)").run(
    "keep-me",
  );
  db.close();

  const info = ProjectStore.initialize(project, {
    name: "shared database",
    objective: "preserve independently owned tables",
  });
  const store = new ProjectStore(project);
  store.apply(
    batch(1, [
      { op: "project.update", patch: { objective: "updated project only" } },
    ]),
  );
  store.close();

  const verifyRuntime = new RuntimeStore(dbPath);
  assert.deepEqual(verifyRuntime.get(), runtimeProfile);
  assert.equal(verifyRuntime.history().length, 1);
  verifyRuntime.close();

  const verifyDb = new DatabaseSync(dbPath);
  assert.equal(
    verifyDb.prepare("SELECT value FROM unrelated_application_data").get().value,
    "keep-me",
  );
  assert.ok(
    verifyDb
      .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name LIKE 'pm_runtime_%'")
      .get().count >= 3,
  );
  verifyDb.close();
  const finalStore = new ProjectStore(project);
  assert.equal(info.id, finalStore.info().id);
  finalStore.close();
});

test("raw inputs are exact and immutable, and fact certainty enforces user versus observation provenance", () => {
  const project = freshProject();
  ProjectStore.initialize(project, { name: "sources", objective: "source gates" });
  const store = new ProjectStore(project);
  const exact = "  user original text\nwith trailing space  ";
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-001",
          kind: "user",
          text: exact,
          source: "dialogue 1",
        },
        {
          op: "input.add",
          id: "O-001",
          kind: "observation",
          text: "observed output",
          source: "test command",
        },
        {
          op: "fact.set",
          key: "confirmed.fact",
          value: "user decided",
          certainty: "confirmed",
          inputId: "U-001",
        },
        {
          op: "fact.set",
          key: "observed.fact",
          value: "tool showed",
          certainty: "observed",
          inputId: "O-001",
        },
        {
          op: "fact.set",
          key: "proposed.fact",
          value: "not yet decided",
          certainty: "proposed",
          inputId: null,
        },
      ]),
    );
    assert.deepEqual(store.input("U-001"), {
      id: "U-001",
      kind: "user",
      text: exact,
      source: "dialogue 1",
    });

    const before = store.info().revision;
    for (const invalidChange of [
      {
        op: "input.add",
        id: "U-001",
        kind: "user",
        text: "replacement",
        source: "overwrite attempt",
      },
      {
        op: "fact.set",
        key: "bad.confirmed",
        value: "wrong source",
        certainty: "confirmed",
        inputId: "O-001",
      },
      {
        op: "fact.set",
        key: "bad.observed",
        value: "wrong source",
        certainty: "observed",
        inputId: "U-001",
      },
    ]) {
      assert.throws(
        () => store.apply(batch(before, [invalidChange])),
        (error) => ["CONFLICT", "INVALID_STATE"].includes(error?.code),
      );
      assert.equal(store.info().revision, before);
    }
    assert.equal(store.input("U-001").text, exact);
  } finally {
    store.close();
  }
});

test("clarifications are returned one at a time in creation order and only user inputs can answer them", () => {
  const project = freshProject();
  ProjectStore.initialize(project, {
    name: "questions",
    objective: "clarification ordering and gates",
  });
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-ANSWER",
          kind: "user",
          text: "human answer",
          source: "dialogue",
        },
        {
          op: "input.add",
          id: "O-ANSWER",
          kind: "observation",
          text: "tool guess",
          source: "tool",
        },
        {
          op: "question.add",
          id: "Q-Z",
          text: "created first despite its id",
          inputId: "U-ANSWER",
        },
        {
          op: "question.add",
          id: "Q-A",
          text: "created second",
          inputId: "U-ANSWER",
        },
      ]),
    );
    assert.deepEqual(store.nextQuestion(), {
      id: "Q-Z",
      text: "created first despite its id",
      inputId: "U-ANSWER",
      state: "open",
      answerInputId: null,
      decision: null,
    });

    assert.throws(
      () =>
        store.apply(
          batch(2, [
            {
              op: "question.answer",
              id: "Q-Z",
              answerInputId: "O-ANSWER",
              decision: "observation must not count as confirmation",
            },
          ]),
        ),
      expectCode("INVALID_STATE"),
    );
    assert.equal(store.info().revision, 2);

    store.apply(
      batch(2, [
        {
          op: "question.answer",
          id: "Q-Z",
          answerInputId: "U-ANSWER",
          decision: "accepted human decision",
        },
      ]),
    );
    assert.equal(store.nextQuestion().id, "Q-A");
    assert.throws(
      () =>
        store.apply(
          batch(3, [
            {
              op: "question.answer",
              id: "Q-Z",
              answerInputId: "U-ANSWER",
              decision: "cannot answer twice",
            },
          ]),
        ),
      expectCode("INVALID_STATE"),
    );
  } finally {
    store.close();
  }
});

test("tree queries are deterministic, support reparenting, and reject missing parents and cycles atomically", () => {
  const project = freshProject();
  ProjectStore.initialize(project, { name: "tree", objective: "tree invariants" });
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        { op: "node.add", id: "N-B", title: "root B" },
        { op: "node.add", id: "N-A", title: "root A" },
        { op: "node.add", id: "N-C", title: "child C", parentId: "N-A" },
      ]),
    );
    assert.deepEqual(
      store.tree().map(({ id }) => id),
      ["N-A", "N-B"],
    );
    assert.deepEqual(
      store.tree({ rootId: "N-A" })[0].children.map(({ id }) => id),
      ["N-C"],
    );

    store.apply(
      batch(2, [
        { op: "node.update", id: "N-C", patch: { parentId: "N-B" } },
      ]),
    );
    assert.deepEqual(store.tree({ rootId: "N-A" })[0].children, []);
    assert.equal(store.tree({ rootId: "N-B" })[0].children[0].id, "N-C");

    assert.throws(
      () =>
        store.apply(
          batch(3, [
            { op: "node.update", id: "N-B", patch: { parentId: "N-C" } },
          ]),
        ),
      expectCode("TREE_CYCLE"),
    );
    assert.equal(store.info().revision, 3);
    assert.equal(store.tree({ rootId: "N-B" })[0].children[0].id, "N-C");

    assert.throws(
      () =>
        store.apply(
          batch(3, [
            {
              op: "node.add",
              id: "N-ORPHAN",
              title: "must not persist",
              parentId: "N-MISSING",
            },
          ]),
        ),
      expectCode("NOT_FOUND"),
    );
    assert.throws(() => store.tree({ rootId: "N-ORPHAN" }), expectCode("NOT_FOUND"));
    assert.throws(() => store.tree({ rootId: "N-MISSING" }), expectCode("NOT_FOUND"));
  } finally {
    store.close();
  }
});

test("node state transitions require acceptance, evidence, answered questions, and compatible descendant states", () => {
  const project = freshProject();
  ProjectStore.initialize(project, {
    name: "state gates",
    objective: "completion must be evidenced",
  });
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-001",
          kind: "user",
          text: "answer",
          source: "dialogue",
        },
        { op: "question.add", id: "Q-001", text: "decide?", inputId: "U-001" },
        { op: "node.add", id: "N-PARENT", title: "parent" },
        {
          op: "node.add",
          id: "N-CHILD",
          title: "child",
          parentId: "N-PARENT",
          questionIds: ["Q-001"],
        },
        {
          op: "node.add",
          id: "N-GRANDCHILD",
          title: "grandchild",
          parentId: "N-CHILD",
        },
      ]),
    );

    assert.throws(
      () =>
        store.apply(
          batch(2, [
            {
              op: "node.update",
              id: "N-CHILD",
              patch: { state: "in_progress", acceptance: "clear" },
            },
          ]),
        ),
      expectCode("INVALID_STATE"),
    );

    store.apply(
      batch(2, [
        {
          op: "question.answer",
          id: "Q-001",
          answerInputId: "U-001",
          decision: "proceed",
        },
        {
          op: "node.update",
          id: "N-CHILD",
          patch: { state: "in_progress", acceptance: "clear acceptance" },
        },
      ]),
    );

    assert.throws(
      () =>
        store.apply(
          batch(3, [
            { op: "node.update", id: "N-CHILD", patch: { state: "done" } },
          ]),
        ),
      expectCode("INVALID_STATE"),
    );
    assert.throws(
      () =>
        store.apply(
          batch(3, [
            {
              op: "node.update",
              id: "N-CHILD",
              patch: { state: "done", evidence: "child evidence" },
            },
          ]),
        ),
      expectCode("INVALID_STATE"),
    );

    store.apply(
      batch(3, [
        {
          op: "node.update",
          id: "N-CHILD",
          patch: { state: "done", evidence: "child evidence" },
        },
        {
          op: "node.update",
          id: "N-GRANDCHILD",
          patch: {
            state: "done",
            acceptance: "grandchild acceptance",
            evidence: "grandchild evidence",
          },
        },
      ]),
    );

    assert.throws(
      () =>
        store.apply(
          batch(4, [
            {
              op: "node.update",
              id: "N-GRANDCHILD",
              patch: { state: "planned" },
            },
          ]),
        ),
      expectCode("INVALID_STATE"),
    );
    store.apply(
      batch(4, [
        { op: "node.update", id: "N-CHILD", patch: { state: "planned" } },
        {
          op: "node.update",
          id: "N-GRANDCHILD",
          patch: { state: "planned" },
        },
      ]),
    );
    assert.equal(store.tree({ rootId: "N-CHILD" })[0].state, "planned");
    assert.equal(
      store.tree({ rootId: "N-GRANDCHILD" })[0].state,
      "planned",
    );
  } finally {
    store.close();
  }
});

test("failed batches and stale revisions are atomic, while successful batches increment revision once and audit full changes", () => {
  const project = freshProject();
  ProjectStore.initialize(project, { name: "atomic", objective: "batch atomicity" });
  const first = new ProjectStore(project);
  const second = new ProjectStore(project);
  try {
    const initialHistory = first.history();
    assert.equal(initialHistory.length, 1);
    assert.equal(initialHistory[0].revision, 1);

    assert.throws(
      () =>
        first.apply(
          batch(1, [
            {
              op: "input.add",
              id: "U-ROLLBACK",
              kind: "user",
              text: "must roll back",
              source: "atomicity test",
            },
            {
              op: "node.add",
              id: "N-ROLLBACK",
              title: "missing reference",
              inputId: "U-MISSING",
            },
          ]),
        ),
      expectCode("NOT_FOUND"),
    );
    assert.equal(first.info().revision, 1);
    assert.equal(first.history().length, 1);
    assert.throws(() => first.input("U-ROLLBACK"), expectCode("NOT_FOUND"));

    const changes = [
      {
        op: "input.add",
        id: "U-SUCCESS",
        kind: "user",
        text: "  exact audited text  ",
        source: "audit source",
      },
      { op: "node.add", id: "N-SUCCESS", title: "Audited node", inputId: "U-SUCCESS" },
    ];
    assert.deepEqual(first.apply(batch(1, changes)), { revision: 2, applied: 2 });
    assert.equal(first.info().revision, 2);
    const history = first.history();
    assert.equal(history.length, 2);
    assert.equal(history[1].revision, 2);
    assert.equal(history[1].actor, "acceptance-tester");
    assert.equal(history[1].reason, "exercise the published project contract");
    assert.equal(history[1].changes.length, 2);
    assert.equal(history[1].changes[0].text, "  exact audited text  ");

    assert.throws(
      () => second.apply(batch(1, [{ op: "project.update", patch: { name: "stale" } }])),
      expectCode("STALE_REVISION"),
    );
    assert.equal(second.info().name, "atomic");
    assert.equal(second.history().length, 2);
  } finally {
    first.close();
    second.close();
  }
});

test("an injected audit insert failure rolls back the associated project mutation", () => {
  const project = freshProject();
  ProjectStore.initialize(project, {
    name: "audit rollback",
    objective: "identify audit table without assuming its columns",
  });
  const store = new ProjectStore(project);
  store.apply(
    batch(1, [
      { op: "project.update", patch: { objective: "successful baseline update" } },
    ]),
  );
  store.close();

  const dbPath = projectDatabasePath(project);
  const db = new DatabaseSync(dbPath);
  const afterSuccessfulApply = tableCounts(db);

  // Deliberate, narrow fault injection: a project.update changes only metadata
  // plus its audit event. The owned table with two rows is identified by observed
  // row-count behavior, not by a private table or column name.
  const auditCandidates = [...afterSuccessfulApply].filter(([, count]) => count === 2);
  assert.equal(auditCandidates.length, 1, "expected one append-only audit table");
  const auditTable = auditCandidates[0][0];
  db.exec(`
    CREATE TRIGGER pm_project_acceptance_fail_audit
    BEFORE INSERT ON ${quoteIdentifier(auditTable)}
    BEGIN
      SELECT RAISE(ABORT, 'forced acceptance audit failure');
    END
  `);
  db.close();

  const injected = new ProjectStore(project);
  try {
    const before = injected.info();
    const historyBefore = injected.history();
    assert.throws(() =>
      injected.apply(
        batch(before.revision, [
          { op: "project.update", patch: { name: "must-not-commit" } },
        ]),
      ),
    );
    assert.deepEqual(injected.info(), before);
    assert.deepEqual(injected.history(), historyBefore);
  } finally {
    injected.close();
  }
});

test(
  "separate processes competing on one expected revision produce one commit and only stale losers",
  { timeout: 15000 },
  async (t) => {
    const project = freshProject();
    ProjectStore.initialize(project, {
      name: "concurrency",
      objective: "cross-process revision serialization",
    });
    const workers = Array.from({ length: 5 }, (_, index) =>
      concurrentApplier(project, index + 1),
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
    assert.deepEqual(successes[0].result, { revision: 2, applied: 1 });
    assert.equal(failures.length, 4);
    assert.deepEqual(new Set(failures.map(({ code }) => code)), new Set(["STALE_REVISION"]));

    const verify = new ProjectStore(project);
    try {
      assert.equal(verify.info().revision, 2);
      assert.equal(verify.history().length, 2);
      assert.equal(verify.brief().counts.inputs, 1);
    } finally {
      verify.close();
    }
  },
);

test("brief and tree each use one old WAL snapshot when a writer commits between their SELECTs", () => {
  const briefProject = freshProject("pm-project-brief-snapshot-");
  ProjectStore.initialize(briefProject, {
    name: "brief snapshot",
    objective: "return one coherent database version",
  });
  enableWal(briefProject);
  const briefReader = new ProjectStore(briefProject);
  const briefWriter = new ProjectStore(briefProject);
  try {
    const result = withOneShotPrepareInjection(
      (sql) => /SUM\s*\(\s*CASE\s+WHEN\s+state/i.test(sql),
      () => {
        assert.deepEqual(
          briefWriter.apply(
            batch(1, [
              {
                op: "input.add",
                id: "U-AFTER-SNAPSHOT",
                kind: "observation",
                text: "committed after the brief snapshot began",
                source: "deterministic WAL injection",
              },
              {
                op: "ledger.add",
                id: "ISSUE-AFTER-SNAPSHOT",
                kind: "issue",
                title: "must stay outside the old brief snapshot",
                inputId: "U-AFTER-SNAPSHOT",
              },
            ]),
          ),
          { revision: 2, applied: 2 },
        );
      },
      () => briefReader.brief(),
    );
    assert.equal(result.project.revision, 1);
    assert.equal(result.counts.inputs, 0);
    assert.deepEqual(result.facts, []);
    assert.deepEqual(result.nodes, []);
    assert.equal(Object.hasOwn(result, "openRecords"), false);
    assert.equal(briefWriter.info().revision, 2);
    assert.equal(briefWriter.input("U-AFTER-SNAPSHOT").kind, "observation");
  } finally {
    briefReader.close();
    briefWriter.close();
  }

  const treeProject = freshProject("pm-project-tree-snapshot-");
  ProjectStore.initialize(treeProject, {
    name: "tree snapshot",
    objective: "keep node relationship and node rows on one snapshot",
  });
  const setup = new ProjectStore(treeProject);
  setup.apply(
    batch(1, [{ op: "node.add", id: "N-OLD", title: "old snapshot node" }]),
  );
  setup.close();
  enableWal(treeProject);
  const treeReader = new ProjectStore(treeProject);
  const treeWriter = new ProjectStore(treeProject);
  try {
    const result = withOneShotPrepareInjection(
      (sql) =>
        /SELECT\s+id\s*,\s*parent_id\s*,\s*title[\s\S]*FROM\s+pm_project_nodes/i.test(
          sql,
        ),
      () => {
        assert.deepEqual(
          treeWriter.apply(
            batch(2, [
              {
                op: "node.add",
                id: "N-NEW",
                title: "committed between tree SELECTs",
              },
            ]),
          ),
          { revision: 3, applied: 1 },
        );
      },
      () => treeReader.tree(),
    );
    assert.deepEqual(result.map(({ id }) => id), ["N-OLD"]);
    assert.deepEqual(result[0].questionIds, []);
    assert.equal(treeWriter.info().revision, 3);
    assert.deepEqual(
      treeWriter.tree().map(({ id }) => id),
      ["N-NEW", "N-OLD"],
    );
  } finally {
    treeReader.close();
    treeWriter.close();
  }
});

test("briefs are deterministic, bounded, explicitly truncated, and contain no derived progress fields", () => {
  const project = freshProject();
  ProjectStore.initialize(project, {
    name: `Brief ${"N".repeat(180)}`,
    objective: `User said progress is 75%. ${"O".repeat(500)}`,
  });
  const store = new ProjectStore(project);
  const rawSentinel = `RAW-INPUT-ONLY-${"S".repeat(500)}`;
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-LONG",
          kind: "user",
          text: rawSentinel,
          source: "dialogue",
        },
        { op: "fact.set", key: "fact.z", value: "Z".repeat(300), certainty: "confirmed", inputId: "U-LONG" },
        { op: "fact.set", key: "fact.a", value: "A".repeat(300), certainty: "confirmed", inputId: "U-LONG" },
        { op: "fact.set", key: "fact.m", value: "M".repeat(300), certainty: "confirmed", inputId: "U-LONG" },
        { op: "question.add", id: "Q-LONG", text: "Q".repeat(500), inputId: "U-LONG" },
        { op: "node.add", id: "N-Z", title: "Z".repeat(280) },
        { op: "node.add", id: "N-A", title: `User wrote progress 75% ${"A".repeat(260)}` },
        { op: "node.add", id: "N-M", title: "M".repeat(280), state: "blocked", questionIds: ["Q-LONG"] },
      ]),
    );
    const brief = store.brief({ limit: 2 });
    assert.equal(brief.truncated, true);
    assert.deepEqual(brief.facts.map(({ key }) => key), ["fact.a", "fact.m"]);
    assert.deepEqual(brief.nodes.map(({ id }) => id), ["N-M", "N-A"]);
    assert.equal(brief.counts.inputs, 1);
    assert.equal(brief.counts.facts, 3);
    assert.equal(brief.counts.nodes, 3);
    assert.equal(brief.counts.openQuestions, 1);
    assert.equal(brief.counts.answeredQuestions, 0);
    assert.deepEqual(brief.counts.nodesByState, {
      planned: 2,
      in_progress: 0,
      blocked: 1,
      done: 0,
      cancelled: 0,
    });
    assert.equal(brief.nextQuestion.id, "Q-LONG");
    assertAllStringsAtMost(brief, 240);
    assert.match(brief.project.objective, /^User said progress is 75%\./);
    assert.match(brief.nodes[1].title, /^User wrote progress 75%/);
    assertBriefHasNoDerivedProgressFields(brief);

    const serialized = JSON.stringify(brief);
    assert.equal(serialized.includes(rawSentinel), false);
    assert.equal(Object.hasOwn(brief, "history"), false);

    for (const invalid of [undefined, null, [], { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { extra: 1 }]) {
      if (invalid === undefined) continue;
      assert.throws(() => store.brief(invalid), expectCode("INVALID_ARGUMENT"));
    }
  } finally {
    store.close();
  }
});

test("history pagination validates arguments and a future project schema is rejected without downgrade or unrelated damage", () => {
  const project = freshProject();
  ProjectStore.initialize(project, { name: "schema", objective: "schema guard" });
  const store = new ProjectStore(project);
  store.apply(batch(1, [{ op: "project.update", patch: { name: "schema 2" } }]));
  assert.deepEqual(store.history({ after: 1, limit: 1 }).map(({ revision }) => revision), [2]);
  for (const invalid of [null, [], { after: -1 }, { after: 1.2 }, { limit: 0 }, { limit: 51 }, { extra: 1 }]) {
    assert.throws(() => store.history(invalid), expectCode("INVALID_ARGUMENT"));
  }
  store.close();

  const dbPath = projectDatabasePath(project);
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE unrelated_schema_guard (value TEXT NOT NULL)");
  db.prepare("INSERT INTO unrelated_schema_guard (value) VALUES (?)").run("keep-me");
  const schemaTable = findSchemaTable(db);
  db.prepare(`UPDATE ${quoteIdentifier(schemaTable)} SET version = 99`).run();
  db.close();

  assert.throws(
    () => new ProjectStore(project),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  const verify = new DatabaseSync(dbPath);
  assert.equal(
    verify.prepare(`SELECT version FROM ${quoteIdentifier(schemaTable)}`).get().version,
    99,
  );
  assert.equal(
    verify.prepare("SELECT value FROM unrelated_schema_guard").get().value,
    "keep-me",
  );
  verify.close();
});

test("CLI help and strict parsing have no database side effects", () => {
  const project = freshProject();
  for (const args of [["--help"], ["help"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const payload = parseSingleJsonLine(result.stdout);
    assert.equal(typeof payload.usage, "string");
    assert.equal(typeof payload.commands.init, "string");
  }
  assert.equal(existsSync(join(project, ".pm")), false);

  const cases = [
    [],
    ["unknown"],
    ["constructor"],
    ["toString"],
    ["__proto__"],
    ["info", "--project"],
    ["info", "--project", project, "extra"],
    ["info", "--project", project, "--other", "value"],
    ["info", "--project", project, "--project", project],
    ["info", "--db", join(project, "arbitrary.sqlite")],
    ["brief", "--project", project, "--limit", "01"],
    ["brief", "--project", project, "--limit", "1.0"],
    ["history", "--project", project, "--after", "-1"],
  ];
  for (const args of cases) assertCliFailure(runCli(args), "INVALID_ARGUMENT");
  assert.equal(existsSync(join(project, ".pm")), false);

  assertCliFailure(runCli(["info", "--project", project]), "NOT_INITIALIZED");
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("CLI exposes the full project flow and validates apply files before opening a database", () => {
  const project = freshProject();
  const invalidProject = freshProject();
  const parent = dirname(project);
  const applyPath = join(parent, "batch.json");
  const invalidPath = join(parent, "invalid-batch.json");
  const secret = "cli-secret-MUST-NOT-LEAK";

  writeFileSync(
    invalidPath,
    JSON.stringify({ ...batch(1, [{ op: "project.update", patch: { name: "x" } }]), token: secret }),
  );
  const invalid = runCli([
    "apply",
    "--project",
    invalidProject,
    "--file",
    invalidPath,
  ]);
  assertCliFailure(invalid, "INVALID_ARGUMENT");
  assert.equal(invalid.stderr.includes(secret), false);
  assert.equal(existsSync(join(invalidProject, ".pm")), false);

  const initialized = runCli([
    "init",
    "--project",
    project,
    "--name",
    "CLI project",
    "--objective",
    "exercise all query commands",
  ]);
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.equal(parseSingleJsonLine(initialized.stdout).revision, 1);

  writeFileSync(
    applyPath,
    JSON.stringify(
      batch(1, [
        {
          op: "input.add",
          id: "U-CLI",
          kind: "user",
          text: "CLI original",
          source: "CLI test",
        },
        { op: "question.add", id: "Q-CLI", text: "CLI question", inputId: "U-CLI" },
        { op: "node.add", id: "N-CLI", title: "CLI node", inputId: "U-CLI", questionIds: ["Q-CLI"] },
      ]),
    ),
  );
  const applied = runCli(["apply", "--project", project, "--file", applyPath]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(parseSingleJsonLine(applied.stdout), { revision: 2, applied: 3 });

  const commands = [
    { args: ["info", "--project", project], check: (value) => assert.equal(value.revision, 2) },
    { args: ["input", "--project", project, "--id", "U-CLI"], check: (value) => assert.equal(value.text, "CLI original") },
    { args: ["tree", "--project", project], check: (value) => assert.equal(value[0].id, "N-CLI") },
    { args: ["tree", "--project", project, "--root", "N-CLI"], check: (value) => assert.equal(value.length, 1) },
    { args: ["next", "--project", project], check: (value) => assert.equal(value.id, "Q-CLI") },
    { args: ["brief", "--project", project, "--limit", "10"], check: (value) => assert.equal(value.project.revision, 2) },
    { args: ["history", "--project", project, "--after", "0", "--limit", "20"], check: (value) => assert.deepEqual(value.map(({ revision }) => revision), [1, 2]) },
  ];
  for (const { args, check } of commands) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    check(parseSingleJsonLine(result.stdout));
  }
});

test("the seed script requires an explicit project, rejects unknown options, seeds the published example, and never overwrites", () => {
  const project = freshProject();
  const unknownProject = freshProject();

  assertCliFailure(runSeed([]), "INVALID_ARGUMENT");
  assertCliFailure(
    runSeed(["--project", unknownProject, "--unknown", "value"]),
    "INVALID_ARGUMENT",
  );
  assert.equal(existsSync(join(unknownProject, ".pm")), false);

  const seeded = runSeed(["--project", project], { timeout: 20000 });
  assert.equal(seeded.status, 0, seeded.stderr);
  assert.equal(seeded.stderr, "");
  const output = parseSingleJsonLine(seeded.stdout);
  assert.equal(output.project.name, "pm-skill");
  assert.equal(output.project.revision, 2);
  assert.equal(output.nextQuestion.id, "Q-003");
  assert.equal(Object.hasOwn(output, "progress"), false);
  assert.equal(Object.hasOwn(output.project, "progress"), false);

  const example = JSON.parse(readFileSync(projectExamplePath, "utf8"));
  const store = new ProjectStore(project);
  const before = store.info();
  assert.equal(store.input("U-001").text, example.batch.changes[0].text);
  assert.equal(store.tree({ rootId: "P-000" })[0].id, "P-000");
  store.close();

  const repeated = runSeed(["--project", project], { timeout: 20000 });
  assertCliFailure(repeated, "ALREADY_INITIALIZED");
  const verify = new ProjectStore(project);
  assert.deepEqual(verify.info(), before);
  verify.close();
});
