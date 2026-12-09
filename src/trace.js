import { invalidKeysMessage } from "./key-errors.js";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ensureDependencyExtension } from "./dependency-store.js";
import { ensureKindExtension } from "./kind-store.js";
import { ProjectStore, projectDatabasePath } from "./project-store.js";
import { ensureWorkloadExtension } from "./workload.js";

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const INPUT_KINDS = new Set(["user", "observation"]);
const CERTAINTIES = new Set(["confirmed", "observed", "proposed"]);
const QUESTION_STATES = new Set(["open", "answered"]);
const NODE_STATES = new Set([
  "planned",
  "in_progress",
  "blocked",
  "done",
  "cancelled",
]);
const HISTORY_INPUT_KEYS = new Set(["inputId"]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function invalidState(message = "project trace data is invalid") {
  return codedError("INVALID_STATE", message);
}

function entityId(value, name) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function traceOptions(value) {
  if (value === undefined) return { kind: null };
  if (value === null || typeof value !== "object") {
    throw invalid("options must be an object");
  }

  let isArray;
  let prototype;
  let keys;
  let descriptors;
  try {
    isArray = Array.isArray(value);
    prototype = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
    descriptors = keys.map((key) =>
      Object.getOwnPropertyDescriptor(value, key),
    );
  } catch {
    throw invalid("options must be an object");
  }

  if (
    isArray ||
    (prototype !== Object.prototype && prototype !== null)
  ) {
    throw invalid("options must be an object");
  }
  if (
    keys.some((key) => key !== "kind") ||
    descriptors.some(
      (descriptor) => !descriptor?.enumerable || !("value" in descriptor),
    )
  ) {
    throw invalid(invalidKeysMessage("options", keys, [], ["kind"]));
  }
  const kindIndex = keys.indexOf("kind");
  if (kindIndex === -1) return { kind: null };
  const kind = descriptors[kindIndex].value;
  if (typeof kind !== "string" || !INPUT_KINDS.has(kind)) {
    throw invalid("kind must be user or observation");
  }
  return { kind };
}

function compareIds(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function readTransaction(db, operation) {
  db.exec("BEGIN");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the query error.
    }
    throw error;
  }
}

function storedString(value) {
  if (typeof value !== "string") throw invalidState();
  return value;
}

function storedId(value) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw invalidState();
  }
  return value;
}

function storedNullableId(value) {
  return value === null ? null : storedId(value);
}

function storedRevision(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw invalidState();
  return value;
}

function storedEnum(value, allowed) {
  if (typeof value !== "string" || !allowed.has(value)) throw invalidState();
  return value;
}

function collectHistoryInputIds(value) {
  const result = new Set();
  const pending = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === null || typeof current !== "object") continue;
    for (const [key, child] of Object.entries(current)) {
      if (HISTORY_INPUT_KEYS.has(key)) {
        if (child === null) continue;
        result.add(storedId(child));
      } else if (child !== null && typeof child === "object") {
        pending.push(child);
      }
    }
  }
  return result;
}

function analyzeHistory(rows) {
  const addedRevisionByInput = new Map();
  const entriesByInput = new Map();
  const referencedOutsideAdd = new Set();

  for (const row of rows) {
    const revision = storedRevision(row.revision);
    const createdAt = storedString(row.created_at);
    let changes;
    try {
      changes = JSON.parse(storedString(row.changes_json));
    } catch {
      throw invalidState("project history is invalid");
    }
    if (!Array.isArray(changes)) {
      throw invalidState("project history is invalid");
    }

    const opsByInput = new Map();
    for (const change of changes) {
      if (change === null || typeof change !== "object" || Array.isArray(change)) {
        throw invalidState("project history is invalid");
      }
      const op = storedString(change.op);
      const referenced = collectHistoryInputIds(change);
      for (const inputId of referenced) referencedOutsideAdd.add(inputId);

      if (op === "input.add") {
        const inputId = storedId(change.id);
        referenced.add(inputId);
        if (!addedRevisionByInput.has(inputId)) {
          addedRevisionByInput.set(inputId, revision);
        }
      }

      for (const inputId of referenced) {
        if (!opsByInput.has(inputId)) opsByInput.set(inputId, []);
        opsByInput.get(inputId).push(op);
      }
    }

    for (const [inputId, ops] of opsByInput) {
      if (!entriesByInput.has(inputId)) entriesByInput.set(inputId, []);
      entriesByInput.get(inputId).push({ revision, createdAt, ops });
    }
  }

  return { addedRevisionByInput, entriesByInput, referencedOutsideAdd };
}

function readSnapshot(db) {
  const meta = db
    .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
    .get();
  if (!meta) throw invalidState();
  const projectId = storedString(meta.project_id);
  const revision = storedRevision(meta.revision);

  const workloadPresent = ensureWorkloadExtension(db);
  const dependencyPresent = ensureDependencyExtension(db);
  const kindPresent = ensureKindExtension(db);

  const inputs = db
    .prepare(`
      SELECT id, kind, source
      FROM pm_project_inputs
      ORDER BY id ASC
    `)
    .all()
    .map((row) => ({
      id: storedId(row.id),
      kind: storedEnum(row.kind, INPUT_KINDS),
      source: storedString(row.source),
    }));

  const facts = db
    .prepare(`
      SELECT key, certainty, input_id
      FROM pm_project_facts
      ORDER BY key ASC
    `)
    .all()
    .map((row) => ({
      key: storedId(row.key),
      certainty: storedEnum(row.certainty, CERTAINTIES),
      inputId: storedNullableId(row.input_id),
    }));

  const questions = db
    .prepare(`
      SELECT id, state, input_id, answer_input_id
      FROM pm_project_questions
      ORDER BY id ASC
    `)
    .all()
    .map((row) => ({
      id: storedId(row.id),
      state: storedEnum(row.state, QUESTION_STATES),
      sourceInputId: storedId(row.input_id),
      answerInputId: storedNullableId(row.answer_input_id),
    }));

  const nodes = db
    .prepare(`
      SELECT id, title, state, input_id, evidence
      FROM pm_project_nodes
      ORDER BY id ASC
    `)
    .all()
    .map((row) => ({
      id: storedId(row.id),
      title: storedString(row.title),
      state: storedEnum(row.state, NODE_STATES),
      sourceInputId: storedNullableId(row.input_id),
      evidence: storedString(row.evidence),
    }));

  const workload = workloadPresent
    ? db
        .prepare(`
          SELECT id, node_id, answer_input_id, close_input_id
          FROM pm_project_workload_proposals
          ORDER BY id ASC
        `)
        .all()
        .map((row) => ({
          id: storedId(row.id),
          nodeId: storedId(row.node_id),
          confirmInputId: storedNullableId(row.answer_input_id),
          revokeInputId: storedNullableId(row.close_input_id),
        }))
    : [];

  const dependencies = dependencyPresent
    ? db
        .prepare(`
          SELECT prerequisite_id, dependent_id, input_id
          FROM pm_project_dependency_edges
          ORDER BY prerequisite_id ASC, dependent_id ASC
        `)
        .all()
        .map((row) => ({
          prerequisiteId: storedId(row.prerequisite_id),
          dependentId: storedId(row.dependent_id),
          inputId: storedId(row.input_id),
        }))
    : [];

  const kinds = kindPresent
    ? db
        .prepare(`
          SELECT node_id, input_id
          FROM pm_project_kinds
          ORDER BY node_id ASC
        `)
        .all()
        .map((row) => ({
          nodeId: storedId(row.node_id),
          inputId: storedId(row.input_id),
        }))
    : [];

  const history = analyzeHistory(
    db
      .prepare(`
        SELECT revision, changes_json, created_at
        FROM pm_project_history
        ORDER BY revision ASC
      `)
      .all(),
  );

  return {
    projectId,
    revision,
    inputs,
    facts,
    questions,
    nodes,
    workload,
    dependencies,
    kinds,
    history,
  };
}

function withSnapshot(projectDir, operation) {
  const dbPath = projectDatabasePath(projectDir);
  if (!existsSync(dbPath)) {
    const store = new ProjectStore(projectDir);
    store.close();
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  let store;
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("SELECT name FROM sqlite_schema ORDER BY name LIMIT 1").get();
    try {
      store = new ProjectStore(projectDir);
    } catch (error) {
      if (error?.code !== "INVALID_STATE") throw error;
    }
    return readTransaction(db, () => operation(readSnapshot(db)));
  } finally {
    try {
      store?.close();
    } finally {
      db.close();
    }
  }
}

function roles(pairs) {
  return pairs.filter(([, present]) => present).map(([role]) => role);
}

function inputAddedRevision(snapshot, id) {
  return snapshot.history.addedRevisionByInput.get(id) ?? null;
}

function traceSnapshot(snapshot, id) {
  const input = snapshot.inputs.find((entry) => entry.id === id);
  if (!input) throw codedError("NOT_FOUND", "input was not found");

  const facts = snapshot.facts
    .filter((entry) => entry.inputId === id)
    .map(({ key, certainty }) => ({ key, certainty }));

  const questions = snapshot.questions
    .filter(
      (entry) => entry.sourceInputId === id || entry.answerInputId === id,
    )
    .map((entry) => ({
      id: entry.id,
      state: entry.state,
      roles: roles([
        ["source", entry.sourceInputId === id],
        ["answer", entry.answerInputId === id],
      ]),
    }));

  const nodes = snapshot.nodes
    .filter(
      (entry) =>
        entry.sourceInputId === id || entry.evidence.trim() === id,
    )
    .map((entry) => ({
      id: entry.id,
      title: entry.title,
      state: entry.state,
      roles: roles([
        ["source", entry.sourceInputId === id],
        ["evidence", entry.evidence.trim() === id],
      ]),
    }));

  const workload = snapshot.workload
    .filter(
      (entry) => entry.confirmInputId === id || entry.revokeInputId === id,
    )
    .map((entry) => ({
      id: entry.id,
      nodeId: entry.nodeId,
      roles: roles([
        ["confirm", entry.confirmInputId === id],
        ["revoke", entry.revokeInputId === id],
      ]),
    }));

  const dependencies = snapshot.dependencies
    .filter((entry) => entry.inputId === id)
    .map(({ prerequisiteId, dependentId }) => ({
      prerequisiteId,
      dependentId,
    }));

  return {
    projectId: snapshot.projectId,
    revision: snapshot.revision,
    input: {
      id: input.id,
      kind: input.kind,
      source: input.source,
      addedRevision: inputAddedRevision(snapshot, id),
    },
    facts,
    questions,
    nodes,
    workload,
    dependencies,
    history: snapshot.history.entriesByInput.get(id) ?? [],
  };
}

function unusedSnapshot(snapshot, kind) {
  const inputIds = new Set(snapshot.inputs.map(({ id }) => id));
  const used = new Set(snapshot.history.referencedOutsideAdd);

  for (const entry of snapshot.facts) {
    if (entry.inputId !== null) used.add(entry.inputId);
  }
  for (const entry of snapshot.questions) {
    used.add(entry.sourceInputId);
    if (entry.answerInputId !== null) used.add(entry.answerInputId);
  }
  for (const entry of snapshot.nodes) {
    if (entry.sourceInputId !== null) used.add(entry.sourceInputId);
    const evidenceId = entry.evidence.trim();
    if (inputIds.has(evidenceId)) used.add(evidenceId);
  }
  for (const entry of snapshot.workload) {
    if (entry.confirmInputId !== null) used.add(entry.confirmInputId);
    if (entry.revokeInputId !== null) used.add(entry.revokeInputId);
  }
  for (const entry of snapshot.dependencies) used.add(entry.inputId);
  for (const entry of snapshot.kinds) used.add(entry.inputId);

  const inputs = snapshot.inputs
    .filter((entry) => (kind === null || entry.kind === kind) && !used.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      addedRevision: inputAddedRevision(snapshot, entry.id),
    }))
    .sort((left, right) => compareIds(left.id, right.id));

  return {
    projectId: snapshot.projectId,
    revision: snapshot.revision,
    kind,
    inputs,
  };
}

export function traceInput(projectDir, id) {
  const checkedId = entityId(id, "id");
  return withSnapshot(projectDir, (snapshot) => traceSnapshot(snapshot, checkedId));
}

export function unusedInputs(projectDir, options = undefined) {
  const { kind } = traceOptions(options);
  return withSnapshot(projectDir, (snapshot) => unusedSnapshot(snapshot, kind));
}
