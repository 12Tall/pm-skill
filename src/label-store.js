const SCHEMA_TABLE = "pm_project_label_schema";
const LABEL_TABLE = "pm_project_label_labels";
const LABEL_TABLES = new Set([SCHEMA_TABLE, LABEL_TABLE]);
const LABEL_PREFIX = "pm_project_label_";
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const LABELS = ["feature", "bug", "docs", "question", "other"];
const LABEL_SET = new Set(LABELS);
const ACTORS = new Set(["agent", "user"]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidState(message = "label extension is invalid") {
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

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map(({ name }) => name)
    .filter((name) => sqliteIdentifierKey(name).startsWith(LABEL_PREFIX));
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

function hasExactPrimaryKeyIndex(db) {
  const primaryKeys = db
    .prepare(`PRAGMA index_list(${quoteIdentifier(LABEL_TABLE)})`)
    .all()
    .filter(({ origin }) => origin === "pk");
  if (
    primaryKeys.length !== 1 ||
    primaryKeys[0].unique !== 1 ||
    primaryKeys[0].partial !== 0
  ) {
    return false;
  }
  const columns = db
    .prepare(`PRAGMA index_xinfo(${quoteIdentifier(primaryKeys[0].name)})`)
    .all()
    .filter(({ key }) => key === 1);
  return (
    columns.length === 1 &&
    columns[0].seqno === 0 &&
    columns[0].cid === 0 &&
    columns[0].name === "input_id" &&
    columns[0].desc === 0 &&
    columns[0].coll === "BINARY"
  );
}

function hasExactForeignKeys(db) {
  const rows = db
    .prepare(`PRAGMA foreign_key_list(${quoteIdentifier(LABEL_TABLE)})`)
    .all()
    .map((row) => ({
      id: row.id,
      seq: row.seq,
      table: sqliteIdentifierKey(row.table),
      from: row.from,
      to: row.to,
      onUpdate: row.on_update,
      onDelete: row.on_delete,
      match: row.match,
    }))
    .sort((left, right) => left.from.localeCompare(right.from));
  const expected = ["input_id", "source_input_id"];
  return (
    rows.length === expected.length &&
    new Set(rows.map(({ id }) => id)).size === rows.length &&
    rows.every(
      (row, index) =>
        Number.isInteger(row.id) &&
        row.id >= 0 &&
        row.seq === 0 &&
        row.table === "pm_project_inputs" &&
        row.from === expected[index] &&
        row.to === "id" &&
        row.onUpdate === "NO ACTION" &&
        row.onDelete === "NO ACTION" &&
        row.match === "NONE",
    )
  );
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

function metadata(db) {
  const statement = db.prepare(
    "SELECT project_id, revision FROM pm_project_meta WHERE id = 1",
  );
  statement.setReadBigInts(true);
  const row = statement.get();
  const revision = row === undefined ? undefined : safeStoredInteger(row.revision);
  if (
    typeof row?.project_id !== "string" ||
    row.project_id.length === 0 ||
    !positiveSafeInteger(revision)
  ) {
    throw invalidState();
  }
  return { projectId: row.project_id, revision };
}

function storedRows(db) {
  const statement = db.prepare(`
    SELECT input_id,
           typeof(label) AS label_type, label,
           typeof(by_actor) AS by_type, by_actor,
           typeof(source_input_id) AS source_type, source_input_id,
           set_revision
    FROM ${LABEL_TABLE}
    ORDER BY input_id COLLATE BINARY
  `);
  statement.setReadBigInts(true);
  return statement.all().map((row) => ({
    inputId: row.input_id,
    labelType: row.label_type,
    label: row.label,
    byType: row.by_type,
    by: row.by_actor,
    sourceType: row.source_type,
    sourceInputId: row.source_input_id,
    revision: safeStoredInteger(row.set_revision),
  }));
}

function validateStoredRows(db, rows, maximumRevision) {
  const inputs = new Map(
    db
      .prepare("SELECT id, kind FROM pm_project_inputs ORDER BY id")
      .all()
      .map(({ id, kind }) => [id, kind]),
  );
  const seen = new Set();
  for (const row of rows) {
    if (
      typeof row.inputId !== "string" ||
      !ID_PATTERN.test(row.inputId) ||
      seen.has(row.inputId) ||
      row.labelType !== "text" ||
      typeof row.label !== "string" ||
      !LABEL_SET.has(row.label) ||
      row.byType !== "text" ||
      typeof row.by !== "string" ||
      !ACTORS.has(row.by) ||
      !positiveSafeInteger(row.revision) ||
      row.revision > maximumRevision ||
      inputs.get(row.inputId) !== "user"
    ) {
      throw invalidState();
    }
    if (
      (row.by === "agent" &&
        (row.sourceType !== "null" || row.sourceInputId !== null)) ||
      (row.by === "user" &&
        (row.sourceType !== "text" ||
          typeof row.sourceInputId !== "string" ||
          !ID_PATTERN.test(row.sourceInputId) ||
          inputs.get(row.sourceInputId) !== "user"))
    ) {
      throw invalidState();
    }
    seen.add(row.inputId);
  }
}

function validateExtension(db, { maximumRevision } = {}) {
  const names = tableNames(db).map(sqliteIdentifierKey);
  if (names.length === 0) return false;
  if (!names.includes(SCHEMA_TABLE)) throw invalidState();
  if (
    !hasExactColumnLayout(columnInfo(db, SCHEMA_TABLE), [
      { name: "id", type: "INTEGER", notnull: 0, pk: 1 },
      { name: "version", type: "INTEGER", notnull: 1, pk: 0 },
    ])
  ) {
    throw invalidState();
  }
  const schemaRows = db
    .prepare(`
      SELECT typeof(id) AS id_type, CAST(id AS TEXT) AS id_text,
             typeof(version) AS version_type, CAST(version AS TEXT) AS version_text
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
      "label schema version is not supported",
    );
  }
  if (
    names.length !== LABEL_TABLES.size ||
    names.some((name) => !LABEL_TABLES.has(name)) ||
    !names.includes(LABEL_TABLE)
  ) {
    throw invalidState();
  }
  if (
    !hasExactColumnLayout(columnInfo(db, LABEL_TABLE), [
      { name: "input_id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "label", type: "TEXT", notnull: 1, pk: 0 },
      { name: "by_actor", type: "TEXT", notnull: 1, pk: 0 },
      { name: "source_input_id", type: "TEXT", notnull: 0, pk: 0 },
      { name: "set_revision", type: "INTEGER", notnull: 1, pk: 0 },
    ]) ||
    !hasExactPrimaryKeyIndex(db) ||
    !hasExactForeignKeys(db)
  ) {
    throw invalidState();
  }
  const maximum = maximumRevision ?? metadata(db).revision;
  validateStoredRows(db, storedRows(db), maximum);
  return true;
}

export function ensureLabelExtension(db) {
  return validateExtension(db);
}

export function createLabelExtension(db) {
  db.exec(`
    CREATE TABLE ${SCHEMA_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );
    CREATE TABLE ${LABEL_TABLE} (
      input_id TEXT NOT NULL PRIMARY KEY REFERENCES pm_project_inputs(id),
      label TEXT NOT NULL,
      by_actor TEXT NOT NULL,
      source_input_id TEXT REFERENCES pm_project_inputs(id),
      set_revision INTEGER NOT NULL
    );
    INSERT INTO ${SCHEMA_TABLE} (id, version) VALUES (1, 1);
  `);
}

function requireUserInput(db, id) {
  const row = db.prepare("SELECT kind FROM pm_project_inputs WHERE id = ?").get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced input was not found");
  if (row.kind !== "user") {
    throw invalidState("labels require user inputs");
  }
}

export function applyLabelChange(db, change, revision, extensionPresent) {
  if (!change.op.startsWith("label.")) return extensionPresent;
  if (change.op !== "label.set") {
    throw codedError("INVALID_ARGUMENT", "change operation is invalid");
  }
  if (!extensionPresent) {
    createLabelExtension(db);
    extensionPresent = true;
  }
  requireUserInput(db, change.inputId);
  if (change.by === "user") requireUserInput(db, change.sourceInputId);
  db.prepare(`
    INSERT INTO ${LABEL_TABLE} (
      input_id, label, by_actor, source_input_id, set_revision
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(input_id) DO UPDATE SET
      label = excluded.label,
      by_actor = excluded.by_actor,
      source_input_id = excluded.source_input_id,
      set_revision = excluded.set_revision
  `).run(
    change.inputId,
    change.label,
    change.by,
    change.by === "user" ? change.sourceInputId : null,
    revision,
  );
  return extensionPresent;
}

export function finalizeLabelChanges(db, revision, extensionPresent) {
  if (!extensionPresent) return;
  validateStoredRows(db, storedRows(db), revision);
}

export function readLabels(db, filters, extensionPresent) {
  const { projectId, revision } = metadata(db);
  const rows = extensionPresent ? storedRows(db) : [];
  if (extensionPresent) validateStoredRows(db, rows, revision);
  const counts = { feature: 0, bug: 0, docs: 0, question: 0, other: 0 };
  for (const row of rows) counts[row.label] += 1;
  const items = rows
    .filter(
      (row) =>
        (filters.label === null || row.label === filters.label) &&
        (filters.by === null || row.by === filters.by),
    )
    .map((row) => ({
      inputId: row.inputId,
      label: row.label,
      by: row.by,
      sourceInputId: row.sourceInputId,
      revision: row.revision,
    }));
  return { projectId, revision, filters, counts, items };
}
