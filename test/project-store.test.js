import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { validateBatch, validateProject } from "../src/project-validation.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const seedPath = fileURLToPath(new URL("../scripts/seed-project.js", import.meta.url));

function temporaryDirectory(t, prefix = "pm-project-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "planner",
    reason: "test change",
    changes,
    ...overrides,
  };
}

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 10000,
  });
}

function parseLine(text) {
  assert.equal(text.trim().split("\n").length, 1);
  return JSON.parse(text);
}

function initialize(directory, project = { name: "Demo", objective: "Verify store" }) {
  return ProjectStore.initialize(directory, project);
}

test("project and batch validation are strict, normalized, detached, and secret-safe", () => {
  const project = { name: " Demo ", objective: " Verify " };
  const checkedProject = validateProject(project);
  assert.deepEqual(checkedProject, { name: "Demo", objective: "Verify" });
  assert.notEqual(checkedProject, project);

  const input = batch(1, [
    {
      op: "input.add",
      id: "U-001",
      kind: "user",
      text: "  exact raw text  ",
      source: " chat ",
    },
    { op: "node.add", id: "P-001", title: " Task " },
  ]);
  const checked = validateBatch(input);
  assert.equal(checked.changes[0].text, "  exact raw text  ");
  assert.equal(checked.changes[0].source, "chat");
  assert.equal(checked.changes[1].title, "Task");
  assert.deepEqual(checked.changes[1].questionIds, []);
  assert.notEqual(checked, input);
  assert.notEqual(checked.changes, input.changes);
  input.changes[1].title = "mutated";
  assert.equal(checked.changes[1].title, "Task");

  const secret = "sk-do-not-echo";
  assert.throws(
    () => validateBatch({ ...batch(1, [{ op: "bad", secret }]), secret }),
    (error) => error?.code === "INVALID_ARGUMENT" && !error.message.includes(secret),
  );
  assert.throws(() => validateProject(null), expectCode("INVALID_ARGUMENT"));
});

test("key errors name missing, required and optional keys without echoing input", () => {
  const message = (value) => {
    try {
      validateBatch(value);
    } catch (error) {
      assert.equal(error?.code, "INVALID_ARGUMENT");
      return error.message;
    }
    assert.fail("expected validation to fail");
  };
  const secretKey = "sk-key-do-not-echo";
  const secretValue = "sk-value-do-not-echo";

  assert.equal(
    message({ expectedRevision: 1, actor: "a", reason: "r", operations: [], [secretKey]: secretValue }),
    "batch has invalid keys; unexpected: 2; missing: changes; required: expectedRevision, actor, reason, changes",
  );
  assert.equal(
    message(batch(1, [{ op: "node.update", id: "P-001", state: "done", [secretKey]: secretValue }])),
    "batch.changes[0] has invalid keys; unexpected: 2; missing: patch; required: op, id, patch",
  );
  assert.equal(
    message(batch(1, [{ op: "question.answer", id: "Q-001", inputId: "U-002" }])),
    "batch.changes[0] has invalid keys; unexpected: 1; missing: answerInputId, decision; required: op, id, answerInputId, decision",
  );
  assert.equal(
    message(batch(1, [{ op: "node.add", id: "P-001", title: "t", owner: "x" }])),
    "batch.changes[0] has invalid keys; unexpected: 1; required: op, id, title; optional: parentId, description, category, state, acceptance, evidence, inputId, questionIds",
  );
  assert.equal(
    message(batch(1, [{ op: "node.update", id: "P-001", patch: { state: "done", owner: "x" } }])),
    "batch.changes[0].patch has invalid keys; unexpected: 1; optional: parentId, title, description, category, state, acceptance, evidence, inputId, questionIds",
  );
  const symbolKeyed = { op: "kind.clear", nodeId: "P-001", inputId: "U-001" };
  symbolKeyed[Symbol(secretKey)] = secretValue;
  assert.equal(message(batch(1, [symbolKeyed])), "batch.changes[0] has invalid properties");

  const opMessage = message(batch(1, [{ op: secretValue }]));
  assert.match(opMessage, /^batch\.changes\[0\]\.op is invalid; allowed: input\.add, fact\.set, /);
  assert.match(opMessage, /dependency\.remove$/);
  assert.equal(opMessage.includes(secretValue), false);
  const listed = opMessage.replace(/^.*allowed: /, "").split(", ");
  assert.equal(listed.length, 20);
  for (const op of listed) {
    assert.match(message(batch(1, [{ op }])), /^batch\.changes\[0\] has invalid keys; missing: /, op);
  }
});

test("changes and questionIds require dense data arrays without invoking accessors or own map", (t) => {
  const validChange = { op: "project.update", patch: { name: "updated" } };
  let getterCalls = 0;
  let mapCalls = 0;

  const sparse = new Array(1);
  const accessor = [];
  Object.defineProperty(accessor, "0", {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls += 1;
      throw new Error("must not invoke array getters");
    },
  });
  const extra = [validChange];
  extra.extra = true;
  const symbol = [validChange];
  symbol[Symbol("extra")] = true;
  const ownMap = [validChange];
  ownMap.map = () => {
    mapCalls += 1;
    throw new Error("must not invoke an own map");
  };

  for (const changes of [sparse, accessor, extra, symbol, ownMap]) {
    assert.throws(() => validateBatch(batch(1, changes)), expectCode("INVALID_ARGUMENT"));
  }

  const invalidQuestionIds = [];
  Object.defineProperty(invalidQuestionIds, "0", {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls += 1;
      throw new Error("must not invoke question id getters");
    },
  });
  assert.throws(
    () =>
      validateBatch(
        batch(1, [
          {
            op: "node.add",
            id: "P-001",
            title: "Task",
            questionIds: invalidQuestionIds,
          },
        ]),
      ),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(getterCalls, 0);
  assert.equal(mapCalls, 0);

  const directory = temporaryDirectory(t);
  initialize(directory);
  const store = new ProjectStore(directory);
  try {
    for (const changes of [sparse, accessor, extra, symbol, ownMap]) {
      assert.throws(() => store.apply(batch(1, changes)), expectCode("INVALID_ARGUMENT"));
    }
    assert.throws(
      () =>
        store.apply(
          batch(1, [
            {
              op: "node.add",
              id: "P-001",
              title: "Task",
              questionIds: invalidQuestionIds,
            },
          ]),
        ),
      expectCode("INVALID_ARGUMENT"),
    );
    assert.equal(store.info().revision, 1);
    assert.equal(store.history().length, 1);
    assert.deepEqual(store.tree(), []);
    assert.equal(getterCalls, 0);
    assert.equal(mapCalls, 0);
  } finally {
    store.close();
  }
});

test("path resolution and ordinary opens do not create a database", (t) => {
  const directory = temporaryDirectory(t);
  const expected = join(directory, ".pm", "project.sqlite");
  assert.equal(projectDatabasePath(directory), expected);
  assert.equal(existsSync(join(directory, ".pm")), false);
  assert.throws(() => new ProjectStore(directory), expectCode("NOT_INITIALIZED"));
  assert.equal(existsSync(join(directory, ".pm")), false);

  const linked = temporaryDirectory(t, "pm-project-link-");
  symlinkSync(join(directory, "missing-target"), join(linked, ".pm"));
  assert.throws(() => projectDatabasePath(linked), expectCode("UNSAFE_PROJECT_PATH"));
});

test("initialize is one-time, projects are isolated, and copied databases remain movable", (t) => {
  const firstDir = temporaryDirectory(t);
  const secondDir = temporaryDirectory(t);
  const firstInfo = initialize(firstDir, { name: "One", objective: "First" });
  const secondInfo = initialize(secondDir, { name: "Two", objective: "Second" });
  assert.notEqual(firstInfo.id, secondInfo.id);
  assert.notEqual(firstInfo.dbPath, secondInfo.dbPath);
  assert.throws(
    () => initialize(firstDir, { name: "Reset", objective: "No" }),
    expectCode("ALREADY_INITIALIZED"),
  );

  const first = new ProjectStore(firstDir);
  first.apply(
    batch(1, [
      { op: "input.add", id: "U-001", kind: "user", text: "one", source: "chat" },
    ]),
  );
  first.close();
  const second = new ProjectStore(secondDir);
  assert.throws(() => second.input("U-001"), expectCode("NOT_FOUND"));
  second.close();

  const copiedDir = temporaryDirectory(t);
  mkdirSync(join(copiedDir, ".pm"));
  cpSync(projectDatabasePath(firstDir), projectDatabasePath(copiedDir));
  const copied = new ProjectStore(copiedDir);
  assert.equal(copied.info().id, firstInfo.id);
  assert.equal(copied.info().dbPath, projectDatabasePath(copiedDir));
  assert.equal(copied.input("U-001").text, "one");
  copied.close();
});

test("symbolic and hard-linked project databases are rejected", (t) => {
  const sourceDir = temporaryDirectory(t);
  initialize(sourceDir);

  const symbolicDir = temporaryDirectory(t);
  mkdirSync(join(symbolicDir, ".pm"));
  symlinkSync(projectDatabasePath(sourceDir), projectDatabasePath(symbolicDir));
  assert.throws(() => new ProjectStore(symbolicDir), expectCode("UNSAFE_PROJECT_PATH"));

  const hardDir = temporaryDirectory(t);
  mkdirSync(join(hardDir, ".pm"));
  linkSync(projectDatabasePath(sourceDir), projectDatabasePath(hardDir));
  assert.throws(() => new ProjectStore(hardDir), expectCode("UNSAFE_PROJECT_PATH"));
});

test("inputs preserve raw text while fact and answer roles cannot be forged", (t) => {
  const directory = temporaryDirectory(t);
  initialize(directory);
  const store = new ProjectStore(directory);
  try {
    store.apply(
      batch(1, [
        { op: "input.add", id: "U-001", kind: "user", text: "  user exact  ", source: "chat" },
        { op: "input.add", id: "O-001", kind: "observation", text: "observed", source: "test" },
        { op: "fact.set", key: "user.fact", value: "yes", certainty: "confirmed", inputId: "U-001" },
        { op: "fact.set", key: "seen.fact", value: "yes", certainty: "observed", inputId: "O-001" },
        { op: "question.add", id: "Q-001", text: "Confirm?", inputId: "U-001" },
      ]),
    );
    assert.equal(store.input("U-001").text, "  user exact  ");
    assert.deepEqual(store.nextQuestion(), {
      id: "Q-001",
      text: "Confirm?",
      inputId: "U-001",
      state: "open",
      answerInputId: null,
      decision: null,
    });

    assert.throws(
      () =>
        store.apply(
          batch(2, [
            { op: "fact.set", key: "fake", value: "no", certainty: "confirmed", inputId: "O-001" },
          ]),
        ),
      expectCode("INVALID_STATE"),
    );
    assert.throws(
      () =>
        store.apply(
          batch(2, [
            { op: "question.answer", id: "Q-001", answerInputId: "O-001", decision: "fake" },
          ]),
        ),
      expectCode("INVALID_STATE"),
    );
    assert.equal(store.info().revision, 2);
    assert.equal(store.history().length, 2);

    store.apply(
      batch(2, [
        { op: "question.answer", id: "Q-001", answerInputId: "U-001", decision: "yes" },
      ]),
    );
    assert.equal(store.nextQuestion(), null);
  } finally {
    store.close();
  }
});

test("tree reparenting detects cycles and failed batches are fully atomic", (t) => {
  const directory = temporaryDirectory(t);
  initialize(directory);
  const store = new ProjectStore(directory);
  try {
    store.apply(
      batch(1, [
        { op: "node.add", id: "P-001", title: "Root" },
        { op: "node.add", id: "P-002", parentId: "P-001", title: "Child" },
        { op: "node.add", id: "P-003", parentId: "P-001", title: "Sibling" },
      ]),
    );
    assert.deepEqual(store.tree()[0].children.map((node) => node.id), ["P-002", "P-003"]);

    assert.throws(
      () => store.apply(batch(2, [{ op: "node.update", id: "P-001", patch: { parentId: "P-002" } }])),
      expectCode("TREE_CYCLE"),
    );
    assert.equal(store.info().revision, 2);
    assert.equal(store.tree()[0].id, "P-001");
    assert.equal(store.history().length, 2);

    store.apply(
      batch(2, [{ op: "node.update", id: "P-003", patch: { parentId: null } }]),
    );
    assert.deepEqual(store.tree().map((node) => node.id), ["P-001", "P-003"]);
  } finally {
    store.close();
  }
});

test("node state gates require acceptance, evidence, answered questions, and finished descendants", (t) => {
  const directory = temporaryDirectory(t);
  initialize(directory);
  const store = new ProjectStore(directory);
  try {
    store.apply(
      batch(1, [
        { op: "input.add", id: "U-001", kind: "user", text: "request", source: "chat" },
        { op: "question.add", id: "Q-001", text: "Which?", inputId: "U-001" },
        { op: "node.add", id: "P-001", title: "Parent", acceptance: "accepted" },
        { op: "node.add", id: "P-002", parentId: "P-001", title: "Child", questionIds: ["Q-001"] },
      ]),
    );
    assert.throws(
      () => store.apply(batch(2, [{ op: "node.update", id: "P-002", patch: { state: "in_progress", acceptance: "ready" } }])),
      expectCode("INVALID_STATE"),
    );
    assert.throws(
      () => store.apply(batch(2, [{ op: "node.update", id: "P-001", patch: { state: "done", evidence: "parent evidence" } }])),
      expectCode("INVALID_STATE"),
    );

    store.apply(
      batch(2, [
        { op: "question.answer", id: "Q-001", answerInputId: "U-001", decision: "selected" },
        { op: "node.update", id: "P-002", patch: { state: "done", acceptance: "ready", evidence: "child evidence" } },
        { op: "node.update", id: "P-001", patch: { state: "done", evidence: "parent evidence" } },
      ]),
    );
    assert.equal(store.tree({ rootId: "P-001" })[0].state, "done");

    assert.throws(
      () => store.apply(batch(3, [{ op: "node.update", id: "P-002", patch: { state: "planned" } }])),
      expectCode("INVALID_STATE"),
    );
    store.apply(
      batch(3, [
        { op: "node.update", id: "P-001", patch: { state: "in_progress" } },
        { op: "node.update", id: "P-002", patch: { state: "planned" } },
      ]),
    );
  } finally {
    store.close();
  }
});

test("tree and brief use one WAL read snapshot and release failed read transactions", (t) => {
  const directory = temporaryDirectory(t);
  initialize(directory);
  const db = new DatabaseSync(projectDatabasePath(directory));
  db.exec("PRAGMA journal_mode = WAL");
  db.close();

  const reader = new ProjectStore(directory);
  const writer = new ProjectStore(directory);
  const originalPrepare = DatabaseSync.prototype.prepare;
  try {
    let injected = false;
    DatabaseSync.prototype.prepare = function prepareWithBriefWrite(sql) {
      if (
        !injected &&
        typeof sql === "string" &&
        /SUM\(CASE WHEN state = 'open'/.test(sql)
      ) {
        injected = true;
        writer.apply(
          batch(1, [
            {
              op: "input.add",
              id: "U-BRIEF",
              kind: "observation",
              text: "inserted between brief selects",
              source: "snapshot test",
            },
          ]),
        );
      }
      return Reflect.apply(originalPrepare, this, [sql]);
    };
    const brief = reader.brief();
    assert.equal(injected, true);
    assert.equal(brief.project.revision, 1);
    assert.equal(brief.counts.inputs, 0);
    assert.equal(reader.info().revision, 2);

    writer.apply(
      batch(2, [{ op: "node.add", id: "P-OLD", title: "Existing node" }]),
    );
    injected = false;
    DatabaseSync.prototype.prepare = function prepareWithTreeWrite(sql) {
      if (
        !injected &&
        typeof sql === "string" &&
        /FROM pm_project_nodes\s+ORDER BY id ASC/.test(sql)
      ) {
        injected = true;
        writer.apply(
          batch(3, [{ op: "node.add", id: "P-NEW", title: "Concurrent node" }]),
        );
      }
      return Reflect.apply(originalPrepare, this, [sql]);
    };
    const tree = reader.tree();
    assert.equal(injected, true);
    assert.deepEqual(tree.map(({ id }) => id), ["P-OLD"]);
    assert.deepEqual(reader.tree().map(({ id }) => id), ["P-NEW", "P-OLD"]);
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
  }

  try {
    assert.throws(
      () => reader.tree({ rootId: "P-MISSING" }),
      expectCode("NOT_FOUND"),
    );
    assert.deepEqual(
      writer.apply(
        batch(4, [{ op: "project.update", patch: { name: "after rollback" } }]),
      ),
      { revision: 5, applied: 1 },
    );
  } finally {
    reader.close();
    writer.close();
  }
});

test("brief is deterministic, bounded, count-based, and history stores normalized complete changes", (t) => {
  const directory = temporaryDirectory(t);
  initialize(directory, { name: "N".repeat(200), objective: "O".repeat(400) });
  const store = new ProjectStore(directory);
  try {
    store.apply(
      batch(
        1,
        [
          { op: "input.add", id: "U-001", kind: "user", text: "raw full input must not appear", source: "chat" },
          { op: "fact.set", key: "z.fact", value: "Z".repeat(300), certainty: "confirmed", inputId: "U-001" },
          { op: "fact.set", key: "a.fact", value: "A", certainty: "proposed", inputId: null },
          { op: "node.add", id: "P-002", title: "Second" },
          { op: "node.add", id: "P-001", title: "First" },
        ],
        { reason: " normalized reason " },
      ),
    );
    const brief = store.brief({ limit: 1 });
    assert.equal(brief.counts.inputs, 1);
    assert.equal(brief.counts.facts, 2);
    assert.equal(brief.counts.nodes, 2);
    assert.equal(brief.facts[0].key, "a.fact");
    assert.equal(brief.nodes[0].id, "P-001");
    assert.equal(brief.project.objective.length, 240);
    assert.equal(brief.truncated, true);
    assert.equal(JSON.stringify(brief).includes("raw full input must not appear"), false);
    assert.equal(JSON.stringify(brief).includes("percent"), false);

    const history = store.history();
    assert.equal(history.length, 2);
    assert.equal(history[1].reason, "normalized reason");
    assert.equal(history[1].changes.length, 5);
    assert.equal(history[1].changes[3].description, "");
    assert.deepEqual(store.history({ after: 1, limit: 1 }).map((entry) => entry.revision), [2]);
  } finally {
    store.close();
  }
});

test("project and runtime tables coexist and future project schema is rejected", (t) => {
  const directory = temporaryDirectory(t);
  initialize(directory);
  const runtime = new RuntimeStore(projectDatabasePath(directory));
  runtime.propose({
    schemaVersion: 1,
    host: "pi",
    dispatchMode: "host",
    scheduler: { provider: "openai", model: "scheduler" },
    implementer: { provider: "openai", model: "implementer" },
    tester: { provider: "openai", model: "tester" },
    compaction: { threshold: 0.7, capability: "unknown" },
  });
  runtime.close();
  const store = new ProjectStore(directory);
  assert.equal(store.info().revision, 1);
  store.close();
  const runtimeAgain = new RuntimeStore(projectDatabasePath(directory));
  assert.equal(runtimeAgain.get().revision, 1);
  runtimeAgain.close();

  const db = new DatabaseSync(projectDatabasePath(directory));
  db.prepare("UPDATE pm_project_schema SET version = 99 WHERE id = 1").run();
  db.close();
  assert.throws(() => new ProjectStore(directory), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
});

test("CLI validates before writing, supports the flow, and seed creates the documented demo", (t) => {
  const directory = temporaryDirectory(t);
  const invalidFile = join(directory, "invalid.json");
  const secret = "unknown-secret";
  writeFileSync(invalidFile, JSON.stringify({ ...batch(1, []), secret }));
  const invalid = run(cliPath, ["apply", "--project", directory, "--file", invalidFile]);
  assert.notEqual(invalid.status, 0);
  assert.equal(parseLine(invalid.stderr).error.code, "INVALID_ARGUMENT");
  assert.equal(invalid.stderr.includes(secret), false);
  assert.equal(existsSync(join(directory, ".pm")), false);

  const initialized = run(cliPath, [
    "init",
    "--project",
    directory,
    "--name",
    "CLI project",
    "--objective",
    "CLI objective",
  ]);
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.equal(parseLine(initialized.stdout).revision, 1);

  const batchPath = join(directory, "batch.json");
  writeFileSync(
    batchPath,
    JSON.stringify(
      batch(1, [
        { op: "input.add", id: "U-001", kind: "user", text: "cli raw", source: "cli" },
      ]),
    ),
  );
  assert.equal(run(cliPath, ["apply", "--project", directory, "--file", batchPath]).status, 0);
  const input = run(cliPath, ["input", "--project", directory, "--id", "U-001"]);
  assert.equal(parseLine(input.stdout).text, "cli raw");
  assert.equal(run(cliPath, ["constructor"]).status === 0, false);

  const help = run(cliPath, ["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(typeof parseLine(help.stdout).commands.init, "string");

  const seededDirectory = temporaryDirectory(t, "pm-seed-");
  const seeded = run(seedPath, ["--project", seededDirectory]);
  assert.equal(seeded.status, 0, seeded.stderr);
  const brief = parseLine(seeded.stdout);
  assert.equal(brief.project.revision, 2);
  assert.equal(brief.counts.inputs, 6);
  assert.equal(brief.counts.nodes, 13);
  assert.equal(brief.nextQuestion.id, "Q-003");
});

test("closed stores reject all operations with CLOSED", (t) => {
  const directory = temporaryDirectory(t);
  initialize(directory);
  const store = new ProjectStore(directory);
  store.close();
  store.close();
  for (const operation of [
    () => store.info(),
    () => store.apply(batch(1, [{ op: "project.update", patch: { name: "x" } }])),
    () => store.input("U-001"),
    () => store.tree(),
    () => store.nextQuestion(),
    () => store.brief(),
    () => store.history(),
  ]) {
    assert.throws(operation, expectCode("CLOSED"));
  }
});
