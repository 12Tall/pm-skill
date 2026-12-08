import { TextDecoder } from "node:util";

const SCHEMA_TABLE = "pm_project_ledger_schema";
const RECORD_TABLE = "pm_project_ledger_records";
const NODE_TABLE = "pm_project_ledger_nodes";
const LEDGER_PREFIX = "pm_project_ledger_";
const LEDGER_OBJECTS = new Set([SCHEMA_TABLE, RECORD_TABLE, NODE_TABLE]);
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const KINDS = new Set(["issue", "risk"]);
const STATES = new Set(["open", "closed"]);
const SQLITE_TEXT_ENCODINGS = new Map([
  ["UTF-8", "utf-8"],
  ["UTF-16le", "utf-16le"],
  ["UTF-16be", "utf-16be"],
]);
const LEDGER_TEXT_ESCAPE_PREFIX = "\u0001pm-ledger-wtf16-v1:";

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidState(message = "ledger extension is invalid") {
  return codedError("INVALID_STATE", message);
}

function hasUnpairedSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function storedLedgerText(value) {
  if (
    !hasUnpairedSurrogate(value) &&
    !value.startsWith(LEDGER_TEXT_ESCAPE_PREFIX)
  ) {
    return value;
  }
  return `${LEDGER_TEXT_ESCAPE_PREFIX}${Buffer.from(value, "utf16le").toString("base64")}`;
}

function materializedLedgerText(value) {
  if (value === null || !value.startsWith(LEDGER_TEXT_ESCAPE_PREFIX)) {
    return value;
  }
  const payload = value.slice(LEDGER_TEXT_ESCAPE_PREFIX.length);
  if (
    payload.length === 0 ||
    payload.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(payload)
  ) {
    throw invalidState();
  }
  const bytes = Buffer.from(payload, "base64");
  if (bytes.length % 2 !== 0 || bytes.toString("base64") !== payload) {
    throw invalidState();
  }
  const decoded = bytes.toString("utf16le");
  if (
    !hasUnpairedSurrogate(decoded) &&
    !decoded.startsWith(LEDGER_TEXT_ESCAPE_PREFIX)
  ) {
    throw invalidState();
  }
  return decoded;
}

function sqliteIdentifierKey(name) {
  let key = "";
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    key += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : name[index];
  }
  return key;
}

function ledgerObjects(db) {
  return db
    .prepare(`
      SELECT name, type
      FROM sqlite_master
      WHERE type IN ('table', 'view')
      ORDER BY name ASC
    `)
    .all()
    .map((row) => ({ ...row, key: sqliteIdentifierKey(row.name) }))
    .filter((row) => row.key.startsWith(LEDGER_PREFIX));
}

function columnNames(db, table) {
  return db.prepare(`PRAGMA table_xinfo(${table})`).all();
}

function hasExactColumns(columns, expected) {
  return (
    columns.length === expected.length &&
    columns.every(
      (column, index) => column.name === expected[index] && column.hidden === 0,
    )
  );
}

function validId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function bigIntStatement(db, sql) {
  const statement = db.prepare(sql);
  statement.setReadBigInts(true);
  return statement;
}

function validPositiveSafeInteger(value) {
  return (
    typeof value === "bigint" &&
    value > 0n &&
    value <= MAX_SAFE_INTEGER_BIGINT
  );
}

function safeIntegerNumber(value) {
  if (!validPositiveSafeInteger(value)) throw invalidState();
  return Number(value);
}

function storedTextDecoder(db) {
  const encoding = db.prepare("PRAGMA encoding").get()?.encoding;
  const label = SQLITE_TEXT_ENCODINGS.get(encoding);
  if (!label) throw invalidState();
  return new TextDecoder(label, {
    fatal: true,
    ignoreBOM: true,
  });
}

function decodeStoredText(
  bytes,
  storageType,
  decoder,
  { nullable = false } = {},
) {
  if (bytes === null) {
    if (nullable && storageType === "null") return null;
    throw invalidState();
  }
  if (storageType !== "text" || !(bytes instanceof Uint8Array)) {
    throw invalidState();
  }
  try {
    return decoder.decode(bytes);
  } catch {
    throw invalidState();
  }
}

function decodeStoredColumn(row, name, decoder, options) {
  return decodeStoredText(
    row[`${name}_bytes`],
    row[`${name}_storage`],
    decoder,
    options,
  );
}

function storedTextSet(db, table, column, decoder) {
  return new Set(
    db.prepare(`
      SELECT CAST(${column} AS BLOB) AS value_bytes,
             typeof(${column}) AS value_storage
      FROM ${table}
    `).all().map((row) => decodeStoredText(
      row.value_bytes,
      row.value_storage,
      decoder,
    )),
  );
}

const RECORD_COLUMNS = `
  CAST(id AS BLOB) AS id_bytes, typeof(id) AS id_storage,
  CAST(kind AS BLOB) AS kind_bytes, typeof(kind) AS kind_storage,
  CAST(title AS BLOB) AS title_bytes, typeof(title) AS title_storage,
  CAST(description AS BLOB) AS description_bytes,
  typeof(description) AS description_storage,
  CAST(state AS BLOB) AS state_bytes, typeof(state) AS state_storage,
  CAST(input_id AS BLOB) AS input_id_bytes,
  typeof(input_id) AS input_id_storage,
  created_revision, updated_revision,
  CAST(updated_input_id AS BLOB) AS updated_input_id_bytes,
  typeof(updated_input_id) AS updated_input_id_storage,
  CAST(conclusion AS BLOB) AS conclusion_bytes,
  typeof(conclusion) AS conclusion_storage,
  CAST(evidence AS BLOB) AS evidence_bytes,
  typeof(evidence) AS evidence_storage,
  CAST(closed_input_id AS BLOB) AS closed_input_id_bytes,
  typeof(closed_input_id) AS closed_input_id_storage,
  closed_revision
`;

function materializeRecordText(row, decoder) {
  return {
    ...row,
    id: decodeStoredColumn(row, "id", decoder),
    kind: decodeStoredColumn(row, "kind", decoder),
    title: materializedLedgerText(decodeStoredColumn(row, "title", decoder)),
    description: materializedLedgerText(
      decodeStoredColumn(row, "description", decoder),
    ),
    state: decodeStoredColumn(row, "state", decoder),
    input_id: decodeStoredColumn(row, "input_id", decoder),
    updated_input_id: decodeStoredColumn(row, "updated_input_id", decoder),
    conclusion: materializedLedgerText(
      decodeStoredColumn(row, "conclusion", decoder, { nullable: true }),
    ),
    evidence: materializedLedgerText(
      decodeStoredColumn(row, "evidence", decoder, { nullable: true }),
    ),
    closed_input_id: decodeStoredColumn(row, "closed_input_id", decoder, {
      nullable: true,
    }),
  };
}

function validStoredText(value, maximum, { empty = false } = {}) {
  return (
    typeof value === "string" &&
    value === value.trim() &&
    (empty || value.length > 0) &&
    value.length <= maximum
  );
}

function validateStoredRows(db) {
  const meta = bigIntStatement(
    db,
    "SELECT revision FROM pm_project_meta WHERE id = 1",
  ).get();
  if (meta && !validPositiveSafeInteger(meta.revision)) throw invalidState();

  const decoder = storedTextDecoder(db);
  const inputs = storedTextSet(db, "pm_project_inputs", "id", decoder);
  const nodes = storedTextSet(db, "pm_project_nodes", "id", decoder);
  const records = bigIntStatement(
    db,
    `SELECT ${RECORD_COLUMNS} FROM ${RECORD_TABLE}`,
  ).all().map((row) => materializeRecordText(row, decoder));
  const recordIds = new Set();

  for (const row of records) {
    if (
      !validId(row.id) ||
      recordIds.has(row.id) ||
      !KINDS.has(row.kind) ||
      !validStoredText(row.title, 300) ||
      !validStoredText(row.description, 20000, { empty: true }) ||
      !STATES.has(row.state) ||
      !validId(row.input_id) ||
      !inputs.has(row.input_id) ||
      !validPositiveSafeInteger(row.created_revision) ||
      !validPositiveSafeInteger(row.updated_revision) ||
      row.created_revision > row.updated_revision ||
      !meta ||
      row.updated_revision > meta.revision ||
      !validId(row.updated_input_id) ||
      !inputs.has(row.updated_input_id)
    ) {
      throw invalidState();
    }

    if (row.state === "open") {
      if (
        row.conclusion !== null ||
        row.evidence !== null ||
        row.closed_input_id !== null ||
        row.closed_revision !== null
      ) {
        throw invalidState();
      }
    } else if (
      !validStoredText(row.conclusion, 4000) ||
      !validStoredText(row.evidence, 4000) ||
      !validId(row.closed_input_id) ||
      !inputs.has(row.closed_input_id) ||
      !validPositiveSafeInteger(row.closed_revision) ||
      row.closed_revision !== row.updated_revision ||
      row.closed_input_id !== row.updated_input_id
    ) {
      throw invalidState();
    }
    recordIds.add(row.id);
  }

  const links = db.prepare(`
    SELECT CAST(record_id AS BLOB) AS record_id_bytes,
           typeof(record_id) AS record_id_storage,
           CAST(node_id AS BLOB) AS node_id_bytes,
           typeof(node_id) AS node_id_storage
    FROM ${NODE_TABLE}
  `).all().map((row) => ({
    record_id: decodeStoredColumn(row, "record_id", decoder),
    node_id: decodeStoredColumn(row, "node_id", decoder),
  }));
  const pairs = new Set();
  const linkCounts = new Map();
  for (const row of links) {
    const pair = `${row.record_id}\u0000${row.node_id}`;
    const linkCount = (linkCounts.get(row.record_id) ?? 0) + 1;
    if (
      !validId(row.record_id) ||
      !validId(row.node_id) ||
      !recordIds.has(row.record_id) ||
      !nodes.has(row.node_id) ||
      pairs.has(pair) ||
      linkCount > 100
    ) {
      throw invalidState();
    }
    pairs.add(pair);
    linkCounts.set(row.record_id, linkCount);
  }
}

export function ensureLedgerExtension(db) {
  const objects = ledgerObjects(db);
  if (objects.length === 0) return false;

  const byKey = new Map();
  for (const object of objects) {
    if (byKey.has(object.key)) throw invalidState();
    byKey.set(object.key, object);
  }

  const schemaObject = byKey.get(SCHEMA_TABLE);
  if (!schemaObject || schemaObject.type !== "table") throw invalidState();
  if (!hasExactColumns(columnNames(db, SCHEMA_TABLE), ["id", "version"])) {
    throw invalidState();
  }
  const schemaRows = bigIntStatement(
    db,
    `SELECT id, version FROM ${SCHEMA_TABLE}`,
  ).all();
  if (schemaRows.length !== 1 || schemaRows[0].id !== 1n) throw invalidState();
  if (typeof schemaRows[0].version !== "bigint" || schemaRows[0].version <= 0n) {
    throw invalidState();
  }
  if (schemaRows[0].version !== 1n) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "ledger schema version is not supported",
    );
  }

  if (
    objects.length !== LEDGER_OBJECTS.size ||
    [...LEDGER_OBJECTS].some((name) => byKey.get(name)?.type !== "table") ||
    [...byKey.keys()].some((name) => !LEDGER_OBJECTS.has(name))
  ) {
    throw invalidState();
  }

  if (
    !hasExactColumns(columnNames(db, RECORD_TABLE), [
      "id",
      "kind",
      "title",
      "description",
      "state",
      "input_id",
      "created_revision",
      "updated_revision",
      "updated_input_id",
      "conclusion",
      "evidence",
      "closed_input_id",
      "closed_revision",
    ]) ||
    !hasExactColumns(columnNames(db, NODE_TABLE), ["record_id", "node_id"])
  ) {
    throw invalidState();
  }

  validateStoredRows(db);
  return true;
}

function createLedgerExtension(db) {
  db.exec(`
    CREATE TABLE ${SCHEMA_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL CHECK (version > 0)
    );

    CREATE TABLE ${RECORD_TABLE} (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('issue', 'risk')),
      title TEXT NOT NULL CHECK (title <> '' AND title = trim(title)),
      description TEXT NOT NULL CHECK (description = trim(description)),
      state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
      input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
      created_revision INTEGER NOT NULL CHECK (created_revision > 0),
      updated_revision INTEGER NOT NULL CHECK (
        updated_revision > 0 AND created_revision <= updated_revision
      ),
      updated_input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
      conclusion TEXT,
      evidence TEXT,
      closed_input_id TEXT REFERENCES pm_project_inputs(id),
      closed_revision INTEGER,
      CHECK (
        (state = 'open' AND conclusion IS NULL AND evidence IS NULL
          AND closed_input_id IS NULL AND closed_revision IS NULL)
        OR
        (state = 'closed' AND conclusion IS NOT NULL AND evidence IS NOT NULL
          AND conclusion <> '' AND evidence <> ''
          AND conclusion = trim(conclusion) AND evidence = trim(evidence)
          AND closed_input_id IS NOT NULL AND closed_revision = updated_revision
          AND closed_input_id = updated_input_id)
      )
    );

    CREATE TABLE ${NODE_TABLE} (
      record_id TEXT NOT NULL REFERENCES ${RECORD_TABLE}(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL REFERENCES pm_project_nodes(id),
      PRIMARY KEY (record_id, node_id)
    );

    INSERT INTO ${SCHEMA_TABLE} (id, version) VALUES (1, 1);
  `);
}

function requireInput(db, id) {
  const row = db.prepare("SELECT id FROM pm_project_inputs WHERE id = ?").get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced input was not found");
}

function requireRecord(db, id) {
  const row = bigIntStatement(
    db,
    `SELECT ${RECORD_COLUMNS} FROM ${RECORD_TABLE} WHERE id = ?`,
  ).get(id);
  if (!row) throw codedError("NOT_FOUND", "ledger record was not found");
  return materializeRecordText(row, storedTextDecoder(db));
}

function replaceNodes(db, recordId, nodeIds) {
  for (const nodeId of nodeIds) {
    const row = db.prepare("SELECT id FROM pm_project_nodes WHERE id = ?").get(nodeId);
    if (!row) throw codedError("NOT_FOUND", "referenced node was not found");
  }
  db.prepare(`DELETE FROM ${NODE_TABLE} WHERE record_id = ?`).run(recordId);
  const insert = db.prepare(`
    INSERT INTO ${NODE_TABLE} (record_id, node_id) VALUES (?, ?)
  `);
  for (const nodeId of nodeIds) insert.run(recordId, nodeId);
}

export function applyLedgerChange(db, change, revision, extensionPresent) {
  if (change.op === "ledger.add") {
    if (!extensionPresent) {
      createLedgerExtension(db);
      extensionPresent = true;
    }
    if (db.prepare(`SELECT 1 AS present FROM ${RECORD_TABLE} WHERE id = ?`).get(change.id)) {
      throw codedError("CONFLICT", "ledger record id already exists");
    }
    requireInput(db, change.inputId);
    for (const nodeId of change.nodeIds) {
      const row = db.prepare("SELECT id FROM pm_project_nodes WHERE id = ?").get(nodeId);
      if (!row) throw codedError("NOT_FOUND", "referenced node was not found");
    }
    db.prepare(`
      INSERT INTO ${RECORD_TABLE} (
        id, kind, title, description, state, input_id,
        created_revision, updated_revision, updated_input_id,
        conclusion, evidence, closed_input_id, closed_revision
      ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, NULL, NULL, NULL, NULL)
    `).run(
      change.id,
      change.kind,
      storedLedgerText(change.title),
      storedLedgerText(change.description),
      change.inputId,
      revision,
      revision,
      change.inputId,
    );
    replaceNodes(db, change.id, change.nodeIds);
    return extensionPresent;
  }

  if (!extensionPresent) {
    throw codedError("NOT_FOUND", "ledger record was not found");
  }
  const record = requireRecord(db, change.id);
  if (record.state !== "open") {
    throw invalidState("closed ledger records are read-only");
  }
  requireInput(db, change.inputId);

  if (change.op === "ledger.update") {
    const assignments = [];
    const values = [];
    for (const [field, column] of [
      ["title", "title"],
      ["description", "description"],
    ]) {
      if (Object.hasOwn(change.patch, field)) {
        assignments.push(`${column} = ?`);
        values.push(storedLedgerText(change.patch[field]));
      }
    }
    assignments.push("updated_revision = ?", "updated_input_id = ?");
    values.push(revision, change.inputId, change.id);
    db.prepare(`
      UPDATE ${RECORD_TABLE}
      SET ${assignments.join(", ")}
      WHERE id = ?
    `).run(...values);
    if (Object.hasOwn(change.patch, "nodeIds")) {
      replaceNodes(db, change.id, change.patch.nodeIds);
    }
    return extensionPresent;
  }

  if (change.op === "ledger.close") {
    db.prepare(`
      UPDATE ${RECORD_TABLE}
      SET state = 'closed', conclusion = ?, evidence = ?,
          closed_input_id = ?, closed_revision = ?,
          updated_revision = ?, updated_input_id = ?
      WHERE id = ?
    `).run(
      storedLedgerText(change.conclusion),
      storedLedgerText(change.evidence),
      change.inputId,
      revision,
      revision,
      change.inputId,
      change.id,
    );
    return extensionPresent;
  }

  throw codedError("INVALID_ARGUMENT", "change operation is invalid");
}

function linksByRecord(db) {
  const result = new Map();
  for (const row of db
    .prepare(`
      SELECT record_id, node_id
      FROM ${NODE_TABLE}
      ORDER BY record_id COLLATE BINARY ASC, node_id COLLATE BINARY ASC
    `)
    .all()) {
    if (!result.has(row.record_id)) result.set(row.record_id, []);
    result.get(row.record_id).push(row.node_id);
  }
  return result;
}

function recordObject(row, links) {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    description: row.description,
    state: row.state,
    inputId: row.input_id,
    createdRevision: safeIntegerNumber(row.created_revision),
    updatedRevision: safeIntegerNumber(row.updated_revision),
    updatedInputId: row.updated_input_id,
    nodeIds: [...(links.get(row.id) ?? [])],
    closure:
      row.state === "open"
        ? null
        : {
            conclusion: row.conclusion,
            evidence: row.evidence,
            inputId: row.closed_input_id,
            revision: safeIntegerNumber(row.closed_revision),
          },
  };
}

export function readRecord(db, id, extensionPresent) {
  if (!extensionPresent) {
    throw codedError("NOT_FOUND", "ledger record was not found");
  }
  const row = requireRecord(db, id);
  return recordObject(row, linksByRecord(db));
}

export function readRecords(db, options, extensionPresent) {
  const meta = db
    .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
    .get();
  if (!extensionPresent) {
    return {
      projectId: meta.project_id,
      revision: meta.revision,
      filters: { kind: options.kind, state: options.state },
      afterId: options.afterId,
      limit: options.limit,
      items: [],
      nextAfterId: null,
    };
  }

  const clauses = [];
  const parameters = [];
  if (options.kind !== null) {
    clauses.push("kind = ?");
    parameters.push(options.kind);
  }
  if (options.state !== null) {
    clauses.push("state = ?");
    parameters.push(options.state);
  }
  if (options.afterId !== null) {
    clauses.push("id COLLATE BINARY > ? COLLATE BINARY");
    parameters.push(options.afterId);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const decoder = storedTextDecoder(db);
  const rows = bigIntStatement(
    db,
    `
      SELECT ${RECORD_COLUMNS} FROM ${RECORD_TABLE}
      ${where}
      ORDER BY id COLLATE BINARY ASC
      LIMIT ?
    `,
  ).all(...parameters, options.limit + 1)
    .map((row) => materializeRecordText(row, decoder));
  const hasMore = rows.length > options.limit;
  const page = hasMore ? rows.slice(0, options.limit) : rows;
  const links = linksByRecord(db);
  const items = page.map((row) => recordObject(row, links));
  return {
    projectId: meta.project_id,
    revision: meta.revision,
    filters: { kind: options.kind, state: options.state },
    afterId: options.afterId,
    limit: options.limit,
    items,
    nextAfterId: hasMore ? items.at(-1).id : null,
  };
}
