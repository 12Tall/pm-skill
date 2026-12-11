import assert from "node:assert/strict";
import { POSIX_SIGNAL_SKIP } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import {
  existsSync,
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
import { traceInput, unusedInputs } from "../src/trace.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const traceCli = fileURLToPath(new URL("../src/trace-cli.js", import.meta.url));

function temporaryProject(t, prefix = "pm-trace-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, {
    name: "Synthetic trace project",
    objective: "Trace only explicit input references",
  });
  return { root, project, dbPath: projectDatabasePath(project) };
}

function temporaryDirectory(t, prefix = "pm-trace-empty-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function batch(expectedRevision, changes, reason = "exercise input tracing") {
  return {
    expectedRevision,
    actor: "trace-test",
    reason,
    changes,
  };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function tableNames(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name);
  } finally {
    db.close();
  }
}

function runCli(args, options = {}) {
  return spawnSync(
    process.execPath,
    [...(options.nodeArgs ?? []), traceCli, ...args],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
      timeout: 20_000,
    },
  );
}

function parseSingleLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function cliFailure(result, code) {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseSingleLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message, "");
  return payload;
}

function populateRichTraceProject(project) {
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-MAIN",
          kind: "user",
          text: "SECRET RAW INPUT MUST NOT BE RETURNED",
          source: "synthetic conversation turn 1",
        },
        {
          op: "input.add",
          id: "U-UNUSED",
          kind: "user",
          text: "not referenced",
          source: "synthetic conversation turn 2",
        },
        {
          op: "input.add",
          id: "O-OBS",
          kind: "observation",
          text: "synthetic observation",
          source: "synthetic command",
        },
        {
          op: "fact.set",
          key: "z.fact",
          value: "last by id",
          certainty: "confirmed",
          inputId: "U-MAIN",
        },
        {
          op: "fact.set",
          key: "a.fact",
          value: "first by id",
          certainty: "confirmed",
          inputId: "U-MAIN",
        },
        {
          op: "question.add",
          id: "Q-Z",
          text: "Use the same input as source and answer?",
          inputId: "U-MAIN",
        },
        {
          op: "question.answer",
          id: "Q-Z",
          answerInputId: "U-MAIN",
          decision: "yes",
        },
        {
          op: "node.add",
          id: "N-Z",
          title: "Both node roles",
          inputId: "U-MAIN",
          evidence: "U-MAIN",
        },
        {
          op: "node.add",
          id: "N-A",
          title: "Evidence role only",
          evidence: "  U-MAIN\n",
        },
        {
          op: "node.add",
          id: "N-NO",
          title: "Substring is not evidence",
          evidence: "prefix U-MAIN suffix",
        },
        {
          op: "workload.propose",
          id: "W-Z",
          nodeId: "N-NO",
          points: 3,
          rationale: "synthetic estimate",
        },
        { op: "workload.confirm", id: "W-Z", inputId: "U-MAIN" },
        {
          op: "workload.revoke",
          id: "W-Z",
          inputId: "U-MAIN",
          reason: "synthetic withdrawal",
        },
        {
          op: "dependency.add",
          prerequisiteId: "N-NO",
          dependentId: "N-Z",
          inputId: "U-MAIN",
        },
        {
          op: "dependency.add",
          prerequisiteId: "N-A",
          dependentId: "N-Z",
          inputId: "U-MAIN",
        },
      ]),
    );
  } finally {
    store.close();
  }
}

test("traceInput returns the exact current roles, sorted lists, and redacted history", (t) => {
  const { project } = temporaryProject(t, "pm-trace-rich-");
  populateRichTraceProject(project);

  const value = traceInput(project, "U-MAIN");
  assert.deepEqual(Object.keys(value), [
    "projectId",
    "revision",
    "input",
    "facts",
    "questions",
    "nodes",
    "workload",
    "dependencies",
    "history",
  ]);
  assert.equal(value.revision, 2);
  assert.deepEqual(value.input, {
    id: "U-MAIN",
    kind: "user",
    source: "synthetic conversation turn 1",
    addedRevision: 2,
  });
  assert.deepEqual(value.facts, [
    { key: "a.fact", certainty: "confirmed" },
    { key: "z.fact", certainty: "confirmed" },
  ]);
  assert.deepEqual(value.questions, [
    { id: "Q-Z", state: "answered", roles: ["source", "answer"] },
  ]);
  assert.deepEqual(value.nodes, [
    {
      id: "N-A",
      title: "Evidence role only",
      state: "planned",
      roles: ["evidence"],
    },
    {
      id: "N-Z",
      title: "Both node roles",
      state: "planned",
      roles: ["source", "evidence"],
    },
  ]);
  assert.deepEqual(value.workload, [
    { id: "W-Z", nodeId: "N-NO", roles: ["confirm", "revoke"] },
  ]);
  assert.deepEqual(value.dependencies, [
    { prerequisiteId: "N-A", dependentId: "N-Z" },
    { prerequisiteId: "N-NO", dependentId: "N-Z" },
  ]);
  assert.equal(value.history.length, 1);
  assert.equal(value.history[0].revision, 2);
  assert.equal(typeof value.history[0].createdAt, "string");
  assert.deepEqual(value.history[0].ops, [
    "input.add",
    "fact.set",
    "fact.set",
    "question.add",
    "node.add",
    "workload.confirm",
    "workload.revoke",
    "dependency.add",
    "dependency.add",
  ]);
  assert.deepEqual(Object.keys(value.history[0]), ["revision", "createdAt", "ops"]);
  assert.equal(JSON.stringify(value).includes("SECRET RAW INPUT"), false);
  assert.equal(JSON.stringify(value).includes("trace-test"), false);
  assert.equal(JSON.stringify(value).includes("exercise input tracing"), false);
  assert.deepEqual(Object.keys(value.nodes[0]), ["id", "title", "state", "roles"]);
});

test("unusedInputs combines current references with non-add history and supports kind filters", (t) => {
  const { project, dbPath } = temporaryProject(t, "pm-trace-unused-");
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        { op: "input.add", id: "U-ADD-ONLY", kind: "user", text: "unused", source: "test" },
        { op: "input.add", id: "U-CURRENT", kind: "user", text: "current", source: "test" },
        { op: "input.add", id: "U-HISTORY", kind: "user", text: "historical", source: "test" },
        { op: "input.add", id: "O-ADD-ONLY", kind: "observation", text: "unused observation", source: "test" },
        { op: "input.add", id: "O-CURRENT", kind: "observation", text: "current observation", source: "test" },
        { op: "fact.set", key: "current.fact", value: "yes", certainty: "confirmed", inputId: "U-CURRENT" },
        { op: "fact.set", key: "moving.fact", value: "old", certainty: "confirmed", inputId: "U-HISTORY" },
        { op: "node.add", id: "N-CURRENT", title: "Observed node", inputId: "O-CURRENT" },
      ]),
    );
    store.apply(
      batch(2, [
        { op: "fact.set", key: "moving.fact", value: "new", certainty: "confirmed", inputId: "U-CURRENT" },
      ]),
    );
  } finally {
    store.close();
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(`
      INSERT INTO pm_project_inputs (
        id, kind, text, source, created_revision, created_index
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      "O-NO-HISTORY",
      "observation",
      "synthetic row without an input.add history entry",
      "direct synthetic fixture",
      3,
      99,
    );
  } finally {
    db.close();
  }

  const all = unusedInputs(project);
  assert.equal(all.kind, null);
  assert.deepEqual(all.inputs, [
    { id: "O-ADD-ONLY", kind: "observation", addedRevision: 2 },
    { id: "O-NO-HISTORY", kind: "observation", addedRevision: null },
    { id: "U-ADD-ONLY", kind: "user", addedRevision: 2 },
  ]);
  assert.deepEqual(unusedInputs(project, { kind: "user" }).inputs, [
    { id: "U-ADD-ONLY", kind: "user", addedRevision: 2 },
  ]);
  assert.deepEqual(unusedInputs(project, { kind: "observation" }).inputs, [
    { id: "O-ADD-ONLY", kind: "observation", addedRevision: 2 },
    { id: "O-NO-HISTORY", kind: "observation", addedRevision: null },
  ]);
  assert.equal(all.inputs.some(({ id }) => id === "U-HISTORY"), false);
});

test("queries do not create optional tables or change database bytes", (t) => {
  const { project, dbPath } = temporaryProject(t, "pm-trace-readonly-");
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-ONLY",
          kind: "user",
          text: "raw text remains in the database only",
          source: "synthetic source",
        },
      ]),
    );
  } finally {
    store.close();
  }

  const beforeTables = tableNames(dbPath);
  const beforeBytes = readFileSync(dbPath);
  assert.equal(beforeTables.some((name) => name.startsWith("pm_project_workload_")), false);
  assert.equal(beforeTables.some((name) => name.startsWith("pm_project_dependency_")), false);

  const traced = traceInput(project, "U-ONLY");
  assert.deepEqual(traced.workload, []);
  assert.deepEqual(traced.dependencies, []);
  assert.deepEqual(unusedInputs(project).inputs, [
    { id: "U-ONLY", kind: "user", addedRevision: 2 },
  ]);

  assert.deepEqual(tableNames(dbPath), beforeTables);
  assert.deepEqual(readFileSync(dbPath), beforeBytes);
});

test("traceInput reads revision, current references, and history from one WAL snapshot", (t) => {
  const { project, dbPath } = temporaryProject(t, "pm-trace-snapshot-");
  const setup = new ProjectStore(project);
  try {
    setup.apply(
      batch(1, [
        { op: "input.add", id: "U-SNAPSHOT", kind: "user", text: "snapshot", source: "test" },
      ]),
    );
  } finally {
    setup.close();
  }
  const wal = new DatabaseSync(dbPath);
  wal.exec("PRAGMA journal_mode = WAL");
  wal.close();

  const writer = new ProjectStore(project);
  const originalPrepare = DatabaseSync.prototype.prepare;
  let injected = false;
  try {
    DatabaseSync.prototype.prepare = function prepareWithConcurrentWrite(sql) {
      if (
        !injected &&
        typeof sql === "string" &&
        /SELECT id, kind, source\s+FROM pm_project_inputs/u.test(sql)
      ) {
        injected = true;
        writer.apply(
          batch(2, [
            {
              op: "fact.set",
              key: "concurrent.fact",
              value: "committed after the trace snapshot started",
              certainty: "confirmed",
              inputId: "U-SNAPSHOT",
            },
          ]),
        );
      }
      return Reflect.apply(originalPrepare, this, [sql]);
    };

    const before = traceInput(project, "U-SNAPSHOT");
    assert.equal(injected, true);
    assert.equal(before.revision, 2);
    assert.deepEqual(before.facts, []);
    assert.deepEqual(before.history.map(({ revision }) => revision), [2]);
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
    writer.close();
  }

  const after = traceInput(project, "U-SNAPSHOT");
  assert.equal(after.revision, 3);
  assert.deepEqual(after.facts, [
    { key: "concurrent.fact", certainty: "confirmed" },
  ]);
  assert.deepEqual(after.history.map(({ revision }) => revision), [2, 3]);
});

test("API validation and project errors keep their contract codes", (t) => {
  const missing = temporaryDirectory(t, "pm-trace-missing-");
  assert.throws(() => traceInput(missing, "bad id"), expectCode("INVALID_ARGUMENT"));
  assert.equal(existsSync(join(missing, ".pm")), false);
  assert.throws(() => traceInput(missing, "U-MISSING"), expectCode("NOT_INITIALIZED"));
  assert.equal(existsSync(join(missing, ".pm")), false);

  let getterCalls = 0;
  const accessor = {};
  Object.defineProperty(accessor, "kind", {
    enumerable: true,
    get() {
      getterCalls += 1;
      throw new Error("must not run");
    },
  });
  const { proxy: revokedOptions, revoke: revokeOptions } = Proxy.revocable({}, {});
  revokeOptions();
  for (const options of [
    null,
    { kind: "all" },
    { kind: "user", extra: true },
    accessor,
    revokedOptions,
  ]) {
    assert.throws(() => unusedInputs(missing, options), expectCode("INVALID_ARGUMENT"));
  }
  assert.equal(getterCalls, 0);
  assert.equal(existsSync(join(missing, ".pm")), false);

  const { project, dbPath } = temporaryProject(t, "pm-trace-errors-");
  assert.throws(() => traceInput(project, "U-NOT-THERE"), expectCode("NOT_FOUND"));

  const malformed = new ProjectStore(project);
  try {
    malformed.apply(
      batch(1, [
        { op: "input.add", id: "U-BAD-HISTORY", kind: "user", text: "x", source: "test" },
      ]),
    );
  } finally {
    malformed.close();
  }
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE pm_project_history SET changes_json = '{}' WHERE revision = 2").run();
  db.close();
  assert.throws(() => traceInput(project, "U-BAD-HISTORY"), expectCode("INVALID_STATE"));

  const { project: futureProject, dbPath: futurePath } = temporaryProject(
    t,
    "pm-trace-future-",
  );
  const future = new DatabaseSync(futurePath);
  future.prepare("UPDATE pm_project_schema SET version = 99 WHERE id = 1").run();
  future.close();
  assert.throws(
    () => unusedInputs(futureProject),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
});

test("CLI help, success, filters, and failures are one-line JSON with no side effects", (t) => {
  for (const args of [["--help"], ["help"], ["input", "--help"], ["unused", "--help"]]) {
    const help = runCli(args, { nodeArgs: ["--trace-warnings"] });
    assert.equal(help.error, undefined);
    assert.equal(help.signal, null);
    assert.equal(help.status, 0, help.stderr);
    assert.equal(help.stderr, "");
    const payload = parseSingleLine(help.stdout);
    assert.equal(payload.usage, "node src/trace-cli.js <command> [options]");
    assert.equal(payload.commands.input, "input --project ROOT --id ID");
    assert.equal(
      payload.commands.unused,
      "unused --project ROOT [--kind user|observation]",
    );
  }

  const { project } = temporaryProject(t, "pm-trace-cli-");
  populateRichTraceProject(project);
  let result = runCli(["input", "--project", project, "--id", "U-MAIN"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const traced = parseSingleLine(result.stdout);
  assert.equal(traced.input.id, "U-MAIN");
  assert.equal(JSON.stringify(traced).includes("SECRET RAW INPUT"), false);

  result = runCli(["unused", "--project", project, "--kind", "user"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(parseSingleLine(result.stdout).inputs, [
    { id: "U-UNUSED", kind: "user", addedRevision: 2 },
  ]);

  const empty = temporaryDirectory(t, "pm-trace-cli-empty-");
  const invalidCases = [
    [[], "INVALID_ARGUMENT"],
    [["unknown"], "INVALID_ARGUMENT"],
    [["input", "--project", empty], "INVALID_ARGUMENT"],
    [["input", "--project", empty, "--id", "bad id"], "INVALID_ARGUMENT"],
    [["unused", "--project", empty, "--kind", "all"], "INVALID_ARGUMENT"],
    [["unused", "--project", empty, "--kind", "user", "--kind", "user"], "INVALID_ARGUMENT"],
    [["input", "--project", empty, "--id", "U-X", "extra"], "INVALID_ARGUMENT"],
  ];
  for (const [args, code] of invalidCases) cliFailure(runCli(args), code);
  assert.equal(existsSync(join(empty, ".pm")), false);

  cliFailure(
    runCli(["input", "--project", project, "--id", "U-NOT-THERE"]),
    "NOT_FOUND",
  );
  cliFailure(
    runCli(["input", "--project", empty, "--id", "U-MISSING"]),
    "NOT_INITIALIZED",
  );
  assert.equal(existsSync(join(empty, ".pm")), false);
});

test("failed validation does not checkpoint an existing committed WAL", { skip: POSIX_SIGNAL_SKIP }, (t) => {
  const { project, dbPath } = temporaryProject(t, "pm-trace-wal-error-");
  const child = spawnSync(
    process.execPath,
    [
      "--no-warnings",
      "--input-type=module",
      "-e",
      `
        import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync(${JSON.stringify(dbPath)});
        db.exec(\`
          PRAGMA journal_mode = WAL;
          PRAGMA wal_autocheckpoint = 0;
          UPDATE pm_project_schema SET version = 99 WHERE id = 1;
        \`);
        process.kill(process.pid, "SIGKILL");
      `,
    ],
    { cwd: repositoryRoot, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.signal, "SIGKILL", child.stderr);

  const before = readFileSync(dbPath);
  assert.throws(
    () => unusedInputs(project),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  assert.deepEqual(readFileSync(dbPath), before);
});

test("traceInput does not checkpoint an existing committed WAL", { skip: POSIX_SIGNAL_SKIP }, (t) => {
  const { project, dbPath } = temporaryProject(t, "pm-trace-wal-bytes-");
  const projectStoreUrl = new URL("../src/project-store.js", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import { DatabaseSync } from "node:sqlite";
        import { ProjectStore } from ${JSON.stringify(projectStoreUrl)};

        const db = new DatabaseSync(${JSON.stringify(dbPath)});
        db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
        const store = new ProjectStore(${JSON.stringify(project)});
        store.apply({
          expectedRevision: 1,
          actor: "trace-test",
          reason: "leave a committed WAL",
          changes: [{
            op: "input.add",
            id: "U-WAL",
            kind: "user",
            text: "wal fixture",
            source: "synthetic crash fixture"
          }]
        });
        process.kill(process.pid, "SIGKILL");
      `,
    ],
    { cwd: repositoryRoot, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.signal, "SIGKILL", child.stderr);

  const before = readFileSync(dbPath);
  assert.equal(traceInput(project, "U-WAL").revision, 2);
  assert.deepEqual(readFileSync(dbPath), before);
});

test("ProjectStore preflight cannot mix dependency revisions", (t) => {
  const { project, dbPath } = temporaryProject(t, "pm-trace-preflight-");
  const mode = new DatabaseSync(dbPath);
  mode.exec("PRAGMA journal_mode = WAL");
  mode.close();

  const writer = new ProjectStore(project);
  writer.apply(
    batch(1, [
      {
        op: "input.add",
        id: "U-PREFLIGHT",
        kind: "user",
        text: "preflight fixture",
        source: "synthetic race fixture",
      },
      { op: "node.add", id: "A", title: "A" },
      { op: "node.add", id: "B", title: "B" },
      {
        op: "dependency.add",
        prerequisiteId: "A",
        dependentId: "B",
        inputId: "U-PREFLIGHT",
      },
    ]),
  );

  const originalPrepare = DatabaseSync.prototype.prepare;
  let injected = false;
  let traced;
  let caught;
  try {
    DatabaseSync.prototype.prepare = function prepareWithConcurrentEdit(sql) {
      if (
        !injected &&
        /SELECT id, parent_id, title, state\s+FROM pm_project_nodes/.test(sql)
      ) {
        injected = true;
        writer.apply(
          batch(2, [
            {
              op: "dependency.remove",
              prerequisiteId: "A",
              dependentId: "B",
              inputId: "U-PREFLIGHT",
              reason: "replace dependency with hierarchy",
            },
            { op: "node.update", id: "B", patch: { parentId: "A" } },
          ]),
        );
      }
      return Reflect.apply(originalPrepare, this, [sql]);
    };
    traced = traceInput(project, "U-PREFLIGHT");
  } catch (error) {
    caught = error;
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
    writer.close();
  }

  assert.equal(injected, true);
  assert.equal(caught, undefined);
  assert.equal(traced.revision, 3);
  assert.deepEqual(traced.dependencies, []);
  assert.deepEqual(
    traced.history.map(({ revision }) => revision),
    [2, 3],
  );
});
