import { invalidKeysMessage } from "./key-errors.js";
import { pathLayout, projectDatabasePath } from "./project-path.js";
import { existsSync, mkdirSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  normalizeOwnerLabel,
  validateBatch,
  validateInputLabel,
  validateIntakeDisposition,
  validateLabelActor,
  validateProject,
} from "./project-validation.js";
import {
  applyWorkloadChange,
  ensureWorkloadExtension,
  finalizeWorkloadChanges,
  readProgress,
  readWorkload,
} from "./workload.js";
import {
  applyDependencyChange,
  ensureDependencyExtension,
  finalizeDependencyChanges,
  readDependencies,
  readDependencyImpact,
} from "./dependency-store.js";
import {
  applyOwnerChange,
  ensureOwnerExtension,
  finalizeOwnerChanges,
  readOwners,
} from "./owner-store.js";
import {
  applyKindChange,
  ensureKindExtension,
  finalizeKindChanges,
  readKinds,
} from "./kind-store.js";
import {
  applyDocumentChange,
  DOCUMENT_ID_REGEXP,
  DOCUMENT_KIND_VALUES,
  ensureDocumentExtension,
  finalizeDocumentChanges,
  listDocuments as readDocuments,
  readDocument as readStoredDocument,
} from "./document-store.js";
import { readNodeDispatch } from "./node-dispatch.js";
import { readNextTask } from "./next-task.js";
import { suggestKind } from "./kind-suggest.js";
import {
  bindKindProposal,
  KIND_PROPOSAL_REASON,
  proposalItems,
  proposalRequest,
  validateKindProposal,
} from "./kind-proposal.js";
import { TASK_KINDS } from "./task-models.js";
import {
  applyIntakeChange,
  ensureIntakeExtension,
  finalizeIntakeChanges,
  readIntake,
} from "./intake-store.js";
import {
  applyLabelChange,
  ensureLabelExtension,
  finalizeLabelChanges,
  readLabels,
} from "./label-store.js";
import {
  applyLedgerChange,
  ensureLedgerExtension,
  readRecord,
  readRecords,
} from "./ledger.js";
import {
  applyConstraintChange,
  ensureConstraintExtension,
  readConstraint,
  readConstraints,
  readReviews,
  readVerifications,
} from "./constraint-store.js";
import {
  hasErrorPatternExtension,
  proposeConstraintFromErrorPattern,
  recordErrorPattern as storeErrorPattern,
} from "./error-pattern-store.js";

const SCHEMA_VERSION = 1;
const MAX_BATCH_CHANGES = 200;
const KIND_APPLY_REASON = "apply unique kind suggestions";
const NODE_STATES = [
  "planned",
  "in_progress",
  "blocked",
  "done",
  "cancelled",
];

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function plainOptions(value, allowed, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.some((key) => typeof key !== "string" || !allowed.includes(key)) ||
    keys.some((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return !descriptor?.enumerable || !("value" in descriptor);
    })
  ) {
    throw invalid(invalidKeysMessage(name, keys, [], allowed));
  }
  return value;
}

function entityId(value, name) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(value)
  ) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function documentId(value, name) {
  if (typeof value !== "string" || !DOCUMENT_ID_REGEXP.test(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function validateKindConfirmOptions(options) {
  const checked = plainOptions(
    options,
    ["proposal", "inputId", "expectedRevision", "actor", "nodeIds"],
    "kind confirm options",
  );
  if (
    !Object.hasOwn(checked, "proposal") ||
    !Object.hasOwn(checked, "inputId") ||
    !Object.hasOwn(checked, "expectedRevision") ||
    !Object.hasOwn(checked, "actor")
  ) {
    throw invalid(
      invalidKeysMessage(
        "kind confirm options",
        Object.keys(checked),
        ["proposal", "inputId", "expectedRevision", "actor"],
        ["nodeIds"],
      ),
    );
  }
  const proposal = validateKindProposal(checked.proposal);
  const validated = validateBatch({
    expectedRevision: checked.expectedRevision,
    actor: checked.actor,
    reason: KIND_PROPOSAL_REASON,
    changes: [
      { op: "kind.set", nodeId: "KIND-CONFIRM", kind: "write", inputId: checked.inputId },
    ],
  });
  let nodeIds = null;
  if (Object.hasOwn(checked, "nodeIds")) {
    const list = checked.nodeIds;
    if (
      !Array.isArray(list) ||
      Object.getPrototypeOf(list) !== Array.prototype ||
      list.length === 0 ||
      list.length > 100
    ) {
      throw invalid("nodeIds must list 1-100 node IDs");
    }
    nodeIds = Array.from(list, (value, index) => entityId(value, `nodeIds[${index}]`));
    if (new Set(nodeIds).size !== nodeIds.length) {
      throw invalid("nodeIds contains a duplicate node ID");
    }
  }
  return {
    proposal,
    inputId: validated.changes[0].inputId,
    expectedRevision: validated.expectedRevision,
    actor: validated.actor,
    nodeIds,
  };
}

function validateKindApplyOptions(options) {
  const checked = plainOptions(
    options,
    ["rootId", "inputId", "expectedRevision", "actor"],
    "kind apply options",
  );
  if (
    !Object.hasOwn(checked, "inputId") ||
    !Object.hasOwn(checked, "expectedRevision") ||
    !Object.hasOwn(checked, "actor")
  ) {
    throw invalid(
      invalidKeysMessage(
        "kind apply options",
        Object.keys(checked),
        ["inputId", "expectedRevision", "actor"],
        ["rootId"],
      ),
    );
  }
  const rootId = Object.hasOwn(checked, "rootId") ? checked.rootId : null;
  if (rootId !== null) entityId(rootId, "rootId");
  const validated = validateBatch({
    expectedRevision: checked.expectedRevision,
    actor: checked.actor,
    reason: KIND_APPLY_REASON,
    changes: [
      {
        op: "kind.set",
        nodeId: "KIND-APPLY",
        kind: "write",
        inputId: checked.inputId,
      },
    ],
  });
  return {
    rootId,
    inputId: validated.changes[0].inputId,
    expectedRevision: validated.expectedRevision,
    actor: validated.actor,
  };
}

function limitValue(value, name = "limit") {
  if (!Number.isSafeInteger(value) || value < 1 || value > 50) {
    throw invalid(`${name} must be an integer from 1 to 50`);
  }
  return value;
}

function booleanValue(value, name) {
  if (typeof value !== "boolean") {
    throw invalid(`${name} must be a boolean`);
  }
  return value;
}

function afterValue(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid("after must be a non-negative safe integer");
  }
  return value;
}

function ledgerFilter(value, allowed, name) {
  if (value === null) return null;
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw invalid(`${name} is invalid; allowed: ${allowed.join(", ")}`);
  }
  return value;
}

function validateCaptureOptions(options) {
  const checked = plainOptions(
    options,
    ["text", "label", "id", "source", "by", "actor", "reason"],
    "capture input options",
  );
  for (const required of ["text", "label"]) {
    if (!Object.hasOwn(checked, required)) {
      throw invalid(
        invalidKeysMessage(
          "capture input options",
          Object.keys(checked),
          ["text", "label"],
          ["id", "source", "by", "actor", "reason"],
        ),
      );
    }
  }
  validateInputLabel(checked.label);
  if (Object.hasOwn(checked, "id")) entityId(checked.id, "id");
  const by = Object.hasOwn(checked, "by")
    ? validateLabelActor(checked.by, "by")
    : "agent";
  return {
    text: checked.text,
    label: checked.label,
    id: checked.id,
    source: Object.hasOwn(checked, "source") ? checked.source : "direct:user",
    by,
    actor: Object.hasOwn(checked, "actor") ? checked.actor : "assistant",
    reason: Object.hasOwn(checked, "reason") ? checked.reason : "M7 原话录入",
  };
}

function tableExists(db, name) {
  return Boolean(
    db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(name),
  );
}

function transaction(db, operation) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the operation error.
    }
    throw error;
  }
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
      // Preserve the operation error.
    }
    throw error;
  }
}

function createSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pm_project_schema (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pm_project_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      objective TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pm_project_inputs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('user', 'observation')),
      text TEXT NOT NULL,
      source TEXT NOT NULL,
      created_revision INTEGER NOT NULL,
      created_index INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pm_project_facts (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      certainty TEXT NOT NULL CHECK (certainty IN ('confirmed', 'observed', 'proposed')),
      input_id TEXT REFERENCES pm_project_inputs(id),
      updated_revision INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pm_project_questions (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
      state TEXT NOT NULL CHECK (state IN ('open', 'answered')),
      answer_input_id TEXT REFERENCES pm_project_inputs(id),
      decision TEXT,
      created_revision INTEGER NOT NULL,
      created_index INTEGER NOT NULL,
      CHECK (
        (state = 'open' AND answer_input_id IS NULL AND decision IS NULL)
        OR
        (state = 'answered' AND answer_input_id IS NOT NULL AND decision IS NOT NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS pm_project_nodes (
      id TEXT PRIMARY KEY,
      parent_id TEXT REFERENCES pm_project_nodes(id),
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('planned', 'in_progress', 'blocked', 'done', 'cancelled')),
      acceptance TEXT NOT NULL,
      evidence TEXT NOT NULL,
      input_id TEXT REFERENCES pm_project_inputs(id),
      created_revision INTEGER NOT NULL,
      created_index INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pm_project_node_questions (
      node_id TEXT NOT NULL REFERENCES pm_project_nodes(id) ON DELETE CASCADE,
      question_id TEXT NOT NULL REFERENCES pm_project_questions(id),
      position INTEGER NOT NULL,
      PRIMARY KEY (node_id, question_id),
      UNIQUE (node_id, position)
    );

    CREATE TABLE IF NOT EXISTS pm_project_history (
      revision INTEGER PRIMARY KEY CHECK (revision > 0),
      actor TEXT NOT NULL,
      reason TEXT NOT NULL,
      changes_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

function schemaVersion(db) {
  if (!tableExists(db, "pm_project_schema")) return null;
  const row = db
    .prepare("SELECT version FROM pm_project_schema WHERE id = 1")
    .get();
  return row?.version ?? null;
}

function ensureSupportedSchema(db) {
  const version = schemaVersion(db);
  if (version === null) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  if (version !== SCHEMA_VERSION) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "project schema version is not supported",
    );
  }
  if (!tableExists(db, "pm_project_meta")) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  const meta = db.prepare("SELECT id FROM pm_project_meta WHERE id = 1").get();
  if (!meta) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
}

function rowExists(db, table, idColumn, id) {
  return Boolean(
    db
      .prepare(`SELECT 1 AS present FROM ${table} WHERE ${idColumn} = ?`)
      .get(id),
  );
}

function requireInput(db, id) {
  const row = db
    .prepare("SELECT kind FROM pm_project_inputs WHERE id = ?")
    .get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced input was not found");
  return row;
}

function requireQuestion(db, id) {
  const row = db
    .prepare("SELECT state FROM pm_project_questions WHERE id = ?")
    .get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced question was not found");
  return row;
}

function requireNode(db, id) {
  const row = db
    .prepare("SELECT id FROM pm_project_nodes WHERE id = ?")
    .get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced node was not found");
  return row;
}

function validateFactSource(db, certainty, inputId) {
  if (certainty === "confirmed") {
    if (inputId === null || requireInput(db, inputId).kind !== "user") {
      throw codedError(
        "INVALID_STATE",
        "confirmed facts require a user input",
      );
    }
    return;
  }
  if (certainty === "observed") {
    if (inputId === null || requireInput(db, inputId).kind !== "observation") {
      throw codedError(
        "INVALID_STATE",
        "observed facts require an observation input",
      );
    }
    return;
  }
  if (inputId !== null) requireInput(db, inputId);
}

function replaceNodeQuestions(db, nodeId, ids) {
  for (const id of ids) requireQuestion(db, id);
  db.prepare("DELETE FROM pm_project_node_questions WHERE node_id = ?").run(
    nodeId,
  );
  const insert = db.prepare(`
    INSERT INTO pm_project_node_questions (node_id, question_id, position)
    VALUES (?, ?, ?)
  `);
  ids.forEach((id, index) => insert.run(nodeId, id, index));
}

function applyChange(db, change, revision, index) {
  switch (change.op) {
    case "input.add":
      if (rowExists(db, "pm_project_inputs", "id", change.id)) {
        throw codedError("CONFLICT", "input id already exists");
      }
      db.prepare(`
        INSERT INTO pm_project_inputs (
          id, kind, text, source, created_revision, created_index
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        change.id,
        change.kind,
        change.text,
        change.source,
        revision,
        index,
      );
      return;
    case "fact.set":
      validateFactSource(db, change.certainty, change.inputId);
      db.prepare(`
        INSERT INTO pm_project_facts (
          key, value, certainty, input_id, updated_revision
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          certainty = excluded.certainty,
          input_id = excluded.input_id,
          updated_revision = excluded.updated_revision
      `).run(
        change.key,
        change.value,
        change.certainty,
        change.inputId,
        revision,
      );
      return;
    case "question.add":
      if (rowExists(db, "pm_project_questions", "id", change.id)) {
        throw codedError("CONFLICT", "question id already exists");
      }
      requireInput(db, change.inputId);
      db.prepare(`
        INSERT INTO pm_project_questions (
          id, text, input_id, state, answer_input_id, decision,
          created_revision, created_index
        ) VALUES (?, ?, ?, 'open', NULL, NULL, ?, ?)
      `).run(change.id, change.text, change.inputId, revision, index);
      return;
    case "question.answer": {
      const question = db
        .prepare("SELECT state FROM pm_project_questions WHERE id = ?")
        .get(change.id);
      if (!question) throw codedError("NOT_FOUND", "question was not found");
      if (question.state !== "open") {
        throw codedError("INVALID_STATE", "question is not open");
      }
      if (requireInput(db, change.answerInputId).kind !== "user") {
        throw codedError("INVALID_STATE", "question answers require user input");
      }
      db.prepare(`
        UPDATE pm_project_questions
        SET state = 'answered', answer_input_id = ?, decision = ?
        WHERE id = ?
      `).run(change.answerInputId, change.decision, change.id);
      return;
    }
    case "node.add":
      if (rowExists(db, "pm_project_nodes", "id", change.id)) {
        throw codedError("CONFLICT", "node id already exists");
      }
      if (change.parentId !== null) requireNode(db, change.parentId);
      if (change.inputId !== null) requireInput(db, change.inputId);
      for (const id of change.questionIds) requireQuestion(db, id);
      db.prepare(`
        INSERT INTO pm_project_nodes (
          id, parent_id, title, description, category, state,
          acceptance, evidence, input_id, created_revision, created_index
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        change.id,
        change.parentId,
        change.title,
        change.description,
        change.category,
        change.state,
        change.acceptance,
        change.evidence,
        change.inputId,
        revision,
        index,
      );
      replaceNodeQuestions(db, change.id, change.questionIds);
      return;
    case "node.update": {
      requireNode(db, change.id);
      if (Object.hasOwn(change.patch, "parentId")) {
        if (change.patch.parentId === change.id) {
          throw codedError("TREE_CYCLE", "node cannot be its own parent");
        }
        if (change.patch.parentId !== null) requireNode(db, change.patch.parentId);
      }
      if (
        Object.hasOwn(change.patch, "inputId") &&
        change.patch.inputId !== null
      ) {
        requireInput(db, change.patch.inputId);
      }
      if (Object.hasOwn(change.patch, "questionIds")) {
        for (const id of change.patch.questionIds) requireQuestion(db, id);
      }

      const columns = {
        parentId: "parent_id",
        title: "title",
        description: "description",
        category: "category",
        state: "state",
        acceptance: "acceptance",
        evidence: "evidence",
        inputId: "input_id",
      };
      const entries = Object.entries(change.patch).filter(
        ([key]) => key !== "questionIds",
      );
      if (entries.length > 0) {
        const assignments = entries.map(([key]) => `${columns[key]} = ?`);
        db.prepare(
          `UPDATE pm_project_nodes SET ${assignments.join(", ")} WHERE id = ?`,
        ).run(...entries.map(([, value]) => value), change.id);
      }
      if (Object.hasOwn(change.patch, "questionIds")) {
        replaceNodeQuestions(db, change.id, change.patch.questionIds);
      }
      return;
    }
    case "project.update": {
      const entries = Object.entries(change.patch);
      const columns = { name: "name", objective: "objective" };
      db.prepare(
        `UPDATE pm_project_meta SET ${entries
          .map(([key]) => `${columns[key]} = ?`)
          .join(", ")} WHERE id = 1`,
      ).run(...entries.map(([, value]) => value));
      return;
    }
    default:
      throw invalid("change operation is invalid");
  }
}

function nodeRecords(db) {
  const questionRows = db
    .prepare(`
      SELECT node_id, question_id
      FROM pm_project_node_questions
      ORDER BY node_id ASC, position ASC
    `)
    .all();
  const questions = new Map();
  for (const row of questionRows) {
    if (!questions.has(row.node_id)) questions.set(row.node_id, []);
    questions.get(row.node_id).push(row.question_id);
  }
  return db
    .prepare(`
      SELECT
        id, parent_id, title, description, category, state,
        acceptance, evidence, input_id
      FROM pm_project_nodes
      ORDER BY id ASC
    `)
    .all()
    .map((row) => ({
      id: row.id,
      title: row.title,
      parentId: row.parent_id,
      description: row.description,
      category: row.category,
      state: row.state,
      acceptance: row.acceptance,
      evidence: row.evidence,
      inputId: row.input_id,
      questionIds: questions.get(row.id) ?? [],
    }));
}

function analyzeTree(records) {
  const byId = new Map(records.map((node) => [node.id, node]));
  const children = new Map(records.map((node) => [node.id, []]));
  const roots = [];
  for (const node of records) {
    if (node.parentId === null) {
      roots.push(node.id);
    } else {
      if (!byId.has(node.parentId)) {
        throw codedError("INVALID_STATE", "plan tree contains an orphan node");
      }
      children.get(node.parentId).push(node.id);
    }
  }
  roots.sort();
  for (const ids of children.values()) ids.sort();

  const colors = new Map();
  function visit(id) {
    const color = colors.get(id) ?? 0;
    if (color === 1) throw codedError("TREE_CYCLE", "plan tree contains a cycle");
    if (color === 2) return;
    colors.set(id, 1);
    for (const childId of children.get(id)) visit(childId);
    colors.set(id, 2);
  }
  for (const node of records) visit(node.id);
  return { byId, children, roots };
}

function treeOrder(rootId, roots, children) {
  const order = [];
  const pending = (rootId === null ? roots : [rootId]).slice().reverse();
  while (pending.length > 0) {
    const id = pending.pop();
    order.push(id);
    const childIds = children.get(id);
    for (let index = childIds.length - 1; index >= 0; index -= 1) {
      pending.push(childIds[index]);
    }
  }
  return order;
}

function readKindSuggestions(db, rootId, extensionPresent) {
  const registeredKinds = readKinds(db, rootId, null, extensionPresent);
  const registeredNodeIds = new Set(
    registeredKinds.items.map(({ nodeId }) => nodeId),
  );
  const records = nodeRecords(db);
  const { byId, children, roots } = analyzeTree(records);
  const items = [];
  for (const id of treeOrder(rootId, roots, children)) {
    const node = byId.get(id);
    if (
      children.get(id).length !== 0 ||
      (node.state !== "planned" && node.state !== "in_progress") ||
      registeredNodeIds.has(id)
    ) {
      continue;
    }
    items.push({
      nodeId: id,
      title: node.title,
      state: node.state,
      ...suggestKind({ title: node.title, category: node.category }),
    });
  }
  return {
    projectId: registeredKinds.projectId,
    revision: registeredKinds.revision,
    rootId,
    items,
  };
}

function readKindProposalScope(db, rootId) {
  const extensionPresent = ensureKindExtension(db);
  const suggestions = readKindSuggestions(db, rootId, extensionPresent);
  const items = proposalItems(
    nodeRecords(db),
    suggestions.items.map(({ nodeId }) => nodeId),
  );
  return {
    projectId: suggestions.projectId,
    revision: suggestions.revision,
    items,
    suggestions: new Map(
      suggestions.items.map(({ nodeId, suggestion }) => [nodeId, suggestion]),
    ),
  };
}

// Writes kind.set changes as one new revision with one history entry.
// The caller holds the write transaction and has checked the input.
function writeKindSets(
  db,
  { currentRevision, applied, inputId, actor, reason, extensionPresent },
) {
  const revision = currentRevision + 1;
  if (!Number.isSafeInteger(revision)) {
    throw codedError("INVALID_STATE", "project revision limit reached");
  }
  const changes = applied.map(({ nodeId, kind }) => ({
    op: "kind.set",
    nodeId,
    kind,
    inputId,
  }));
  let present = extensionPresent;
  for (const change of changes) {
    present = applyKindChange(db, change, revision, present);
  }
  validateFinalState(db);
  finalizeKindChanges(db, revision, present);
  const now = new Date().toISOString();
  db.prepare(
    "UPDATE pm_project_meta SET revision = ?, updated_at = ? WHERE id = 1",
  ).run(revision, now);
  db.prepare(`
    INSERT INTO pm_project_history (
      revision, actor, reason, changes_json, created_at
    ) VALUES (?, ?, ?, ?, ?)
  `).run(revision, actor, reason, JSON.stringify(changes), now);
  return revision;
}

function requireKindApplyInput(db, inputId) {
  const row = db
    .prepare("SELECT kind FROM pm_project_inputs WHERE id = ?")
    .get(inputId);
  if (!row) throw codedError("NOT_FOUND", "referenced input was not found");
  if (row.kind !== "user") {
    throw codedError("INVALID_STATE", "kind change requires a user input");
  }
}

function effectivePointsByNode(db, records, children, extensionPresent) {
  const points = new Map();
  if (!extensionPresent) return points;
  const byId = new Map(records.map((node) => [node.id, node]));
  const rows = db
    .prepare(`
      SELECT
        node_id, points, scope_title, scope_description, scope_acceptance
      FROM pm_project_workload_proposals
      WHERE state = 'confirmed'
      ORDER BY node_id ASC
    `)
    .all();
  for (const row of rows) {
    const node = byId.get(row.node_id);
    if (
      node &&
      children.get(node.id).length === 0 &&
      node.state !== "cancelled" &&
      node.title === row.scope_title &&
      node.description === row.scope_description &&
      node.acceptance === row.scope_acceptance
    ) {
      points.set(node.id, row.points);
    }
  }
  return points;
}

function materializeSnapshotNodes(byId, children, roots, points) {
  const order = [];
  const pending = [...roots].reverse();
  while (pending.length > 0) {
    const id = pending.pop();
    order.push(id);
    const childIds = children.get(id);
    for (let index = childIds.length - 1; index >= 0; index -= 1) {
      pending.push(childIds[index]);
    }
  }

  const materialized = new Map();
  for (let index = order.length - 1; index >= 0; index -= 1) {
    const id = order[index];
    const node = byId.get(id);
    const childIds = children.get(id);
    materialized.set(id, {
      id: node.id,
      title: node.title,
      parentId: node.parentId,
      description: node.description,
      category: node.category,
      state: node.state,
      acceptance: node.acceptance,
      evidence: node.evidence,
      inputId: node.inputId,
      questionIds: [...node.questionIds],
      effectivePoints:
        childIds.length === 0 ? (points.get(node.id) ?? null) : null,
      children: childIds.map((childId) => materialized.get(childId)),
    });
  }
  return {
    nodes: roots.map((id) => materialized.get(id)),
    selectedIds: new Set(order),
  };
}

function openQuestionsForSnapshot(db, selectedIds, wholeProject) {
  const rows = db
    .prepare(`
      SELECT q.id, q.text, nq.node_id
      FROM pm_project_questions q
      LEFT JOIN pm_project_node_questions nq ON nq.question_id = q.id
      WHERE q.state = 'open'
      ORDER BY
        q.created_revision ASC,
        q.created_index ASC,
        q.id ASC,
        nq.position ASC
    `)
    .all();
  const seen = new Set();
  const questions = [];
  for (const row of rows) {
    if (
      seen.has(row.id) ||
      (!wholeProject &&
        (row.node_id === null || !selectedIds.has(row.node_id)))
    ) {
      continue;
    }
    seen.add(row.id);
    questions.push({ id: row.id, text: row.text });
  }
  return questions;
}

function validateFinalState(db) {
  const records = nodeRecords(db);
  const { byId, children } = analyzeTree(records);
  const openQuestionRows = db
    .prepare(`
      SELECT nq.node_id
      FROM pm_project_node_questions nq
      JOIN pm_project_questions q ON q.id = nq.question_id
      WHERE q.state = 'open'
      GROUP BY nq.node_id
    `)
    .all();
  const withOpenQuestions = new Set(openQuestionRows.map((row) => row.node_id));

  for (const node of records) {
    if (
      (node.state === "in_progress" || node.state === "done") &&
      node.acceptance.length === 0
    ) {
      throw codedError(
        "INVALID_STATE",
        "active or completed nodes require acceptance criteria",
      );
    }
    if (node.state === "done" && node.evidence.length === 0) {
      throw codedError("INVALID_STATE", "completed nodes require evidence");
    }
    if (
      (node.state === "in_progress" || node.state === "done") &&
      withOpenQuestions.has(node.id)
    ) {
      throw codedError(
        "INVALID_STATE",
        "nodes with open questions cannot be active or completed",
      );
    }
  }

  function validateDoneDescendants(id) {
    for (const childId of children.get(id)) {
      const child = byId.get(childId);
      if (child.state !== "done" && child.state !== "cancelled") {
        throw codedError(
          "INVALID_STATE",
          "completed nodes require completed or cancelled descendants",
        );
      }
      validateDoneDescendants(childId);
    }
  }
  for (const node of records) {
    if (node.state === "done") validateDoneDescendants(node.id);
  }
}

function questionObject(row) {
  return row
    ? {
        id: row.id,
        text: row.text,
        inputId: row.input_id,
        state: row.state,
        answerInputId: row.answer_input_id,
        decision: row.decision,
      }
    : null;
}

function truncateText(value, state) {
  if (typeof value !== "string" || value.length <= 240) return value;
  state.truncated = true;
  return value.slice(0, 240);
}

function projectInfo(db, dbPath) {
  const row = db
    .prepare(`
      SELECT project_id, name, objective, revision, created_at, updated_at
      FROM pm_project_meta WHERE id = 1
    `)
    .get();
  return {
    id: row.project_id,
    name: row.name,
    objective: row.objective,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    dbPath,
  };
}

function nextOpenQuestion(db) {
  return questionObject(
    db
      .prepare(`
        SELECT id, text, input_id, state, answer_input_id, decision
        FROM pm_project_questions
        WHERE state = 'open'
        ORDER BY created_revision ASC, created_index ASC, id ASC
        LIMIT 1
      `)
      .get(),
  );
}

export class ProjectStore {
  #db;
  #closed = false;
  #dbPath;

  static initialize(projectDir, project) {
    const checkedProject = validateProject(project);
    let layout = pathLayout(projectDir);
    if (!existsSync(layout.pmDir)) {
      try {
        mkdirSync(layout.pmDir);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      layout = pathLayout(projectDir);
    }

    const db = new DatabaseSync(layout.dbPath);
    try {
      db.exec("PRAGMA foreign_keys = ON");
      db.exec("PRAGMA busy_timeout = 5000");
      const result = transaction(db, () => {
        const existingVersion = schemaVersion(db);
        if (existingVersion !== null && existingVersion !== SCHEMA_VERSION) {
          throw codedError(
            "UNSUPPORTED_SCHEMA_VERSION",
            "project schema version is not supported",
          );
        }
        createSchema(db);
        ensureWorkloadExtension(db);
        ensureDependencyExtension(db);
        ensureOwnerExtension(db);
        ensureKindExtension(db);
        ensureDocumentExtension(db);
        ensureIntakeExtension(db);
        ensureLabelExtension(db);
        ensureLedgerExtension(db);
        ensureConstraintExtension(db);
        const initialized = db
          .prepare("SELECT 1 AS present FROM pm_project_meta WHERE id = 1")
          .get();
        if (initialized) {
          throw codedError("ALREADY_INITIALIZED", "project is already initialized");
        }
        if (existingVersion === null) {
          db.prepare(
            "INSERT INTO pm_project_schema (id, version) VALUES (1, ?)",
          ).run(SCHEMA_VERSION);
        }
        const now = new Date().toISOString();
        const id = randomUUID();
        db.prepare(`
          INSERT INTO pm_project_meta (
            id, project_id, name, objective, revision, created_at, updated_at
          ) VALUES (1, ?, ?, ?, 1, ?, ?)
        `).run(id, checkedProject.name, checkedProject.objective, now, now);
        const changes = [
          {
            op: "project.initialize",
            name: checkedProject.name,
            objective: checkedProject.objective,
          },
        ];
        db.prepare(`
          INSERT INTO pm_project_history (
            revision, actor, reason, changes_json, created_at
          ) VALUES (1, ?, ?, ?, ?)
        `).run("initializer", "initialize project", JSON.stringify(changes), now);
        return {
          id,
          name: checkedProject.name,
          objective: checkedProject.objective,
          revision: 1,
          createdAt: now,
          updatedAt: now,
          dbPath: layout.dbPath,
        };
      });
      return result;
    } finally {
      db.close();
    }
  }

  constructor(projectDir, options = {}) {
    const checked = plainOptions(options, ["readOnly"], "project store options");
    const readOnly = Object.hasOwn(checked, "readOnly") ? checked.readOnly : false;
    if (typeof readOnly !== "boolean") {
      throw codedError("INVALID_ARGUMENT", "readOnly must be a boolean");
    }
    const layout = pathLayout(projectDir);
    if (!existsSync(layout.dbPath)) {
      throw codedError("NOT_INITIALIZED", "project database is not initialized");
    }
    this.#dbPath = layout.dbPath;
    this.#db = readOnly
      ? new DatabaseSync(layout.dbPath, { readOnly: true })
      : new DatabaseSync(layout.dbPath);
    try {
      this.#db.exec("PRAGMA foreign_keys = ON");
      this.#db.exec("PRAGMA busy_timeout = 5000");
      if (readOnly) this.#db.exec("PRAGMA query_only = ON");
      readTransaction(this.#db, () => {
        ensureSupportedSchema(this.#db);
        ensureWorkloadExtension(this.#db);
        ensureDependencyExtension(this.#db);
        ensureOwnerExtension(this.#db);
        ensureKindExtension(this.#db);
        ensureDocumentExtension(this.#db);
        ensureIntakeExtension(this.#db);
        ensureLabelExtension(this.#db);
        ensureLedgerExtension(this.#db);
        ensureConstraintExtension(this.#db);
        hasErrorPatternExtension(this.#db);
      });
    } catch (error) {
      this.#db.close();
      this.#closed = true;
      throw error;
    }
  }

  #ensureOpen() {
    if (this.#closed) throw codedError("CLOSED", "project store is closed");
  }

  info() {
    this.#ensureOpen();
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      return projectInfo(this.#db, this.#dbPath);
    });
  }


  fact(key) {
    this.#ensureOpen();
    const checkedKey = entityId(key, "key");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const row = this.#db
        .prepare(`
          SELECT key, value, certainty, input_id, updated_revision
          FROM pm_project_facts
          WHERE key = ?
        `)
        .get(checkedKey);
      return row
        ? {
            key: row.key,
            value: row.value,
            certainty: row.certainty,
            inputId: row.input_id,
            revision: row.updated_revision,
          }
        : null;
    });
  }

  captureInput(options = {}) {
    this.#ensureOpen();
    const request = validateCaptureOptions(options);
    return transaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      let labelExtensionPresent = ensureLabelExtension(this.#db);
      const current = this.#db
        .prepare("SELECT revision FROM pm_project_meta WHERE id = 1")
        .get();
      const revision = current.revision + 1;
      if (!Number.isSafeInteger(revision)) {
        throw codedError("INVALID_STATE", "project revision limit reached");
      }

      let id = request.id;
      if (id === undefined) {
        do {
          id = `U-CAP-${revision}-${randomBytes(4).toString("hex").toUpperCase()}`;
        } while (rowExists(this.#db, "pm_project_inputs", "id", id));
      }
      const labelChange = {
        op: "label.set",
        inputId: id,
        label: request.label,
        by: request.by,
        ...(request.by === "user" ? { sourceInputId: id } : {}),
      };
      const checked = validateBatch({
        expectedRevision: current.revision,
        actor: request.actor,
        reason: request.reason,
        changes: [
          { op: "input.add", id, kind: "user", text: request.text, source: request.source },
          labelChange,
        ],
      });

      applyChange(this.#db, checked.changes[0], revision, 0);
      labelExtensionPresent = applyLabelChange(
        this.#db,
        checked.changes[1],
        revision,
        labelExtensionPresent,
      );
      validateFinalState(this.#db);
      finalizeLabelChanges(this.#db, revision, labelExtensionPresent);
      const now = new Date().toISOString();
      this.#db.prepare(
        "UPDATE pm_project_meta SET revision = ?, updated_at = ? WHERE id = 1",
      ).run(revision, now);
      this.#db.prepare(`
        INSERT INTO pm_project_history (
          revision, actor, reason, changes_json, created_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(
        revision,
        checked.actor,
        checked.reason,
        JSON.stringify(checked.changes),
        now,
      );
      return { id, revision, label: request.label };
    });
  }

  // options.trustedVerification只供执行器内部调用（delivery.verify）；CLI与MCP的apply不传。
  apply(batch, options = {}) {
    this.#ensureOpen();
    const checked = validateBatch(batch);
    return transaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      let workloadExtensionPresent = ensureWorkloadExtension(this.#db);
      let dependencyExtensionPresent = ensureDependencyExtension(this.#db);
      let ownerExtensionPresent = ensureOwnerExtension(this.#db);
      let kindExtensionPresent = ensureKindExtension(this.#db);
      let documentExtensionPresent = ensureDocumentExtension(this.#db);
      let intakeExtensionPresent = ensureIntakeExtension(this.#db);
      let labelExtensionPresent = ensureLabelExtension(this.#db);
      let ledgerExtensionPresent = ensureLedgerExtension(this.#db);
      let constraintExtensionPresent = ensureConstraintExtension(this.#db);
      const current = this.#db
        .prepare("SELECT revision FROM pm_project_meta WHERE id = 1")
        .get();
      if (current.revision !== checked.expectedRevision) {
        throw codedError("STALE_REVISION", "project revision does not match");
      }
      const revision = current.revision + 1;
      if (!Number.isSafeInteger(revision)) {
        throw codedError("INVALID_STATE", "project revision limit reached");
      }
      checked.changes.forEach((change, index) => {
        if (change.op.startsWith("workload.")) {
          workloadExtensionPresent = applyWorkloadChange(
            this.#db,
            change,
            revision,
            index,
            workloadExtensionPresent,
          );
        } else if (change.op.startsWith("dependency.")) {
          dependencyExtensionPresent = applyDependencyChange(
            this.#db,
            change,
            revision,
            dependencyExtensionPresent,
          );
        } else if (change.op.startsWith("owner.")) {
          ownerExtensionPresent = applyOwnerChange(
            this.#db,
            change,
            revision,
            ownerExtensionPresent,
          );
        } else if (change.op.startsWith("kind.")) {
          kindExtensionPresent = applyKindChange(
            this.#db,
            change,
            revision,
            kindExtensionPresent,
          );
        } else if (change.op.startsWith("doc.")) {
          documentExtensionPresent = applyDocumentChange(
            this.#db,
            change,
            revision,
            documentExtensionPresent,
          );
        } else if (change.op.startsWith("intake.")) {
          intakeExtensionPresent = applyIntakeChange(
            this.#db,
            change,
            revision,
            intakeExtensionPresent,
          );
        } else if (change.op.startsWith("label.")) {
          labelExtensionPresent = applyLabelChange(
            this.#db,
            change,
            revision,
            labelExtensionPresent,
          );
        } else if (change.op.startsWith("ledger.")) {
          ledgerExtensionPresent = applyLedgerChange(
            this.#db,
            change,
            revision,
            ledgerExtensionPresent,
          );
        } else if (
          change.op.startsWith("constraint.") ||
          change.op.startsWith("review.") ||
          change.op.startsWith("verification.")
        ) {
          constraintExtensionPresent = applyConstraintChange(
            this.#db,
            change,
            revision,
            constraintExtensionPresent,
            { trustedVerification: options?.trustedVerification === true },
          );
        } else {
          applyChange(this.#db, change, revision, index);
        }
      });
      validateFinalState(this.#db);
      finalizeWorkloadChanges(this.#db, revision, workloadExtensionPresent);
      finalizeDependencyChanges(
        this.#db,
        revision,
        dependencyExtensionPresent,
      );
      finalizeOwnerChanges(this.#db, revision, ownerExtensionPresent);
      finalizeKindChanges(this.#db, revision, kindExtensionPresent);
      finalizeDocumentChanges(this.#db, revision, documentExtensionPresent);
      finalizeIntakeChanges(this.#db, revision, intakeExtensionPresent);
      finalizeLabelChanges(this.#db, revision, labelExtensionPresent);
      const now = new Date().toISOString();
      this.#db
        .prepare(
          "UPDATE pm_project_meta SET revision = ?, updated_at = ? WHERE id = 1",
        )
        .run(revision, now);
      if (ledgerExtensionPresent) ensureLedgerExtension(this.#db);
      if (constraintExtensionPresent) ensureConstraintExtension(this.#db);
      this.#db.prepare(`
        INSERT INTO pm_project_history (
          revision, actor, reason, changes_json, created_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(
        revision,
        checked.actor,
        checked.reason,
        JSON.stringify(checked.changes),
        now,
      );
      return { revision, applied: checked.changes.length };
    });
  }

  recordErrorPattern(entry, expectedRevision = this.info().revision) {
    return this.#writeErrorPattern(expectedRevision, "记录错误模式", (revision) => {
      const result = storeErrorPattern(this.#db, entry, revision);
      return { result, change: { op: "error-pattern.record", patternId: result.id } };
    });
  }

  proposeErrorConstraint(patternId, options, expectedRevision = this.info().revision) {
    return this.#writeErrorPattern(expectedRevision, "提议反复错误防范约束", (revision) => {
      const result = proposeConstraintFromErrorPattern(this.#db, patternId, options, revision);
      const change = {
        op: "error-pattern.propose-constraint",
        patternId,
        constraintId: result.constraintId,
      };
      return { result, change };
    });
  }

  #writeErrorPattern(expectedRevision, reason, operation) {
    this.#ensureOpen();
    return transaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const current = this.#db
        .prepare("SELECT revision FROM pm_project_meta WHERE id = 1")
        .get();
      if (current.revision !== expectedRevision) {
        throw codedError("STALE_REVISION", "project revision does not match");
      }
      const revision = current.revision + 1;
      if (!Number.isSafeInteger(revision)) {
        throw codedError("INVALID_STATE", "project revision limit reached");
      }

      const { result, change } = operation(revision);
      const now = new Date().toISOString();
      this.#db.prepare(
        "UPDATE pm_project_meta SET revision = ?, updated_at = ? WHERE id = 1",
      ).run(revision, now);
      validateFinalState(this.#db);
      hasErrorPatternExtension(this.#db);
      ensureConstraintExtension(this.#db);
      // 审计只存关联标识，避免再复制可能含有敏感内容的原始错误。
      this.#db.prepare(`
        INSERT INTO pm_project_history (
          revision, actor, reason, changes_json, created_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(revision, "error-pattern", reason, JSON.stringify([change]), now);
      return result;
    });
  }

  input(id) {
    this.#ensureOpen();
    const checkedId = entityId(id, "id");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const row = this.#db
        .prepare("SELECT id, kind, text, source FROM pm_project_inputs WHERE id = ?")
        .get(checkedId);
      if (!row) throw codedError("NOT_FOUND", "input was not found");
      return { id: row.id, kind: row.kind, text: row.text, source: row.source };
    });
  }

  tree(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(
      options,
      ["rootId", "active", "summary"],
      "tree options",
    );
    const rootId = Object.hasOwn(checked, "rootId") ? checked.rootId : null;
    if (rootId !== null) entityId(rootId, "rootId");
    const active = Object.hasOwn(checked, "active")
      ? booleanValue(checked.active, "active")
      : false;
    const summary = Object.hasOwn(checked, "summary")
      ? booleanValue(checked.summary, "summary")
      : false;

    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const records = nodeRecords(this.#db);
      const { byId, children, roots } = analyzeTree(records);
      if (rootId !== null && !byId.has(rootId)) {
        throw codedError("NOT_FOUND", "root node was not found");
      }

      let included = null;
      if (active) {
        const scope = new Set(treeOrder(rootId, roots, children));
        included = new Set();
        for (const id of scope) {
          const node = byId.get(id);
          if (!["in_progress", "blocked", "planned"].includes(node.state)) continue;
          for (let current = node; current && scope.has(current.id) && !included.has(current.id);) {
            included.add(current.id);
            current = current.parentId === null ? null : byId.get(current.parentId);
          }
        }
      }

      function materialize(id) {
        const node = byId.get(id);
        const childIds = children.get(id).filter(
          (childId) => included === null || included.has(childId),
        );
        const common = {
          id: node.id,
          title: node.title,
          state: node.state,
          parentId: node.parentId,
          children: childIds.map(materialize),
        };
        if (summary) return common;
        return {
          id: common.id,
          title: common.title,
          parentId: common.parentId,
          description: node.description,
          category: node.category,
          state: common.state,
          acceptance: node.acceptance,
          evidence: node.evidence,
          inputId: node.inputId,
          questionIds: [...node.questionIds],
          children: common.children,
        };
      }
      return (rootId === null ? roots : [rootId])
        .filter((id) => included === null || included.has(id))
        .map(materialize);
    });
  }

  nextQuestion() {
    this.#ensureOpen();
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      return nextOpenQuestion(this.#db);
    });
  }

  nextTask(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["rootId"], "next-task options");
    const rootId = Object.hasOwn(checked, "rootId") ? checked.rootId : null;
    if (rootId !== null) entityId(rootId, "rootId");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const dependencyExtensionPresent = ensureDependencyExtension(this.#db);
      return readNextTask(this.#db, rootId, dependencyExtensionPresent);
    });
  }

  brief(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(
      options,
      ["limit", "includeDone"],
      "brief options",
    );
    const limit = limitValue(
      Object.hasOwn(checked, "limit") ? checked.limit : 10,
    );
    const includeDone = Object.hasOwn(checked, "includeDone")
      ? booleanValue(checked.includeDone, "includeDone")
      : false;
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const truncation = { truncated: false };
      const info = projectInfo(this.#db, this.#dbPath);
      const count = (table) =>
        this.#db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
      const questionCounts = this.#db
        .prepare(`
          SELECT
            SUM(CASE WHEN state = 'open' THEN 1 ELSE 0 END) AS open_count,
            SUM(CASE WHEN state = 'answered' THEN 1 ELSE 0 END) AS answered_count
          FROM pm_project_questions
        `)
        .get();
      const nodesByState = Object.fromEntries(
        NODE_STATES.map((state) => [state, 0]),
      );
      for (const row of this.#db
        .prepare(
          "SELECT state, COUNT(*) AS count FROM pm_project_nodes GROUP BY state",
        )
        .all()) {
        nodesByState[row.state] = row.count;
      }

      const totalFacts = count("pm_project_facts");
      const totalNodes = count("pm_project_nodes");
      if (totalFacts > limit || totalNodes > limit) truncation.truncated = true;
      const facts = this.#db
        .prepare(`
          SELECT key, value, certainty, input_id
          FROM pm_project_facts ORDER BY key ASC LIMIT ?
        `)
        .all(limit)
        .map((row) => ({
          key: truncateText(row.key, truncation),
          value: truncateText(row.value, truncation),
          certainty: row.certainty,
          inputId: row.input_id,
        }));
      const nodes = this.#db
        .prepare(`
          SELECT id, title, parent_id, state
          FROM pm_project_nodes
          WHERE state IN ('in_progress', 'blocked', 'planned')
             OR (? = 1 AND state IN ('done', 'cancelled'))
          ORDER BY CASE state
            WHEN 'in_progress' THEN 0
            WHEN 'blocked' THEN 1
            WHEN 'planned' THEN 2
            WHEN 'done' THEN 3
            ELSE 4
          END, id ASC
          LIMIT ?
        `)
        .all(includeDone ? 1 : 0, limit)
        .map((row) => ({
          id: row.id,
          title: truncateText(row.title, truncation),
          parentId: row.parent_id,
          state: row.state,
        }));
      const next = nextOpenQuestion(this.#db);
      const briefQuestion = next
        ? {
            ...next,
            text: truncateText(next.text, truncation),
            decision: truncateText(next.decision, truncation),
          }
        : null;
      const ledgerExtensionPresent = ensureLedgerExtension(this.#db);
      const openRecordPage = readRecords(
        this.#db,
        { kind: null, state: "open", afterId: null, limit },
        ledgerExtensionPresent,
      );
      if (openRecordPage.nextAfterId !== null) truncation.truncated = true;
      const openRecords = openRecordPage.items.map((record) => ({
        id: record.id,
        kind: record.kind,
        title: truncateText(record.title, truncation),
      }));

      return {
        project: {
          id: info.id,
          name: truncateText(info.name, truncation),
          objective: truncateText(info.objective, truncation),
          revision: info.revision,
        },
        counts: {
          inputs: count("pm_project_inputs"),
          facts: totalFacts,
          nodes: totalNodes,
          openQuestions: questionCounts.open_count ?? 0,
          answeredQuestions: questionCounts.answered_count ?? 0,
          nodesByState,
        },
        facts,
        nodes,
        nextQuestion: briefQuestion,
        ...(openRecords.length > 0 ? { openRecords } : {}),
        truncated: truncation.truncated,
      };
    });
  }

  record(id) {
    this.#ensureOpen();
    const checkedId = entityId(id, "id");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureLedgerExtension(this.#db);
      return readRecord(this.#db, checkedId, extensionPresent);
    });
  }

  records(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(
      options,
      ["kind", "state", "afterId", "limit"],
      "records options",
    );
    const kind = ledgerFilter(
      Object.hasOwn(checked, "kind") ? checked.kind : null,
      ["issue", "risk"],
      "kind",
    );
    const state = ledgerFilter(
      Object.hasOwn(checked, "state") ? checked.state : null,
      ["open", "closed"],
      "state",
    );
    const afterId = Object.hasOwn(checked, "afterId")
      ? checked.afterId
      : null;
    if (afterId !== null) entityId(afterId, "afterId");
    const limit = limitValue(
      Object.hasOwn(checked, "limit") ? checked.limit : 20,
    );
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureLedgerExtension(this.#db);
      return readRecords(
        this.#db,
        { kind, state, afterId, limit },
        extensionPresent,
      );
    });
  }

  constraints(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["status", "nodeId"], "constraints options");
    const status = ledgerFilter(
      Object.hasOwn(checked, "status") ? checked.status : null,
      ["proposed", "confirmed", "retired"],
      "status",
    );
    const nodeId = Object.hasOwn(checked, "nodeId") ? checked.nodeId : null;
    if (nodeId !== null) entityId(nodeId, "nodeId");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureConstraintExtension(this.#db);
      return readConstraints(this.#db, { status, nodeId }, extensionPresent);
    });
  }

  constraint(id) {
    this.#ensureOpen();
    const checkedId = entityId(id, "id");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureConstraintExtension(this.#db);
      return readConstraint(this.#db, checkedId, extensionPresent);
    });
  }

  reviews(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["nodeId", "state"], "reviews options");
    const nodeId = Object.hasOwn(checked, "nodeId") ? checked.nodeId : null;
    if (nodeId !== null) entityId(nodeId, "nodeId");
    const state = ledgerFilter(
      Object.hasOwn(checked, "state") ? checked.state : null,
      ["open", "resolved"],
      "state",
    );
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureConstraintExtension(this.#db);
      return readReviews(this.#db, { nodeId, state }, extensionPresent);
    });
  }

  verifications(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(
      options,
      ["constraintId", "nodeId"],
      "verifications options",
    );
    const constraintId = Object.hasOwn(checked, "constraintId")
      ? checked.constraintId
      : null;
    const nodeId = Object.hasOwn(checked, "nodeId") ? checked.nodeId : null;
    if (constraintId !== null) entityId(constraintId, "constraintId");
    if (nodeId !== null) entityId(nodeId, "nodeId");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureConstraintExtension(this.#db);
      return readVerifications(
        this.#db,
        { constraintId, nodeId },
        extensionPresent,
      );
    });
  }

  workload(nodeId) {
    this.#ensureOpen();
    const checkedId = entityId(nodeId, "nodeId");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureWorkloadExtension(this.#db);
      return readWorkload(this.#db, checkedId, extensionPresent);
    });
  }

  progress(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["rootId"], "progress options");
    const rootId = Object.hasOwn(checked, "rootId") ? checked.rootId : null;
    if (rootId !== null) entityId(rootId, "rootId");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureWorkloadExtension(this.#db);
      return readProgress(this.#db, rootId, extensionPresent);
    });
  }

  intake(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["disposition"], "intake options");
    const disposition = Object.hasOwn(checked, "disposition")
      ? validateIntakeDisposition(checked.disposition, "disposition")
      : null;
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureIntakeExtension(this.#db);
      return readIntake(this.#db, disposition, extensionPresent);
    });
  }

  labels(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["label", "by"], "labels options");
    const label = Object.hasOwn(checked, "label")
      ? validateInputLabel(checked.label, "label")
      : null;
    const by = Object.hasOwn(checked, "by")
      ? validateLabelActor(checked.by, "by")
      : null;
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureLabelExtension(this.#db);
      return readLabels(this.#db, { label, by }, extensionPresent);
    });
  }

  owners(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["rootId", "owner"], "owners options");
    const rootId = Object.hasOwn(checked, "rootId") ? checked.rootId : null;
    if (rootId !== null) entityId(rootId, "rootId");
    const owner = Object.hasOwn(checked, "owner")
      ? normalizeOwnerLabel(checked.owner, "owner")
      : null;
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const ownerExtensionPresent = ensureOwnerExtension(this.#db);
      const workloadExtensionPresent = ensureWorkloadExtension(this.#db);
      return readOwners(
        this.#db,
        rootId,
        owner,
        ownerExtensionPresent,
        workloadExtensionPresent,
      );
    });
  }

  kinds(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["rootId", "kind"], "kinds options");
    const rootId = Object.hasOwn(checked, "rootId") ? checked.rootId : null;
    if (rootId !== null) entityId(rootId, "rootId");
    const kind = Object.hasOwn(checked, "kind") ? checked.kind : null;
    if (kind !== null && !TASK_KINDS.includes(kind)) {
      throw invalid("kind is invalid");
    }
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureKindExtension(this.#db);
      return readKinds(this.#db, rootId, kind, extensionPresent);
    });
  }

  listDocuments(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["kind", "nodeId"], "document options");
    const kind = Object.hasOwn(checked, "kind") ? checked.kind : null;
    if (kind !== null && !DOCUMENT_KIND_VALUES.includes(kind)) {
      throw invalid("kind is invalid");
    }
    const nodeId = Object.hasOwn(checked, "nodeId") ? checked.nodeId : null;
    if (nodeId !== null) entityId(nodeId, "nodeId");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureDocumentExtension(this.#db);
      return readDocuments(this.#db, { kind, nodeId }, extensionPresent);
    });
  }

  readDocument(id) {
    this.#ensureOpen();
    const checkedId = documentId(id, "id");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureDocumentExtension(this.#db);
      return readStoredDocument(this.#db, checkedId, extensionPresent);
    });
  }

  kindSuggestions(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(
      options,
      ["rootId"],
      "kind suggestions options",
    );
    const rootId = Object.hasOwn(checked, "rootId") ? checked.rootId : null;
    if (rootId !== null) entityId(rootId, "rootId");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureKindExtension(this.#db);
      return readKindSuggestions(this.#db, rootId, extensionPresent);
    });
  }

  applyKindSuggestions(options = {}) {
    this.#ensureOpen();
    const checked = validateKindApplyOptions(options);
    return transaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      let extensionPresent = ensureKindExtension(this.#db);
      const current = this.#db
        .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
        .get();
      if (current.revision !== checked.expectedRevision) {
        throw codedError("STALE_REVISION", "project revision does not match");
      }
      requireKindApplyInput(this.#db, checked.inputId);
      const suggestions = readKindSuggestions(
        this.#db,
        checked.rootId,
        extensionPresent,
      );
      const applied = [];
      const skipped = [];
      for (const item of suggestions.items) {
        if (item.suggestion === null) {
          skipped.push({ nodeId: item.nodeId, candidates: item.candidates });
        } else {
          applied.push({ nodeId: item.nodeId, kind: item.suggestion });
        }
      }
      if (applied.length > MAX_BATCH_CHANGES) {
        throw invalid(
          "kind suggestions exceed the 200-operation apply batch limit; use --root to apply smaller subtrees",
        );
      }
      if (applied.length === 0) {
        return {
          projectId: suggestions.projectId,
          revision: suggestions.revision,
          rootId: checked.rootId,
          applied,
          skipped,
        };
      }

      const revision = writeKindSets(this.#db, {
        currentRevision: current.revision,
        applied,
        inputId: checked.inputId,
        actor: checked.actor,
        reason: KIND_APPLY_REASON,
        extensionPresent,
      });
      return {
        projectId: suggestions.projectId,
        revision,
        rootId: checked.rootId,
        applied,
        skipped,
      };
    });
  }

  kindProposalRequest(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["rootId"], "kind proposal options");
    const rootId = Object.hasOwn(checked, "rootId") ? checked.rootId : null;
    if (rootId !== null) entityId(rootId, "rootId");
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const scope = readKindProposalScope(this.#db, rootId);
      return proposalRequest({
        projectId: scope.projectId,
        revision: scope.revision,
        rootId,
        items: scope.items,
      });
    });
  }

  previewKindProposal(proposal) {
    this.#ensureOpen();
    const checked = validateKindProposal(proposal);
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      return bindKindProposal(
        checked,
        readKindProposalScope(this.#db, checked.rootId),
      );
    });
  }

  applyKindProposal(options = {}) {
    this.#ensureOpen();
    const checked = validateKindConfirmOptions(options);
    return transaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureKindExtension(this.#db);
      const preview = bindKindProposal(
        checked.proposal,
        readKindProposalScope(this.#db, checked.proposal.rootId),
      );
      if (preview.revision !== checked.expectedRevision) {
        throw codedError("STALE_REVISION", "project revision does not match");
      }
      requireKindApplyInput(this.#db, checked.inputId);
      let selected = preview.changes;
      if (checked.nodeIds !== null) {
        const byId = new Map(preview.changes.map((change) => [change.nodeId, change]));
        checked.nodeIds.forEach((nodeId, index) => {
          if (!byId.has(nodeId)) {
            throw invalid(`nodeIds[${index}] is not a proposed change`);
          }
        });
        const only = new Set(checked.nodeIds);
        selected = preview.changes.filter((change) => only.has(change.nodeId));
      }
      const applied = selected.map(({ nodeId, kind }) => ({ nodeId, kind }));
      const result = {
        projectId: preview.projectId,
        revision: preview.revision,
        rootId: preview.rootId,
        applied,
      };
      if (applied.length === 0) return result;
      result.revision = writeKindSets(this.#db, {
        currentRevision: preview.revision,
        applied,
        inputId: checked.inputId,
        actor: checked.actor,
        reason: KIND_PROPOSAL_REASON,
        extensionPresent,
      });
      return result;
    });
  }

  nodeDispatch(nodeId, options = {}) {
    this.#ensureOpen();
    const checkedId = entityId(nodeId, "nodeId");
    const checked = plainOptions(
      options,
      ["task", "extraPrompt"],
      "node dispatch options",
    );
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      return readNodeDispatch(this.#db, checkedId, checked);
    });
  }

  dependencies() {
    this.#ensureOpen();
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureDependencyExtension(this.#db);
      return readDependencies(this.#db, extensionPresent);
    });
  }

  dependencyImpact(changedNodeIds) {
    this.#ensureOpen();
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureDependencyExtension(this.#db);
      return readDependencyImpact(
        this.#db,
        changedNodeIds,
        extensionPresent,
      );
    });
  }

  snapshot(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["rootId"], "snapshot options");
    const rootId = Object.hasOwn(checked, "rootId") ? checked.rootId : null;
    if (rootId !== null) entityId(rootId, "rootId");

    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      const extensionPresent = ensureWorkloadExtension(this.#db);
      const meta = this.#db
        .prepare(`
          SELECT project_id, name, objective, revision
          FROM pm_project_meta WHERE id = 1
        `)
        .get();
      const records = nodeRecords(this.#db);
      const { byId, children, roots } = analyzeTree(records);
      if (rootId !== null && !byId.has(rootId)) {
        throw codedError("NOT_FOUND", "root node was not found");
      }
      const selectedRoots = rootId === null ? roots : [rootId];
      const points = effectivePointsByNode(
        this.#db,
        records,
        children,
        extensionPresent,
      );
      const materialized = materializeSnapshotNodes(
        byId,
        children,
        selectedRoots,
        points,
      );
      const progress = readProgress(this.#db, rootId, extensionPresent);
      return {
        contract: "pm.plan-snapshot",
        version: 1,
        project: {
          id: meta.project_id,
          name: meta.name,
          objective: meta.objective,
          revision: meta.revision,
        },
        rootId,
        nodes: materialized.nodes,
        progress,
        openQuestions: openQuestionsForSnapshot(
          this.#db,
          materialized.selectedIds,
          rootId === null,
        ),
      };
    });
  }

  history(options = {}) {
    this.#ensureOpen();
    const checked = plainOptions(options, ["after", "limit"], "history options");
    const after = afterValue(Object.hasOwn(checked, "after") ? checked.after : 0);
    const limit = limitValue(
      Object.hasOwn(checked, "limit") ? checked.limit : 20,
    );
    return readTransaction(this.#db, () => {
      ensureSupportedSchema(this.#db);
      return this.#db
        .prepare(`
          SELECT revision, actor, reason, changes_json, created_at
          FROM pm_project_history
          WHERE revision > ?
          ORDER BY revision ASC
          LIMIT ?
        `)
        .all(after, limit)
        .map((row) => {
          let changes;
          try {
            changes = JSON.parse(row.changes_json);
          } catch {
            throw codedError("INVALID_STATE", "project history is invalid");
          }
          return {
            revision: row.revision,
            actor: row.actor,
            reason: row.reason,
            changes,
            createdAt: row.created_at,
          };
        });
    });
  }

  close() {
    if (!this.#closed) {
      this.#db.close();
      this.#closed = true;
    }
  }
}

export { projectDatabasePath };
