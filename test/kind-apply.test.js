import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCli = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));

function temporaryProject(t, prefix = "pm-kind-apply-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const info = ProjectStore.initialize(project, {
    name: "Synthetic kind apply",
    objective: "Exercise only T-076",
  });
  return { root, project, info, dbPath: projectDatabasePath(project) };
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "kind-apply-test",
    reason: "exercise T-076",
    changes,
  };
}

function input(id = "U-APPLY", kind = "user") {
  return {
    op: "input.add",
    id,
    kind,
    text: `Synthetic ${kind} input ${id}`,
    source: "synthetic T-076 test",
  };
}

function node(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Neutral ${id}`,
    acceptance: "synthetic acceptance",
    ...overrides,
  };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function kindTables(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name)
      .filter((name) => name.toLowerCase().startsWith("pm_project_kind"));
  } finally {
    db.close();
  }
}

function kindRows(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare(`
        SELECT node_id AS nodeId, kind, input_id AS inputId,
               set_revision AS setRevision
        FROM pm_project_kinds
        ORDER BY node_id
      `)
      .all()
      .map(({ nodeId, kind, inputId, setRevision }) => ({
        nodeId,
        kind,
        inputId,
        setRevision,
      }));
  } finally {
    db.close();
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [projectCli, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 20_000,
  });
}

function parseLine(text) {
  assert.equal(text.endsWith("\n"), true);
  assert.equal(text.trim().split("\n").length, 1);
  return JSON.parse(text);
}

function cliSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return parseLine(result.stdout);
}

function cliFailure(result, code) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.equal(payload.error.code, code);
  return payload.error;
}

test("applyKindSuggestions registers every unique suggestion in tree order and one audit revision", (t) => {
  const { project, info } = temporaryProject(t);
  const store = new ProjectStore(project);
  try {
    store.apply(batch(1, [
      input(),
      node("ROOT", { title: "Parent" }),
      node("A-WRITE", { parentId: "ROOT", title: "实现接口" }),
      node("B-MULTI", { parentId: "ROOT", title: "修复并测试" }),
      node("C-NONE", { parentId: "ROOT", title: "Ordinary task" }),
      node("D-REVIEW", {
        parentId: "ROOT",
        title: "Release notes",
        category: "复核",
        state: "in_progress",
      }),
      node("E-TYPED", { parentId: "ROOT", title: "测试 typed" }),
      node("F-BLOCKED", {
        parentId: "ROOT",
        title: "设计 blocked",
        state: "blocked",
      }),
      node("G-PARENT", { parentId: "ROOT", title: "测试 parent" }),
      node("G-CHILD", { parentId: "G-PARENT", title: "规划 child" }),
      node("Z-OUTSIDE", { title: "验收 outside" }),
      { op: "kind.set", nodeId: "E-TYPED", kind: "write", inputId: "U-APPLY" },
    ]));

    const result = store.applyKindSuggestions({
      rootId: "ROOT",
      inputId: "U-APPLY",
      expectedRevision: 2,
      actor: "  kind operator  ",
    });
    assert.deepEqual(result, {
      projectId: info.id,
      revision: 3,
      rootId: "ROOT",
      applied: [
        { nodeId: "A-WRITE", kind: "write" },
        { nodeId: "D-REVIEW", kind: "review" },
        { nodeId: "G-CHILD", kind: "plan" },
      ],
      skipped: [
        { nodeId: "B-MULTI", candidates: ["write", "test"] },
        { nodeId: "C-NONE", candidates: [] },
      ],
    });

    assert.deepEqual(store.kinds({ rootId: "ROOT" }).items, [
      {
        nodeId: "A-WRITE",
        title: "实现接口",
        state: "planned",
        kind: "write",
        inputId: "U-APPLY",
      },
      {
        nodeId: "D-REVIEW",
        title: "Release notes",
        state: "in_progress",
        kind: "review",
        inputId: "U-APPLY",
      },
      {
        nodeId: "E-TYPED",
        title: "测试 typed",
        state: "planned",
        kind: "write",
        inputId: "U-APPLY",
      },
      {
        nodeId: "G-CHILD",
        title: "规划 child",
        state: "planned",
        kind: "plan",
        inputId: "U-APPLY",
      },
    ]);
    assert.deepEqual(kindRows(project), [
      { nodeId: "A-WRITE", kind: "write", inputId: "U-APPLY", setRevision: 3 },
      { nodeId: "D-REVIEW", kind: "review", inputId: "U-APPLY", setRevision: 3 },
      { nodeId: "E-TYPED", kind: "write", inputId: "U-APPLY", setRevision: 2 },
      { nodeId: "G-CHILD", kind: "plan", inputId: "U-APPLY", setRevision: 3 },
    ]);
    assert.equal(store.tree({ rootId: "D-REVIEW" })[0].state, "in_progress");
    assert.deepEqual(store.history({ after: 2 }), [
      {
        revision: 3,
        actor: "kind operator",
        reason: "apply unique kind suggestions",
        changes: [
          { op: "kind.set", nodeId: "A-WRITE", kind: "write", inputId: "U-APPLY" },
          { op: "kind.set", nodeId: "D-REVIEW", kind: "review", inputId: "U-APPLY" },
          { op: "kind.set", nodeId: "G-CHILD", kind: "plan", inputId: "U-APPLY" },
        ],
        createdAt: store.history({ after: 2 })[0].createdAt,
      },
    ]);
  } finally {
    store.close();
  }
});

test("no unique suggestion leaves revision, history, bytes, and optional kind tables unchanged", (t) => {
  const { project, info, dbPath } = temporaryProject(t, "pm-kind-apply-empty-");
  const store = new ProjectStore(project);
  try {
    store.apply(batch(1, [
      input(),
      node("ROOT", { title: "Parent" }),
      node("A-MULTI", { parentId: "ROOT", title: "修复并测试" }),
      node("B-NONE", { parentId: "ROOT", title: "Ordinary task" }),
    ]));
    assert.deepEqual(kindTables(project), []);
    const before = readFileSync(dbPath);
    const history = store.history();

    assert.deepEqual(store.applyKindSuggestions({
      inputId: "U-APPLY",
      expectedRevision: 2,
      actor: "kind operator",
    }), {
      projectId: info.id,
      revision: 2,
      rootId: null,
      applied: [],
      skipped: [
        { nodeId: "A-MULTI", candidates: ["write", "test"] },
        { nodeId: "B-NONE", candidates: [] },
      ],
    });

    assert.equal(store.info().revision, 2);
    assert.deepEqual(store.history(), history);
    assert.deepEqual(kindTables(project), []);
    assert.deepEqual(readFileSync(dbPath), before);
  } finally {
    store.close();
  }
});

test("applyKindSuggestions validates closed options, revision, root, and a real user input before writing", (t) => {
  const { project } = temporaryProject(t, "pm-kind-apply-errors-");
  const store = new ProjectStore(project);
  try {
    store.apply(batch(1, [
      input("U-USER"),
      input("O-OBS", "observation"),
      node("TASK", { title: "测试 task" }),
    ]));

    for (const value of [
      {},
      { inputId: "U-USER", expectedRevision: 2, actor: "actor", extra: true },
      { inputId: "bad id", expectedRevision: 2, actor: "actor" },
      { inputId: "U-USER", expectedRevision: 0, actor: "actor" },
      { inputId: "U-USER", expectedRevision: 2, actor: "   " },
      { rootId: "bad id", inputId: "U-USER", expectedRevision: 2, actor: "actor" },
    ]) {
      assert.throws(() => store.applyKindSuggestions(value), expectCode("INVALID_ARGUMENT"));
    }
    assert.throws(
      () => store.applyKindSuggestions({
        inputId: "U-MISSING",
        expectedRevision: 2,
        actor: "actor",
      }),
      expectCode("NOT_FOUND"),
    );
    assert.throws(
      () => store.applyKindSuggestions({
        inputId: "O-OBS",
        expectedRevision: 2,
        actor: "actor",
      }),
      expectCode("INVALID_STATE"),
    );
    assert.throws(
      () => store.applyKindSuggestions({
        inputId: "U-USER",
        expectedRevision: 1,
        actor: "actor",
      }),
      expectCode("STALE_REVISION"),
    );
    assert.throws(
      () => store.applyKindSuggestions({
        rootId: "MISSING",
        inputId: "U-USER",
        expectedRevision: 2,
        actor: "actor",
      }),
      expectCode("NOT_FOUND"),
    );
    assert.equal(store.info().revision, 2);
    assert.deepEqual(store.kinds().items, []);
    assert.deepEqual(kindTables(project), []);
  } finally {
    store.close();
  }
  assert.throws(
    () => store.applyKindSuggestions({
      inputId: "U-USER",
      expectedRevision: 2,
      actor: "actor",
    }),
    expectCode("CLOSED"),
  );
});

test("more than 200 unique suggestions fails without a partial write and points to root scoping", (t) => {
  const { project } = temporaryProject(t, "pm-kind-apply-limit-");
  const store = new ProjectStore(project);
  try {
    const nodes = Array.from({ length: 201 }, (_, index) =>
      node(`T-${String(index + 1).padStart(3, "0")}`, { title: `测试 ${index + 1}` }),
    );
    store.apply(batch(1, [input(), ...nodes.slice(0, 199)]));
    store.apply(batch(2, nodes.slice(199)));

    assert.throws(
      () => store.applyKindSuggestions({
        inputId: "U-APPLY",
        expectedRevision: 3,
        actor: "kind operator",
      }),
      (error) => error?.code === "INVALID_ARGUMENT" && /--root/u.test(error.message),
    );
    assert.equal(store.info().revision, 3);
    assert.deepEqual(store.kinds().items, []);
    assert.deepEqual(kindTables(project), []);
    assert.deepEqual(store.history().map(({ revision }) => revision), [1, 2, 3]);
  } finally {
    store.close();
  }
});

test("a later kind.set failure rolls back earlier generated registrations and audit", (t) => {
  const { project, dbPath } = temporaryProject(t, "pm-kind-apply-rollback-");
  const seed = new ProjectStore(project);
  try {
    seed.apply(batch(1, [
      input(),
      node("A-FIRST", { title: "实现 first" }),
      node("B-FAIL", { title: "测试 second" }),
      node("Z-EXISTING", { title: "Existing" }),
      { op: "kind.set", nodeId: "Z-EXISTING", kind: "review", inputId: "U-APPLY" },
    ]));
  } finally {
    seed.close();
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TRIGGER synthetic_kind_apply_failure
      BEFORE INSERT ON pm_project_kinds
      WHEN NEW.node_id = 'B-FAIL'
      BEGIN
        SELECT RAISE(ABORT, 'synthetic kind apply failure');
      END;
    `);
  } finally {
    db.close();
  }

  const store = new ProjectStore(project);
  try {
    assert.throws(
      () => store.applyKindSuggestions({
        inputId: "U-APPLY",
        expectedRevision: 2,
        actor: "kind operator",
      }),
      /synthetic kind apply failure/u,
    );
    assert.equal(store.info().revision, 2);
    assert.deepEqual(store.kinds().items.map(({ nodeId, kind }) => ({ nodeId, kind })), [
      { nodeId: "Z-EXISTING", kind: "review" },
    ]);
    assert.deepEqual(store.history().map(({ revision }) => revision), [1, 2]);
  } finally {
    store.close();
  }
});

test("kind-apply CLI publishes the exact command and returns exact JSON and errors", (t) => {
  const { project, info } = temporaryProject(t, "pm-kind-apply-cli-");
  const store = new ProjectStore(project);
  try {
    store.apply(batch(1, [
      input(),
      node("ROOT", { title: "Parent" }),
      node("A-UNIQUE", { parentId: "ROOT", title: "设计 API" }),
      node("B-SKIP", { parentId: "ROOT", title: "修复并测试" }),
    ]));
  } finally {
    store.close();
  }

  const help = cliSuccess(runCli(["--help"]));
  assert.equal(
    help.commands["kind-apply"],
    "--project ROOT --input ID --expected-revision N --actor NAME [--root ID]",
  );

  assert.deepEqual(cliSuccess(runCli([
    "kind-apply",
    "--project",
    project,
    "--input",
    "U-APPLY",
    "--expected-revision",
    "2",
    "--actor",
    "cli actor",
    "--root",
    "ROOT",
  ])), {
    projectId: info.id,
    revision: 3,
    rootId: "ROOT",
    applied: [{ nodeId: "A-UNIQUE", kind: "design" }],
    skipped: [{ nodeId: "B-SKIP", candidates: ["write", "test"] }],
  });

  cliFailure(runCli([
    "kind-apply",
    "--project",
    project,
    "--input",
    "U-APPLY",
    "--expected-revision",
    "2",
    "--actor",
    "cli actor",
  ]), "STALE_REVISION");
  cliFailure(runCli([
    "kind-apply",
    "--project",
    project,
    "--input",
    "U-APPLY",
    "--expected-revision",
    "3",
    "--actor",
    "cli actor",
    "--kind",
    "test",
  ]), "INVALID_ARGUMENT");
  cliFailure(runCli([
    "kind-apply",
    "--project",
    project,
    "--input",
    "U-APPLY",
    "--expected-revision",
    "3",
    "--actor",
    "   ",
  ]), "INVALID_ARGUMENT");

  const verify = new ProjectStore(project);
  try {
    assert.equal(verify.info().revision, 3);
    assert.deepEqual(verify.history({ after: 2 })[0].changes, [
      { op: "kind.set", nodeId: "A-UNIQUE", kind: "design", inputId: "U-APPLY" },
    ]);
  } finally {
    verify.close();
  }
});
