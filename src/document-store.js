import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

const SCHEMA_TABLE = "pm_project_document_schema";
const DOCUMENT_TABLE = "pm_project_documents";
const DOCUMENT_TABLES = new Set([SCHEMA_TABLE, DOCUMENT_TABLE]);
const DOCUMENT_PREFIX = "pm_project_document";
const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const ENTITY_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const DOCUMENT_KINDS = new Set([
  "task",
  "review",
  "checkpoint",
  "report",
  "note",
  "file",
]);
const MAX_BODY_BYTES = 1_000_000;
const MAX_PATH_LENGTH = 1024;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidState(message = "document extension is invalid") {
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
    .filter((name) => sqliteIdentifierKey(name).startsWith(DOCUMENT_PREFIX));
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
    .prepare(`PRAGMA index_list(${quoteIdentifier(DOCUMENT_TABLE)})`)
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
    columns[0].name === "id" &&
    columns[0].desc === 0 &&
    columns[0].coll === "BINARY"
  );
}

function hasExactPathUniqueIndex(db) {
  const indexes = db
    .prepare(`PRAGMA index_list(${quoteIdentifier(DOCUMENT_TABLE)})`)
    .all()
    .filter(({ origin, unique, partial }) =>
      origin === "u" && unique === 1 && partial === 0,
    );
  return indexes.some(({ name }) => {
    const columns = db
      .prepare(`PRAGMA index_xinfo(${quoteIdentifier(name)})`)
      .all()
      .filter(({ key }) => key === 1);
    return (
      columns.length === 1 &&
      columns[0].seqno === 0 &&
      columns[0].cid === 4 &&
      columns[0].name === "path" &&
      columns[0].desc === 0 &&
      columns[0].coll === "BINARY"
    );
  });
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

function hasExactForeignKeys(db) {
  const actual = db
    .prepare(`PRAGMA foreign_key_list(${quoteIdentifier(DOCUMENT_TABLE)})`)
    .all()
    .map((row) => ({
      from: row.from,
      table: sqliteIdentifierKey(row.table),
      to: row.to,
      onUpdate: row.on_update,
      onDelete: row.on_delete,
      match: row.match,
    }))
    .sort((left, right) => compareCodePoints(left.from, right.from));
  const expected = [
    {
      from: "input_id",
      table: "pm_project_inputs",
      to: "id",
      onUpdate: "NO ACTION",
      onDelete: "NO ACTION",
      match: "NONE",
    },
    {
      from: "node_id",
      table: "pm_project_nodes",
      to: "id",
      onUpdate: "NO ACTION",
      onDelete: "NO ACTION",
      match: "NONE",
    },
  ];
  return (
    actual.length === expected.length &&
    actual.every((foreignKey, index) =>
      Object.keys(expected[index]).every(
        (key) => foreignKey[key] === expected[index][key],
      ),
    )
  );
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

function validTitle(value) {
  return (
    typeof value === "string" &&
    !hasUnpairedSurrogate(value) &&
    value === value.trim() &&
    Array.from(value).length >= 1 &&
    Array.from(value).length <= 300
  );
}

function validBody(value) {
  return (
    typeof value === "string" &&
    !hasUnpairedSurrogate(value) &&
    Buffer.byteLength(value, "utf8") <= MAX_BODY_BYTES
  );
}

function validPath(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_PATH_LENGTH ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/")
  ) {
    return false;
  }
  const segments = value.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "..");
}

function nonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function safeDatabaseInteger(value) {
  if (
    typeof value === "bigint" &&
    value >= 0n &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return Number(value);
  }
  return value;
}

function sha256Body(body) {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

function storedRevision(db) {
  const statement = db.prepare("SELECT revision FROM pm_project_meta WHERE id = 1");
  statement.setReadBigInts(true);
  const row = statement.get();
  const revision = safeDatabaseInteger(row?.revision);
  if (!positiveSafeInteger(revision)) throw invalidState();
  return revision;
}

function documentRows(db, { body = true } = {}) {
  const statement = db.prepare(`
    SELECT id, kind, title, ${body ? "body," : ""} path, sha256, bytes,
           node_id, input_id, created_revision, updated_revision
    FROM ${DOCUMENT_TABLE}
    ORDER BY id ASC
  `);
  statement.setReadBigInts(true);
  return statement.all().map((row) => ({
    ...row,
    bytes: safeDatabaseInteger(row.bytes),
    created_revision: safeDatabaseInteger(row.created_revision),
    updated_revision: safeDatabaseInteger(row.updated_revision),
  }));
}

function validateStoredRows(
  db,
  rows,
  { maximumRevision = storedRevision(db) } = {},
) {
  const nodes = new Set(
    db.prepare("SELECT id FROM pm_project_nodes ORDER BY id").all().map(({ id }) => id),
  );
  const inputs = new Set(
    db.prepare("SELECT id FROM pm_project_inputs ORDER BY id").all().map(({ id }) => id),
  );
  const ids = new Set();
  const paths = new Set();
  for (const row of rows) {
    const file = row.kind === "file";
    if (
      typeof row.id !== "string" ||
      !DOCUMENT_ID_PATTERN.test(row.id) ||
      ids.has(row.id) ||
      !DOCUMENT_KINDS.has(row.kind) ||
      !validTitle(row.title) ||
      !validBody(row.body) ||
      typeof row.sha256 !== "string" ||
      !SHA256_PATTERN.test(row.sha256) ||
      !nonNegativeSafeInteger(row.bytes) ||
      (row.node_id !== null &&
        (typeof row.node_id !== "string" ||
          !ENTITY_ID_PATTERN.test(row.node_id) ||
          !nodes.has(row.node_id))) ||
      (row.input_id !== null &&
        (typeof row.input_id !== "string" ||
          !ENTITY_ID_PATTERN.test(row.input_id) ||
          !inputs.has(row.input_id))) ||
      !positiveSafeInteger(row.created_revision) ||
      !positiveSafeInteger(row.updated_revision) ||
      row.created_revision > row.updated_revision ||
      row.updated_revision > maximumRevision
    ) {
      throw invalidState();
    }
    if (file) {
      if (row.body !== "" || !validPath(row.path) || paths.has(row.path)) {
        throw invalidState();
      }
      paths.add(row.path);
    } else if (
      row.path !== null ||
      row.sha256 !== sha256Body(row.body) ||
      row.bytes !== Buffer.byteLength(row.body, "utf8")
    ) {
      throw invalidState();
    }
    ids.add(row.id);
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
  const schemaRows = db.prepare(`
    SELECT typeof(id) AS id_type, CAST(id AS TEXT) AS id_text,
           typeof(version) AS version_type, CAST(version AS TEXT) AS version_text
    FROM ${SCHEMA_TABLE}
  `).all();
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
      "document schema version is not supported",
    );
  }
  if (
    names.length !== DOCUMENT_TABLES.size ||
    names.some((name) => !DOCUMENT_TABLES.has(name)) ||
    !names.includes(DOCUMENT_TABLE)
  ) {
    throw invalidState();
  }

  if (
    !hasExactColumnLayout(columnInfo(db, DOCUMENT_TABLE), [
      { name: "id", type: "TEXT", notnull: 0, pk: 1 },
      { name: "kind", type: "TEXT", notnull: 1, pk: 0 },
      { name: "title", type: "TEXT", notnull: 1, pk: 0 },
      { name: "body", type: "TEXT", notnull: 1, pk: 0 },
      { name: "path", type: "TEXT", notnull: 0, pk: 0 },
      { name: "sha256", type: "TEXT", notnull: 1, pk: 0 },
      { name: "bytes", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "node_id", type: "TEXT", notnull: 0, pk: 0 },
      { name: "input_id", type: "TEXT", notnull: 0, pk: 0 },
      { name: "created_revision", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "updated_revision", type: "INTEGER", notnull: 1, pk: 0 },
    ]) ||
    !hasExactPrimaryKeyIndex(db) ||
    !hasExactPathUniqueIndex(db) ||
    !hasExactForeignKeys(db)
  ) {
    throw invalidState();
  }

  validateStoredRows(db, documentRows(db), { maximumRevision });
  return true;
}

export function ensureDocumentExtension(db) {
  return validateExtension(db);
}

export function createDocumentExtension(db) {
  db.exec(`
    CREATE TABLE ${SCHEMA_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL CHECK (version = 1)
    );

    CREATE TABLE ${DOCUMENT_TABLE} (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      path TEXT UNIQUE,
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      node_id TEXT REFERENCES pm_project_nodes(id),
      input_id TEXT REFERENCES pm_project_inputs(id),
      created_revision INTEGER NOT NULL,
      updated_revision INTEGER NOT NULL
    );

    INSERT INTO ${SCHEMA_TABLE} (id, version) VALUES (1, 1);
  `);
}

function requireReference(db, table, id, label) {
  if (id === null) return;
  const row = db.prepare(`SELECT 1 AS present FROM ${table} WHERE id = ?`).get(id);
  if (!row) throw codedError("NOT_FOUND", `referenced ${label} was not found`);
}

function documentRow(db, id) {
  const statement = db.prepare(`
    SELECT id, kind, title, body, path, sha256, bytes,
           node_id, input_id, created_revision, updated_revision
    FROM ${DOCUMENT_TABLE}
    WHERE id = ?
  `);
  statement.setReadBigInts(true);
  const row = statement.get(id);
  return row
    ? {
        ...row,
        bytes: safeDatabaseInteger(row.bytes),
        created_revision: safeDatabaseInteger(row.created_revision),
        updated_revision: safeDatabaseInteger(row.updated_revision),
      }
    : null;
}

export function applyDocumentChange(db, change, revision, extensionPresent) {
  if (!change.op.startsWith("doc.")) return extensionPresent;

  if (change.op === "doc.add") {
    if (!extensionPresent) {
      createDocumentExtension(db);
      extensionPresent = true;
    }
    if (documentRow(db, change.id)) {
      throw codedError("CONFLICT", "document id already exists");
    }
    requireReference(db, "pm_project_nodes", change.nodeId, "node");
    requireReference(db, "pm_project_inputs", change.inputId, "input");
    if (change.kind === "file") {
      const path = db
        .prepare(`SELECT id FROM ${DOCUMENT_TABLE} WHERE path = ?`)
        .get(change.path);
      if (path) throw codedError("CONFLICT", "document path already exists");
    }
    db.prepare(`
      INSERT INTO ${DOCUMENT_TABLE} (
        id, kind, title, body, path, sha256, bytes, node_id, input_id,
        created_revision, updated_revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      change.id,
      change.kind,
      change.title,
      change.kind === "file" ? "" : change.body,
      change.kind === "file" ? change.path : null,
      change.kind === "file" ? change.sha256 : sha256Body(change.body),
      change.kind === "file" ? change.bytes : Buffer.byteLength(change.body, "utf8"),
      change.nodeId,
      change.inputId,
      revision,
      revision,
    );
    return extensionPresent;
  }

  if (change.op === "doc.update") {
    if (!extensionPresent) {
      throw codedError("NOT_FOUND", "document was not found");
    }
    const current = documentRow(db, change.id);
    if (!current) throw codedError("NOT_FOUND", "document was not found");
    const changesBody = Object.hasOwn(change.patch, "body");
    const changesMetadata =
      Object.hasOwn(change.patch, "sha256") ||
      Object.hasOwn(change.patch, "bytes");
    if (
      (current.kind === "file" && changesBody) ||
      (current.kind !== "file" && changesMetadata && !changesBody)
    ) {
      throw codedError("INVALID_ARGUMENT", "document patch is invalid for its kind");
    }
    if (Object.hasOwn(change.patch, "nodeId")) {
      requireReference(db, "pm_project_nodes", change.patch.nodeId, "node");
    }
    if (Object.hasOwn(change.patch, "inputId")) {
      requireReference(db, "pm_project_inputs", change.patch.inputId, "input");
    }
    const columns = {
      title: "title",
      body: "body",
      nodeId: "node_id",
      inputId: "input_id",
      sha256: "sha256",
      bytes: "bytes",
    };
    const patch = { ...change.patch };
    if (changesBody) {
      patch.sha256 = sha256Body(patch.body);
      patch.bytes = Buffer.byteLength(patch.body, "utf8");
    }
    const entries = Object.entries(patch);
    db.prepare(
      `UPDATE ${DOCUMENT_TABLE} SET ${entries
        .map(([key]) => `${columns[key]} = ?`)
        .concat("updated_revision = ?")
        .join(", ")} WHERE id = ?`,
    ).run(...entries.map(([, value]) => value), revision, change.id);
    return extensionPresent;
  }

  if (change.op === "doc.remove") {
    if (!extensionPresent || !documentRow(db, change.id)) {
      throw codedError("NOT_FOUND", "document was not found");
    }
    db.prepare(`DELETE FROM ${DOCUMENT_TABLE} WHERE id = ?`).run(change.id);
    return extensionPresent;
  }

  throw codedError("INVALID_ARGUMENT", "change operation is invalid");
}

export function finalizeDocumentChanges(db, revision, extensionPresent) {
  if (!extensionPresent) return;
  validateStoredRows(db, documentRows(db), { maximumRevision: revision });
}

function metadata(row, { body = false } = {}) {
  const result = {
    id: row.id,
    kind: row.kind,
    title: row.title,
    path: row.path,
    sha256: row.sha256,
    bytes: row.bytes,
    nodeId: row.node_id,
    inputId: row.input_id,
    createdRevision: row.created_revision,
    updatedRevision: row.updated_revision,
  };
  if (body) result.body = row.body;
  return result;
}

function projectMeta(db) {
  const statement = db.prepare(
    "SELECT project_id, revision FROM pm_project_meta WHERE id = 1",
  );
  statement.setReadBigInts(true);
  const row = statement.get();
  const revision = safeDatabaseInteger(row?.revision);
  if (!row || typeof row.project_id !== "string" || !positiveSafeInteger(revision)) {
    throw invalidState();
  }
  return { projectId: row.project_id, revision };
}

export function listDocuments(db, { kind, nodeId }, extensionPresent) {
  const meta = projectMeta(db);
  if (!extensionPresent) return { ...meta, items: [] };
  const rows = documentRows(db);
  validateStoredRows(db, rows, { maximumRevision: meta.revision });
  return {
    ...meta,
    items: rows
      .filter(
        (row) =>
          (kind === null || row.kind === kind) &&
          (nodeId === null || row.node_id === nodeId),
      )
      .map((row) => metadata(row)),
  };
}

export function readDocument(db, id, extensionPresent) {
  const meta = projectMeta(db);
  if (!extensionPresent) throw codedError("NOT_FOUND", "document was not found");
  const row = documentRow(db, id);
  if (!row) throw codedError("NOT_FOUND", "document was not found");
  validateStoredRows(db, [row], { maximumRevision: meta.revision });
  return { ...meta, document: metadata(row, { body: true }) };
}

function insideRoot(root, path) {
  const child = relative(root, path);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

function fileSha256(path) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY);
    if (!fstatSync(descriptor).isFile()) throw new Error("not a file");
    while (true) {
      const bytes = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytes === 0) break;
      hash.update(buffer.subarray(0, bytes));
    }
    return hash.digest("hex");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function checkDocumentFiles(projectDir, documents) {
  let root;
  try {
    root = realpathSync(resolve(projectDir));
    if (!statSync(root).isDirectory()) throw new Error("not a directory");
  } catch {
    throw codedError("INVALID_ARGUMENT", "project must be an existing directory");
  }
  const changed = [];
  const missing = [];
  for (const item of documents.items) {
    let actualPath;
    try {
      actualPath = realpathSync(resolve(root, item.path));
      if (!insideRoot(root, actualPath)) throw new Error("outside project");
      const actual = fileSha256(actualPath);
      if (actual !== item.sha256) {
        changed.push({
          id: item.id,
          path: item.path,
          expected: item.sha256,
          actual,
        });
      }
    } catch {
      missing.push({ id: item.id, path: item.path });
    }
  }
  return {
    projectId: documents.projectId,
    revision: documents.revision,
    ok: changed.length === 0 && missing.length === 0,
    changed,
    missing,
  };
}

export const DOCUMENT_KIND_VALUES = Object.freeze([...DOCUMENT_KINDS]);
export const DOCUMENT_ID_REGEXP = DOCUMENT_ID_PATTERN;
export const DOCUMENT_SHA256_REGEXP = SHA256_PATTERN;
export const DOCUMENT_MAX_BODY_BYTES = MAX_BODY_BYTES;
