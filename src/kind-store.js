import { TASK_KINDS } from "./task-models.js";

const SCHEMA_TABLE = "pm_project_kind_schema";
const KIND_TABLE = "pm_project_kinds";
const KIND_TABLES = new Set([SCHEMA_TABLE, KIND_TABLE]);
const KIND_PREFIX = "pm_project_kind";
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const NODE_STATES = new Set([
  "planned",
  "in_progress",
  "blocked",
  "done",
  "cancelled",
]);
const KIND_SET = new Set(TASK_KINDS);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidState(message = "kind extension is invalid") {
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
    .filter((name) => sqliteIdentifierKey(name).startsWith(KIND_PREFIX));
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
    .prepare(`PRAGMA index_list(${quoteIdentifier(KIND_TABLE)})`)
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
    .filter(({ key }) => key === 1);
  return (
    keyColumns.length === 1 &&
    keyColumns[0].seqno === 0 &&
    keyColumns[0].cid === 0 &&
    keyColumns[0].name === "node_id" &&
    keyColumns[0].desc === 0 &&
    keyColumns[0].coll === "BINARY"
  );
}

function hasExactForeignKeys(db) {
  const actual = db
    .prepare(`PRAGMA foreign_key_list(${quoteIdentifier(KIND_TABLE)})`)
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

function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function storedRevision(db) {
  const row = db
    .prepare("SELECT revision FROM pm_project_meta WHERE id = 1")
    .get();
  if (row === undefined || !positiveSafeInteger(row.revision)) {
    throw invalidState();
  }
  return row.revision;
}

function kindRows(db) {
  const statement = db.prepare(`
    SELECT node_id, kind, input_id, set_revision
    FROM ${KIND_TABLE}
    ORDER BY node_id ASC
  `);
  statement.setReadBigInts(true);
  return statement.all().map((row) => ({
    ...row,
    set_revision:
      typeof row.set_revision === "bigint" &&
      row.set_revision > 0n &&
      row.set_revision <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(row.set_revision)
        : row.set_revision,
  }));
}

function nodeRows(db) {
  return db
    .prepare(`
      SELECT id, parent_id, title, state
      FROM pm_project_nodes
      ORDER BY id ASC
    `)
    .all();
}

function inputKinds(db) {
  return new Map(
    db
      .prepare("SELECT id, kind FROM pm_project_inputs ORDER BY id ASC")
      .all()
      .map(({ id, kind }) => [id, kind]),
  );
}

function validateStoredRows(
  db,
  rows,
  { maximumRevision = storedRevision(db) } = {},
) {
  const nodes = new Set(nodeRows(db).map(({ id }) => id));
  const inputs = inputKinds(db);
  const seenNodes = new Set();
  for (const row of rows) {
    if (
      typeof row.node_id !== "string" ||
      !ID_PATTERN.test(row.node_id) ||
      seenNodes.has(row.node_id) ||
      !KIND_SET.has(row.kind) ||
      typeof row.input_id !== "string" ||
      !ID_PATTERN.test(row.input_id) ||
      !positiveSafeInteger(row.set_revision) ||
      row.set_revision > maximumRevision ||
      !nodes.has(row.node_id) ||
      inputs.get(row.input_id) !== "user"
    ) {
      throw invalidState();
    }
    seenNodes.add(row.node_id);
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
    SELECT
      typeof(id) AS id_type,
      CAST(id AS TEXT) AS id_text,
      typeof(version) AS version_type,
      CAST(version AS TEXT) AS version_text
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
      "kind schema version is not supported",
    );
  }
  if (
    names.length !== KIND_TABLES.size ||
    names.some((name) => !KIND_TABLES.has(name)) ||
    !names.includes(KIND_TABLE)
  ) {
    throw invalidState();
  }

  const kindColumns = columnInfo(db, KIND_TABLE);
  if (
    !hasExactColumnLayout(kindColumns, [
      { name: "node_id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "kind", type: "TEXT", notnull: 1, pk: 0 },
      { name: "input_id", type: "TEXT", notnull: 1, pk: 0 },
      { name: "set_revision", type: "INTEGER", notnull: 1, pk: 0 },
    ]) ||
    !hasExactPrimaryKeyIndex(db) ||
    !hasExactForeignKeys(db)
  ) {
    throw invalidState();
  }

  validateStoredRows(db, kindRows(db), { maximumRevision });
  return true;
}

export function ensureKindExtension(db) {
  return validateExtension(db);
}

export function createKindExtension(db) {
  db.exec(`
    CREATE TABLE ${SCHEMA_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );

    CREATE TABLE ${KIND_TABLE} (
      node_id TEXT NOT NULL PRIMARY KEY REFERENCES pm_project_nodes(id),
      kind TEXT NOT NULL,
      input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
      set_revision INTEGER NOT NULL
    );

    INSERT INTO ${SCHEMA_TABLE} (id, version) VALUES (1, 1);
  `);
}

function requireNode(db, id) {
  const row = db
    .prepare("SELECT 1 AS present FROM pm_project_nodes WHERE id = ?")
    .get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced node was not found");
}

function requireUserInput(db, id) {
  const row = db.prepare("SELECT kind FROM pm_project_inputs WHERE id = ?").get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced input was not found");
  if (row.kind !== "user") {
    throw invalidState("kind change requires a user input");
  }
}

function kindRow(db, nodeId) {
  return db
    .prepare(`
      SELECT node_id, kind, input_id, set_revision
      FROM ${KIND_TABLE}
      WHERE node_id = ?
    `)
    .get(nodeId);
}

export function applyKindChange(db, change, revision, extensionPresent) {
  if (!change.op.startsWith("kind.")) return extensionPresent;

  if (change.op === "kind.set") {
    if (!extensionPresent) {
      createKindExtension(db);
      extensionPresent = true;
    }
    const current = kindRow(db, change.nodeId);
    if (current?.kind === change.kind) {
      throw codedError("CONFLICT", "node already has this kind");
    }
    requireNode(db, change.nodeId);
    requireUserInput(db, change.inputId);
    db.prepare(`
      INSERT INTO ${KIND_TABLE} (node_id, kind, input_id, set_revision)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET
        kind = excluded.kind,
        input_id = excluded.input_id,
        set_revision = excluded.set_revision
    `).run(change.nodeId, change.kind, change.inputId, revision);
    return extensionPresent;
  }

  if (change.op === "kind.clear") {
    if (!extensionPresent || !kindRow(db, change.nodeId)) {
      throw codedError("NOT_FOUND", "node kind was not found");
    }
    requireNode(db, change.nodeId);
    requireUserInput(db, change.inputId);
    db.prepare(`DELETE FROM ${KIND_TABLE} WHERE node_id = ?`).run(change.nodeId);
    return extensionPresent;
  }

  throw codedError("INVALID_ARGUMENT", "change operation is invalid");
}

export function finalizeKindChanges(db, revision, extensionPresent) {
  if (!extensionPresent) return;
  validateStoredRows(db, kindRows(db), { maximumRevision: revision });
}

function analyzeTree(records) {
  const byId = new Map();
  const children = new Map();
  for (const row of records) {
    if (
      typeof row.id !== "string" ||
      !ID_PATTERN.test(row.id) ||
      typeof row.title !== "string" ||
      !NODE_STATES.has(row.state) ||
      (row.parent_id !== null &&
        (typeof row.parent_id !== "string" || !ID_PATTERN.test(row.parent_id))) ||
      byId.has(row.id)
    ) {
      throw invalidState("plan tree is invalid");
    }
    byId.set(row.id, row);
    children.set(row.id, []);
  }

  const roots = [];
  for (const row of records) {
    if (row.parent_id === null) roots.push(row.id);
    else {
      if (!byId.has(row.parent_id)) throw invalidState("plan tree is invalid");
      children.get(row.parent_id).push(row.id);
    }
  }
  roots.sort(compareCodePoints);
  for (const ids of children.values()) ids.sort(compareCodePoints);

  const complete = new Set();
  for (const row of records) {
    if (complete.has(row.id)) continue;
    const path = [];
    const local = new Set();
    let currentId = row.id;
    while (currentId !== null && !complete.has(currentId)) {
      if (local.has(currentId)) {
        throw codedError("TREE_CYCLE", "plan tree contains a cycle");
      }
      local.add(currentId);
      path.push(currentId);
      currentId = byId.get(currentId).parent_id;
    }
    for (const id of path) complete.add(id);
  }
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

export function readKinds(db, rootId, kindFilter, extensionPresent) {
  const meta = db
    .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
    .get();
  if (
    !meta ||
    typeof meta.project_id !== "string" ||
    !positiveSafeInteger(meta.revision)
  ) {
    throw invalidState();
  }
  const records = nodeRows(db);
  const { byId, children, roots } = analyzeTree(records);
  if (rootId !== null && !byId.has(rootId)) {
    throw codedError("NOT_FOUND", "root node was not found");
  }
  const rows = extensionPresent ? kindRows(db) : [];
  if (extensionPresent) {
    validateStoredRows(db, rows, { maximumRevision: meta.revision });
  }
  const byNode = new Map(rows.map((row) => [row.node_id, row]));
  const items = [];
  for (const id of treeOrder(rootId, roots, children)) {
    const row = byNode.get(id);
    if (!row || (kindFilter !== null && row.kind !== kindFilter)) continue;
    const node = byId.get(id);
    items.push({
      nodeId: id,
      title: node.title,
      state: node.state,
      kind: row.kind,
      inputId: row.input_id,
    });
  }
  return {
    projectId: meta.project_id,
    revision: meta.revision,
    rootId,
    kind: kindFilter,
    items,
  };
}

export function readNodeKind(db, nodeId, extensionPresent) {
  if (!extensionPresent) return null;
  const row = kindRow(db, nodeId);
  return row
    ? { nodeId: row.node_id, kind: row.kind, inputId: row.input_id }
    : null;
}
