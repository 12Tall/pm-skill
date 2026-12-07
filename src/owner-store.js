import { normalizeOwnerLabel } from "./project-validation.js";
import { readWorkload } from "./workload.js";

const SCHEMA_TABLE = "pm_project_owner_schema";
const OWNER_TABLE = "pm_project_owners";
const OWNER_TABLES = new Set([SCHEMA_TABLE, OWNER_TABLE]);
const OWNER_PREFIX = "pm_project_owner";
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const NODE_STATES = [
  "planned",
  "in_progress",
  "blocked",
  "done",
  "cancelled",
];
const NODE_STATE_SET = new Set(NODE_STATES);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidState(message = "owner extension is invalid") {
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
    .filter((name) => sqliteIdentifierKey(name).startsWith(OWNER_PREFIX));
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
    .prepare(`PRAGMA index_list(${quoteIdentifier(OWNER_TABLE)})`)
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
    .prepare(`PRAGMA foreign_key_list(${quoteIdentifier(OWNER_TABLE)})`)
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

function ownerRows(db) {
  const statement = db.prepare(`
    SELECT node_id, owner, input_id, set_revision
    FROM ${OWNER_TABLE}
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

function canonicalStoredOwner(value) {
  try {
    const normalized = normalizeOwnerLabel(value, "stored owner");
    if (normalized !== value) throw invalidState();
    return normalized;
  } catch (error) {
    if (error?.code === "INVALID_STATE") throw error;
    throw invalidState();
  }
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
      typeof row.input_id !== "string" ||
      !ID_PATTERN.test(row.input_id) ||
      !positiveSafeInteger(row.set_revision) ||
      row.set_revision > maximumRevision ||
      !nodes.has(row.node_id) ||
      inputs.get(row.input_id) !== "user"
    ) {
      throw invalidState();
    }
    canonicalStoredOwner(row.owner);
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
      "owner schema version is not supported",
    );
  }
  if (
    names.length !== OWNER_TABLES.size ||
    names.some((name) => !OWNER_TABLES.has(name)) ||
    !names.includes(OWNER_TABLE)
  ) {
    throw invalidState();
  }

  const ownerColumns = columnInfo(db, OWNER_TABLE);
  if (
    !hasExactColumnLayout(ownerColumns, [
      { name: "node_id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "owner", type: "TEXT", notnull: 1, pk: 0 },
      { name: "input_id", type: "TEXT", notnull: 1, pk: 0 },
      { name: "set_revision", type: "INTEGER", notnull: 1, pk: 0 },
    ]) ||
    !hasExactPrimaryKeyIndex(db) ||
    !hasExactForeignKeys(db)
  ) {
    throw invalidState();
  }

  validateStoredRows(db, ownerRows(db), { maximumRevision });
  return true;
}

export function ensureOwnerExtension(db) {
  return validateExtension(db);
}

export function createOwnerExtension(db) {
  db.exec(`
    CREATE TABLE ${SCHEMA_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );

    CREATE TABLE ${OWNER_TABLE} (
      node_id TEXT NOT NULL PRIMARY KEY REFERENCES pm_project_nodes(id),
      owner TEXT NOT NULL,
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
    throw invalidState("owner change requires a user input");
  }
}

function ownerRow(db, nodeId) {
  return db
    .prepare(`
      SELECT node_id, owner, input_id, set_revision
      FROM ${OWNER_TABLE}
      WHERE node_id = ?
    `)
    .get(nodeId);
}

export function applyOwnerChange(db, change, revision, extensionPresent) {
  if (!change.op.startsWith("owner.")) return extensionPresent;

  if (change.op === "owner.set") {
    if (!extensionPresent) {
      createOwnerExtension(db);
      extensionPresent = true;
    }
    const current = ownerRow(db, change.nodeId);
    if (current?.owner === change.owner) {
      throw codedError("CONFLICT", "node already has this owner");
    }
    requireNode(db, change.nodeId);
    requireUserInput(db, change.inputId);
    db.prepare(`
      INSERT INTO ${OWNER_TABLE} (node_id, owner, input_id, set_revision)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET
        owner = excluded.owner,
        input_id = excluded.input_id,
        set_revision = excluded.set_revision
    `).run(change.nodeId, change.owner, change.inputId, revision);
    return extensionPresent;
  }

  if (change.op === "owner.clear") {
    if (!extensionPresent || !ownerRow(db, change.nodeId)) {
      throw codedError("NOT_FOUND", "node owner was not found");
    }
    requireNode(db, change.nodeId);
    requireUserInput(db, change.inputId);
    db.prepare(`DELETE FROM ${OWNER_TABLE} WHERE node_id = ?`).run(change.nodeId);
    return extensionPresent;
  }

  throw codedError("INVALID_ARGUMENT", "change operation is invalid");
}

export function finalizeOwnerChanges(db, revision, extensionPresent) {
  if (!extensionPresent) return;
  validateStoredRows(db, ownerRows(db), { maximumRevision: revision });
}

function analyzeTree(records) {
  const byId = new Map();
  const children = new Map();
  for (const row of records) {
    if (
      typeof row.id !== "string" ||
      !ID_PATTERN.test(row.id) ||
      typeof row.title !== "string" ||
      !NODE_STATE_SET.has(row.state) ||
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
    if (row.parent_id === null) {
      roots.push(row.id);
      continue;
    }
    if (!byId.has(row.parent_id)) throw invalidState("plan tree is invalid");
    children.get(row.parent_id).push(row.id);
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

function selectedNodeIds(rootId, roots, children) {
  const selected = [];
  const pending = (rootId === null ? roots : [rootId]).slice().reverse();
  while (pending.length > 0) {
    const id = pending.pop();
    selected.push(id);
    const childIds = children.get(id);
    for (let index = childIds.length - 1; index >= 0; index -= 1) {
      pending.push(childIds[index]);
    }
  }
  selected.sort(compareCodePoints);
  return selected;
}

function assignedNode(row, node) {
  return {
    id: node.id,
    title: node.title,
    parentId: node.parent_id,
    state: node.state,
    inputId: row.input_id,
  };
}

function unassignedNode(node) {
  return {
    id: node.id,
    title: node.title,
    parentId: node.parent_id,
    state: node.state,
  };
}

function emptyCounts() {
  return {
    planned: 0,
    in_progress: 0,
    blocked: 0,
    done: 0,
    cancelled: 0,
  };
}

function checkedAdd(total, value) {
  const next = total + value;
  if (!Number.isSafeInteger(next)) {
    throw invalidState("owner point total exceeds the safe integer range");
  }
  return next;
}

export function readOwners(
  db,
  rootId,
  ownerFilter,
  extensionPresent,
  workloadExtensionPresent,
) {
  const revision = storedRevision(db);
  const records = nodeRows(db);
  const { byId, children, roots } = analyzeTree(records);
  if (rootId !== null && !byId.has(rootId)) {
    throw codedError("NOT_FOUND", "root node was not found");
  }
  const selectedIds = selectedNodeIds(rootId, roots, children);
  const selectedSet = new Set(selectedIds);

  const rows = extensionPresent ? ownerRows(db) : [];
  if (extensionPresent) validateStoredRows(db, rows, { maximumRevision: revision });
  const assignedIds = new Set(rows.map(({ node_id }) => node_id));
  const groups = new Map();
  for (const row of rows) {
    if (!selectedSet.has(row.node_id)) continue;
    if (ownerFilter !== null && row.owner !== ownerFilter) continue;
    const node = byId.get(row.node_id);
    let group = groups.get(row.owner);
    if (group === undefined) {
      group = {
        owner: row.owner,
        nodes: [],
        counts: emptyCounts(),
        points: { total: 0, completed: 0, missing: [] },
      };
      groups.set(row.owner, group);
    }
    group.nodes.push(assignedNode(row, node));
    group.counts[node.state] += 1;

    if (children.get(node.id).length === 0 && node.state !== "cancelled") {
      const effectivePoints = workloadExtensionPresent
        ? readWorkload(db, node.id, true).effectivePoints
        : null;
      if (effectivePoints === null) {
        group.points.missing.push(node.id);
      } else {
        group.points.total = checkedAdd(group.points.total, effectivePoints);
        if (node.state === "done") {
          group.points.completed = checkedAdd(
            group.points.completed,
            effectivePoints,
          );
        }
      }
    }
  }

  const owners = [...groups.values()].sort((left, right) =>
    compareCodePoints(left.owner, right.owner),
  );
  for (const group of owners) {
    group.nodes.sort((left, right) => compareCodePoints(left.id, right.id));
    group.points.missing.sort(compareCodePoints);
  }

  const unassigned = [];
  if (ownerFilter === null) {
    for (const id of selectedIds) {
      const node = byId.get(id);
      if (
        children.get(id).length === 0 &&
        node.state !== "done" &&
        node.state !== "cancelled" &&
        !assignedIds.has(id)
      ) {
        unassigned.push(unassignedNode(node));
      }
    }
  }

  return { revision, rootId, owners, unassigned };
}
