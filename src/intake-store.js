import { normalizeIntakeReason } from "./project-validation.js";

const SCHEMA_TABLE = "pm_project_intake_schema";
const INTAKE_TABLE = "pm_project_intake";
const NODE_TABLE = "pm_project_intake_nodes";
const INTAKE_TABLES = new Set([SCHEMA_TABLE, INTAKE_TABLE, NODE_TABLE]);
const INTAKE_PREFIX = "pm_project_intake";
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const DISPOSITIONS = new Set(["pending", "accepted", "deferred"]);
const NODE_STATES = new Set([
  "planned",
  "in_progress",
  "blocked",
  "done",
  "cancelled",
]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidState(message = "intake extension is invalid") {
  return codedError("INVALID_STATE", message);
}

function compareCodePoints(left, right) {
  const leftIterator = left[Symbol.iterator]();
  const rightIterator = right[Symbol.iterator]();
  while (true) {
    const leftPart = leftIterator.next();
    const rightPart = rightIterator.next();
    if (leftPart.done || rightPart.done) {
      if (leftPart.done && rightPart.done) return 0;
      return leftPart.done ? -1 : 1;
    }
    const leftCodePoint = leftPart.value.codePointAt(0);
    const rightCodePoint = rightPart.value.codePointAt(0);
    if (leftCodePoint < rightCodePoint) return -1;
    if (leftCodePoint > rightCodePoint) return 1;
  }
}

function sqliteIdentifierKey(name) {
  let key = "";
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    key += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : name[index];
  }
  return key;
}

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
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
    .filter((name) => sqliteIdentifierKey(name).startsWith(INTAKE_PREFIX));
}

function columnInfo(db, table) {
  return db.prepare(`PRAGMA table_xinfo(${quoteIdentifier(table)})`).all();
}

function hasExactColumnLayout(columns, expected) {
  return (
    columns.length === expected.length &&
    columns.every((column, index) => {
      const wanted = expected[index];
      return (
        column.name === wanted.name &&
        String(column.type).toUpperCase() === wanted.type &&
        column.notnull === wanted.notnull &&
        column.pk === wanted.pk &&
        column.hidden === 0
      );
    })
  );
}

function hasExactPrimaryKeyIndex(db, table, expectedColumns) {
  const primaryKeys = db
    .prepare(`PRAGMA index_list(${quoteIdentifier(table)})`)
    .all()
    .filter(({ origin }) => origin === "pk");
  if (
    primaryKeys.length !== 1 ||
    primaryKeys[0].unique !== 1 ||
    primaryKeys[0].partial !== 0
  ) {
    return false;
  }

  const keyColumns = db
    .prepare(`PRAGMA index_xinfo(${quoteIdentifier(primaryKeys[0].name)})`)
    .all()
    .filter(({ key }) => key === 1)
    .sort((left, right) => left.seqno - right.seqno);
  return (
    keyColumns.length === expectedColumns.length &&
    keyColumns.every((column, index) => {
      const expected = expectedColumns[index];
      return (
        column.seqno === index &&
        column.cid === expected.cid &&
        column.name === expected.name &&
        column.desc === 0 &&
        column.coll === "BINARY"
      );
    })
  );
}

function foreignKeys(db, table) {
  return db
    .prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`)
    .all()
    .map((row) => ({
      id: row.id,
      seq: row.seq,
      from: row.from,
      table: sqliteIdentifierKey(row.table),
      to: row.to,
      onUpdate: row.on_update,
      onDelete: row.on_delete,
      match: row.match,
    }))
    .sort((left, right) => compareCodePoints(left.from, right.from));
}

function hasExactForeignKeys(db) {
  const intakeExpected = [
    {
      from: "input_id",
      table: "pm_project_inputs",
      to: "id",
      onUpdate: "NO ACTION",
      onDelete: "NO ACTION",
      match: "NONE",
    },
    {
      from: "request_id",
      table: "pm_project_inputs",
      to: "id",
      onUpdate: "NO ACTION",
      onDelete: "NO ACTION",
      match: "NONE",
    },
  ];
  const nodeExpected = [
    {
      from: "node_id",
      table: "pm_project_nodes",
      to: "id",
      onUpdate: "NO ACTION",
      onDelete: "NO ACTION",
      match: "NONE",
    },
    {
      from: "request_id",
      table: INTAKE_TABLE,
      to: "request_id",
      onUpdate: "NO ACTION",
      onDelete: "NO ACTION",
      match: "NONE",
    },
  ];
  const intakeActual = foreignKeys(db, INTAKE_TABLE);
  const nodeActual = foreignKeys(db, NODE_TABLE);
  const matches = (actual, expected) =>
    actual.length === expected.length &&
    new Set(actual.map(({ id }) => id)).size === actual.length &&
    actual.every(
      (foreignKey, index) =>
        Number.isInteger(foreignKey.id) &&
        foreignKey.id >= 0 &&
        foreignKey.seq === 0 &&
        Object.keys(expected[index]).every(
          (key) => foreignKey[key] === expected[index][key],
        ),
    );
  return matches(intakeActual, intakeExpected) && matches(nodeActual, nodeExpected);
}

function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function safeStoredInteger(value) {
  if (
    typeof value === "bigint" &&
    value > 0n &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return Number(value);
  }
  return value;
}

function canonicalStoredReason(
  value,
  storageClass,
  storedHex,
  canonicalHexStatement,
) {
  if (
    storageClass !== "text" ||
    typeof value !== "string" ||
    typeof storedHex !== "string"
  ) {
    throw invalidState();
  }
  const canonical = canonicalHexStatement.get(value);
  if (typeof canonical?.value !== "string" || canonical.value !== storedHex) {
    throw invalidState();
  }
  try {
    const normalized = normalizeIntakeReason(value, "stored intake reason");
    if (normalized !== value) throw invalidState();
    return normalized;
  } catch (error) {
    if (error?.code === "INVALID_STATE") throw error;
    throw invalidState();
  }
}

function storedRevision(db) {
  const statement = db.prepare(
    "SELECT revision FROM pm_project_meta WHERE id = 1",
  );
  statement.setReadBigInts(true);
  const row = statement.get();
  const revision = row === undefined ? undefined : safeStoredInteger(row.revision);
  if (!positiveSafeInteger(revision)) throw invalidState();
  return revision;
}

function intakeRows(db) {
  const statement = db.prepare(`
    SELECT request_id, disposition,
           typeof(reason) AS reason_type,
           reason,
           hex(CAST(reason AS BLOB)) AS reason_hex,
           input_id, set_revision
    FROM ${INTAKE_TABLE}
    ORDER BY request_id ASC
  `);
  statement.setReadBigInts(true);
  const canonicalHex = db.prepare(
    "SELECT hex(CAST(? AS BLOB)) AS value",
  );
  return statement.all().map((row) => ({
    request_id: row.request_id,
    disposition: row.disposition,
    reason: canonicalStoredReason(
      row.reason,
      row.reason_type,
      row.reason_hex,
      canonicalHex,
    ),
    input_id: row.input_id,
    set_revision: safeStoredInteger(row.set_revision),
  }));
}

function intakeNodeRows(db) {
  return db
    .prepare(`
      SELECT request_id, node_id
      FROM ${NODE_TABLE}
      ORDER BY request_id ASC, node_id ASC
    `)
    .all();
}

function inputRows(db) {
  return db
    .prepare("SELECT id, kind FROM pm_project_inputs ORDER BY id ASC")
    .all();
}

function nodeRows(db) {
  return db
    .prepare(`
      SELECT id, title, state
      FROM pm_project_nodes
      ORDER BY id ASC
    `)
    .all();
}

function validateStoredRows(
  db,
  rows,
  links,
  { maximumRevision = storedRevision(db) } = {},
) {
  const inputs = new Map(inputRows(db).map(({ id, kind }) => [id, kind]));
  const nodes = new Set(nodeRows(db).map(({ id }) => id));
  const records = new Map();
  for (const row of rows) {
    if (
      typeof row.request_id !== "string" ||
      !ID_PATTERN.test(row.request_id) ||
      records.has(row.request_id) ||
      typeof row.disposition !== "string" ||
      !DISPOSITIONS.has(row.disposition) ||
      typeof row.input_id !== "string" ||
      !ID_PATTERN.test(row.input_id) ||
      !positiveSafeInteger(row.set_revision) ||
      row.set_revision > maximumRevision ||
      inputs.get(row.request_id) !== "user" ||
      inputs.get(row.input_id) !== "user"
    ) {
      throw invalidState();
    }
    records.set(row.request_id, { row, nodeIds: new Set() });
  }

  const seenLinks = new Set();
  for (const link of links) {
    const key = `${link.request_id}\0${link.node_id}`;
    const record = records.get(link.request_id);
    if (
      typeof link.request_id !== "string" ||
      !ID_PATTERN.test(link.request_id) ||
      typeof link.node_id !== "string" ||
      !ID_PATTERN.test(link.node_id) ||
      seenLinks.has(key) ||
      record === undefined ||
      !nodes.has(link.node_id)
    ) {
      throw invalidState();
    }
    seenLinks.add(key);
    record.nodeIds.add(link.node_id);
    if (record.nodeIds.size > 100) throw invalidState();
  }

  for (const { row, nodeIds } of records.values()) {
    if (
      (row.disposition === "accepted" && nodeIds.size === 0) ||
      (row.disposition !== "accepted" && nodeIds.size !== 0)
    ) {
      throw invalidState();
    }
  }
}

function validateExtension(db, { maximumRevision } = {}) {
  const names = tableNames(db).map(sqliteIdentifierKey);
  if (names.length === 0) return false;
  if (!names.includes(SCHEMA_TABLE)) throw invalidState();

  const schemaColumns = columnInfo(db, SCHEMA_TABLE);
  if (
    !hasExactColumnLayout(schemaColumns, [
      { name: "id", type: "INTEGER", notnull: 0, pk: 1 },
      { name: "version", type: "INTEGER", notnull: 1, pk: 0 },
    ])
  ) {
    throw invalidState();
  }
  const schemaRows = db
    .prepare(`
      SELECT
        typeof(id) AS id_type,
        CAST(id AS TEXT) AS id_text,
        typeof(version) AS version_type,
        CAST(version AS TEXT) AS version_text
      FROM ${SCHEMA_TABLE}
    `)
    .all();
  if (
    schemaRows.length !== 1 ||
    schemaRows[0].id_type !== "integer" ||
    schemaRows[0].id_text !== "1"
  ) {
    throw invalidState();
  }
  if (
    schemaRows[0].version_type !== "integer" ||
    schemaRows[0].version_text !== "1"
  ) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "intake schema version is not supported",
    );
  }
  if (
    names.length !== INTAKE_TABLES.size ||
    names.some((name) => !INTAKE_TABLES.has(name)) ||
    !names.includes(INTAKE_TABLE) ||
    !names.includes(NODE_TABLE)
  ) {
    throw invalidState();
  }

  if (
    !hasExactColumnLayout(columnInfo(db, INTAKE_TABLE), [
      { name: "request_id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "disposition", type: "TEXT", notnull: 1, pk: 0 },
      { name: "reason", type: "TEXT", notnull: 1, pk: 0 },
      { name: "input_id", type: "TEXT", notnull: 1, pk: 0 },
      { name: "set_revision", type: "INTEGER", notnull: 1, pk: 0 },
    ]) ||
    !hasExactColumnLayout(columnInfo(db, NODE_TABLE), [
      { name: "request_id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "node_id", type: "TEXT", notnull: 1, pk: 2 },
    ]) ||
    !hasExactPrimaryKeyIndex(db, INTAKE_TABLE, [
      { cid: 0, name: "request_id" },
    ]) ||
    !hasExactPrimaryKeyIndex(db, NODE_TABLE, [
      { cid: 0, name: "request_id" },
      { cid: 1, name: "node_id" },
    ]) ||
    !hasExactForeignKeys(db)
  ) {
    throw invalidState();
  }

  validateStoredRows(db, intakeRows(db), intakeNodeRows(db), {
    maximumRevision,
  });
  return true;
}

export function ensureIntakeExtension(db) {
  return validateExtension(db);
}

export function createIntakeExtension(db) {
  db.exec(`
    CREATE TABLE ${SCHEMA_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );

    CREATE TABLE ${INTAKE_TABLE} (
      request_id TEXT NOT NULL PRIMARY KEY REFERENCES pm_project_inputs(id),
      disposition TEXT NOT NULL,
      reason TEXT NOT NULL,
      input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
      set_revision INTEGER NOT NULL
    );

    CREATE TABLE ${NODE_TABLE} (
      request_id TEXT NOT NULL REFERENCES ${INTAKE_TABLE}(request_id),
      node_id TEXT NOT NULL REFERENCES pm_project_nodes(id),
      PRIMARY KEY (request_id, node_id)
    );

    INSERT INTO ${SCHEMA_TABLE} (id, version) VALUES (1, 1);
  `);
}

function requireUserInput(db, id) {
  const row = db.prepare("SELECT kind FROM pm_project_inputs WHERE id = ?").get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced input was not found");
  if (row.kind !== "user") {
    throw invalidState("workload confirmation requires a user input");
  }
}

function requireNode(db, id) {
  const row = db
    .prepare("SELECT 1 AS present FROM pm_project_nodes WHERE id = ?")
    .get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced node was not found");
}

function currentIntake(db, requestId) {
  const stored = db
    .prepare(`
      SELECT request_id, disposition,
             typeof(reason) AS reason_type,
             reason,
             hex(CAST(reason AS BLOB)) AS reason_hex,
             input_id, set_revision
      FROM ${INTAKE_TABLE}
      WHERE request_id = ?
    `)
    .get(requestId);
  if (!stored) return null;
  const canonicalHex = db.prepare(
    "SELECT hex(CAST(? AS BLOB)) AS value",
  );
  const row = {
    request_id: stored.request_id,
    disposition: stored.disposition,
    reason: canonicalStoredReason(
      stored.reason,
      stored.reason_type,
      stored.reason_hex,
      canonicalHex,
    ),
    input_id: stored.input_id,
    set_revision: stored.set_revision,
  };
  const nodeIds = db
    .prepare(`
      SELECT node_id FROM ${NODE_TABLE}
      WHERE request_id = ?
      ORDER BY node_id ASC
    `)
    .all(requestId)
    .map(({ node_id }) => node_id);
  return { row, nodeIds };
}

function sameNodeSet(left, right) {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((id) => rightSet.has(id));
}

export function applyIntakeChange(db, change, revision, extensionPresent) {
  if (!change.op.startsWith("intake.")) return extensionPresent;
  if (change.op !== "intake.set") {
    throw codedError("INVALID_ARGUMENT", "change operation is invalid");
  }

  if (!extensionPresent) {
    createIntakeExtension(db);
    extensionPresent = true;
  }

  requireUserInput(db, change.requestId);
  requireUserInput(db, change.inputId);
  for (const nodeId of change.nodeIds) requireNode(db, nodeId);

  const current = currentIntake(db, change.requestId);
  if (
    current !== null &&
    current.row.disposition === change.disposition &&
    current.row.reason === change.reason &&
    current.row.input_id === change.inputId &&
    sameNodeSet(current.nodeIds, change.nodeIds)
  ) {
    throw codedError("CONFLICT", "request already has this intake disposition");
  }

  db.prepare(`
    INSERT INTO ${INTAKE_TABLE} (
      request_id, disposition, reason, input_id, set_revision
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(request_id) DO UPDATE SET
      disposition = excluded.disposition,
      reason = excluded.reason,
      input_id = excluded.input_id,
      set_revision = excluded.set_revision
  `).run(
    change.requestId,
    change.disposition,
    change.reason,
    change.inputId,
    revision,
  );
  db.prepare(`DELETE FROM ${NODE_TABLE} WHERE request_id = ?`).run(
    change.requestId,
  );
  const insertNode = db.prepare(`
    INSERT INTO ${NODE_TABLE} (request_id, node_id) VALUES (?, ?)
  `);
  for (const nodeId of change.nodeIds) insertNode.run(change.requestId, nodeId);
  return extensionPresent;
}

export function finalizeIntakeChanges(db, revision, extensionPresent) {
  if (!extensionPresent) return;
  validateStoredRows(db, intakeRows(db), intakeNodeRows(db), {
    maximumRevision: revision,
  });
}

function checkedInputRows(db) {
  const rows = inputRows(db);
  for (const row of rows) {
    if (
      typeof row.id !== "string" ||
      !ID_PATTERN.test(row.id) ||
      (row.kind !== "user" && row.kind !== "observation")
    ) {
      throw invalidState("project inputs are invalid");
    }
  }
  return rows;
}

function checkedNodeMap(db) {
  const rows = nodeRows(db);
  const result = new Map();
  for (const row of rows) {
    if (
      typeof row.id !== "string" ||
      !ID_PATTERN.test(row.id) ||
      typeof row.title !== "string" ||
      !NODE_STATES.has(row.state) ||
      result.has(row.id)
    ) {
      throw invalidState("project nodes are invalid");
    }
    result.set(row.id, row);
  }
  return result;
}

export function readIntake(db, dispositionFilter, extensionPresent) {
  const revision = storedRevision(db);
  const rows = extensionPresent ? intakeRows(db) : [];
  const links = extensionPresent ? intakeNodeRows(db) : [];
  if (extensionPresent) {
    validateStoredRows(db, rows, links, { maximumRevision: revision });
  }

  const inputs = checkedInputRows(db);
  const userIds = inputs
    .filter(({ kind }) => kind === "user")
    .map(({ id }) => id)
    .sort(compareCodePoints);
  const recorded = new Set(rows.map(({ request_id }) => request_id));
  const unrecordedIds = userIds.filter((id) => !recorded.has(id));
  const counts = {
    pending: 0,
    accepted: 0,
    deferred: 0,
    unrecorded: unrecordedIds.length,
  };
  for (const row of rows) counts[row.disposition] += 1;

  const nodeIdsByRequest = new Map();
  for (const link of links) {
    if (!nodeIdsByRequest.has(link.request_id)) {
      nodeIdsByRequest.set(link.request_id, []);
    }
    nodeIdsByRequest.get(link.request_id).push(link.node_id);
  }
  for (const nodeIds of nodeIdsByRequest.values()) {
    nodeIds.sort(compareCodePoints);
  }
  const nodesById = checkedNodeMap(db);

  const items = rows
    .filter(
      (row) => dispositionFilter === null || row.disposition === dispositionFilter,
    )
    .map((row) => ({
      requestId: row.request_id,
      disposition: row.disposition,
      reason: row.reason,
      inputId: row.input_id,
      setRevision: row.set_revision,
      nodes: (nodeIdsByRequest.get(row.request_id) ?? []).map((id) => {
        const node = nodesById.get(id);
        if (!node) throw invalidState();
        return { id: node.id, title: node.title, state: node.state };
      }),
    }))
    .sort((left, right) => compareCodePoints(left.requestId, right.requestId));

  return {
    revision,
    disposition: dispositionFilter,
    counts,
    items,
    unrecorded: dispositionFilter === null ? unrecordedIds : [],
  };
}
