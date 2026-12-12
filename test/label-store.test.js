import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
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
const cliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const LABELS = ["feature", "bug", "docs", "question", "other"];

function fixture(t, prefix = "pm-label-store-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, {
    name: "Synthetic label project",
    objective: "Exercise labels on user inputs",
  });
  return { root, project };
}

function freshFixture(t, prefix = "pm-label-store-fresh-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return { root, project };
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "label-test",
    reason: "exercise input labels",
    changes,
  };
}

function input(id, kind = "user", text = `Original words ${id}`) {
  return {
    op: "input.add",
    id,
    kind,
    text,
    source: "synthetic label test",
  };
}

function agentLabel(inputId, label = "feature") {
  return { op: "label.set", inputId, label, by: "agent" };
}

function userLabel(inputId, label, sourceInputId) {
  return { op: "label.set", inputId, label, by: "user", sourceInputId };
}

function applyNext(store, changes) {
  return store.apply(batch(store.info().revision, changes));
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function tableNames(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name)
      .filter((name) => name.toLowerCase().startsWith("pm_project_label_"));
  } finally {
    db.close();
  }
}

function labelRows(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    if (
      !db
        .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pm_project_label_labels'")
        .get()
    ) {
      return [];
    }
    return db
      .prepare(`
        SELECT input_id, label, by_actor, source_input_id, set_revision
        FROM pm_project_label_labels ORDER BY input_id COLLATE BINARY
      `)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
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
  assert.equal(result.stdout.slice(0, -1).includes("\n"), false);
  return JSON.parse(result.stdout);
}

function parseFailure(result, code) {
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, code);
}

function createExactLabelTables(db, version = 1) {
  db.exec(`
    CREATE TABLE pm_project_label_schema (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );
    CREATE TABLE pm_project_label_labels (
      input_id TEXT NOT NULL PRIMARY KEY REFERENCES pm_project_inputs(id),
      label TEXT NOT NULL,
      by_actor TEXT NOT NULL,
      source_input_id TEXT REFERENCES pm_project_inputs(id),
      set_revision INTEGER NOT NULL
    );
  `);
  db.prepare(
    "INSERT INTO pm_project_label_schema (id, version) VALUES (1, ?)",
  ).run(version);
}

test("label.set validation is strict for every key, value, and by-dependent sourceInputId", () => {
  const validAgent = agentLabel("U-REQUEST", "feature");
  const checkedAgent = validateBatch(batch(1, [validAgent]));
  assert.notEqual(checkedAgent, validAgent);
  assert.deepEqual(checkedAgent.changes[0], validAgent);

  for (const key of ["op", "inputId", "label", "by"]) {
    const change = { ...validAgent };
    delete change[key];
    assert.throws(
      () => validateBatch(batch(1, [change])),
      expectCode("INVALID_ARGUMENT"),
      `missing agent key ${key}`,
    );
  }
  for (const change of [
    { ...validAgent, extra: true },
    { ...validAgent, sourceInputId: "U-CORRECTION" },
    { ...validAgent, inputId: "bad id" },
    { ...validAgent, inputId: 1 },
    { ...validAgent, label: "Feature" },
    { ...validAgent, label: " feature " },
    { ...validAgent, label: "unknown" },
    { ...validAgent, label: 1 },
    { ...validAgent, by: "system" },
    { ...validAgent, by: " user " },
    { ...validAgent, by: 1 },
  ]) {
    assert.throws(
      () => validateBatch(batch(1, [change])),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  for (const label of LABELS) {
    assert.equal(validateBatch(batch(1, [agentLabel("U", label)])).changes[0].label, label);
  }

  const validUser = userLabel("U-REQUEST", "bug", "U-CORRECTION");
  assert.deepEqual(validateBatch(batch(1, [validUser])).changes[0], validUser);
  for (const key of ["op", "inputId", "label", "by", "sourceInputId"]) {
    const change = { ...validUser };
    delete change[key];
    assert.throws(
      () => validateBatch(batch(1, [change])),
      expectCode("INVALID_ARGUMENT"),
      `missing user key ${key}`,
    );
  }
  for (const change of [
    { ...validUser, extra: true },
    { ...validUser, sourceInputId: "bad id" },
    { ...validUser, sourceInputId: 1 },
  ]) {
    assert.throws(
      () => validateBatch(batch(1, [change])),
      expectCode("INVALID_ARGUMENT"),
    );
  }
});

test("reading labels never creates tables and returns exact empty counts", (t) => {
  const { project } = fixture(t, "pm-label-read-empty-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [input("U-A"), input("O-A", "observation")]);
    const info = store.info();
    assert.deepEqual(store.labels(), {
      projectId: info.id,
      revision: info.revision,
      filters: { label: null, by: null },
      counts: { feature: 0, bug: 0, docs: 0, question: 0, other: 0 },
      items: [],
    });
    assert.deepEqual(tableNames(project), []);
  } finally {
    store.close();
  }
});

test("same-batch user inputs can be labeled, replacements are current-only, and history keeps both ops", (t) => {
  const { project } = fixture(t, "pm-label-lifecycle-");
  const store = new ProjectStore(project);
  try {
    const originalText = "  Keep the user's exact original words.  ";
    assert.deepEqual(
      store.apply(
        batch(1, [
          input("U-Z", "user", originalText),
          input("U-A"),
          agentLabel("U-Z", "feature"),
          agentLabel("U-A", "docs"),
        ]),
      ),
      { revision: 2, applied: 4 },
    );
    assert.deepEqual(tableNames(project), [
      "pm_project_label_labels",
      "pm_project_label_schema",
    ]);
    assert.deepEqual(labelRows(project), [
      {
        input_id: "U-A",
        label: "docs",
        by_actor: "agent",
        source_input_id: null,
        set_revision: 2,
      },
      {
        input_id: "U-Z",
        label: "feature",
        by_actor: "agent",
        source_input_id: null,
        set_revision: 2,
      },
    ]);
    assert.equal(store.input("U-Z").text, originalText);

    applyNext(store, [
      input("U-CORRECTION", "user", "This should be a bug."),
      userLabel("U-Z", "bug", "U-CORRECTION"),
    ]);
    assert.deepEqual(store.labels().items, [
      { inputId: "U-A", label: "docs", by: "agent", sourceInputId: null, revision: 2 },
      { inputId: "U-Z", label: "bug", by: "user", sourceInputId: "U-CORRECTION", revision: 3 },
    ]);
    assert.deepEqual(store.history({ after: 2, limit: 1 })[0].changes, [
      input("U-CORRECTION", "user", "This should be a bug."),
      userLabel("U-Z", "bug", "U-CORRECTION"),
    ]);
    assert.equal(store.input("U-Z").text, originalText);
  } finally {
    store.close();
  }
});

test("label references must already be user inputs and any failure rolls back DDL, rows, revision, and history", (t) => {
  const { project } = fixture(t, "pm-label-atomic-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [input("U-VALID"), input("O-INVALID", "observation")]);
    const revision = store.info().revision;
    const history = store.history();
    for (const [changes, code] of [
      [[agentLabel("U-MISSING")], "NOT_FOUND"],
      [[agentLabel("O-INVALID")], "INVALID_STATE"],
      [[userLabel("U-VALID", "bug", "U-MISSING")], "NOT_FOUND"],
      [[userLabel("U-VALID", "bug", "O-INVALID")], "INVALID_STATE"],
      [[agentLabel("U-LATE"), input("U-LATE")], "NOT_FOUND"],
      [[userLabel("U-VALID", "bug", "U-LATE"), input("U-LATE")], "NOT_FOUND"],
      [[agentLabel("U-VALID"), { op: "node.add", id: "N", title: "N", inputId: "MISSING" }], "NOT_FOUND"],
    ]) {
      assert.throws(() => applyNext(store, changes), expectCode(code));
      assert.equal(store.info().revision, revision);
      assert.deepEqual(store.history(), history);
      assert.deepEqual(tableNames(project), []);
    }

    applyNext(store, [agentLabel("U-VALID", "feature")]);
    const rows = labelRows(project);
    const committedHistory = store.history();
    assert.throws(
      () =>
        applyNext(store, [
          agentLabel("U-VALID", "other"),
          { op: "node.add", id: "NEVER", title: "Never", inputId: "MISSING" },
        ]),
      expectCode("NOT_FOUND"),
    );
    assert.deepEqual(labelRows(project), rows);
    assert.deepEqual(store.history(), committedHistory);
  } finally {
    store.close();
  }
});

test("labels query and CLI return exact JSON, whole-database counts, filters, and BINARY input order", (t) => {
  const { project } = fixture(t, "pm-label-query-");
  const store = new ProjectStore(project);
  let expected;
  try {
    applyNext(store, [
      input("U-z"),
      input("U-A"),
      input("U-B"),
      input("U-CORRECTION"),
      agentLabel("U-z", "feature"),
      userLabel("U-A", "bug", "U-CORRECTION"),
      agentLabel("U-B", "feature"),
    ]);
    const info = store.info();
    expected = {
      projectId: info.id,
      revision: info.revision,
      filters: { label: null, by: null },
      counts: { feature: 2, bug: 1, docs: 0, question: 0, other: 0 },
      items: [
        { inputId: "U-A", label: "bug", by: "user", sourceInputId: "U-CORRECTION", revision: 2 },
        { inputId: "U-B", label: "feature", by: "agent", sourceInputId: null, revision: 2 },
        { inputId: "U-z", label: "feature", by: "agent", sourceInputId: null, revision: 2 },
      ],
    };
    assert.deepEqual(store.labels(), expected);
    assert.deepEqual(store.labels({ label: "feature" }), {
      ...expected,
      filters: { label: "feature", by: null },
      items: expected.items.filter(({ label }) => label === "feature"),
    });
    assert.deepEqual(store.labels({ by: "user" }), {
      ...expected,
      filters: { label: null, by: "user" },
      items: expected.items.filter(({ by }) => by === "user"),
    });
    assert.deepEqual(store.labels({ label: "bug", by: "agent" }), {
      ...expected,
      filters: { label: "bug", by: "agent" },
      items: [],
    });
    for (const options of [
      null,
      [],
      { extra: true },
      { label: "Feature" },
      { label: undefined },
      { by: "system" },
      { by: undefined },
    ]) {
      assert.throws(() => store.labels(options), expectCode("INVALID_ARGUMENT"));
    }
  } finally {
    store.close();
  }

  const plain = runCli(["labels", "--project", project]);
  assert.deepEqual(parseSuccess(plain), expected);
  assert.equal(plain.stdout, `${JSON.stringify(expected)}\n`);
  assert.deepEqual(
    parseSuccess(runCli(["labels", "--project", project, "--label", "feature"])),
    {
      ...expected,
      filters: { label: "feature", by: null },
      items: expected.items.filter(({ label }) => label === "feature"),
    },
  );
  assert.deepEqual(
    parseSuccess(runCli(["labels", "--project", project, "--by", "user"])),
    {
      ...expected,
      filters: { label: null, by: "user" },
      items: expected.items.filter(({ by }) => by === "user"),
    },
  );
  for (const args of [
    ["labels"],
    ["labels", "--project", project, "--label"],
    ["labels", "--project", project, "--label", "Feature"],
    ["labels", "--project", project, "--by", "system"],
    ["labels", "--project", project, "--label", "bug", "--label", "bug"],
    ["labels", "--project", project, "--unknown", "x"],
    ["labels", "--project", project, "extra"],
  ]) {
    parseFailure(runCli(args), "INVALID_ARGUMENT");
  }
});

test("backup, check, and restore preserve labels and reject a broken label extension", (t) => {
  const source = fixture(t, "pm-label-backup-");
  const store = new ProjectStore(source.project);
  let expected;
  try {
    applyNext(store, [
      input("U-A"),
      input("U-CORRECTION"),
      userLabel("U-A", "question", "U-CORRECTION"),
    ]);
    expected = store.labels();
  } finally {
    store.close();
  }

  const backupPath = join(source.root, "labels.sqlite");
  assert.equal(backupProject(source.project, { out: backupPath }).out, backupPath);
  assert.equal(checkBackup(backupPath).revision, expected.revision);
  const restoredProject = join(source.root, "restored");
  mkdirSync(restoredProject);
  restoreProject(restoredProject, backupPath);
  const restored = new ProjectStore(restoredProject);
  try {
    assert.deepEqual(restored.labels(), expected);
  } finally {
    restored.close();
  }

  const invalid = join(source.root, "invalid.sqlite");
  copyFileSync(backupPath, invalid);
  const db = new DatabaseSync(invalid);
  db.exec("DROP TABLE pm_project_label_labels");
  db.close();
  assert.throws(() => checkBackup(invalid), expectCode("INVALID_BACKUP"));
  const target = freshFixture(t, "pm-label-invalid-restore-");
  assert.throws(() => restoreProject(target.project, invalid), expectCode("INVALID_BACKUP"));
  assert.equal(existsSync(projectDatabasePath(target.project)), false);
});

test("partial, malformed, and future label extensions fail without repair", (t) => {
  const partial = fixture(t, "pm-label-partial-");
  let db = new DatabaseSync(projectDatabasePath(partial.project));
  db.exec(`
    CREATE TABLE pm_project_label_schema (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );
    INSERT INTO pm_project_label_schema (id, version) VALUES (1, 1);
  `);
  db.close();
  assert.throws(() => new ProjectStore(partial.project), expectCode("INVALID_STATE"));
  assert.throws(
    () => checkBackup(projectDatabasePath(partial.project)),
    expectCode("INVALID_BACKUP"),
  );

  const malformed = fixture(t, "pm-label-malformed-");
  const seeded = new ProjectStore(malformed.project);
  applyNext(seeded, [input("U-A"), agentLabel("U-A", "feature")]);
  seeded.close();
  db = new DatabaseSync(projectDatabasePath(malformed.project));
  db.exec("UPDATE pm_project_label_labels SET label = 'unknown'");
  db.close();
  assert.throws(() => new ProjectStore(malformed.project), expectCode("INVALID_STATE"));
  assert.throws(
    () => checkBackup(projectDatabasePath(malformed.project)),
    expectCode("INVALID_BACKUP"),
  );

  const future = fixture(t, "pm-label-future-");
  db = new DatabaseSync(projectDatabasePath(future.project));
  createExactLabelTables(db, 99);
  db.close();
  assert.throws(
    () => new ProjectStore(future.project),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  assert.throws(
    () => checkBackup(projectDatabasePath(future.project)),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
});
