process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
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
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";
import { TASK_KINDS } from "../src/task-models.js";
import { traceInput, unusedInputs } from "../src/trace.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCli = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const headlessCli = fileURLToPath(new URL("../src/headless-cli.js", import.meta.url));
const backupCli = fileURLToPath(new URL("../src/backup-cli.js", import.meta.url));

function temporaryRoot(t, prefix = "pm-node-dispatch-acceptance-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function temporaryProject(t, prefix) {
  const root = temporaryRoot(t, prefix);
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Synthetic node dispatch acceptance",
    objective: "Exercise T-068 without network or model calls",
  });
  return { root, project, dbPath: projectDatabasePath(project) };
}

function batch(expectedRevision, changes, reason = "exercise T-068 acceptance") {
  return {
    expectedRevision,
    actor: "independent-node-dispatch-tester",
    reason,
    changes,
  };
}

function input(id, kind = "user", overrides = {}) {
  return {
    op: "input.add",
    id,
    kind,
    text: `Synthetic input body for ${id}`,
    source: "synthetic T-068 acceptance source",
    ...overrides,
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

function kindSet(nodeId, kind, inputId = "U-KIND") {
  return { op: "kind.set", nodeId, kind, inputId };
}

function kindClear(nodeId, inputId = "U-KIND") {
  return { op: "kind.clear", nodeId, inputId };
}

function applyNext(store, changes, reason) {
  return store.apply(batch(store.info().revision, changes, reason));
}

function expectCode(code) {
  return (error) => {
    assert.equal(error?.code, code);
    return true;
  };
}

function exactKeys(value, expected, label) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected or missing fields`,
  );
}

function runNode(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function parseSingleJsonLine(text, label) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "", `${label}: expected one JSON line`);
  assert.equal(trimmed.split("\n").length, 1, `${label}: expected one JSON line`);
  return JSON.parse(trimmed);
}

function assertCliSuccess(result, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  return parseSingleJsonLine(result.stdout, `${label} stdout`);
}

function assertCliFailure(result, code, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, `${label} stderr`);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(payload.error.code, code, `${label}: error code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  return payload.error;
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
  return path;
}

function kindTables(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare(`
        SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name LIKE 'pm_project_kind%'
        ORDER BY name
      `)
      .all()
      .map(({ name }) => name);
  } finally {
    db.close();
  }
}

function configureRuntime(project, command, options = {}) {
  const via = options.via ?? "agent";
  const modes = options.modes ?? ["read-only", "write"];
  const agentName = "synthetic-agent";
  const agents =
    via === "agent"
      ? {
          [agentName]: {
            commands: Object.fromEntries(modes.map((mode) => [mode, [...command]])),
          },
        }
      : {};
  const taskModels = Object.fromEntries(
    TASK_KINDS.map((kind) => {
      if (via === "agent") {
        return [
          kind,
          {
            via: "agent",
            agent: agentName,
            provider: "synthetic-provider",
            model: "synthetic-model",
            effort: "high",
          },
        ];
      }
      return [kind, { via, provider: null, model: null, effort: null }];
    }),
  );
  const runtime = new RuntimeStore(projectDatabasePath(project));
  try {
    const proposed = runtime.propose({
      schemaVersion: 3,
      hosts: ["synthetic-host"],
      compaction: { threshold: 0.7, capability: "unknown" },
      agents,
      taskModels,
      evolution: null,
    });
    if (options.confirm === false) return proposed;
    return runtime.confirm({
      revision: proposed.revision,
      actor: "synthetic-user",
      evidence: "explicit synthetic confirmation for T-068 acceptance",
    });
  } finally {
    runtime.close();
  }
}

function writeAgent(root) {
  const script = join(root, "synthetic-agent.mjs");
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs";
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
if (process.argv[2]) appendFileSync(process.argv[2], "launched\\n");
process.stdout.write(stdin);
`,
  );
  return script;
}

function nodeRunArgs({ project, cwd, out, nodeId = "LEAF", mode = "read-only", extra = [] }) {
  return [
    "run",
    "--node",
    nodeId,
    "--project",
    project,
    "--cwd",
    cwd,
    "--mode",
    mode,
    "--out",
    out,
    "--timeout",
    "5",
    ...extra,
  ];
}

function makeReadyNode(store, options = {}) {
  applyNext(store, [
    input("U-KIND"),
    node("ROOT", {
      title: options.rootTitle ?? "Root title",
      description: "Root description must not be dispatched",
      acceptance: "Root acceptance",
    }),
    node("LEAF", {
      parentId: "ROOT",
      title: options.title ?? "Leaf title",
      description: options.description ?? "Leaf description",
      acceptance: options.acceptance ?? "Leaf acceptance",
      inputId: "U-KIND",
    }),
    kindSet("LEAF", options.kind ?? "write"),
  ]);
}

function allNodeObjects(tree) {
  const result = [];
  const pending = [...tree];
  while (pending.length > 0) {
    const current = pending.shift();
    result.push(current);
    pending.unshift(...current.children);
  }
  return result;
}

test("projects without registered kinds remain byte-for-byte read-only and existing views gain no kind fields", (t) => {
  const fixture = temporaryProject(t, "pm-node-dispatch-empty-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [node("ROOT", { acceptance: "Synthetic acceptance" })]);
    const before = {
      bytes: readFileSync(fixture.dbPath),
      info: store.info(),
      tree: store.tree(),
      brief: store.brief(),
      progress: store.progress(),
    };
    assert.deepEqual(kindTables(fixture.project), []);

    const kinds = store.kinds();
    exactKeys(kinds, ["projectId", "revision", "rootId", "kind", "items"], "empty kinds");
    assert.deepEqual(kinds, {
      projectId: before.info.id,
      revision: before.info.revision,
      rootId: null,
      kind: null,
      items: [],
    });

    assert.deepEqual(store.info(), before.info);
    assert.deepEqual(store.tree(), before.tree);
    assert.deepEqual(store.brief(), before.brief);
    assert.deepEqual(store.progress(), before.progress);
    for (const entry of allNodeObjects(store.tree())) {
      assert.equal(Object.hasOwn(entry, "kind"), false);
    }
    for (const entry of store.brief().nodes) assert.equal(Object.hasOwn(entry, "kind"), false);
    assert.deepEqual(kindTables(fixture.project), []);
    assert.deepEqual(readFileSync(fixture.dbPath), before.bytes);
  } finally {
    store.close();
  }
});

test("kind.set and kind.clear follow owner-style source, ordering, replacement, rollback, audit, query, and CLI rules", (t) => {
  const rollbackFixture = temporaryProject(t, "pm-node-dispatch-kind-rollback-");
  const rollbackStore = new ProjectStore(rollbackFixture.project);
  try {
    applyNext(rollbackStore, [input("U-KIND"), node("A")]);
    const revision = rollbackStore.info().revision;
    const history = rollbackStore.history();
    assert.throws(
      () =>
        applyNext(rollbackStore, [
          kindSet("A", "write"),
          node("NEVER", { inputId: "U-MISSING" }),
        ]),
      expectCode("NOT_FOUND"),
    );
    assert.equal(rollbackStore.info().revision, revision);
    assert.deepEqual(rollbackStore.history(), history);
    assert.deepEqual(kindTables(rollbackFixture.project), []);
  } finally {
    rollbackStore.close();
  }

  const fixture = temporaryProject(t, "pm-node-dispatch-kind-lifecycle-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-KIND"),
      input("O-KIND", "observation"),
      node("ROOT"),
      node("A", { parentId: "ROOT" }),
      node("A1", { parentId: "A" }),
      node("B", { parentId: "ROOT", state: "blocked" }),
    ]);

    for (const invalid of [
      kindSet("MISSING", "write"),
      kindSet("A", "write", "U-MISSING"),
    ]) {
      assert.throws(() => applyNext(store, [invalid]), expectCode("NOT_FOUND"));
    }
    assert.throws(
      () => applyNext(store, [kindSet("A", "write", "O-KIND")]),
      expectCode("INVALID_STATE"),
    );
    assert.throws(
      () => applyNext(store, [kindSet("A", "not-a-kind")]),
      expectCode("INVALID_ARGUMENT"),
    );
    assert.throws(
      () => applyNext(store, [kindSet("LATE", "write"), node("LATE")]),
      expectCode("NOT_FOUND"),
    );

    applyNext(store, [node("SAME-BATCH"), kindSet("SAME-BATCH", "test")]);
    assert.notDeepEqual(kindTables(fixture.project), []);

    for (const kind of TASK_KINDS) applyNext(store, [kindSet("A1", kind)]);
    assert.throws(
      () => applyNext(store, [kindSet("A1", TASK_KINDS.at(-1))]),
      expectCode("CONFLICT"),
    );
    applyNext(store, [kindSet("ROOT", "plan"), kindSet("A", "write"), kindSet("B", "test")]);

    const queried = store.kinds();
    exactKeys(queried, ["projectId", "revision", "rootId", "kind", "items"], "kinds");
    assert.equal(queried.projectId, store.info().id);
    assert.equal(queried.rootId, null);
    assert.equal(queried.kind, null);
    assert.deepEqual(
      queried.items.map(({ nodeId }) => nodeId),
      ["ROOT", "A", "A1", "B", "SAME-BATCH"],
    );
    for (const [index, item] of queried.items.entries()) {
      exactKeys(item, ["nodeId", "title", "state", "kind", "inputId"], `item ${index}`);
    }
    assert.deepEqual(store.kinds({ rootId: "A" }).items.map(({ nodeId }) => nodeId), ["A", "A1"]);
    assert.deepEqual(store.kinds({ kind: "test" }).items.map(({ nodeId }) => nodeId), ["B", "SAME-BATCH"]);
    assert.throws(() => store.kinds({ rootId: "MISSING" }), expectCode("NOT_FOUND"));

    applyNext(store, [kindClear("A")]);
    assert.equal(store.kinds().items.some(({ nodeId }) => nodeId === "A"), false);
    assert.throws(() => applyNext(store, [kindClear("A")]), expectCode("NOT_FOUND"));
    assert.throws(
      () => applyNext(store, [kindClear("B", "O-KIND")]),
      expectCode("INVALID_STATE"),
    );
    const latest = store.history({ after: store.info().revision - 1, limit: 1 })[0];
    assert.deepEqual(latest.changes, [kindClear("A")]);

    const cliPayload = assertCliSuccess(
      runNode(projectCli, [
        "kinds",
        "--project",
        fixture.project,
        "--root",
        "ROOT",
        "--kind",
        "test",
      ]),
      "kinds CLI",
    );
    assert.deepEqual(cliPayload, store.kinds({ rootId: "ROOT", kind: "test" }));
  } finally {
    store.close();
  }
});

test("backup, check, and restore preserve kinds while malformed and future kind extensions are rejected", (t) => {
  const source = temporaryProject(t, "pm-node-dispatch-backup-source-");
  const store = new ProjectStore(source.project);
  let expected;
  try {
    makeReadyNode(store);
    expected = store.kinds();
  } finally {
    store.close();
  }

  const files = temporaryRoot(t, "pm-node-dispatch-backup-files-");
  const backup = join(files, "kinds.sqlite");
  assertCliSuccess(
    runNode(backupCli, ["backup", "--project", source.project, "--out", backup]),
    "kind backup",
  );
  assertCliSuccess(runNode(backupCli, ["check", "--file", backup]), "kind backup check");

  const restored = temporaryRoot(t, "pm-node-dispatch-restored-");
  const restoredProject = join(restored, "project");
  mkdirSync(restoredProject);
  assertCliSuccess(
    runNode(backupCli, ["restore", "--project", restoredProject, "--file", backup]),
    "kind backup restore",
  );
  const restoredStore = new ProjectStore(restoredProject);
  try {
    assert.deepEqual(restoredStore.kinds(), expected);
  } finally {
    restoredStore.close();
  }

  const probe = new DatabaseSync(backup, { readOnly: true });
  let schemaTable;
  let dataTable;
  try {
    const names = probe
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'pm_project_kind%' ORDER BY name")
      .all()
      .map(({ name }) => name);
    schemaTable = names.find((name) =>
      probe.prepare(`PRAGMA table_info("${name.replaceAll('"', '""')}")`).all().some(({ name: column }) => column === "version"),
    );
    dataTable = names.find((name) => name !== schemaTable);
    assert.equal(typeof schemaTable, "string");
    assert.equal(typeof dataTable, "string");
  } finally {
    probe.close();
  }

  const future = join(files, "future.sqlite");
  copyFileSync(backup, future);
  let db = new DatabaseSync(future);
  db.prepare(`UPDATE "${schemaTable.replaceAll('"', '""')}" SET version = 99`).run();
  db.close();
  assertCliFailure(
    runNode(backupCli, ["check", "--file", future]),
    "UNSUPPORTED_SCHEMA_VERSION",
    "future kind backup",
  );

  const malformed = join(files, "malformed.sqlite");
  copyFileSync(backup, malformed);
  db = new DatabaseSync(malformed);
  db.exec(`DROP TABLE "${dataTable.replaceAll('"', '""')}"`);
  db.close();
  assertCliFailure(
    runNode(backupCli, ["check", "--file", malformed]),
    "INVALID_BACKUP",
    "malformed kind backup",
  );
});

test("trace input and unused treat kind source references as use without changing trace shapes", async (t) => {
  const fixture = temporaryProject(t, "pm-node-dispatch-trace-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [input("U-KIND"), input("U-UNUSED"), node("LEAF"), kindSet("LEAF", "test")]);
  } finally {
    store.close();
  }

  const traced = await traceInput(fixture.project, "U-KIND");
  exactKeys(
    traced,
    ["projectId", "revision", "input", "facts", "questions", "nodes", "workload", "dependencies", "history"],
    "trace",
  );
  assert.equal(Object.hasOwn(traced, "kinds"), false);
  assert.equal(traced.history.some(({ ops }) => ops.includes("kind.set")), true);

  const unused = await unusedInputs(fixture.project, {});
  exactKeys(unused, ["projectId", "revision", "kind", "inputs"], "unused");
  assert.deepEqual(unused.inputs.map(({ id }) => id), ["U-UNUSED"]);
});

test("CLI help, node argument pairing and mutual exclusion, and queue rejection are strict", (t) => {
  const projectHelp = assertCliSuccess(runNode(projectCli, ["--help"]), "project help");
  assert.equal(typeof projectHelp.commands.kinds, "string");
  const headlessHelp = assertCliSuccess(runNode(headlessCli, ["--help"]), "headless help");
  assert.ok(headlessHelp.commands["node-prompt"] ?? headlessHelp.commands.nodePrompt);
  assert.match(JSON.stringify(headlessHelp.commands.run), /--node/u);

  const fixture = temporaryProject(t, "pm-node-dispatch-arguments-");
  const work = join(fixture.root, "work");
  mkdirSync(work);
  const marker = join(fixture.root, "marker");
  const agent = writeAgent(fixture.root);
  const jobs = join(fixture.root, "jobs.json");

  const invalidRunArguments = [
    ["run", "--node", "LEAF", "--cwd", work, "--mode", "read-only", "--out", join(fixture.root, "a")],
    ["run", "--project", fixture.project, "--cwd", work, "--mode", "read-only", "--out", join(fixture.root, "b")],
    [...nodeRunArgs({ project: fixture.project, cwd: work, out: join(fixture.root, "c") }), "--kind", "write"],
    [...nodeRunArgs({ project: fixture.project, cwd: work, out: join(fixture.root, "d") }), "--model", "p/m"],
    [...nodeRunArgs({ project: fixture.project, cwd: work, out: join(fixture.root, "e") }), "--effort", "high"],
  ];
  for (const [index, args] of invalidRunArguments.entries()) {
    assertCliFailure(runNode(headlessCli, args), "INVALID_ARGUMENT", `invalid run arguments ${index}`);
  }

  const invalidJobs = [
    { name: "mixed-kind", node: "LEAF", project: fixture.project, kind: "write", cwd: work, mode: "read-only" },
    { name: "mixed-model", node: "LEAF", project: fixture.project, model: "p/m", cwd: work, mode: "read-only" },
    { name: "mixed-effort", node: "LEAF", project: fixture.project, effort: "high", cwd: work, mode: "read-only" },
    { name: "mixed-command", node: "LEAF", project: fixture.project, command: [process.execPath, agent, marker], cwd: work, mode: "read-only" },
    { name: "node-only", node: "LEAF", cwd: work, mode: "read-only" },
    { name: "project-only", project: fixture.project, cwd: work, mode: "read-only" },
  ];
  for (const [index, job] of invalidJobs.entries()) {
    writeJson(jobs, { jobs: [job] });
    assertCliFailure(
      runNode(headlessCli, ["jobs", "--file", jobs, "--out-dir", join(fixture.root, `out-${index}`)]),
      "INVALID_ARGUMENT",
      `invalid node job ${index}`,
    );
  }

  writeJson(jobs, {
    jobs: [{ name: "queue-node", node: "LEAF", project: fixture.project, cwd: work, mode: "read-only" }],
  });
  assertCliFailure(
    runNode(headlessCli, [
      "queue",
      "start",
      "--dir",
      join(fixture.root, "queue"),
      "--file",
      jobs,
      "--exit-when-idle",
    ]),
    "INVALID_ARGUMENT",
    "queue node rejection",
  );
  assert.equal(existsSync(marker), false);
});

test("node dispatch gates run in contract order, aggregate readiness reasons, and never launch rejected work", (t) => {
  const fixture = temporaryProject(t, "pm-node-dispatch-gates-");
  const work = join(fixture.root, "work");
  mkdirSync(work);
  const marker = join(fixture.root, "marker");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-KIND"),
      { op: "question.add", id: "Q-OPEN", text: "Synthetic open question", inputId: "U-KIND" },
      node("PRE", { acceptance: "Prerequisite acceptance" }),
      node("PARENT", { acceptance: "Parent acceptance" }),
      node("CHILD", { parentId: "PARENT", acceptance: "" }),
      node("BAD", { state: "blocked", acceptance: "   ", questionIds: ["Q-OPEN"] }),
      kindSet("PARENT", "write"),
      kindSet("BAD", "write"),
      { op: "dependency.add", prerequisiteId: "PRE", dependentId: "BAD", inputId: "U-KIND" },
    ]);
  } finally {
    store.close();
  }

  const cases = [
    { nodeId: "MISSING", code: "NOT_FOUND" },
    { nodeId: "PARENT", code: "NODE_NOT_LEAF" },
    { nodeId: "CHILD", code: "NODE_KIND_MISSING", message: /kind\.set/u },
  ];
  for (const [index, entry] of cases.entries()) {
    const error = assertCliFailure(
      runNode(
        headlessCli,
        nodeRunArgs({
          project: fixture.project,
          cwd: work,
          out: join(fixture.root, `rejected-${index}.txt`),
          nodeId: entry.nodeId,
          extra: ["--sandbox", "none"],
        }),
      ),
      entry.code,
      `gate ${entry.code}`,
    );
    if (entry.message) assert.match(error.message, entry.message);
  }

  const notReady = assertCliFailure(
    runNode(
      headlessCli,
      nodeRunArgs({
        project: fixture.project,
        cwd: work,
        out: join(fixture.root, "not-ready.txt"),
        nodeId: "BAD",
        extra: ["--sandbox", "none"],
      }),
    ),
    "NODE_NOT_READY",
    "aggregate readiness",
  );
  assert.match(notReady.message, /blocked|state/iu);
  assert.match(notReady.message, /accept|验收/iu);
  assert.match(notReady.message, /Q-OPEN|question/iu);
  assert.match(notReady.message, /PRE|depend/iu);
  assert.equal(existsSync(marker), false);
});

test("runtime, headless-kind, mode, and sandbox failures match kind dispatch and launch nothing", (t) => {
  const fixture = temporaryProject(t, "pm-node-dispatch-runtime-gates-");
  const work = join(fixture.root, "work");
  mkdirSync(work);
  const marker = join(fixture.root, "marker");
  const agent = writeAgent(fixture.root);
  const command = [process.execPath, agent, marker];
  const store = new ProjectStore(fixture.project);
  try {
    makeReadyNode(store);
  } finally {
    store.close();
  }

  assertCliFailure(
    runNode(
      headlessCli,
      nodeRunArgs({
        project: fixture.project,
        cwd: work,
        out: join(fixture.root, "runtime-missing.txt"),
        extra: ["--sandbox", "none"],
      }),
    ),
    "RUNTIME_NOT_READY",
    "runtime missing",
  );

  configureRuntime(fixture.project, command, { confirm: false });
  assertCliFailure(
    runNode(
      headlessCli,
      nodeRunArgs({
        project: fixture.project,
        cwd: work,
        out: join(fixture.root, "runtime-pending.txt"),
        extra: ["--sandbox", "none"],
      }),
    ),
    "RUNTIME_NOT_READY",
    "runtime pending",
  );

  configureRuntime(fixture.project, command, { modes: ["read-only"] });
  assertCliFailure(
    runNode(
      headlessCli,
      nodeRunArgs({
        project: fixture.project,
        cwd: work,
        out: join(fixture.root, "mode.txt"),
        mode: "write",
        extra: ["--sandbox", "none"],
      }),
    ),
    "AGENT_MODE_UNSUPPORTED",
    "agent mode",
  );
  assertCliFailure(
    runNode(
      headlessCli,
      nodeRunArgs({
        project: fixture.project,
        cwd: work,
        out: join(fixture.root, "sandbox.txt"),
        extra: ["--sandbox", "bwrap"],
      }),
    ),
    "SANDBOX_UNSUPPORTED",
    "agent sandbox",
  );

  configureRuntime(fixture.project, command, { via: "host" });
  assertCliFailure(
    runNode(
      headlessCli,
      nodeRunArgs({
        project: fixture.project,
        cwd: work,
        out: join(fixture.root, "host.txt"),
        extra: ["--sandbox", "none"],
      }),
    ),
    "KIND_NOT_HEADLESS",
    "host kind",
  );
  assert.equal(existsSync(marker), false);
});

test("node-prompt and run use identical deterministic bounded text, exclude unrelated plan data, add node results, and never write the plan database", (t) => {
  const fixture = temporaryProject(t, "pm-node-dispatch-prompt-");
  const work = join(fixture.root, "work");
  mkdirSync(work);
  const marker = join(fixture.root, "marker");
  const agent = writeAgent(fixture.root);
  const extraFile = join(fixture.root, "extra.txt");
  const extra = "EXTRA SECTION <tag> & 😀\nsecond line";
  writeFileSync(extraFile, extra);

  const description = "Leaf description line 1\n---\n<>& 😀 must remain exact";
  const acceptance = "Acceptance line 1\nAcceptance line 2";
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(
      store,
      [
        input("U-KIND", "user", { text: "SECRET-RAW-INPUT-MUST-NOT-APPEAR" }),
        node("ROOT", { title: "Root <title>", acceptance: "Root acceptance" }),
        node("PARENT", { parentId: "ROOT", title: "Parent & title", acceptance: "Parent acceptance" }),
        node("LEAF", {
          parentId: "PARENT",
          title: "Leaf 😀 title",
          description,
          acceptance,
          inputId: "U-KIND",
        }),
        node("SIBLING", {
          parentId: "PARENT",
          title: "SECRET-SIBLING-MUST-NOT-APPEAR",
          description: "SECRET-SIBLING-DESCRIPTION",
          acceptance: "Sibling acceptance",
        }),
        kindSet("LEAF", "write"),
        { op: "owner.set", nodeId: "LEAF", owner: "SECRET-OWNER", inputId: "U-KIND" },
        {
          op: "ledger.add",
          id: "R-SECRET",
          kind: "risk",
          title: "SECRET-LEDGER-MUST-NOT-APPEAR",
          inputId: "U-KIND",
        },
      ],
      "SECRET-HISTORY-REASON",
    );
  } finally {
    store.close();
  }
  configureRuntime(fixture.project, [process.execPath, agent, marker]);

  const before = readFileSync(fixture.dbPath);
  const preview = runNode(headlessCli, [
    "node-prompt",
    "--node",
    "LEAF",
    "--project",
    fixture.project,
    "--prompt-file",
    extraFile,
  ]);
  assert.equal(preview.error, undefined);
  assert.equal(preview.signal, null);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.stderr, "");
  assert.notEqual(preview.stdout, "");

  const prompt = preview.stdout;
  for (const required of [
    "LEAF",
    "Leaf 😀 title",
    "write",
    "Root <title>",
    "Parent & title",
    description,
    acceptance,
    "只做这个任务",
    ".pm/",
    "不提交",
    "不推送",
    "改动的文件",
    "运行过的检查",
    "未完成项",
    extra,
  ]) {
    assert.equal(prompt.includes(required), true, `prompt omitted ${required}`);
  }
  for (const forbidden of [
    "SECRET-RAW-INPUT-MUST-NOT-APPEAR",
    "SECRET-SIBLING-MUST-NOT-APPEAR",
    "SECRET-SIBLING-DESCRIPTION",
    "SECRET-OWNER",
    "SECRET-LEDGER-MUST-NOT-APPEAR",
    "SECRET-HISTORY-REASON",
  ]) {
    assert.equal(prompt.includes(forbidden), false, `prompt leaked ${forbidden}`);
  }
  assert.ok(prompt.indexOf("Root <title>") < prompt.indexOf(description));
  assert.ok(prompt.indexOf("Parent & title") < prompt.indexOf(description));
  assert.ok(prompt.indexOf(description) < prompt.indexOf(acceptance));
  assert.ok(prompt.indexOf(acceptance) < prompt.indexOf("只做这个任务"));
  assert.equal(prompt.endsWith(extra), true, "supplemental prompt must be last and exact");

  const out = join(fixture.root, "node-run.txt");
  const runResult = runNode(
    headlessCli,
    nodeRunArgs({
      project: fixture.project,
      cwd: work,
      out,
      extra: ["--prompt-file", extraFile, "--sandbox", "none"],
    }),
  );
  const payload = assertCliSuccess(runResult, "node run");
  assert.equal(payload.node, "LEAF");
  assert.equal(payload.kind, "write");
  assert.equal(payload.agent, "synthetic-agent");
  assert.equal(payload.effort, null);
  assert.equal(payload.out, out);
  assert.equal(readFileSync(out, "utf8"), prompt);
  assert.equal(readFileSync(marker, "utf8"), "launched\n");
  assert.deepEqual(readFileSync(fixture.dbPath), before);

  const oversized = join(fixture.root, "oversized.txt");
  writeFileSync(oversized, "x".repeat(100_000));
  const oversizedOut = join(fixture.root, "oversized-out.txt");
  assertCliFailure(
    runNode(
      headlessCli,
      nodeRunArgs({
        project: fixture.project,
        cwd: work,
        out: oversizedOut,
        extra: ["--prompt-file", oversized, "--sandbox", "none"],
      }),
    ),
    "INVALID_ARGUMENT",
    "combined prompt size",
  );
  assert.equal(existsSync(oversizedOut), false);
  assert.equal(readFileSync(marker, "utf8"), "launched\n");
});

test("jobs reread promptFile each round while retaining the generated plan portion", (t) => {
  const fixture = temporaryProject(t, "pm-node-dispatch-jobs-repeat-");
  const work = join(fixture.root, "work");
  mkdirSync(work);
  const promptFile = join(fixture.root, "round-prompt.txt");
  const countFile = join(fixture.root, "count.txt");
  const agent = join(fixture.root, "round-agent.mjs");
  writeFileSync(promptFile, "ROUND-ONE-SUPPLEMENT");
  writeFileSync(countFile, "0");
  writeFileSync(
    agent,
    `import { readFileSync, writeFileSync } from "node:fs";
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
const count = Number(readFileSync(process.argv[2], "utf8")) + 1;
writeFileSync(process.argv[2], String(count));
if (count === 1) writeFileSync(process.argv[3], "ROUND-TWO-SUPPLEMENT");
process.stdout.write(stdin);
`,
  );
  const store = new ProjectStore(fixture.project);
  try {
    makeReadyNode(store, {
      title: "Stable repeated leaf",
      description: "Stable repeated description",
      acceptance: "Stable repeated acceptance",
    });
  } finally {
    store.close();
  }
  configureRuntime(fixture.project, [process.execPath, agent, countFile, promptFile]);

  const jobsFile = join(fixture.root, "jobs.json");
  const outDir = join(fixture.root, "jobs-out");
  writeJson(jobsFile, {
    jobs: [
      {
        name: "repeat-node",
        node: "LEAF",
        project: fixture.project,
        cwd: work,
        mode: "read-only",
        sandbox: "none",
        promptFile,
      },
    ],
  });
  const result = runNode(headlessCli, [
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    outDir,
    "--repeat",
    "2",
  ]);
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const first = readFileSync(join(outDir, "round-1", "repeat-node.txt"), "utf8");
  const second = readFileSync(join(outDir, "round-2", "repeat-node.txt"), "utf8");
  for (const text of [first, second]) {
    assert.equal(text.includes("Stable repeated leaf"), true);
    assert.equal(text.includes("Stable repeated description"), true);
    assert.equal(text.includes("Stable repeated acceptance"), true);
  }
  assert.equal(first.includes("ROUND-ONE-SUPPLEMENT"), true);
  assert.equal(first.includes("ROUND-TWO-SUPPLEMENT"), false);
  assert.equal(second.includes("ROUND-ONE-SUPPLEMENT"), false);
  assert.equal(second.includes("ROUND-TWO-SUPPLEMENT"), true);
  assert.equal(
    first.replace("ROUND-ONE-SUPPLEMENT", ""),
    second.replace("ROUND-TWO-SUPPLEMENT", ""),
  );
});

test("jobs accept node/project without promptFile, add node to every result, keep plan reads immutable, and preflight all jobs before launch", (t) => {
  const fixture = temporaryProject(t, "pm-node-dispatch-jobs-");
  const work = join(fixture.root, "work");
  mkdirSync(work);
  const marker = join(fixture.root, "marker");
  const agent = writeAgent(fixture.root);
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-KIND"),
      node("ROOT", { acceptance: "Root acceptance" }),
      node("A", {
        parentId: "ROOT",
        title: "First leaf",
        description: "First description",
        acceptance: "First acceptance",
      }),
      node("B", {
        parentId: "ROOT",
        title: "Second leaf",
        description: "Second description",
        acceptance: "Second acceptance",
      }),
      kindSet("A", "write"),
      kindSet("B", "test"),
    ]);
  } finally {
    store.close();
  }
  configureRuntime(fixture.project, [process.execPath, agent, marker]);

  const before = readFileSync(fixture.dbPath);
  const jobsFile = join(fixture.root, "jobs.json");
  const outDir = join(fixture.root, "jobs-out");
  writeJson(jobsFile, {
    jobs: [
      { name: "first", node: "A", project: fixture.project, cwd: work, mode: "read-only", sandbox: "none" },
      { name: "second", node: "B", project: fixture.project, cwd: work, mode: "read-only", sandbox: "none" },
    ],
  });
  const result = runNode(headlessCli, [
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    outDir,
    "--concurrency",
    "2",
  ]);
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const lines = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const summary = lines.pop();
  exactKeys(summary, ["summary"], "jobs summary");
  assert.equal(lines.length, 2);
  assert.deepEqual(new Set(lines.map(({ node }) => node)), new Set(["A", "B"]));
  for (const entry of lines) {
    assert.equal(entry.ok, true);
    assert.equal(typeof entry.kind, "string");
    assert.equal(entry.agent, "synthetic-agent");
    assert.equal(entry.effort, null);
    assert.equal(readFileSync(entry.out, "utf8").includes(entry.node === "A" ? "First leaf" : "Second leaf"), true);
  }
  assert.deepEqual(readFileSync(fixture.dbPath), before);

  rmSync(marker, { force: true });
  const invalidJobs = join(fixture.root, "invalid-jobs.json");
  writeJson(invalidJobs, {
    jobs: [
      { name: "would-run", node: "A", project: fixture.project, cwd: work, mode: "read-only", sandbox: "none" },
      { name: "invalid", node: "MISSING", project: fixture.project, cwd: work, mode: "read-only", sandbox: "none" },
    ],
  });
  assertCliFailure(
    runNode(headlessCli, [
      "jobs",
      "--file",
      invalidJobs,
      "--out-dir",
      join(fixture.root, "invalid-out"),
    ]),
    "NOT_FOUND",
    "jobs all-or-nothing preflight",
  );
  assert.equal(existsSync(marker), false);
  assert.deepEqual(readFileSync(fixture.dbPath), before);
});
