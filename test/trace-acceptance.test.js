import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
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
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const traceModuleUrl = new URL("../src/trace.js", import.meta.url).href;
const traceCliPath = fileURLToPath(
  new URL("../src/trace-cli.js", import.meta.url),
);
const projectStoreUrl = new URL("../src/project-store.js", import.meta.url).href;

function temporaryProject(t, prefix = "pm-trace-acceptance-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Synthetic trace acceptance project",
    objective: "Exercise only the frozen T-046 trace contract",
  });
  return { root, project };
}

function batch(expectedRevision, changes, reason = "exercise T-046 acceptance") {
  return {
    expectedRevision,
    actor: "independent-trace-tester",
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
    source: "synthetic T-046 acceptance source",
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

function applyNext(store, changes, reason) {
  return store.apply(batch(store.info().revision, changes, reason));
}

function exactKeys(value, expected, label) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected or missing fields`,
  );
}

function compareCodepoints(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function databaseSnapshot(project) {
  const path = projectDatabasePath(project);
  const bytes = readFileSync(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const schema = db
      .prepare(`
        SELECT type, name, tbl_name, sql
        FROM sqlite_schema
        ORDER BY type, name
      `)
      .all()
      .map((row) => ({ ...row }));
    const meta = db
      .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
      .get();
    const history = db
      .prepare(`
        SELECT revision, actor, reason, changes_json, created_at
        FROM pm_project_history
        ORDER BY revision
      `)
      .all()
      .map((row) => ({ ...row }));
    return { bytes, schema, meta: { ...meta }, history };
  } finally {
    db.close();
  }
}

function extensionTables(project, prefix) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare(`
        SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name LIKE ?
        ORDER BY name
      `)
      .all(`${prefix}%`)
      .map(({ name }) => name);
  } finally {
    db.close();
  }
}

async function traceExports() {
  const module = await import(traceModuleUrl);
  assert.equal(typeof module.traceInput, "function", "traceInput export");
  assert.equal(typeof module.unusedInputs, "function", "unusedInputs export");
  return module;
}

function runTraceCli(args, options = {}) {
  return spawnSync(
    process.execPath,
    [...(options.nodeArgs ?? []), traceCliPath, ...args],
    {
      cwd: options.cwd ?? repositoryRoot,
      encoding: "utf8",
      timeout: options.timeout ?? 20_000,
      env: { ...process.env, ...(options.env ?? {}) },
    },
  );
}

function parseSingleJsonLine(text, label) {
  assert.equal(typeof text, "string", `${label}: output must be text`);
  assert.equal(text.endsWith("\n"), true, `${label}: missing final newline`);
  const line = text.slice(0, -1);
  assert.notEqual(line, "", `${label}: empty line`);
  assert.equal(line.includes("\n"), false, `${label}: more than one line`);
  assert.equal(line.includes("\r"), false, `${label}: CR is not allowed`);
  return JSON.parse(line);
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
  return payload;
}

function expectCode(code) {
  return (error) => {
    assert.equal(error?.code, code);
    return true;
  };
}

function historyCreatedAt(project, revisions) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    const result = new Map();
    const statement = db.prepare(
      "SELECT created_at FROM pm_project_history WHERE revision = ?",
    );
    for (const revision of revisions) {
      result.set(revision, statement.get(revision).created_at);
    }
    return result;
  } finally {
    db.close();
  }
}

function buildRichProject(t) {
  const fixture = temporaryProject(t, "pm-trace-rich-");
  const store = new ProjectStore(fixture.project);
  const secretBody = "TRACE-RAW-BODY-MUST-NOT-APPEAR";
  try {
    applyNext(store, [
      input("U-TRACE", "user", { text: secretBody, source: "synthetic dialogue" }),
      input("U-OTHER"),
      input("U-HISTORY"),
      input("U-UNUSED"),
      input("U-MENTION"),
      input("O-UNUSED", "observation"),
      {
        op: "fact.set",
        key: "fact.z",
        value: "z",
        certainty: "confirmed",
        inputId: "U-TRACE",
      },
      {
        op: "fact.set",
        key: "fact.A",
        value: "A",
        certainty: "confirmed",
        inputId: "U-TRACE",
      },
      {
        op: "fact.set",
        key: "fact.moved",
        value: "old target",
        certainty: "confirmed",
        inputId: "U-TRACE",
      },
      {
        op: "fact.set",
        key: "fact.history",
        value: "historical target",
        certainty: "confirmed",
        inputId: "U-HISTORY",
      },
      {
        op: "question.add",
        id: "Q-Z",
        text: "Target is both source and answer",
        inputId: "U-TRACE",
      },
      {
        op: "question.add",
        id: "Q-A",
        text: "Target is only the answer",
        inputId: "U-OTHER",
      },
      {
        op: "question.add",
        id: "Q-SOURCE",
        text: "Target is only the source",
        inputId: "U-TRACE",
      },
      node("N-Z", {
        title: "Zulu target node",
        inputId: "U-TRACE",
        evidence: "  U-TRACE  ",
      }),
      node("N-A", {
        title: "Alpha target node",
        inputId: "U-OTHER",
        evidence: "\nU-TRACE\t",
      }),
      node("N-M", {
        title: "Middle target node",
        inputId: "U-TRACE",
        evidence: "prefix U-TRACE",
      }),
      node("N-MOVED", {
        inputId: "U-TRACE",
        evidence: "U-TRACE",
      }),
      node("N-MENTION", {
        description: "U-MENTION appears only in ordinary text",
        evidence: "prefix U-MENTION suffix",
      }),
      node("TASK-A"),
      node("TASK-B"),
      node("TASK-C"),
      node("EDGE-A"),
      node("EDGE-B"),
      node("EDGE-X"),
      node("EDGE-Z"),
      {
        op: "workload.propose",
        id: "W-Z",
        nodeId: "TASK-A",
        points: 3,
        rationale: "Will be confirmed and revoked by the target",
      },
      {
        op: "workload.propose",
        id: "W-A",
        nodeId: "TASK-B",
        points: 5,
        rationale: "Will retain the target confirmation after supersession",
      },
      {
        op: "workload.propose",
        id: "W-M",
        nodeId: "TASK-C",
        points: 2,
        rationale: "Will only be revoked by the target",
      },
      {
        op: "dependency.add",
        prerequisiteId: "EDGE-A",
        dependentId: "EDGE-Z",
        inputId: "U-TRACE",
      },
      {
        op: "dependency.add",
        prerequisiteId: "EDGE-A",
        dependentId: "EDGE-B",
        inputId: "U-TRACE",
      },
      {
        op: "dependency.add",
        prerequisiteId: "EDGE-B",
        dependentId: "EDGE-Z",
        inputId: "U-TRACE",
      },
      {
        op: "dependency.add",
        prerequisiteId: "EDGE-Z",
        dependentId: "EDGE-X",
        inputId: "U-OTHER",
      },
    ]);

    applyNext(store, [
      {
        op: "question.answer",
        id: "Q-Z",
        answerInputId: "U-TRACE",
        decision: "Synthetic answer",
      },
      {
        op: "question.answer",
        id: "Q-A",
        answerInputId: "U-TRACE",
        decision: "Synthetic answer",
      },
      {
        op: "fact.set",
        key: "fact.moved",
        value: "moved away",
        certainty: "confirmed",
        inputId: "U-OTHER",
      },
      {
        op: "fact.set",
        key: "fact.history",
        value: "history only now",
        certainty: "confirmed",
        inputId: "U-OTHER",
      },
      {
        op: "node.update",
        id: "N-MOVED",
        patch: { inputId: "U-OTHER", evidence: "not U-TRACE" },
      },
      { op: "workload.confirm", id: "W-Z", inputId: "U-TRACE" },
      { op: "workload.confirm", id: "W-A", inputId: "U-TRACE" },
      {
        op: "workload.revoke",
        id: "W-M",
        inputId: "U-TRACE",
        reason: "Synthetic revocation",
      },
      {
        op: "dependency.remove",
        prerequisiteId: "EDGE-B",
        dependentId: "EDGE-Z",
        inputId: "U-TRACE",
        reason: "Synthetic edge removal",
      },
    ]);

    applyNext(store, [
      {
        op: "workload.revoke",
        id: "W-Z",
        inputId: "U-TRACE",
        reason: "Synthetic confirmed estimate revocation",
      },
      {
        op: "workload.propose",
        id: "W-NEW",
        nodeId: "TASK-B",
        points: 8,
        rationale: "Supersede the target-confirmed estimate",
      },
      { op: "workload.confirm", id: "W-NEW", inputId: "U-OTHER" },
    ]);
    return { ...fixture, info: store.info(), secretBody };
  } finally {
    store.close();
  }
}

function createUnknownExtension(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.exec(`
      CREATE TABLE pm_project_unrelated_extension (
        id INTEGER PRIMARY KEY,
        note TEXT NOT NULL
      );
      INSERT INTO pm_project_unrelated_extension(id, note)
      VALUES (1, 'must be ignored and preserved');
    `);
  } finally {
    db.close();
  }
}

function createUnsupportedWorkloadExtension(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.exec(`
      CREATE TABLE pm_project_workload_schema (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL
      );
      INSERT INTO pm_project_workload_schema(id, version) VALUES (1, 99);
    `);
  } finally {
    db.close();
  }
}

function enableWal(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const row = db.prepare("PRAGMA journal_mode = WAL").get();
    assert.equal(String(row.journal_mode).toLowerCase(), "wal");
  } finally {
    db.close();
  }
}

function startSnapshotWriter(project, updates = 80) {
  const script = `
    import { ProjectStore } from ${JSON.stringify(projectStoreUrl)};
    const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
    const store = new ProjectStore(process.env.PM_PROJECT);
    process.send({ type: "ready" });
    process.once("message", async (message) => {
      if (message?.type !== "start") return;
      try {
        for (let index = 0; index < Number(process.env.PM_UPDATES); index += 1) {
          const current = store.info().revision;
          const next = current + 1;
          const inputId = next % 2 === 0 ? "U-SNAPSHOT" : "U-OTHER";
          store.apply({
            expectedRevision: current,
            actor: "synthetic-snapshot-writer",
            reason: "toggle the snapshot fact",
            changes: [{
              op: "fact.set",
              key: "fact.snapshot",
              value: String(next),
              certainty: "confirmed",
              inputId,
            }],
          });
          await wait(2);
        }
        store.close();
        process.send({ type: "done" }, () => process.disconnect());
      } catch (error) {
        try { store.close(); } catch {}
        process.send({
          type: "failure",
          code: error?.code ?? null,
          message: error?.message ?? "writer failed",
        }, () => process.disconnect());
      }
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      PM_PROJECT: project,
      PM_UPDATES: String(updates),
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
  let doneResolve;
  let doneReject;
  let reported = false;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const done = new Promise((resolve, reject) => {
    doneResolve = resolve;
    doneReject = reject;
  });
  child.on("message", (message) => {
    if (message?.type === "ready") readyResolve();
    if (message?.type === "done") {
      reported = true;
      doneResolve(message);
    }
    if (message?.type === "failure") {
      reported = true;
      doneReject(
        new Error(`snapshot writer failed (${message.code}): ${message.message}`),
      );
    }
  });
  child.on("error", (error) => {
    readyReject(error);
    doneReject(error);
  });
  child.on("exit", (code, signal) => {
    if (!reported) {
      const error = new Error(
        `snapshot writer exited before reporting (${code}/${signal}): ${stderr}`,
      );
      readyReject(error);
      doneReject(error);
    }
  });
  ready.catch(() => {});
  done.catch(() => {});
  return { child, ready, done };
}

async function withTimeout(promise, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${milliseconds}ms`)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await withTimeout(exited, 10_000, "snapshot writer exit");
}

test("exports return exact empty trace and unused contracts without writes or optional tables", async (t) => {
  const { project } = temporaryProject(t, "pm-trace-empty-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-EMPTY", "user", {
        text: "EMPTY-RAW-BODY-MUST-NOT-APPEAR",
        source: "synthetic empty source",
      }),
    ]);
  } finally {
    store.close();
  }
  createUnknownExtension(project);
  const before = databaseSnapshot(project);
  const createdAt = historyCreatedAt(project, [2]).get(2);
  const { traceInput, unusedInputs } = await traceExports();

  const traced = await traceInput(project, "U-EMPTY");
  exactKeys(
    traced,
    [
      "projectId",
      "revision",
      "input",
      "facts",
      "questions",
      "nodes",
      "workload",
      "dependencies",
      "history",
    ],
    "trace",
  );
  exactKeys(traced.input, ["id", "kind", "source", "addedRevision"], "trace.input");
  assert.deepEqual(traced, {
    projectId: before.meta.project_id,
    revision: 2,
    input: {
      id: "U-EMPTY",
      kind: "user",
      source: "synthetic empty source",
      addedRevision: 2,
    },
    facts: [],
    questions: [],
    nodes: [],
    workload: [],
    dependencies: [],
    history: [{ revision: 2, createdAt, ops: ["input.add"] }],
  });
  assert.equal(JSON.stringify(traced).includes("EMPTY-RAW-BODY"), false);

  const unused = await unusedInputs(project, {});
  exactKeys(unused, ["projectId", "revision", "kind", "inputs"], "unused");
  assert.deepEqual(unused, {
    projectId: before.meta.project_id,
    revision: 2,
    kind: null,
    inputs: [{ id: "U-EMPTY", kind: "user", addedRevision: 2 }],
  });

  assert.deepEqual(databaseSnapshot(project), before);
  assert.deepEqual(extensionTables(project, "pm_project_workload_"), []);
  assert.deepEqual(extensionTables(project, "pm_project_dependency_"), []);
  assert.deepEqual(extensionTables(project, "pm_project_unrelated_"), [
    "pm_project_unrelated_extension",
  ]);
});

test("traceInput reports only current explicit references with sorted role arrays and no raw text", async (t) => {
  const fixture = buildRichProject(t);
  const { traceInput } = await traceExports();
  const result = await traceInput(fixture.project, "U-TRACE");

  assert.equal(result.projectId, fixture.info.id);
  assert.equal(result.revision, fixture.info.revision);
  assert.deepEqual(result.input, {
    id: "U-TRACE",
    kind: "user",
    source: "synthetic dialogue",
    addedRevision: 2,
  });
  assert.deepEqual(result.facts, [
    { key: "fact.A", certainty: "confirmed" },
    { key: "fact.z", certainty: "confirmed" },
  ]);
  assert.deepEqual(result.questions, [
    { id: "Q-A", state: "answered", roles: ["answer"] },
    { id: "Q-SOURCE", state: "open", roles: ["source"] },
    {
      id: "Q-Z",
      state: "answered",
      roles: ["source", "answer"],
    },
  ]);
  assert.deepEqual(result.nodes, [
    {
      id: "N-A",
      title: "Alpha target node",
      state: "planned",
      roles: ["evidence"],
    },
    {
      id: "N-M",
      title: "Middle target node",
      state: "planned",
      roles: ["source"],
    },
    {
      id: "N-Z",
      title: "Zulu target node",
      state: "planned",
      roles: ["source", "evidence"],
    },
  ]);
  assert.deepEqual(result.workload, [
    { id: "W-A", nodeId: "TASK-B", roles: ["confirm"] },
    { id: "W-M", nodeId: "TASK-C", roles: ["revoke"] },
    {
      id: "W-Z",
      nodeId: "TASK-A",
      roles: ["confirm", "revoke"],
    },
  ]);
  assert.deepEqual(result.dependencies, [
    { prerequisiteId: "EDGE-A", dependentId: "EDGE-B" },
    { prerequisiteId: "EDGE-A", dependentId: "EDGE-Z" },
  ]);
  assert.deepEqual(
    result.history.map(({ revision }) => revision),
    [2, 3, 4],
  );
  for (const [index, entry] of result.history.entries()) {
    exactKeys(entry, ["revision", "createdAt", "ops"], `history[${index}]`);
    assert.equal(Array.isArray(entry.ops), true);
    assert.equal(entry.ops.every((op) => typeof op === "string"), true);
  }
  assert.equal(JSON.stringify(result).includes(fixture.secretBody), false);
});

test("history scans beyond fifty events, filters changes, preserves duplicate op order, and finds nested inputId", async (t) => {
  const { project } = temporaryProject(t, "pm-trace-history-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-HISTORY-LONG"),
      input("U-HISTORY-OTHER"),
      {
        op: "fact.set",
        key: "fact.z-long",
        value: "target",
        certainty: "confirmed",
        inputId: "U-HISTORY-LONG",
      },
      {
        op: "fact.set",
        key: "fact.other-long",
        value: "other",
        certainty: "confirmed",
        inputId: "U-HISTORY-OTHER",
      },
      {
        op: "fact.set",
        key: "fact.a-long",
        value: "target again",
        certainty: "confirmed",
        inputId: "U-HISTORY-LONG",
      },
    ]);
    for (let index = 0; index < 55; index += 1) {
      applyNext(
        store,
        [{ op: "project.update", patch: { name: `Synthetic history ${index}` } }],
        `irrelevant history ${index}`,
      );
    }
    applyNext(store, [
      node("N-HISTORY-LONG", { inputId: "U-HISTORY-OTHER" }),
      {
        op: "node.update",
        id: "N-HISTORY-LONG",
        patch: { inputId: "U-HISTORY-LONG" },
      },
      {
        op: "fact.set",
        key: "fact.other-final",
        value: "irrelevant",
        certainty: "confirmed",
        inputId: "U-HISTORY-OTHER",
      },
    ]);
    assert.equal(store.info().revision, 58);
  } finally {
    store.close();
  }

  const times = historyCreatedAt(project, [2, 58]);
  const { traceInput } = await traceExports();
  const result = await traceInput(project, "U-HISTORY-LONG");
  assert.equal(result.revision, 58);
  assert.equal(result.input.addedRevision, 2);
  assert.deepEqual(result.history, [
    {
      revision: 2,
      createdAt: times.get(2),
      ops: ["input.add", "fact.set", "fact.set"],
    },
    {
      revision: 58,
      createdAt: times.get(58),
      ops: ["node.update"],
    },
  ]);
  assert.deepEqual(result.nodes, [
    {
      id: "N-HISTORY-LONG",
      title: "Synthetic task N-HISTORY-LONG",
      state: "planned",
      roles: ["source"],
    },
  ]);
});

test("missing input.add audit produces null addedRevision and remains eligible for unused", async (t) => {
  const { project } = temporaryProject(t, "pm-trace-missing-add-history-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-NO-ADD-AUDIT", "user", {
        text: "NO-AUDIT-RAW-BODY-MUST-NOT-APPEAR",
      }),
    ]);
  } finally {
    store.close();
  }
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.prepare(
      "UPDATE pm_project_history SET changes_json = ? WHERE revision = 2",
    ).run(
      JSON.stringify([
        { op: "project.update", patch: { name: "synthetic audit gap" } },
      ]),
    );
  } finally {
    db.close();
  }

  const { traceInput, unusedInputs } = await traceExports();
  const traced = await traceInput(project, "U-NO-ADD-AUDIT");
  assert.equal(traced.input.addedRevision, null);
  assert.deepEqual(traced.history, []);
  assert.equal(JSON.stringify(traced).includes("NO-AUDIT-RAW-BODY"), false);
  assert.deepEqual((await unusedInputs(project, {})).inputs, [
    { id: "U-NO-ADD-AUDIT", kind: "user", addedRevision: null },
  ]);
});

test("unusedInputs excludes every current or audited reference, ignores prose mentions, filters kind, and sorts by codepoint", async (t) => {
  const fixture = buildRichProject(t);
  const { unusedInputs } = await traceExports();

  const all = await unusedInputs(fixture.project, {});
  assert.deepEqual(all, {
    projectId: fixture.info.id,
    revision: fixture.info.revision,
    kind: null,
    inputs: [
      { id: "O-UNUSED", kind: "observation", addedRevision: 2 },
      { id: "U-MENTION", kind: "user", addedRevision: 2 },
      { id: "U-UNUSED", kind: "user", addedRevision: 2 },
    ],
  });
  assert.deepEqual(
    all.inputs.map(({ id }) => id),
    [...all.inputs.map(({ id }) => id)].sort(compareCodepoints),
  );
  assert.deepEqual(await unusedInputs(fixture.project, { kind: "user" }), {
    projectId: fixture.info.id,
    revision: fixture.info.revision,
    kind: "user",
    inputs: [
      { id: "U-MENTION", kind: "user", addedRevision: 2 },
      { id: "U-UNUSED", kind: "user", addedRevision: 2 },
    ],
  });
  assert.deepEqual(
    await unusedInputs(fixture.project, { kind: "observation" }),
    {
      projectId: fixture.info.id,
      revision: fixture.info.revision,
      kind: "observation",
      inputs: [{ id: "O-UNUSED", kind: "observation", addedRevision: 2 }],
    },
  );
  assert.equal(
    all.inputs.some(({ id }) => id === "U-HISTORY"),
    false,
    "a historical fact reference must disqualify an otherwise-currently-unused input",
  );
});

test("API rejects invalid arguments, reports missing inputs, and never initializes a project", async (t) => {
  const { root, project } = temporaryProject(t, "pm-trace-api-errors-");
  const missingProject = join(root, "uninitialized");
  mkdirSync(missingProject);
  const { traceInput, unusedInputs } = await traceExports();

  await assert.rejects(
    async () => traceInput(project, "bad id"),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    async () => traceInput(project, 1),
    expectCode("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    async () => traceInput(project, "U-MISSING"),
    expectCode("NOT_FOUND"),
  );
  await assert.rejects(
    async () => traceInput("", "U-MISSING"),
    expectCode("INVALID_ARGUMENT"),
  );
  const { proxy: revokedOptions, revoke: revokeOptions } = Proxy.revocable({}, {});
  revokeOptions();
  for (const options of [
    null,
    [],
    { kind: "invalid" },
    { kind: 1 },
    { extra: true },
    revokedOptions,
  ]) {
    await assert.rejects(
      async () => unusedInputs(project, options),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  await assert.rejects(
    async () => traceInput(missingProject, "U-MISSING"),
    expectCode("NOT_INITIALIZED"),
  );
  await assert.rejects(
    async () => unusedInputs(missingProject, {}),
    expectCode("NOT_INITIALIZED"),
  );
  assert.equal(existsSync(join(missingProject, ".pm")), false);
});

test("known extension validation errors propagate before tracing", async (t) => {
  const { project } = temporaryProject(t, "pm-trace-extension-error-");
  createUnsupportedWorkloadExtension(project);
  const before = databaseSnapshot(project);
  const { traceInput, unusedInputs } = await traceExports();

  await assert.rejects(
    async () => traceInput(project, "U-MISSING"),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  await assert.rejects(
    async () => unusedInputs(project, {}),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  assert.deepEqual(databaseSnapshot(project), before);
});

test("CLI help is backup-style JSON for global and command-specific help without a project", () => {
  let baseline;
  for (const args of [["--help"], ["help"], ["input", "--help"], ["unused", "--help"]]) {
    const payload = assertCliSuccess(
      runTraceCli(args, { nodeArgs: ["--trace-warnings"] }),
      `help ${args.join(" ")}`,
    );
    exactKeys(payload, ["usage", "commands"], "help payload");
    assert.equal(payload.usage, "node src/trace-cli.js <command> [options]");
    assert.deepEqual(payload.commands, {
      input: "input --project ROOT --id ID",
      unused: "unused --project ROOT [--kind user|observation]",
    });
    baseline ??= payload;
    assert.deepEqual(payload, baseline);
  }
});

test("CLI input and unused responses exactly match API results and leave database bytes unchanged", async (t) => {
  const fixture = buildRichProject(t);
  const before = databaseSnapshot(fixture.project);
  const { traceInput, unusedInputs } = await traceExports();
  const expectedTrace = await traceInput(fixture.project, "U-TRACE");
  const expectedUnused = await unusedInputs(fixture.project, {});
  const expectedUsers = await unusedInputs(fixture.project, { kind: "user" });

  assert.deepEqual(
    assertCliSuccess(
      runTraceCli(["input", "--project", fixture.project, "--id", "U-TRACE"]),
      "trace input CLI",
    ),
    expectedTrace,
  );
  assert.deepEqual(
    assertCliSuccess(
      runTraceCli(["unused", "--project", fixture.project]),
      "trace unused CLI",
    ),
    expectedUnused,
  );
  assert.deepEqual(
    assertCliSuccess(
      runTraceCli([
        "unused",
        "--project",
        fixture.project,
        "--kind",
        "user",
      ]),
      "trace unused user CLI",
    ),
    expectedUsers,
  );
  assert.deepEqual(databaseSnapshot(fixture.project), before);
});

test("CLI strictly rejects malformed commands and options with one-line INVALID_ARGUMENT errors", (t) => {
  const { project } = temporaryProject(t, "pm-trace-cli-invalid-");
  const cases = [
    ["missing command", []],
    ["unknown command", ["unknown"]],
    ["input missing project", ["input", "--id", "U-X"]],
    ["input missing id", ["input", "--project", project]],
    [
      "duplicate id",
      ["input", "--project", project, "--id", "U-X", "--id", "U-Y"],
    ],
    [
      "unknown input option",
      ["input", "--project", project, "--id", "U-X", "--kind", "user"],
    ],
    [
      "unexpected positional",
      ["input", "--project", project, "--id", "U-X", "extra"],
    ],
    ["missing option value", ["input", "--project", project, "--id"]],
    [
      "invalid id",
      ["input", "--project", project, "--id", "bad id"],
    ],
    [
      "invalid kind",
      ["unused", "--project", project, "--kind", "tool"],
    ],
    [
      "duplicate kind",
      [
        "unused",
        "--project",
        project,
        "--kind",
        "user",
        "--kind",
        "observation",
      ],
    ],
    ["unused positional", ["unused", "--project", project, "extra"]],
  ];
  for (const [label, args] of cases) {
    assertCliFailure(runTraceCli(args), "INVALID_ARGUMENT", label);
  }
});

test("CLI preserves NOT_FOUND, NOT_INITIALIZED, and known extension error codes", (t) => {
  const initialized = temporaryProject(t, "pm-trace-cli-errors-");
  assertCliFailure(
    runTraceCli([
      "input",
      "--project",
      initialized.project,
      "--id",
      "U-MISSING",
    ]),
    "NOT_FOUND",
    "missing trace input",
  );

  const missing = join(initialized.root, "not initialized");
  mkdirSync(missing);
  assertCliFailure(
    runTraceCli(["unused", "--project", missing]),
    "NOT_INITIALIZED",
    "uninitialized trace project",
  );
  assert.equal(existsSync(join(missing, ".pm")), false);

  const corrupt = temporaryProject(t, "pm-trace-cli-corrupt-");
  createUnsupportedWorkloadExtension(corrupt.project);
  assertCliFailure(
    runTraceCli(["unused", "--project", corrupt.project]),
    "UNSUPPORTED_SCHEMA_VERSION",
    "unsupported trace extension",
  );
});

test("traceInput reads revision and references from one WAL snapshot during concurrent writes", async (t) => {
  const { project } = temporaryProject(t, "pm-trace-snapshot-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("U-SNAPSHOT"),
      input("U-OTHER"),
      {
        op: "fact.set",
        key: "fact.snapshot",
        value: "2",
        certainty: "confirmed",
        inputId: "U-SNAPSHOT",
      },
    ]);
  } finally {
    store.close();
  }
  enableWal(project);
  const { traceInput } = await traceExports();
  const worker = startSnapshotWriter(project);
  try {
    await withTimeout(worker.ready, 10_000, "snapshot writer readiness");
    worker.child.send({ type: "start" });
    for (let index = 0; index < 80; index += 1) {
      const result = await traceInput(project, "U-SNAPSHOT");
      const hasSnapshotFact = result.facts.some(
        ({ key }) => key === "fact.snapshot",
      );
      assert.equal(
        hasSnapshotFact,
        result.revision % 2 === 0,
        `mixed snapshot at revision ${result.revision}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await withTimeout(worker.done, 20_000, "snapshot writer completion");
  } finally {
    await stopChild(worker.child);
  }
});
