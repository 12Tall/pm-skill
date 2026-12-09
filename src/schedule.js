import { invalidKeysMessage } from "./key-errors.js";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { readDependencies, ensureDependencyExtension } from "./dependency-store.js";
import { ensureIntakeExtension } from "./intake-store.js";
import { ensureKindExtension } from "./kind-store.js";
import { ensureLedgerExtension } from "./ledger.js";
import { ensureOwnerExtension } from "./owner-store.js";
import { projectDatabasePath } from "./project-store.js";
import { ensureWorkloadExtension } from "./workload.js";
import { createWorkCalendar, systemTimeZone } from "./work-calendar.js";
import {
  calendarDigest,
  calendarTimeZone,
  findUtcInterval,
  formatCalendarInstant,
  parseWorkCalendar,
} from "./custom-calendar.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_WORKWEEK_GENERATED_MS = Date.UTC(1973, 0, 1);
const CALENDARS = new Set(["workweek", "continuous", "custom"]);
const POINTS = new Set([1, 2, 3, 5, 8]);
const STATES = new Set([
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

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function invalidState(message) {
  return codedError("INVALID_STATE", message);
}

function exactPath(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${name} must be a non-empty string`);
  }
  return value;
}

function closedObject(value, allowed, required, name) {
  const keysMessage = () =>
    invalidKeysMessage(
      name,
      keys,
      required,
      allowed.filter((key) => !required.includes(key)),
    );
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  const result = {};
  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      !allowed.includes(key) ||
      !descriptor?.enumerable ||
      !Object.hasOwn(descriptor, "value")
    ) {
      throw invalid(keysMessage());
    }
    result[key] = descriptor.value;
  }
  if (required.some((key) => !Object.hasOwn(result, key))) {
    throw invalid(keysMessage());
  }
  return result;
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

function workersValue(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 64) {
    throw invalid("workers must be an integer from 1 to 64");
  }
  return value;
}

function pointsPerDayValue(value) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0.001 ||
    value > 1000
  ) {
    throw invalid("pointsPerDay must be a positive number no greater than 1000");
  }
  const rounded = Math.round(value * 1000) / 1000;
  if (
    Math.abs(rounded - value) >
    Number.EPSILON * Math.max(1, Math.abs(value)) * 4
  ) {
    throw invalid("pointsPerDay must have at most three decimal places");
  }
  return value;
}

function calendarValue(value) {
  if (typeof value !== "string" || !CALENDARS.has(value)) {
    throw invalid('calendar must be "workweek" or "continuous"');
  }
  return value;
}

function timeZoneValue(value) {
  if (typeof value !== "string") {
    throw invalid("timeZone must be a valid IANA time zone name");
  }
  return value;
}

function timestampMilliseconds(value, name, failure = invalid) {
  if (typeof value !== "string") throw failure(`${name} must be a UTC timestamp`);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/.exec(
    value,
  );
  if (!match) throw failure(`${name} must be a UTC timestamp`);
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw failure(`${name} must be a valid UTC timestamp`);
  }
  const date = new Date(milliseconds);
  const [, year, month, day, hour, minute, second] = match;
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() + 1 !== Number(month) ||
    date.getUTCDate() !== Number(day) ||
    date.getUTCHours() !== Number(hour) ||
    date.getUTCMinutes() !== Number(minute) ||
    date.getUTCSeconds() !== Number(second)
  ) {
    throw failure(`${name} must be a valid UTC timestamp`);
  }
  return milliseconds;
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

function sqliteBusy(error) {
  const primary = Number.isInteger(error?.errcode) ? error.errcode & 0xff : null;
  return (
    primary === 5 ||
    primary === 6 ||
    /database (?:is )?locked|database table is locked/i.test(
      String(error?.message ?? ""),
    )
  );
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

function ensureSupportedSchema(db) {
  if (!tableExists(db, "pm_project_schema")) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  const schema = db
    .prepare("SELECT version FROM pm_project_schema WHERE id = 1")
    .get();
  if (!schema) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  if (schema.version !== 1) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "project schema version is not supported",
    );
  }
  if (!tableExists(db, "pm_project_meta")) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  const meta = db.prepare("SELECT 1 AS present FROM pm_project_meta WHERE id = 1").get();
  if (!meta) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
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

function readProjectData(projectDir) {
  const dbPath = projectDatabasePath(projectDir);
  if (!existsSync(dbPath)) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    return readTransaction(db, () => {
      ensureSupportedSchema(db);
      const workloadPresent = ensureWorkloadExtension(db);
      const dependencyPresent = ensureDependencyExtension(db);
      const ownerPresent = ensureOwnerExtension(db);
      ensureKindExtension(db);
      ensureIntakeExtension(db);
      ensureLedgerExtension(db);

      const meta = db
        .prepare(`
          SELECT project_id, revision, created_at
          FROM pm_project_meta WHERE id = 1
        `)
        .get();
      if (
        typeof meta?.project_id !== "string" ||
        meta.project_id.length === 0 ||
        !Number.isSafeInteger(meta.revision) ||
        meta.revision < 1
      ) {
        throw invalidState("project metadata is invalid");
      }

      const nodes = db
        .prepare(`
          SELECT id, parent_id, title, description, acceptance, state
          FROM pm_project_nodes
          ORDER BY id ASC
        `)
        .all();

      const owners = ownerPresent
        ? db
            .prepare(`
              SELECT node_id, owner
              FROM pm_project_owners
              ORDER BY node_id ASC
            `)
            .all()
        : [];

      const workloads = workloadPresent
        ? db
            .prepare(`
              SELECT
                node_id, points, scope_title, scope_description, scope_acceptance
              FROM pm_project_workload_proposals
              WHERE state = 'confirmed'
              ORDER BY node_id ASC
            `)
            .all()
        : [];

      const dependencies = readDependencies(db, dependencyPresent);
      if (dependencies.revision !== meta.revision) {
        throw invalidState("project dependency revision is inconsistent");
      }
      return { meta, nodes, owners, workloads, dependencies: dependencies.edges };
    });
  } catch (error) {
    if (sqliteBusy(error)) {
      throw codedError(
        "BUSY",
        "project database remained busy for more than 5 seconds",
      );
    }
    throw error;
  } finally {
    db?.close();
  }
}

function buildTree(rows) {
  const byId = new Map();
  for (const row of rows) {
    if (
      typeof row.id !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(row.id) ||
      byId.has(row.id) ||
      typeof row.title !== "string" ||
      typeof row.description !== "string" ||
      typeof row.acceptance !== "string" ||
      !STATES.has(row.state) ||
      (row.parent_id !== null &&
        (typeof row.parent_id !== "string" ||
          !/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(row.parent_id)))
    ) {
      throw invalidState("plan tree is invalid");
    }
    byId.set(row.id, {
      id: row.id,
      title: row.title,
      description: row.description,
      acceptance: row.acceptance,
      state: row.state,
      parentId: row.parent_id,
      parent: null,
      children: [],
      order: -1,
      subtreeEnd: -1,
      owner: null,
      points: null,
      dependencyContext: null,
    });
  }

  const roots = [];
  for (const node of byId.values()) {
    if (node.parentId === null) {
      roots.push(node);
      continue;
    }
    const parent = byId.get(node.parentId);
    if (!parent) throw invalidState("plan tree contains an orphan node");
    node.parent = parent;
    parent.children.push(node);
  }

  const complete = new Set();
  for (const node of byId.values()) {
    if (complete.has(node.id)) continue;
    const path = [];
    const local = new Set();
    let current = node;
    while (current !== null && !complete.has(current.id)) {
      if (local.has(current.id)) {
        throw codedError("TREE_CYCLE", "plan tree contains a cycle");
      }
      local.add(current.id);
      path.push(current.id);
      current = current.parent;
    }
    for (const id of path) complete.add(id);
  }

  const flat = [];
  const pending = [];
  for (let index = roots.length - 1; index >= 0; index -= 1) {
    pending.push({ node: roots[index], exit: false });
  }
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry.exit) {
      entry.node.subtreeEnd = flat.length;
      continue;
    }
    entry.node.order = flat.length;
    flat.push(entry.node);
    pending.push({ node: entry.node, exit: true });
    for (let index = entry.node.children.length - 1; index >= 0; index -= 1) {
      pending.push({ node: entry.node.children[index], exit: false });
    }
  }
  if (flat.length !== byId.size) {
    throw codedError("TREE_CYCLE", "plan tree contains a cycle");
  }
  return { byId, roots, flat };
}

function applyOwners(tree, rows) {
  const direct = new Map(rows.map((row) => [row.node_id, row.owner]));
  for (const node of tree.flat) {
    node.owner = direct.has(node.id)
      ? direct.get(node.id)
      : node.parent?.owner ?? null;
  }
}

function applyPoints(tree, rows) {
  const confirmed = new Map();
  for (const row of rows) {
    if (!POINTS.has(row.points)) throw invalidState("project workloads are invalid");
    confirmed.set(row.node_id, row);
  }
  for (const node of tree.flat) {
    if (node.children.length > 0 || node.state === "cancelled") continue;
    const row = confirmed.get(node.id);
    if (
      row &&
      row.scope_title === node.title &&
      row.scope_description === node.description &&
      row.scope_acceptance === node.acceptance
    ) {
      node.points = row.points;
    }
  }
}

function lowerBound(values, target) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function nodeRange(node, leafOrders) {
  return [
    lowerBound(leafOrders, node.order),
    lowerBound(leafOrders, node.subtreeEnd),
  ];
}

function rangeSegments(start, end, size) {
  const result = [];
  let left = start + size;
  let right = end + size;
  while (left < right) {
    if (left % 2 === 1) result.push(left++);
    if (right % 2 === 1) result.push(--right);
    left = Math.floor(left / 2);
    right = Math.floor(right / 2);
  }
  return result;
}

function expandedCycleIds(pendingLeaves, pendingOrders, edges, byId) {
  if (pendingLeaves.length === 0 || edges.length === 0) return new Set();
  const relations = [];
  for (const edge of edges) {
    const prerequisite = byId.get(edge.prerequisiteId);
    const dependent = byId.get(edge.dependentId);
    if (!prerequisite || !dependent) {
      throw invalidState("project dependencies reference missing nodes");
    }
    if (prerequisite.state === "done") continue;
    const [sourceStart, sourceEnd] = nodeRange(prerequisite, pendingOrders);
    const [targetStart, targetEnd] = nodeRange(dependent, pendingOrders);
    if (sourceStart < sourceEnd && targetStart < targetEnd) {
      relations.push({ sourceStart, sourceEnd, targetStart, targetEnd });
    }
  }
  if (relations.length === 0) return new Set();

  let size = 1;
  while (size < pendingLeaves.length) size *= 2;
  let nextVertex = pendingLeaves.length;
  const upBase = nextVertex;
  nextVertex += 2 * size;
  const downBase = nextVertex;
  nextVertex += 2 * size;
  const edgeBase = nextVertex;
  nextVertex += relations.length;
  const outgoing = Array.from({ length: nextVertex }, () => []);
  const incoming = Array.from({ length: nextVertex }, () => []);
  const addEdge = (from, to) => {
    outgoing[from].push(to);
    incoming[to].push(from);
  };

  for (let index = 1; index < size; index += 1) {
    addEdge(upBase + index * 2, upBase + index);
    addEdge(upBase + index * 2 + 1, upBase + index);
    addEdge(downBase + index, downBase + index * 2);
    addEdge(downBase + index, downBase + index * 2 + 1);
  }
  for (let index = 0; index < pendingLeaves.length; index += 1) {
    addEdge(index, upBase + size + index);
    addEdge(downBase + size + index, index);
  }
  relations.forEach((relation, index) => {
    const edgeVertex = edgeBase + index;
    for (const segment of rangeSegments(
      relation.sourceStart,
      relation.sourceEnd,
      size,
    )) {
      addEdge(upBase + segment, edgeVertex);
    }
    for (const segment of rangeSegments(
      relation.targetStart,
      relation.targetEnd,
      size,
    )) {
      addEdge(edgeVertex, downBase + segment);
    }
  });

  const visited = new Uint8Array(nextVertex);
  const finishOrder = [];
  for (let start = 0; start < nextVertex; start += 1) {
    if (visited[start]) continue;
    visited[start] = 1;
    const vertices = [start];
    const offsets = [0];
    while (vertices.length > 0) {
      const last = vertices.length - 1;
      const vertex = vertices[last];
      const offset = offsets[last];
      if (offset < outgoing[vertex].length) {
        const target = outgoing[vertex][offset];
        offsets[last] += 1;
        if (!visited[target]) {
          visited[target] = 1;
          vertices.push(target);
          offsets.push(0);
        }
      } else {
        vertices.pop();
        offsets.pop();
        finishOrder.push(vertex);
      }
    }
  }

  const component = new Int32Array(nextVertex);
  component.fill(-1);
  const sizes = [];
  let componentId = 0;
  for (let index = finishOrder.length - 1; index >= 0; index -= 1) {
    const start = finishOrder[index];
    if (component[start] !== -1) continue;
    let count = 0;
    const vertices = [start];
    component[start] = componentId;
    while (vertices.length > 0) {
      const vertex = vertices.pop();
      count += 1;
      for (const target of incoming[vertex]) {
        if (component[target] !== -1) continue;
        component[target] = componentId;
        vertices.push(target);
      }
    }
    sizes.push(count);
    componentId += 1;
  }

  const result = new Set();
  for (let index = 0; index < pendingLeaves.length; index += 1) {
    if (sizes[component[index]] > 1) result.add(pendingLeaves[index].id);
  }
  return result;
}

function addDuration(cursor, points, pointsPerDay, dayMilliseconds, continuous) {
  const duration = Math.max(
    1,
    Math.round((points / pointsPerDay) * dayMilliseconds),
  );
  const end = cursor + duration;
  if (
    !Number.isSafeInteger(duration) ||
    !Number.isSafeInteger(end) ||
    (continuous && !Number.isFinite(new Date(end).getTime()))
  ) {
    throw invalid("estimated schedule exceeds the supported date range");
  }
  return end;
}

function checkedPointAdd(total, value) {
  const next = total + value;
  if (!Number.isSafeInteger(next)) {
    throw invalidState("project point total exceeds the safe integer range");
  }
  return next;
}

function buildDependencyContexts(tree, edges) {
  const incoming = new Map();
  for (const edge of edges) {
    if (!incoming.has(edge.dependentId)) incoming.set(edge.dependentId, []);
    incoming.get(edge.dependentId).push(edge.prerequisiteId);
  }
  for (const node of tree.flat) {
    const parentContext = node.parent?.dependencyContext ?? null;
    const local = incoming.get(node.id);
    node.dependencyContext = local
      ? { parent: parentContext, ids: local }
      : parentContext;
  }
}

function waitsFor(node, byId) {
  const ids = new Set();
  for (let context = node.dependencyContext; context; context = context.parent) {
    for (const id of context.ids) {
      const prerequisite = byId.get(id);
      if (!prerequisite) {
        throw invalidState("project dependencies reference missing nodes");
      }
      if (prerequisite.state !== "done") ids.add(id);
    }
  }
  return [...ids].sort(compareCodePoints);
}

function prefixCounts(items, predicate) {
  const result = new Uint32Array(items.length + 1);
  for (let index = 0; index < items.length; index += 1) {
    result[index + 1] = result[index] + (predicate(items[index]) ? 1 : 0);
  }
  return result;
}

function rangeCount(prefix, start, end) {
  return prefix[end] - prefix[start];
}

function scheduleCustomTasks({
  tree,
  generatedMilliseconds,
  rootId,
  workers,
  pointsPerDay,
  calendar,
  priority,
  priorityIndex,
  taskById,
  groups,
}) {
  const claimedOwners = new Set();
  const running = [];

  const makeGroupImpossible = (task) => {
    const queue = [];
    const rank = task.node.pendingRank;
    for (const group of groups.values()) {
      if (!group.impossible && group.start <= rank && rank < group.end) {
        group.impossible = true;
        queue.push(group);
      }
    }
    for (let index = 0; index < queue.length; index += 1) {
      for (const dependent of queue[index].dependents) {
        if (dependent.reason !== null || dependent.end !== null) continue;
        dependent.reason = "waiting_unscheduled";
        const dependentRank = dependent.node.pendingRank;
        for (const group of groups.values()) {
          if (!group.impossible && group.start <= dependentRank && dependentRank < group.end) {
            group.impossible = true;
            queue.push(group);
          }
        }
      }
    }
  };

  const ready = (task) => task.waitsFor.every((id) => {
    const group = groups.get(id);
    return !group.impossible && group.remaining === 0;
  });

  const candidates = () => [
    ...priority.map((node) => taskById.get(node.id)).filter((task) =>
      task.started && task.end === null && task.reason === null && !task.running),
    ...priority.map((node) => taskById.get(node.id)).filter((task) =>
      !task.started && task.reason === null && ready(task) &&
        (task.owner === null || !claimedOwners.has(task.owner))),
  ];

  let current = generatedMilliseconds;
  while (true) {
    for (let index = running.length - 1; index >= 0; index -= 1) {
      const task = running[index];
      if (task.remaining === 0) {
        task.end = current;
        task.running = false;
        running.splice(index, 1);
        if (task.owner !== null) claimedOwners.delete(task.owner);
        const rank = task.node.pendingRank;
        for (const group of groups.values()) {
          if (!group.impossible && group.start <= rank && rank < group.end) group.remaining -= 1;
        }
      } else if (task.intervalEnd === current) {
        const nextInterval = findUtcInterval(calendar, task.owner, current);
        if (nextInterval !== null && nextInterval.intervalStart === current) {
          task.intervalEnd = nextInterval.end;
        } else {
          task.running = false;
          running.splice(index, 1);
        }
      }
    }

    let changed = true;
    while (changed) {
      changed = false;
      for (const task of candidates()) {
        if (running.length >= workers) break;
        if (!task.started && task.owner !== null && claimedOwners.has(task.owner)) continue;
        const interval = findUtcInterval(calendar, task.owner, current);
        if (interval === null) {
          task.reason = "no_available_time";
          if (task.owner !== null && task.started) claimedOwners.delete(task.owner);
          makeGroupImpossible(task);
          changed = true;
          continue;
        }
        if (interval.intervalStart > current) continue;
        if (!task.started) {
          task.started = true;
          task.start = current;
          task.remaining = Math.max(1, Math.round((task.points / pointsPerDay) * 480 * 60_000));
          task.workMinutes = (task.points / pointsPerDay) * 480;
          if (task.owner !== null) claimedOwners.add(task.owner);
        }
        task.running = true;
        task.intervalEnd = interval.end;
        running.push(task);
        changed = true;
      }
    }

    const unfinished = priority.some((node) => {
      const task = taskById.get(node.id);
      return task.reason === null && task.end === null;
    });
    if (!unfinished) break;

    let next = Number.POSITIVE_INFINITY;
    for (const task of running) {
      next = Math.min(next, task.intervalEnd, current + task.remaining);
    }
    if (running.length < workers) {
      for (const task of candidates()) {
        const interval = findUtcInterval(calendar, task.owner, current);
        if (interval === null) {
          task.reason = "no_available_time";
          if (task.owner !== null && task.started) claimedOwners.delete(task.owner);
          makeGroupImpossible(task);
          continue;
        }
        if (interval.intervalStart > current) next = Math.min(next, interval.intervalStart);
      }
    }
    if (!Number.isFinite(next)) {
      for (const node of priority) {
        const task = taskById.get(node.id);
        if (task.reason === null && task.end === null) task.reason = "waiting_unscheduled";
      }
      break;
    }
    const elapsed = next - current;
    for (const task of running) task.remaining -= elapsed;
    current = next;
  }

  const selectedRoot = rootId === null ? null : tree.byId.get(rootId);
  const selected = (node) => selectedRoot === null ||
    (selectedRoot.order <= node.order && node.order < selectedRoot.subtreeEnd);
  const selectedTasks = [...taskById.values()]
    .filter((task) => task.end !== null && selected(task.node))
    .sort((left, right) => left.start - right.start || priorityIndex.get(left.node.id) - priorityIndex.get(right.node.id));
  const tasks = selectedTasks.map((task) => ({
    id: task.node.id,
    title: task.node.title,
    state: task.node.state,
    owner: task.owner,
    points: task.points,
    timeZone: calendarTimeZone(calendar, task.owner),
    workMinutes: task.workMinutes,
    start: formatCalendarInstant(calendar, task.owner, task.start),
    end: formatCalendarInstant(calendar, task.owner, task.end),
    waitsFor: [...task.waitsFor],
  }));
  const unscheduled = tree.flat.filter((node) => selected(node) && node.children.length === 0 &&
    taskById.has(node.id) && taskById.get(node.id).reason !== null).map((node) => {
      const task = taskById.get(node.id);
      return { id: node.id, title: node.title, state: node.state, owner: task.owner,
        points: task.points, reason: task.reason, waitsFor: [...task.waitsFor] };
    });
  const finish = selectedTasks.reduce((maximum, task) => Math.max(maximum, task.end), -Infinity);
  return {
    workers,
    pointsPerDay,
    velocitySource: pointsPerDay === null ? null : "explicit",
    finishAt: Number.isFinite(finish) ? formatCalendarInstant(calendar, null, finish) : null,
    tasks,
    unscheduled,
  };
}

function scheduleTasks({
  tree,
  dependencies,
  generatedMilliseconds,
  requestedWorkers,
  overridePointsPerDay,
  rootId,
  createdMilliseconds,
  calendarMode,
  workCalendar,
}) {
  const leaves = tree.flat.filter((node) => node.children.length === 0);
  const pendingLeaves = leaves.filter(
    (node) => node.state === "planned" || node.state === "in_progress",
  );
  const blockedLeaves = leaves.filter((node) => node.state === "blocked");
  const dependencyLeaves = leaves.filter(
    (node) =>
      node.state === "planned" ||
      node.state === "in_progress" ||
      node.state === "blocked" ||
      node.state === "cancelled",
  );
  const pendingOrders = pendingLeaves.map((node) => node.order);
  const blockedOrders = blockedLeaves.map((node) => node.order);
  const dependencyOrders = dependencyLeaves.map((node) => node.order);
  pendingLeaves.forEach((node, index) => {
    node.pendingRank = index;
  });

  const ownerCount = new Set(
    pendingLeaves
      .map((node) => node.owner)
      .filter((owner) => owner !== null),
  ).size;
  const workers = requestedWorkers ?? Math.max(1, ownerCount);

  let completedLeaves = 0;
  let completedPoints = 0;
  for (const leaf of leaves) {
    if (leaf.state !== "done") continue;
    completedLeaves += 1;
    if (leaf.points !== null) {
      completedPoints = checkedPointAdd(completedPoints, leaf.points);
    }
  }
  const elapsedDays = Math.max(
    1,
    (generatedMilliseconds - createdMilliseconds) / DAY_MS,
  );
  const automaticVelocity =
    completedLeaves === 0
      ? 0
      : completedPoints === 0
        ? null
        : completedPoints / elapsedDays;
  const automaticPointsPerDay =
    automaticVelocity === null
      ? null
      : (automaticVelocity / workers) *
        (calendarMode === "workweek" ? 7 / 5 : 1);
  const pointsPerDay = calendarMode === "custom"
    ? overridePointsPerDay
    : overridePointsPerDay ?? automaticPointsPerDay;
  const velocitySource = calendarMode === "custom"
    ? (overridePointsPerDay === null ? null : "explicit")
    : overridePointsPerDay !== null
      ? "specified"
      : automaticVelocity === null
        ? "unavailable"
        : "automatic";
  const effectiveVelocity =
    pointsPerDay !== null && Number.isFinite(pointsPerDay) && pointsPerDay > 0
      ? pointsPerDay
      : null;

  buildDependencyContexts(tree, dependencies);
  const cycleIds = expandedCycleIds(
    dependencyLeaves,
    dependencyOrders,
    dependencies,
    tree.byId,
  );
  const priority = [
    ...pendingLeaves.filter((node) => node.state === "in_progress"),
    ...pendingLeaves.filter((node) => node.state === "planned"),
  ];
  const priorityIndex = new Map(priority.map((node, index) => [node.id, index]));
  const taskById = new Map();

  for (const node of blockedLeaves) {
    taskById.set(node.id, {
      node,
      owner: node.owner,
      points: node.points,
      waitsFor: waitsFor(node, tree.byId),
      reason: "blocked",
      start: null,
      end: null,
      started: false,
    });
  }
  for (const node of pendingLeaves) {
    let reason = null;
    if (node.points === null) reason = "missing_points";
    else if (effectiveVelocity === null) reason = "no_velocity";
    else if (cycleIds.has(node.id)) reason = "cycle";
    taskById.set(node.id, {
      node,
      owner: node.owner,
      points: node.points,
      waitsFor: waitsFor(node, tree.byId),
      reason,
      start: null,
      end: null,
      started: false,
    });
  }

  const groups = new Map();
  const blockedPrefix = prefixCounts(blockedLeaves, () => true);
  const groupFor = (id) => {
    let group = groups.get(id);
    if (group) return group;
    const node = tree.byId.get(id);
    if (!node || node.state === "done") {
      throw invalidState("project dependency state is inconsistent");
    }
    const [start, end] = nodeRange(node, pendingOrders);
    const [blockedStart, blockedEnd] = nodeRange(node, blockedOrders);
    group = {
      id,
      start,
      end,
      remaining: end - start,
      impossible:
        node.state === "cancelled" ||
        rangeCount(blockedPrefix, blockedStart, blockedEnd) > 0,
      dependents: [],
    };
    groups.set(id, group);
    return group;
  };

  for (const node of pendingLeaves) {
    const task = taskById.get(node.id);
    for (const id of task.waitsFor) groupFor(id).dependents.push(task);
  }

  const unscheduledPrefix = prefixCounts(
    pendingLeaves,
    (node) => taskById.get(node.id).reason !== null,
  );
  const impossibleQueue = [];
  for (const group of groups.values()) {
    if (rangeCount(unscheduledPrefix, group.start, group.end) > 0) {
      group.impossible = true;
    }
    if (group.impossible) impossibleQueue.push(group);
  }

  for (let index = 0; index < impossibleQueue.length; index += 1) {
    const group = impossibleQueue[index];
    for (const task of group.dependents) {
      if (task.reason !== null) continue;
      task.reason = "waiting_unscheduled";
      const rank = task.node.pendingRank;
      for (const containing of groups.values()) {
        if (
          !containing.impossible &&
          containing.start <= rank &&
          rank < containing.end
        ) {
          containing.impossible = true;
          impossibleQueue.push(containing);
        }
      }
    }
  }

  if (calendarMode === "custom") {
    return scheduleCustomTasks({
      tree,
      generatedMilliseconds,
      rootId,
      workers,
      pointsPerDay,
      calendar: workCalendar,
      priority,
      priorityIndex,
      taskById,
      groups,
    });
  }

  const running = [];
  const occupiedOwners = new Set();
  const continuous = calendarMode === "continuous";
  const dayMilliseconds = continuous ? DAY_MS : workCalendar.dayMilliseconds;
  let unstarted = priority.filter((node) => taskById.get(node.id).reason === null)
    .length;
  let current = generatedMilliseconds;
  if (!continuous && unstarted > 0) {
    current = workCalendar.toWorkMilliseconds(generatedMilliseconds);
  }

  while (unstarted > 0) {
    for (let index = running.length - 1; index >= 0; index -= 1) {
      const task = running[index];
      if (task.end !== current) continue;
      running.splice(index, 1);
      if (task.owner !== null) occupiedOwners.delete(task.owner);
      const rank = task.node.pendingRank;
      for (const group of groups.values()) {
        if (
          !group.impossible &&
          group.start <= rank &&
          rank < group.end
        ) {
          group.remaining -= 1;
        }
      }
    }

    for (const node of priority) {
      if (running.length >= workers) break;
      const task = taskById.get(node.id);
      if (task.reason !== null || task.started) continue;
      if (task.owner !== null && occupiedOwners.has(task.owner)) continue;
      let ready = true;
      for (const id of task.waitsFor) {
        const group = groups.get(id);
        if (group.impossible || group.remaining !== 0) {
          ready = false;
          break;
        }
      }
      if (!ready) continue;

      task.start = current;
      task.end = addDuration(
        current,
        task.points,
        effectiveVelocity,
        dayMilliseconds,
        continuous,
      );
      task.started = true;
      running.push(task);
      if (task.owner !== null) occupiedOwners.add(task.owner);
      unstarted -= 1;
    }

    if (unstarted === 0) break;
    if (running.length === 0) {
      for (const node of priority) {
        const task = taskById.get(node.id);
        if (task.reason === null && !task.started) {
          task.reason = "waiting_unscheduled";
          unstarted -= 1;
        }
      }
      break;
    }
    current = running.reduce(
      (minimum, task) => Math.min(minimum, task.end),
      Number.POSITIVE_INFINITY,
    );
  }

  const selectedRoot = rootId === null ? null : tree.byId.get(rootId);
  if (rootId !== null && !selectedRoot) {
    throw codedError("NOT_FOUND", "root node was not found");
  }
  const selected = (node) =>
    selectedRoot === null ||
    (selectedRoot.order <= node.order && node.order < selectedRoot.subtreeEnd);

  const selectedTasks = [...taskById.values()]
    .filter((task) => task.start !== null && selected(task.node))
    .sort(
      (left, right) =>
        left.start - right.start ||
        priorityIndex.get(left.node.id) - priorityIndex.get(right.node.id),
    );
  const formatStart = continuous
    ? (value) => new Date(value).toISOString()
    : (value) => workCalendar.formatWorkMilliseconds(value, "start");
  const formatEnd = continuous
    ? (value) => new Date(value).toISOString()
    : (value) => workCalendar.formatWorkMilliseconds(value, "end");
  const tasks = selectedTasks.map((task) => ({
    id: task.node.id,
    title: task.node.title,
    state: task.node.state,
    owner: task.owner,
    points: task.points,
    start: formatStart(task.start),
    end: formatEnd(task.end),
    waitsFor: [...task.waitsFor],
  }));

  const unscheduled = tree.flat
    .filter(
      (node) =>
        selected(node) &&
        node.children.length === 0 &&
        taskById.has(node.id) &&
        taskById.get(node.id).reason !== null,
    )
    .map((node) => {
      const task = taskById.get(node.id);
      return {
        id: node.id,
        title: node.title,
        state: node.state,
        owner: task.owner,
        points: task.points,
        reason: task.reason,
        waitsFor: [...task.waitsFor],
      };
    });

  let finishMilliseconds = null;
  for (const task of selectedTasks) {
    if (finishMilliseconds === null || task.end > finishMilliseconds) {
      finishMilliseconds = task.end;
    }
  }

  return {
    workers,
    pointsPerDay,
    velocitySource,
    finishAt:
      finishMilliseconds === null ? null : formatEnd(finishMilliseconds),
    tasks,
    unscheduled,
  };
}

export function planSchedule(projectDir, options) {
  const project = exactPath(projectDir, "projectDir");
  const checked = closedObject(
    options,
    [
      "rootId",
      "workers",
      "pointsPerDay",
      "generatedAt",
      "calendar",
      "timeZone",
      "workCalendar",
    ],
    ["generatedAt"],
    "schedule options",
  );
  const rootId =
    !Object.hasOwn(checked, "rootId") || checked.rootId === null
      ? null
      : entityId(checked.rootId, "rootId");
  const workers =
    !Object.hasOwn(checked, "workers") || checked.workers === null
      ? null
      : workersValue(checked.workers);
  const pointsPerDay =
    !Object.hasOwn(checked, "pointsPerDay") || checked.pointsPerDay === null
      ? null
      : pointsPerDayValue(checked.pointsPerDay);
  const calendarMode = !Object.hasOwn(checked, "calendar")
    ? "workweek"
    : calendarValue(checked.calendar);
  const hasTimeZoneProperty = Object.hasOwn(checked, "timeZone");
  const hasTimeZone = hasTimeZoneProperty && checked.timeZone !== null;
  const hasWorkCalendar = Object.hasOwn(checked, "workCalendar");
  if (calendarMode === "continuous" && hasTimeZone) {
    throw invalid("timeZone cannot be used with the continuous calendar");
  }
  if (calendarMode === "custom" && hasTimeZoneProperty) {
    throw invalid("timeZone cannot be used with the custom calendar");
  }
  if (calendarMode === "custom" && (!hasWorkCalendar || checked.workCalendar === null)) {
    throw invalid("workCalendar is required with the custom calendar");
  }
  if (calendarMode !== "custom" && hasWorkCalendar) {
    throw invalid("workCalendar can only be used with the custom calendar");
  }
  const workCalendar = calendarMode === "workweek"
    ? createWorkCalendar(hasTimeZone ? timeZoneValue(checked.timeZone) : systemTimeZone())
    : calendarMode === "custom"
      ? parseWorkCalendar(checked.workCalendar)
      : null;
  const outputTimeZone = calendarMode === "continuous" ? "UTC" : workCalendar.timeZone;
  const generatedMilliseconds = timestampMilliseconds(
    checked.generatedAt,
    "generatedAt",
  );
  if (
    calendarMode === "workweek" &&
    generatedMilliseconds < MIN_WORKWEEK_GENERATED_MS
  ) {
    throw invalid(
      "generatedAt must be on or after 1973-01-01T00:00:00.000Z for workweek",
    );
  }
  const generatedAt = new Date(generatedMilliseconds).toISOString();

  const data = readProjectData(project);
  const createdMilliseconds = timestampMilliseconds(
    data.meta.created_at,
    "project createdAt",
    invalidState,
  );
  const tree = buildTree(data.nodes);
  if (rootId !== null && !tree.byId.has(rootId)) {
    throw codedError("NOT_FOUND", "root node was not found");
  }
  applyOwners(tree, data.owners);
  applyPoints(tree, data.workloads);
  const schedule = scheduleTasks({
    tree,
    dependencies: data.dependencies,
    generatedMilliseconds,
    requestedWorkers: workers,
    overridePointsPerDay: pointsPerDay,
    rootId,
    createdMilliseconds,
    calendarMode,
    workCalendar,
  });

  if (calendarMode === "custom") {
    return {
      contract: "pm.calendar-schedule",
      version: 1,
      projectId: data.meta.project_id,
      revision: data.meta.revision,
      rootId,
      generatedAt,
      calendar: "custom",
      calendarDigest: calendarDigest(workCalendar),
      timeZone: outputTimeZone,
      workers: schedule.workers,
      pointsPerDay: schedule.pointsPerDay,
      velocitySource: schedule.velocitySource,
      finishAt: schedule.finishAt,
      tasks: schedule.tasks,
      unscheduled: schedule.unscheduled,
    };
  }

  return {
    projectId: data.meta.project_id,
    revision: data.meta.revision,
    rootId,
    generatedAt,
    calendar: calendarMode,
    timeZone: outputTimeZone,
    workers: schedule.workers,
    pointsPerDay: schedule.pointsPerDay,
    velocitySource: schedule.velocitySource,
    finishAt: schedule.finishAt,
    tasks: schedule.tasks,
    unscheduled: schedule.unscheduled,
  };
}
