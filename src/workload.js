const SCHEMA_TABLE = "pm_project_workload_schema";
const PROPOSAL_TABLE = "pm_project_workload_proposals";
const WORKLOAD_TABLES = new Set([SCHEMA_TABLE, PROPOSAL_TABLE]);
const WORKLOAD_PREFIX = "pm_project_workload_";
const POINTS = new Set([1, 2, 3, 5, 8]);
const STATES = new Set([
  "proposed",
  "confirmed",
  "superseded",
  "revoked",
  "invalidated",
]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidState(message = "workload extension is invalid") {
  return codedError("INVALID_STATE", message);
}

function sqliteIdentifierKey(name) {
  let key = "";
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    key += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : name[index];
  }
  return key;
}

function tableNames(db) {
  return db
    .prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table'
      ORDER BY name ASC
    `)
    .all()
    .map(({ name }) => name)
    .filter((name) => sqliteIdentifierKey(name).startsWith(WORKLOAD_PREFIX));
}

function columnNames(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all();
}

function hasExactColumns(columns, expected) {
  return (
    columns.length === expected.length &&
    columns.every((column, index) => column.name === expected[index])
  );
}

function validPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validateStoredRows(db) {
  const rows = db.prepare(`SELECT * FROM ${PROPOSAL_TABLE}`).all();
  const activeProposed = new Set();
  const activeConfirmed = new Set();
  for (const row of rows) {
    if (
      typeof row.id !== "string" ||
      typeof row.node_id !== "string" ||
      !POINTS.has(row.points) ||
      typeof row.rationale !== "string" ||
      typeof row.scope_title !== "string" ||
      typeof row.scope_description !== "string" ||
      typeof row.scope_acceptance !== "string" ||
      !STATES.has(row.state) ||
      !validPositiveInteger(row.proposed_revision) ||
      !Number.isSafeInteger(row.proposed_index) ||
      row.proposed_index < 0 ||
      row.proposed_index >= 200
    ) {
      throw invalidState();
    }

    const hasAnswer =
      typeof row.answer_input_id === "string" &&
      validPositiveInteger(row.confirmed_revision);
    const hasClose =
      validPositiveInteger(row.closed_revision) &&
      typeof row.close_reason === "string" &&
      row.close_reason.length > 0;
    if (
      (row.answer_input_id === null) !== (row.confirmed_revision === null) ||
      (row.closed_revision === null) !== (row.close_reason === null)
    ) {
      throw invalidState();
    }

    if (row.state === "proposed") {
      if (hasAnswer || hasClose || row.close_input_id !== null) {
        throw invalidState();
      }
      if (activeProposed.has(row.node_id)) throw invalidState();
      activeProposed.add(row.node_id);
    } else if (row.state === "confirmed") {
      if (!hasAnswer || hasClose || row.close_input_id !== null) {
        throw invalidState();
      }
      if (activeConfirmed.has(row.node_id)) throw invalidState();
      activeConfirmed.add(row.node_id);
    } else {
      if (!hasClose) throw invalidState();
      if (row.state === "revoked") {
        if (typeof row.close_input_id !== "string") throw invalidState();
      } else if (row.close_input_id !== null) {
        throw invalidState();
      }
    }
  }
}

export function ensureWorkloadExtension(db) {
  const names = tableNames(db).map(sqliteIdentifierKey);
  if (names.length === 0) return false;
  if (!names.includes(SCHEMA_TABLE)) throw invalidState();

  const schemaColumns = columnNames(db, SCHEMA_TABLE);
  if (!hasExactColumns(schemaColumns, ["id", "version"])) {
    throw invalidState();
  }
  const schemaRows = db.prepare(`SELECT id, version FROM ${SCHEMA_TABLE}`).all();
  if (schemaRows.length !== 1 || schemaRows[0].id !== 1) {
    throw invalidState();
  }
  if (schemaRows[0].version !== 1) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "workload schema version is not supported",
    );
  }
  if (
    names.length !== WORKLOAD_TABLES.size ||
    names.some((name) => !WORKLOAD_TABLES.has(name)) ||
    !names.includes(PROPOSAL_TABLE)
  ) {
    throw invalidState();
  }

  const proposalColumns = columnNames(db, PROPOSAL_TABLE);
  if (
    !hasExactColumns(proposalColumns, [
      "id",
      "node_id",
      "points",
      "rationale",
      "scope_title",
      "scope_description",
      "scope_acceptance",
      "state",
      "proposed_revision",
      "proposed_index",
      "answer_input_id",
      "confirmed_revision",
      "closed_revision",
      "close_reason",
      "close_input_id",
    ])
  ) {
    throw invalidState();
  }
  validateStoredRows(db);
  return true;
}

export function createWorkloadExtension(db) {
  db.exec(`
    CREATE TABLE ${SCHEMA_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );

    CREATE TABLE ${PROPOSAL_TABLE} (
      id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL REFERENCES pm_project_nodes(id),
      points INTEGER NOT NULL CHECK (points IN (1, 2, 3, 5, 8)),
      rationale TEXT NOT NULL,
      scope_title TEXT NOT NULL,
      scope_description TEXT NOT NULL,
      scope_acceptance TEXT NOT NULL,
      state TEXT NOT NULL CHECK (
        state IN ('proposed', 'confirmed', 'superseded', 'revoked', 'invalidated')
      ),
      proposed_revision INTEGER NOT NULL,
      proposed_index INTEGER NOT NULL,
      answer_input_id TEXT REFERENCES pm_project_inputs(id),
      confirmed_revision INTEGER,
      closed_revision INTEGER,
      close_reason TEXT,
      close_input_id TEXT REFERENCES pm_project_inputs(id)
    );

    CREATE UNIQUE INDEX pm_project_workload_one_proposed
      ON ${PROPOSAL_TABLE}(node_id) WHERE state = 'proposed';
    CREATE UNIQUE INDEX pm_project_workload_one_confirmed
      ON ${PROPOSAL_TABLE}(node_id) WHERE state = 'confirmed';

    INSERT INTO ${SCHEMA_TABLE} (id, version) VALUES (1, 1);
  `);
}

function nodeRow(db, id) {
  return db
    .prepare(`
      SELECT id, parent_id, title, description, acceptance, state
      FROM pm_project_nodes WHERE id = ?
    `)
    .get(id);
}

function requireNode(db, id) {
  const row = nodeRow(db, id);
  if (!row) throw codedError("NOT_FOUND", "referenced node was not found");
  return row;
}

function isLeaf(db, id) {
  return !db
    .prepare("SELECT 1 AS present FROM pm_project_nodes WHERE parent_id = ? LIMIT 1")
    .get(id);
}

function requireApplicableNode(db, id, scope = null) {
  const node = requireNode(db, id);
  if (!isLeaf(db, id) || node.state === "cancelled") {
    throw invalidState("workload requires a non-cancelled leaf node");
  }
  if (
    scope &&
    (node.title !== scope.title ||
      node.description !== scope.description ||
      node.acceptance !== scope.acceptance)
  ) {
    throw invalidState("workload proposal scope no longer matches the node");
  }
  return node;
}

function requireUserInput(db, id) {
  const row = db.prepare("SELECT kind FROM pm_project_inputs WHERE id = ?").get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced input was not found");
  if (row.kind !== "user") {
    throw invalidState("workload confirmation requires a user input");
  }
}

function proposalRow(db, id) {
  return db.prepare(`SELECT * FROM ${PROPOSAL_TABLE} WHERE id = ?`).get(id);
}

function scopeOf(row) {
  return {
    title: row.scope_title,
    description: row.scope_description,
    acceptance: row.scope_acceptance,
  };
}

function closeActive(db, state, nodeId, revision) {
  db.prepare(`
    UPDATE ${PROPOSAL_TABLE}
    SET state = 'superseded', closed_revision = ?, close_reason = 'superseded'
    WHERE node_id = ? AND state = ?
  `).run(revision, nodeId, state);
}

export function applyWorkloadChange(db, change, revision, index, extensionPresent) {
  if (!change.op.startsWith("workload.")) return extensionPresent;

  if (change.op === "workload.propose") {
    if (!extensionPresent) {
      createWorkloadExtension(db);
      extensionPresent = true;
    }
    if (proposalRow(db, change.id)) {
      throw codedError("CONFLICT", "workload proposal id already exists");
    }
    const node = requireApplicableNode(db, change.nodeId);
    closeActive(db, "proposed", change.nodeId, revision);
    db.prepare(`
      INSERT INTO ${PROPOSAL_TABLE} (
        id, node_id, points, rationale,
        scope_title, scope_description, scope_acceptance,
        state, proposed_revision, proposed_index,
        answer_input_id, confirmed_revision,
        closed_revision, close_reason, close_input_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, NULL, NULL, NULL, NULL, NULL)
    `).run(
      change.id,
      change.nodeId,
      change.points,
      change.rationale,
      node.title,
      node.description,
      node.acceptance,
      revision,
      index,
    );
    return extensionPresent;
  }

  if (!extensionPresent) {
    throw codedError("NOT_FOUND", "workload proposal was not found");
  }
  const proposal = proposalRow(db, change.id);
  if (!proposal) throw codedError("NOT_FOUND", "workload proposal was not found");

  if (change.op === "workload.confirm") {
    if (proposal.state !== "proposed") {
      throw invalidState("workload proposal is not the current candidate");
    }
    requireUserInput(db, change.inputId);
    requireApplicableNode(db, proposal.node_id, scopeOf(proposal));
    closeActive(db, "confirmed", proposal.node_id, revision);
    db.prepare(`
      UPDATE ${PROPOSAL_TABLE}
      SET state = 'confirmed', answer_input_id = ?, confirmed_revision = ?
      WHERE id = ?
    `).run(change.inputId, revision, change.id);
    return extensionPresent;
  }

  if (change.op === "workload.revoke") {
    if (proposal.state !== "proposed" && proposal.state !== "confirmed") {
      throw invalidState("workload proposal cannot be revoked");
    }
    requireUserInput(db, change.inputId);
    db.prepare(`
      UPDATE ${PROPOSAL_TABLE}
      SET state = 'revoked', closed_revision = ?, close_reason = ?, close_input_id = ?
      WHERE id = ?
    `).run(revision, change.reason, change.inputId, change.id);
    return extensionPresent;
  }

  throw codedError("INVALID_ARGUMENT", "change operation is invalid");
}

function inapplicableReason(db, row) {
  const node = nodeRow(db, row.node_id);
  if (!node) throw invalidState();
  if (!isLeaf(db, row.node_id)) return "not_leaf";
  if (node.state === "cancelled") return "cancelled";
  if (
    node.title !== row.scope_title ||
    node.description !== row.scope_description ||
    node.acceptance !== row.scope_acceptance
  ) {
    return "scope_changed";
  }
  return null;
}

export function finalizeWorkloadChanges(db, revision, extensionPresent) {
  if (!extensionPresent) return;
  const newOrConfirmed = db
    .prepare(`
      SELECT * FROM ${PROPOSAL_TABLE}
      WHERE proposed_revision = ? OR confirmed_revision = ?
    `)
    .all(revision, revision);
  for (const row of newOrConfirmed) {
    if (inapplicableReason(db, row) !== null) {
      throw invalidState("new workload does not match the final node scope");
    }
  }

  const active = db
    .prepare(`
      SELECT * FROM ${PROPOSAL_TABLE}
      WHERE state IN ('proposed', 'confirmed')
    `)
    .all();
  const invalidate = db.prepare(`
    UPDATE ${PROPOSAL_TABLE}
    SET state = 'invalidated', closed_revision = ?, close_reason = ?
    WHERE id = ?
  `);
  for (const row of active) {
    const reason = inapplicableReason(db, row);
    if (reason !== null) invalidate.run(revision, reason, row.id);
  }
}

function proposalObject(row) {
  return row
    ? {
        id: row.id,
        nodeId: row.node_id,
        points: row.points,
        rationale: row.rationale,
        scope: scopeOf(row),
        state: row.state,
        proposedRevision: row.proposed_revision,
        answerInputId: row.answer_input_id,
        confirmedRevision: row.confirmed_revision,
        closedRevision: row.closed_revision,
        closeReason: row.close_reason,
        closeInputId: row.close_input_id,
      }
    : null;
}

function rowIsCurrentlyApplicable(db, row) {
  return row !== undefined && row !== null && inapplicableReason(db, row) === null;
}

export function readWorkload(db, nodeId, extensionPresent) {
  requireNode(db, nodeId);
  if (!extensionPresent) {
    return { nodeId, proposal: null, confirmed: null, effectivePoints: null };
  }
  const latest = db
    .prepare(`
      SELECT * FROM ${PROPOSAL_TABLE}
      WHERE node_id = ?
      ORDER BY proposed_revision DESC, proposed_index DESC
      LIMIT 1
    `)
    .get(nodeId);
  const confirmedRow = db
    .prepare(`
      SELECT * FROM ${PROPOSAL_TABLE}
      WHERE node_id = ? AND state = 'confirmed'
    `)
    .get(nodeId);
  const confirmed = rowIsCurrentlyApplicable(db, confirmedRow)
    ? proposalObject(confirmedRow)
    : null;
  return {
    nodeId,
    proposal: proposalObject(latest),
    confirmed,
    effectivePoints: confirmed?.points ?? null,
  };
}

function treeRecords(db) {
  return db
    .prepare(`
      SELECT id, parent_id, title, description, acceptance, state
      FROM pm_project_nodes ORDER BY id ASC
    `)
    .all();
}

function analyzeTree(records) {
  const byId = new Map(records.map((row) => [row.id, row]));
  const children = new Map(records.map((row) => [row.id, []]));
  for (const row of records) {
    if (row.parent_id !== null) {
      if (!byId.has(row.parent_id)) throw invalidState("plan tree is invalid");
      children.get(row.parent_id).push(row.id);
    }
  }
  const colors = new Map();
  for (const row of records) {
    if (colors.get(row.id) === 2) continue;
    const pending = [{ id: row.id, childIndex: 0 }];
    while (pending.length > 0) {
      const current = pending[pending.length - 1];
      if ((colors.get(current.id) ?? 0) === 0) colors.set(current.id, 1);
      const childIds = children.get(current.id);
      if (current.childIndex < childIds.length) {
        const childId = childIds[current.childIndex];
        current.childIndex += 1;
        const childColor = colors.get(childId) ?? 0;
        if (childColor === 1) {
          throw codedError("TREE_CYCLE", "plan tree contains a cycle");
        }
        if (childColor === 0) pending.push({ id: childId, childIndex: 0 });
        continue;
      }
      colors.set(current.id, 2);
      pending.pop();
    }
  }
  return { byId, children };
}

function hasCancelledAncestor(id, byId) {
  let parentId = byId.get(id).parent_id;
  while (parentId !== null) {
    const parent = byId.get(parentId);
    if (!parent) throw invalidState("plan tree is invalid");
    if (parent.state === "cancelled") return true;
    parentId = parent.parent_id;
  }
  return false;
}

function checkedAdd(total, value) {
  const next = total + value;
  if (!Number.isSafeInteger(next)) {
    throw invalidState("workload total exceeds the safe integer range");
  }
  return next;
}

function roundedPercentage(completedPoints, totalPoints) {
  const denominator = BigInt(totalPoints);
  const scaledNumerator = BigInt(completedPoints) * 10000n;
  const quotient = scaledNumerator / denominator;
  const remainder = scaledNumerator % denominator;
  const roundedHundredths =
    remainder * 2n >= denominator ? quotient + 1n : quotient;
  return Number(roundedHundredths) / 100;
}

export function readProgress(db, rootId, extensionPresent) {
  const meta = db
    .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
    .get();
  const records = treeRecords(db);
  const { byId, children } = analyzeTree(records);
  if (rootId !== null && !byId.has(rootId)) {
    throw codedError("NOT_FOUND", "root node was not found");
  }

  const selected = [];
  const pending = [];
  if (rootId === null) {
    for (let index = records.length - 1; index >= 0; index -= 1) {
      if (records[index].parent_id === null) pending.push(records[index].id);
    }
  } else {
    pending.push(rootId);
  }
  while (pending.length > 0) {
    const id = pending.pop();
    const childIds = children.get(id);
    if (childIds.length === 0) {
      selected.push(id);
      continue;
    }
    for (let index = childIds.length - 1; index >= 0; index -= 1) {
      pending.push(childIds[index]);
    }
  }
  selected.sort();

  const includedLeafIds = [];
  const cancelledLeafIds = [];
  const scopeConflictIds = [];
  for (const id of selected) {
    const node = byId.get(id);
    if (node.state === "cancelled") cancelledLeafIds.push(id);
    else if (hasCancelledAncestor(id, byId)) scopeConflictIds.push(id);
    else includedLeafIds.push(id);
  }

  const confirmed = new Map();
  if (extensionPresent) {
    for (const row of db
      .prepare(`SELECT * FROM ${PROPOSAL_TABLE} WHERE state = 'confirmed'`)
      .all()) {
      if (rowIsCurrentlyApplicable(db, row)) confirmed.set(row.node_id, row);
    }
  }

  const missingWeightIds = [];
  let knownTotalPoints = 0;
  let knownCompletedPoints = 0;
  for (const id of includedLeafIds) {
    const estimate = confirmed.get(id);
    if (!estimate) {
      missingWeightIds.push(id);
      continue;
    }
    knownTotalPoints = checkedAdd(knownTotalPoints, estimate.points);
    if (byId.get(id).state === "done") {
      knownCompletedPoints = checkedAdd(knownCompletedPoints, estimate.points);
    }
  }

  let status;
  if (scopeConflictIds.length > 0) status = "scope_conflict";
  else if (missingWeightIds.length > 0) status = "missing_weights";
  else if (includedLeafIds.length === 0) status = "empty";
  else status = "ready";

  let totalPoints = null;
  let completedPoints = null;
  let percentage = null;
  if (status === "ready") {
    totalPoints = knownTotalPoints;
    completedPoints = knownCompletedPoints;
    percentage = roundedPercentage(knownCompletedPoints, knownTotalPoints);
  } else if (status === "empty") {
    totalPoints = 0;
    completedPoints = 0;
  }

  return {
    projectId: meta.project_id,
    revision: meta.revision,
    rootId,
    status,
    totalPoints,
    completedPoints,
    percentage,
    knownTotalPoints,
    knownCompletedPoints,
    includedLeafIds,
    cancelledLeafIds,
    missingWeightIds,
    scopeConflictIds,
  };
}
