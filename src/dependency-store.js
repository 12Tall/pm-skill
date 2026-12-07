import { analyzeDependencyGraph } from "./dependency-graph.js";

const SCHEMA_TABLE = "pm_project_dependency_schema";
const EDGE_TABLE = "pm_project_dependency_edges";
const DEPENDENCY_TABLES = new Set([SCHEMA_TABLE, EDGE_TABLE]);
const DEPENDENCY_PREFIX = "pm_project_dependency_";
const MAX_NODE_IDS = 1000;
const MAX_EDGES = 5000;
const MAX_CHANGED_NODE_IDS = 1000;
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidArgument(message = "dependency argument is invalid") {
  return codedError("INVALID_ARGUMENT", message);
}

function invalidState(message = "dependency extension is invalid") {
  return codedError("INVALID_STATE", message);
}

function compareIds(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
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
    .filter((name) => sqliteIdentifierKey(name).startsWith(DEPENDENCY_PREFIX));
}

function columnInfo(db, table) {
  return db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all();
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
        column.pk === wanted.pk
      );
    })
  );
}

function hasExactForeignKeys(db) {
  const actual = db
    .prepare(`PRAGMA foreign_key_list(${quoteIdentifier(EDGE_TABLE)})`)
    .all()
    .map((row) => ({
      from: row.from,
      table: sqliteIdentifierKey(row.table),
      to: row.to,
      onUpdate: row.on_update,
      onDelete: row.on_delete,
      match: row.match,
    }))
    .sort((left, right) => compareIds(left.from, right.from));
  const expected = [
    {
      from: "dependent_id",
      table: "pm_project_nodes",
      to: "id",
      onUpdate: "NO ACTION",
      onDelete: "NO ACTION",
      match: "NONE",
    },
    {
      from: "input_id",
      table: "pm_project_inputs",
      to: "id",
      onUpdate: "NO ACTION",
      onDelete: "NO ACTION",
      match: "NONE",
    },
    {
      from: "prerequisite_id",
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
  if (row === undefined) return null;
  if (!positiveSafeInteger(row.revision)) throw invalidState();
  return row.revision;
}

function edgeRows(db) {
  return db
    .prepare(`
      SELECT prerequisite_id, dependent_id, input_id, added_revision
      FROM ${EDGE_TABLE}
      ORDER BY prerequisite_id ASC, dependent_id ASC
    `)
    .all();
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

function inputIds(db) {
  return new Set(
    db
      .prepare("SELECT id FROM pm_project_inputs ORDER BY id ASC")
      .all()
      .map(({ id }) => id),
  );
}

function edgePairSeen(seen, prerequisiteId, dependentId) {
  let dependents = seen.get(prerequisiteId);
  if (dependents === undefined) {
    dependents = new Set();
    seen.set(prerequisiteId, dependents);
  }
  if (dependents.has(dependentId)) return true;
  dependents.add(dependentId);
  return false;
}

function graphAnalysis(rows, involvedNodeIds, { stored }) {
  try {
    return analyzeDependencyGraph({
      contract: "pm.dependency-graph",
      version: 1,
      nodeIds: [...involvedNodeIds],
      edges: rows.map((row) => ({
        prerequisiteId: row.prerequisite_id,
        dependentId: row.dependent_id,
      })),
    });
  } catch (error) {
    if (error?.code === "DEPENDENCY_CYCLE") {
      if (stored) throw invalidState();
      throw error;
    }
    throw invalidState();
  }
}

function ancestorSets(nodesById, selectedIds) {
  const cache = new Map();
  function ancestorsOf(id) {
    if (cache.has(id)) return cache.get(id);
    const ancestors = new Set();
    const path = new Set([id]);
    let current = nodesById.get(id);
    while (current?.parent_id !== null) {
      const parentId = current?.parent_id;
      if (typeof parentId !== "string" || !nodesById.has(parentId)) {
        throw invalidState("plan tree is invalid");
      }
      if (path.has(parentId)) throw invalidState("plan tree is invalid");
      ancestors.add(parentId);
      path.add(parentId);
      current = nodesById.get(parentId);
    }
    cache.set(id, ancestors);
    return ancestors;
  }
  for (const id of selectedIds) ancestorsOf(id);
  return cache;
}

function validateStoredRows(
  db,
  rows,
  { maximumRevision = storedRevision(db), stored = true } = {},
) {
  if (rows.length > MAX_EDGES) {
    throw invalidState("dependency edge limit exceeded");
  }

  const nodes = nodeRows(db);
  const nodesById = new Map(nodes.map((row) => [row.id, row]));
  const inputs = inputIds(db);
  const involvedNodeIds = new Set();
  const seen = new Map();

  for (const row of rows) {
    if (
      typeof row.prerequisite_id !== "string" ||
      !ID_PATTERN.test(row.prerequisite_id) ||
      typeof row.dependent_id !== "string" ||
      !ID_PATTERN.test(row.dependent_id) ||
      typeof row.input_id !== "string" ||
      !ID_PATTERN.test(row.input_id) ||
      !positiveSafeInteger(row.added_revision) ||
      (maximumRevision !== null && row.added_revision > maximumRevision) ||
      edgePairSeen(seen, row.prerequisite_id, row.dependent_id) ||
      !nodesById.has(row.prerequisite_id) ||
      !nodesById.has(row.dependent_id) ||
      !inputs.has(row.input_id)
    ) {
      throw invalidState();
    }
    involvedNodeIds.add(row.prerequisite_id);
    involvedNodeIds.add(row.dependent_id);
  }

  if (involvedNodeIds.size > MAX_NODE_IDS) {
    throw invalidState("dependency node limit exceeded");
  }

  const analysis = graphAnalysis(rows, involvedNodeIds, { stored });
  const ancestors = ancestorSets(nodesById, involvedNodeIds);
  for (const row of rows) {
    if (
      ancestors.get(row.dependent_id).has(row.prerequisite_id) ||
      ancestors.get(row.prerequisite_id).has(row.dependent_id)
    ) {
      throw invalidState("dependency endpoints cannot be ancestors");
    }
  }

  return { analysis, nodesById };
}

function validateExtension(db, { maximumRevision, stored = true } = {}) {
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
  const schemaRows = db.prepare(`SELECT id, version FROM ${SCHEMA_TABLE}`).all();
  if (schemaRows.length !== 1 || schemaRows[0].id !== 1) {
    throw invalidState();
  }
  if (schemaRows[0].version !== 1) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "dependency schema version is not supported",
    );
  }
  if (
    names.length !== DEPENDENCY_TABLES.size ||
    names.some((name) => !DEPENDENCY_TABLES.has(name)) ||
    !names.includes(EDGE_TABLE)
  ) {
    throw invalidState();
  }

  const edgeColumns = columnInfo(db, EDGE_TABLE);
  if (
    !hasExactColumnLayout(edgeColumns, [
      { name: "prerequisite_id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "dependent_id", type: "TEXT", notnull: 1, pk: 2 },
      { name: "input_id", type: "TEXT", notnull: 1, pk: 0 },
      { name: "added_revision", type: "INTEGER", notnull: 1, pk: 0 },
    ]) ||
    !hasExactForeignKeys(db)
  ) {
    throw invalidState();
  }

  validateStoredRows(db, edgeRows(db), { maximumRevision, stored });
  return true;
}

export function ensureDependencyExtension(db) {
  return validateExtension(db);
}

export function createDependencyExtension(db) {
  db.exec(`
    CREATE TABLE ${SCHEMA_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );

    CREATE TABLE ${EDGE_TABLE} (
      prerequisite_id TEXT NOT NULL REFERENCES pm_project_nodes(id),
      dependent_id TEXT NOT NULL REFERENCES pm_project_nodes(id),
      input_id TEXT NOT NULL REFERENCES pm_project_inputs(id),
      added_revision INTEGER NOT NULL,
      PRIMARY KEY (prerequisite_id, dependent_id)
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

function requireInput(db, id) {
  const row = db
    .prepare("SELECT 1 AS present FROM pm_project_inputs WHERE id = ?")
    .get(id);
  if (!row) throw codedError("NOT_FOUND", "referenced input was not found");
}

function dependencyExists(db, prerequisiteId, dependentId) {
  return Boolean(
    db
      .prepare(`
        SELECT 1 AS present FROM ${EDGE_TABLE}
        WHERE prerequisite_id = ? AND dependent_id = ?
      `)
      .get(prerequisiteId, dependentId),
  );
}

export function applyDependencyChange(
  db,
  change,
  revision,
  extensionPresent,
) {
  if (!change.op.startsWith("dependency.")) return extensionPresent;

  if (change.op === "dependency.add") {
    if (!extensionPresent) {
      createDependencyExtension(db);
      extensionPresent = true;
    }
    if (dependencyExists(db, change.prerequisiteId, change.dependentId)) {
      throw codedError("CONFLICT", "dependency edge already exists");
    }
    requireNode(db, change.prerequisiteId);
    requireNode(db, change.dependentId);
    requireInput(db, change.inputId);
    db.prepare(`
      INSERT INTO ${EDGE_TABLE} (
        prerequisite_id, dependent_id, input_id, added_revision
      ) VALUES (?, ?, ?, ?)
    `).run(
      change.prerequisiteId,
      change.dependentId,
      change.inputId,
      revision,
    );
    return extensionPresent;
  }

  if (change.op === "dependency.remove") {
    if (
      !extensionPresent ||
      !dependencyExists(db, change.prerequisiteId, change.dependentId)
    ) {
      throw codedError("NOT_FOUND", "dependency edge was not found");
    }
    requireNode(db, change.prerequisiteId);
    requireNode(db, change.dependentId);
    requireInput(db, change.inputId);
    db.prepare(`
      DELETE FROM ${EDGE_TABLE}
      WHERE prerequisite_id = ? AND dependent_id = ?
    `).run(change.prerequisiteId, change.dependentId);
    return extensionPresent;
  }

  throw invalidArgument("change operation is invalid");
}

export function finalizeDependencyChanges(db, revision, extensionPresent) {
  if (!extensionPresent) return;
  validateStoredRows(db, edgeRows(db), {
    maximumRevision: revision,
    stored: false,
  });
}

function metadata(row) {
  return { id: row.id, title: row.title, state: row.state };
}

function dependencySnapshot(db, extensionPresent) {
  const revision = storedRevision(db);
  if (revision === null) throw invalidState();
  if (!extensionPresent) {
    return {
      revision,
      rows: [],
      analysis: analyzeDependencyGraph({
        contract: "pm.dependency-graph",
        version: 1,
        nodeIds: [],
        edges: [],
      }),
      nodesById: new Map(),
    };
  }
  const rows = edgeRows(db);
  const { analysis, nodesById } = validateStoredRows(db, rows);
  return { revision, rows, analysis, nodesById };
}

export function readDependencies(db, extensionPresent) {
  const snapshot = dependencySnapshot(db, extensionPresent);
  const inputByPair = new Map(
    snapshot.rows.map((row) => [
      `${row.prerequisite_id}\0${row.dependent_id}`,
      row.input_id,
    ]),
  );
  const edges = snapshot.analysis.graph.edges.map((edge) => ({
    prerequisiteId: edge.prerequisiteId,
    dependentId: edge.dependentId,
    inputId: inputByPair.get(`${edge.prerequisiteId}\0${edge.dependentId}`),
  }));
  const topologicalOrder = snapshot.analysis.topologicalOrder.map((id) =>
    metadata(snapshot.nodesById.get(id)),
  );

  const incoming = new Map(
    snapshot.analysis.graph.nodeIds.map((id) => [id, []]),
  );
  for (const edge of snapshot.analysis.graph.edges) {
    incoming.get(edge.dependentId).push(edge.prerequisiteId);
  }
  const orderIndex = new Map(
    snapshot.analysis.topologicalOrder.map((id, index) => [id, index]),
  );
  const ready = [];
  const waiting = [];
  for (const id of snapshot.analysis.topologicalOrder) {
    const node = snapshot.nodesById.get(id);
    if (node.state !== "planned") continue;
    const waitingForIds = incoming
      .get(id)
      .filter((prerequisiteId) =>
        snapshot.nodesById.get(prerequisiteId).state !== "done",
      )
      .sort((left, right) => orderIndex.get(left) - orderIndex.get(right));
    if (waitingForIds.length === 0) {
      ready.push(metadata(node));
    } else {
      waiting.push({
        node: metadata(node),
        waitingFor: waitingForIds.map((waitingId) =>
          metadata(snapshot.nodesById.get(waitingId)),
        ),
      });
    }
  }

  return {
    revision: snapshot.revision,
    edges,
    topologicalOrder,
    ready,
    waiting,
  };
}

function changedIds(value) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw invalidArgument("changedNodeIds must be an array");
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  const keys = Reflect.ownKeys(value);
  if (
    !lengthDescriptor ||
    !Object.hasOwn(lengthDescriptor, "value") ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0 ||
    lengthDescriptor.value > MAX_CHANGED_NODE_IDS ||
    keys.some((key) => typeof key !== "string") ||
    keys.length !== lengthDescriptor.value + 1
  ) {
    throw invalidArgument("changedNodeIds is invalid");
  }

  const result = [];
  const seen = new Set();
  for (let index = 0; index < lengthDescriptor.value; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (
      !descriptor?.enumerable ||
      !Object.hasOwn(descriptor, "value") ||
      typeof descriptor.value !== "string" ||
      !ID_PATTERN.test(descriptor.value) ||
      seen.has(descriptor.value)
    ) {
      throw invalidArgument("changedNodeIds is invalid");
    }
    seen.add(descriptor.value);
    result.push(descriptor.value);
  }
  result.sort(compareIds);
  return result;
}

export function readDependencyImpact(db, changedNodeIds, extensionPresent) {
  const checkedIds = changedIds(changedNodeIds);
  const revision = storedRevision(db);
  if (revision === null) throw invalidState();
  const nodesById = new Map(nodeRows(db).map((row) => [row.id, row]));
  for (const id of checkedIds) {
    if (!nodesById.has(id)) {
      throw codedError("NOT_FOUND", "changed node was not found");
    }
  }

  const rows = extensionPresent ? edgeRows(db) : [];
  if (extensionPresent) validateStoredRows(db, rows);
  const outgoing = new Map();
  for (const row of rows) {
    if (!outgoing.has(row.prerequisite_id)) {
      outgoing.set(row.prerequisite_id, []);
    }
    outgoing.get(row.prerequisite_id).push(row.dependent_id);
  }

  const changedSet = new Set(checkedIds);
  const reached = new Set(checkedIds);
  const pending = [...checkedIds];
  while (pending.length > 0) {
    const id = pending.pop();
    for (const dependentId of outgoing.get(id) ?? []) {
      if (reached.has(dependentId)) continue;
      reached.add(dependentId);
      pending.push(dependentId);
    }
  }
  const impactedIds = [...reached]
    .filter((id) => !changedSet.has(id))
    .sort(compareIds);

  return {
    revision,
    changedNodes: checkedIds.map((id) => metadata(nodesById.get(id))),
    impactedNodes: impactedIds.map((id) => metadata(nodesById.get(id))),
  };
}
