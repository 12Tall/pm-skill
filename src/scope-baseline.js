import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkBackup, restoreProject } from "./project-backup.js";
import { projectDatabasePath, ProjectStore } from "./project-store.js";

const NODE_FIELDS = [
  "id",
  "title",
  "description",
  "acceptance",
  "category",
  "parentId",
  "state",
  "points",
];
const COMPARED_FIELDS = [
  "title",
  "description",
  "acceptance",
  "category",
  "parentId",
  "points",
];
const NODE_STATES = new Set([
  "planned",
  "in_progress",
  "blocked",
  "done",
  "cancelled",
]);
const POINTS = new Set([1, 2, 3, 5, 8]);
const TEMPORARY_PREFIX = "pm-scope-baseline-";

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function isArray(value, name) {
  try {
    return Array.isArray(value);
  } catch {
    throw invalid(`${name} is invalid`);
  }
}

function ownDataRecord(value, fields, name) {
  if (value === null || typeof value !== "object" || isArray(value, name)) {
    throw invalid(`${name} must be an object`);
  }

  let prototype;
  let keys;
  const descriptors = new Map();
  try {
    prototype = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
    for (const key of keys) {
      descriptors.set(key, Object.getOwnPropertyDescriptor(value, key));
    }
  } catch {
    throw invalid(`${name} is invalid`);
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  if (
    keys.length !== fields.length ||
    keys.some((key) => typeof key !== "string" || !fields.includes(key))
  ) {
    throw invalid(`${name} has invalid fields`);
  }

  const result = {};
  for (const field of fields) {
    const descriptor = descriptors.get(field);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw invalid(`${name} has invalid fields`);
    }
    result[field] = descriptor.value;
  }
  return result;
}

function denseDataArray(value, name) {
  if (!isArray(value, name)) throw invalid(`${name} must be an array`);

  let keys;
  let lengthDescriptor;
  const descriptors = [];
  try {
    keys = Reflect.ownKeys(value);
    lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
    if (!lengthDescriptor || !Object.hasOwn(lengthDescriptor, "value")) {
      throw new Error("invalid length");
    }
    const length = lengthDescriptor.value;
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new Error("invalid length");
    }
    const keySet = new Set(keys);
    if (keys.length !== length + 1 || !keySet.has("length")) {
      throw new Error("invalid array keys");
    }
    for (let index = 0; index < length; index += 1) {
      const key = String(index);
      if (!keySet.has(key)) throw new Error("sparse array");
      descriptors.push(Object.getOwnPropertyDescriptor(value, key));
    }
  } catch {
    throw invalid(`${name} must be a dense data array`);
  }

  return descriptors.map((descriptor) => {
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw invalid(`${name} must be a dense data array`);
    }
    return descriptor.value;
  });
}

function nonEmptyString(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${name} must be a non-empty string`);
  }
  return value;
}

function text(value, name) {
  if (typeof value !== "string") throw invalid(`${name} must be a string`);
  return value;
}

function positiveRevision(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw invalid(`${name} must be a positive safe integer`);
  }
  return value;
}

function checkedOptions(options) {
  if (options === null || typeof options !== "object" || isArray(options, "options")) {
    throw invalid("options must be an object");
  }

  let prototype;
  let keys;
  let descriptor;
  try {
    prototype = Object.getPrototypeOf(options);
    keys = Reflect.ownKeys(options);
    descriptor = keys.length === 1
      ? Object.getOwnPropertyDescriptor(options, keys[0])
      : null;
  } catch {
    throw invalid("options is invalid");
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid("options must be an object");
  }
  if (
    keys.length > 1 ||
    (keys.length === 1 && keys[0] !== "rootId") ||
    (keys.length === 1 &&
      (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")))
  ) {
    throw invalid("options has invalid fields");
  }

  const rootId = keys.length === 1 ? descriptor.value : null;
  if (rootId !== null) nonEmptyString(rootId, "rootId");
  return { rootId };
}

function validateSide(value, name) {
  const record = ownDataRecord(
    value,
    ["projectId", "revision", "nodes"],
    name,
  );
  const projectId = nonEmptyString(record.projectId, `${name}.projectId`);
  const revision = positiveRevision(record.revision, `${name}.revision`);
  const nodeValues = denseDataArray(record.nodes, `${name}.nodes`);
  const nodes = [];
  const byId = new Map();

  for (let index = 0; index < nodeValues.length; index += 1) {
    const nodeRecord = ownDataRecord(
      nodeValues[index],
      NODE_FIELDS,
      `${name}.nodes[${index}]`,
    );
    const id = nonEmptyString(nodeRecord.id, `${name}.nodes[${index}].id`);
    if (byId.has(id)) throw invalid(`${name} contains duplicate node IDs`);
    const title = nonEmptyString(
      nodeRecord.title,
      `${name}.nodes[${index}].title`,
    );
    const description = text(
      nodeRecord.description,
      `${name}.nodes[${index}].description`,
    );
    const acceptance = text(
      nodeRecord.acceptance,
      `${name}.nodes[${index}].acceptance`,
    );
    const category = nonEmptyString(
      nodeRecord.category,
      `${name}.nodes[${index}].category`,
    );
    const parentId = nodeRecord.parentId;
    if (parentId !== null) {
      nonEmptyString(parentId, `${name}.nodes[${index}].parentId`);
    }
    if (!NODE_STATES.has(nodeRecord.state)) {
      throw invalid(`${name} contains an unknown node state`);
    }
    if (nodeRecord.points !== null && !POINTS.has(nodeRecord.points)) {
      throw invalid(`${name} contains invalid points`);
    }

    const node = {
      id,
      title,
      description,
      acceptance,
      category,
      parentId,
      state: nodeRecord.state,
      points: nodeRecord.points,
    };
    nodes.push(node);
    byId.set(id, node);
  }

  const children = new Map(nodes.map(({ id }) => [id, []]));
  for (const node of nodes) {
    if (node.parentId === null) continue;
    if (!byId.has(node.parentId)) {
      throw invalid(`${name} contains a missing parent`);
    }
    children.get(node.parentId).push(node.id);
  }

  const colors = new Map();
  for (const node of nodes) {
    if (colors.get(node.id) === 2) continue;
    const path = [];
    let currentId = node.id;
    while (currentId !== null) {
      const color = colors.get(currentId) ?? 0;
      if (color === 1) throw invalid(`${name} contains a cycle`);
      if (color === 2) break;
      colors.set(currentId, 1);
      path.push(currentId);
      currentId = byId.get(currentId).parentId;
    }
    for (const id of path) colors.set(id, 2);
  }

  for (const node of nodes) {
    if (
      node.points !== null &&
      (node.state === "cancelled" || children.get(node.id).length > 0)
    ) {
      throw invalid(`${name} contains points that are not currently effective`);
    }
  }

  return { projectId, revision, nodes, byId, children };
}

function compareCodePoints(left, right) {
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftPoint = left.codePointAt(leftIndex);
    const rightPoint = right.codePointAt(rightIndex);
    if (leftPoint !== rightPoint) return leftPoint - rightPoint;
    leftIndex += leftPoint > 0xffff ? 2 : 1;
    rightIndex += rightPoint > 0xffff ? 2 : 1;
  }
  if (leftIndex < left.length) return 1;
  if (rightIndex < right.length) return -1;
  return 0;
}

function sortedIds(ids) {
  return [...ids].sort(compareCodePoints);
}

function selectedIds(side, rootId) {
  if (rootId === null) return new Set(side.nodes.map(({ id }) => id));
  if (!side.byId.has(rootId)) return new Set();

  const selected = new Set();
  const pending = [rootId];
  while (pending.length > 0) {
    const id = pending.pop();
    if (selected.has(id)) continue;
    selected.add(id);
    for (const childId of side.children.get(id)) pending.push(childId);
  }
  return selected;
}

function scopeSummary(side, selected) {
  let leaves = 0;
  let points = 0;
  let missingPoints = 0;
  for (const id of selected) {
    const node = side.byId.get(id);
    if (node.state === "cancelled" || side.children.get(id).length > 0) {
      continue;
    }
    leaves += 1;
    if (node.points === null) {
      missingPoints += 1;
    } else {
      points += node.points;
      if (!Number.isSafeInteger(points)) {
        throw invalid("point totals exceed the safe integer range");
      }
    }
  }
  return { revision: side.revision, leaves, points, missingPoints };
}

function addedNode(node, elsewhere) {
  return {
    id: node.id,
    title: node.title,
    state: node.state,
    points: node.points,
    elsewhere,
  };
}

function transitionNode(node) {
  return { id: node.id, title: node.title };
}

function changedNode(node, fields) {
  return { id: node.id, title: node.title, fields };
}

export function compareScope(baseline, current, options = {}) {
  const { rootId } = checkedOptions(options);
  const checkedBaseline = validateSide(baseline, "baseline");
  const checkedCurrent = validateSide(current, "current");

  if (checkedBaseline.projectId !== checkedCurrent.projectId) {
    throw codedError("PROJECT_MISMATCH", "baseline belongs to a different project");
  }
  if (checkedBaseline.revision > checkedCurrent.revision) {
    throw codedError("BASELINE_NEWER", "baseline revision is newer than current");
  }
  if (
    rootId !== null &&
    !checkedBaseline.byId.has(rootId) &&
    !checkedCurrent.byId.has(rootId)
  ) {
    throw codedError("NOT_FOUND", "root node was not found");
  }

  const baselineIds = selectedIds(checkedBaseline, rootId);
  const currentIds = selectedIds(checkedCurrent, rootId);
  const baselineSummary = scopeSummary(checkedBaseline, baselineIds);
  const currentSummary = scopeSummary(checkedCurrent, currentIds);

  const added = sortedIds(
    [...currentIds].filter((id) => !baselineIds.has(id)),
  ).map((id) =>
    addedNode(
      checkedCurrent.byId.get(id),
      checkedBaseline.byId.has(id) && !baselineIds.has(id),
    ),
  );
  const removed = sortedIds(
    [...baselineIds].filter((id) => !currentIds.has(id)),
  ).map((id) =>
    addedNode(
      checkedBaseline.byId.get(id),
      checkedCurrent.byId.has(id) && !currentIds.has(id),
    ),
  );

  const cancelled = [];
  const restored = [];
  const changed = [];
  const completed = [];
  const commonIds = sortedIds(
    [...baselineIds].filter((id) => currentIds.has(id)),
  );
  for (const id of commonIds) {
    const before = checkedBaseline.byId.get(id);
    const after = checkedCurrent.byId.get(id);
    if (before.state !== "cancelled" && after.state === "cancelled") {
      cancelled.push(transitionNode(after));
    }
    if (before.state === "cancelled" && after.state !== "cancelled") {
      restored.push(transitionNode(after));
    }
    const fields = COMPARED_FIELDS.filter(
      (field) => before[field] !== after[field],
    );
    if (fields.length > 0) changed.push(changedNode(after, fields));
    if (before.state !== "done" && after.state === "done") {
      completed.push(transitionNode(after));
    }
  }

  return {
    projectId: checkedCurrent.projectId,
    rootId,
    baseline: baselineSummary,
    current: currentSummary,
    added,
    removed,
    cancelled,
    restored,
    changed,
    completed,
    pointsDelta:
      baselineSummary.missingPoints === 0 &&
      currentSummary.missingPoints === 0
        ? currentSummary.points - baselineSummary.points
        : null,
  };
}

function analyzeStoredTree(nodes) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map(nodes.map((node) => [node.id, []]));
  for (const node of nodes) {
    if (node.parentId === null) continue;
    if (!byId.has(node.parentId)) {
      throw codedError("INVALID_STATE", "plan tree contains an orphan node");
    }
    children.get(node.parentId).push(node.id);
  }

  const complete = new Set();
  for (const node of nodes) {
    if (complete.has(node.id)) continue;
    const path = [];
    const local = new Set();
    let currentId = node.id;
    while (currentId !== null && !complete.has(currentId)) {
      if (local.has(currentId)) {
        throw codedError("TREE_CYCLE", "plan tree contains a cycle");
      }
      local.add(currentId);
      path.push(currentId);
      currentId = byId.get(currentId).parentId;
    }
    for (const id of path) complete.add(id);
  }
  return children;
}

function effectivePointsByNode(db, nodes, children) {
  const present = db
    .prepare(`
      SELECT 1 AS present
      FROM sqlite_master
      WHERE type = 'table' AND lower(name) = 'pm_project_workload_proposals'
    `)
    .get();
  if (!present) return new Map();

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const points = new Map();
  const rows = db
    .prepare(`
      SELECT node_id, points, scope_title, scope_description, scope_acceptance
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

function scopeInputFromDatabase(db) {
  const meta = db
    .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
    .get();
  const nodes = db
    .prepare(`
      SELECT id, title, description, acceptance, category, parent_id, state
      FROM pm_project_nodes
      ORDER BY id ASC
    `)
    .all()
    .map((row) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      acceptance: row.acceptance,
      category: row.category,
      parentId: row.parent_id,
      state: row.state,
      points: null,
    }));
  const children = analyzeStoredTree(nodes);
  const points = effectivePointsByNode(db, nodes, children);
  for (const node of nodes) node.points = points.get(node.id) ?? null;
  return { projectId: meta.project_id, revision: meta.revision, nodes };
}

function openReadAnchor(projectDir) {
  const path = projectDatabasePath(projectDir);
  if (!existsSync(path)) return null;

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("BEGIN");
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve the read-anchor error.
    }
    throw error;
  }
}

function closeReadAnchor(db) {
  if (!db) return;
  try {
    db.exec("ROLLBACK");
  } catch {
    // Closing the read-only connection also ends its transaction.
  }
  db.close();
}

function readProjectScope(projectDir) {
  const anchor = openReadAnchor(projectDir);
  if (anchor === null) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  let store;
  try {
    store = new ProjectStore(projectDir);
    return scopeInputFromDatabase(anchor);
  } finally {
    try {
      store?.close();
    } finally {
      closeReadAnchor(anchor);
    }
  }
}

function createPrivateTemporaryDirectory() {
  let directory;
  try {
    directory = mkdtempSync(join(tmpdir(), TEMPORARY_PREFIX));
    chmodSync(directory, 0o700);
    const stat = lstatSync(directory);
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      // Windows 无 POSIX 权限位；用户临时目录由系统 ACL 保护
      (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700)
    ) {
      throw new Error("temporary directory is not private");
    }
    return directory;
  } catch {
    if (directory !== undefined) {
      try {
        rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        // The stable public error below remains authoritative.
      }
    }
    throw invalid("private temporary directory could not be created");
  }
}

function removeTemporaryDirectory(directory) {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    throw invalid("private temporary directory could not be removed");
  }
  if (existsSync(directory)) {
    throw invalid("private temporary directory could not be removed");
  }
}

function readBaselineScope(file) {
  const checked = checkBackup(file);
  const directory = createPrivateTemporaryDirectory();
  try {
    restoreProject(directory, checked.file);
    return readProjectScope(directory);
  } finally {
    removeTemporaryDirectory(directory);
  }
}

export function compareBaseline(projectDir, file, options = {}) {
  const checked = checkedOptions(options);
  nonEmptyString(projectDir, "projectDir");
  nonEmptyString(file, "file");
  const baseline = readBaselineScope(file);
  const current = readProjectScope(projectDir);
  return compareScope(baseline, current, checked);
}
