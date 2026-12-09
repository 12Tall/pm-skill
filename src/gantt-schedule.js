import { invalidKeysMessage } from "./key-errors.js";
import { createWorkCalendar, systemTimeZone } from "./work-calendar.js";

/*
 * buildSchedule() returns this plain-data contract:
 * {
 *   contract: "pm.gantt-schedule", version: 1,
 *   project: { id, name, objective, revision, createdAt },
 *   rootId, generatedAt,
 *   calendar?, timeZone?,
 *   progress,
 *   velocity: { pointsPerDay, source, completedPoints, elapsedDays },
 *   forecast: { finishAt, unscheduled },
 *   summary: { rows, tasks, estimated, actual, unscheduled, blocked,
 *              cancelled, unestimable },
 *   nodes: [{ id, title, parentId, category, state, effectivePoints, depth,
 *             start, end, startType, endType, estimated, completionOnly,
 *             unscheduledReason, unscheduledDescendants, children }]
 * }
 *
 * All times are integer UTC epoch milliseconds. `tasks`, `estimated`, and
 * `unscheduled` count leaves in the selected scope; parent nodes are aggregate
 * rows. Automatic `pointsPerDay` is 0 when there are no completed leaves, and
 * null when completed leaves exist but none has valid points. Omitting
 * `calendar` preserves the original continuous contract and object shape;
 * explicit calendar modes add `calendar` and `timeZone`. Workloads are normally
 * the array returned by calling ProjectStore.workload() for each leaf.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_WORKWEEK_GENERATED_MS = Date.UTC(1973, 0, 1);
const CALENDARS = new Set(["workweek", "continuous", "custom"]);
const CALENDAR_REPORT_KEYS = [
  "contract",
  "version",
  "projectId",
  "revision",
  "rootId",
  "generatedAt",
  "calendar",
  "calendarDigest",
  "timeZone",
  "workers",
  "pointsPerDay",
  "velocitySource",
  "finishAt",
  "tasks",
  "unscheduled",
];
const CALENDAR_TASK_KEYS = [
  "id",
  "title",
  "state",
  "owner",
  "points",
  "timeZone",
  "workMinutes",
  "start",
  "end",
  "waitsFor",
];
const CALENDAR_UNSCHEDULED_KEYS = [
  "id",
  "title",
  "state",
  "owner",
  "points",
  "reason",
  "waitsFor",
];
const CALENDAR_UNSCHEDULED_REASONS = new Set([
  "blocked",
  "missing_points",
  "no_velocity",
  "cycle",
  "no_available_time",
  "waiting_unscheduled",
]);
const MAX_NODES = 10000;
const POINTS = new Set([1, 2, 3, 5, 8]);
const STATES = new Set([
  "done",
  "in_progress",
  "blocked",
  "planned",
  "cancelled",
]);
const SNAPSHOT_KEYS = [
  "contract",
  "version",
  "project",
  "rootId",
  "nodes",
  "progress",
  "openQuestions",
];
const NODE_KEYS = [
  "id",
  "title",
  "parentId",
  "description",
  "category",
  "state",
  "acceptance",
  "evidence",
  "inputId",
  "questionIds",
  "effectivePoints",
  "children",
];
const PROGRESS_KEYS = [
  "projectId",
  "revision",
  "rootId",
  "status",
  "totalPoints",
  "completedPoints",
  "percentage",
  "knownTotalPoints",
  "knownCompletedPoints",
  "includedLeafIds",
  "cancelledLeafIds",
  "missingWeightIds",
  "scopeConflictIds",
];
const HISTORY_KEYS = ["revision", "actor", "reason", "changes", "createdAt"];
const WORKLOAD_KEYS = ["nodeId", "proposal", "confirmed", "effectivePoints"];

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function dataObject(value, expectedKeys, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key) => typeof key !== "string" || !expectedKeys.includes(key))
  ) {
    throw invalid(invalidKeysMessage(name, keys, expectedKeys));
  }
  const result = {};
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} has invalid properties`);
    }
    result[key] = descriptor.value;
  }
  return result;
}

function openDataObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  const result = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") throw invalid(`${name} has invalid keys`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} has invalid properties`);
    }
    result[key] = descriptor.value;
  }
  return result;
}

function dataArray(value, name, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Array.isArray(value)) throw invalid(`${name} must be an array`);
  if (!Number.isSafeInteger(value.length) || value.length > maximum) {
    throw invalid(`${name} is too large`);
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) {
    throw invalid(`${name} must be a dense array`);
  }
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} must be a dense data array`);
    }
    result.push(descriptor.value);
  }
  if (
    keys.some(
      (key) =>
        typeof key === "symbol" ||
        (key !== "length" &&
          (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)),
    )
  ) {
    throw invalid(`${name} has invalid properties`);
  }
  return result;
}

function textValue(value, name, { empty = true } = {}) {
  if (typeof value !== "string" || (!empty && value.length === 0)) {
    throw invalid(`${name} must be a string`);
  }
  return value;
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

function nullableEntityId(value, name) {
  return value === null ? null : entityId(value, name);
}

function safeInteger(value, name, { zero = true } = {}) {
  if (!Number.isSafeInteger(value) || value < (zero ? 0 : 1)) {
    throw invalid(`${name} must be a safe integer`);
  }
  return value;
}

function nullableSafeInteger(value, name) {
  return value === null ? null : safeInteger(value, name);
}

function idArray(value, name, maximum = MAX_NODES) {
  const ids = dataArray(value, name, maximum).map((id, index) =>
    entityId(id, `${name}[${index}]`),
  );
  if (new Set(ids).size !== ids.length) {
    throw invalid(`${name} contains duplicate IDs`);
  }
  return ids;
}

function utcMilliseconds(value, name) {
  const source = textValue(value, name, { empty: false });
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/.exec(
    source,
  );
  if (!match) throw invalid(`${name} must be a UTC timestamp`);
  const milliseconds = Date.parse(source);
  if (!Number.isFinite(milliseconds)) {
    throw invalid(`${name} must be a valid UTC timestamp`);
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
    throw invalid(`${name} must be a valid UTC timestamp`);
  }
  return milliseconds;
}

function validateProgress(value, project, rootId, leafIds) {
  const progress = dataObject(value, PROGRESS_KEYS, "snapshot.progress");
  const projectId = textValue(progress.projectId, "snapshot.progress.projectId", {
    empty: false,
  });
  const revision = safeInteger(progress.revision, "snapshot.progress.revision", {
    zero: false,
  });
  if (projectId !== project.id || revision !== project.revision) {
    throw invalid("snapshot progress project or revision does not match");
  }
  if (progress.rootId !== rootId) {
    throw invalid("snapshot progress root does not match");
  }
  if (
    !["ready", "missing_weights", "empty", "scope_conflict"].includes(
      progress.status,
    )
  ) {
    throw invalid("snapshot progress status is invalid");
  }
  const totalPoints = nullableSafeInteger(
    progress.totalPoints,
    "snapshot.progress.totalPoints",
  );
  const completedPoints = nullableSafeInteger(
    progress.completedPoints,
    "snapshot.progress.completedPoints",
  );
  if (
    progress.percentage !== null &&
    (typeof progress.percentage !== "number" ||
      !Number.isFinite(progress.percentage) ||
      progress.percentage < 0 ||
      progress.percentage > 100)
  ) {
    throw invalid("snapshot progress percentage is invalid");
  }
  const knownTotalPoints = safeInteger(
    progress.knownTotalPoints,
    "snapshot.progress.knownTotalPoints",
  );
  const knownCompletedPoints = safeInteger(
    progress.knownCompletedPoints,
    "snapshot.progress.knownCompletedPoints",
  );
  if (knownCompletedPoints > knownTotalPoints) {
    throw invalid("snapshot progress known points are invalid");
  }
  const includedLeafIds = idArray(
    progress.includedLeafIds,
    "snapshot.progress.includedLeafIds",
  );
  const cancelledLeafIds = idArray(
    progress.cancelledLeafIds,
    "snapshot.progress.cancelledLeafIds",
  );
  const missingWeightIds = idArray(
    progress.missingWeightIds,
    "snapshot.progress.missingWeightIds",
  );
  const scopeConflictIds = idArray(
    progress.scopeConflictIds,
    "snapshot.progress.scopeConflictIds",
  );
  const partitions = [includedLeafIds, cancelledLeafIds, scopeConflictIds];
  const partitionSet = new Set(partitions.flat());
  if (
    partitionSet.size !== partitions.reduce((sum, ids) => sum + ids.length, 0) ||
    partitionSet.size !== leafIds.size ||
    [...partitionSet].some((id) => !leafIds.has(id)) ||
    missingWeightIds.some((id) => !includedLeafIds.includes(id))
  ) {
    throw invalid("snapshot progress leaf sets are invalid");
  }
  const expectedStatus =
    scopeConflictIds.length > 0
      ? "scope_conflict"
      : missingWeightIds.length > 0
        ? "missing_weights"
        : includedLeafIds.length === 0
          ? "empty"
          : "ready";
  if (progress.status !== expectedStatus) {
    throw invalid("snapshot progress status does not match its leaf sets");
  }
  if (progress.status === "ready") {
    if (
      totalPoints === null ||
      completedPoints === null ||
      progress.percentage === null ||
      completedPoints > totalPoints
    ) {
      throw invalid("ready progress values are invalid");
    }
  } else if (progress.status === "empty") {
    if (
      totalPoints !== 0 ||
      completedPoints !== 0 ||
      progress.percentage !== null
    ) {
      throw invalid("empty progress values are invalid");
    }
  } else if (
    totalPoints !== null ||
    completedPoints !== null ||
    progress.percentage !== null
  ) {
    throw invalid("incomplete progress must not contain a percentage");
  }
  return {
    projectId,
    revision,
    rootId,
    status: progress.status,
    totalPoints,
    completedPoints,
    percentage: progress.percentage,
    knownTotalPoints,
    knownCompletedPoints,
    includedLeafIds,
    cancelledLeafIds,
    missingWeightIds,
    scopeConflictIds,
  };
}

function validateSnapshot(value) {
  const snapshot = dataObject(value, SNAPSHOT_KEYS, "snapshot");
  if (snapshot.contract !== "pm.plan-snapshot" || snapshot.version !== 1) {
    throw invalid("snapshot contract is not supported");
  }
  const projectValue = dataObject(
    snapshot.project,
    ["id", "name", "objective", "revision"],
    "snapshot.project",
  );
  const project = {
    id: textValue(projectValue.id, "snapshot.project.id", { empty: false }),
    name: textValue(projectValue.name, "snapshot.project.name", {
      empty: false,
    }),
    objective: textValue(projectValue.objective, "snapshot.project.objective", {
      empty: false,
    }),
    revision: safeInteger(projectValue.revision, "snapshot.project.revision", {
      zero: false,
    }),
  };
  const rootId = nullableEntityId(snapshot.rootId, "snapshot.rootId");
  const rootValues = dataArray(snapshot.nodes, "snapshot.nodes", MAX_NODES);
  dataArray(snapshot.openQuestions, "snapshot.openQuestions", MAX_NODES);
  if (rootId !== null && rootValues.length !== 1) {
    throw invalid("a branch snapshot must contain one root");
  }

  const roots = [];
  const flat = [];
  const byId = new Map();
  const pending = [];
  for (let index = rootValues.length - 1; index >= 0; index -= 1) {
    pending.push({ value: rootValues[index], parent: null, depth: 0 });
  }
  while (pending.length > 0) {
    const entry = pending.pop();
    const raw = dataObject(entry.value, NODE_KEYS, "snapshot node");
    const id = entityId(raw.id, "snapshot node id");
    if (byId.has(id)) throw invalid("snapshot node IDs must be unique");
    const parentId = nullableEntityId(raw.parentId, "snapshot node parentId");
    if (entry.parent && parentId !== entry.parent.id) {
      throw invalid("snapshot child parentId does not match");
    }
    if (!entry.parent) {
      if (rootId === null && parentId !== null) {
        throw invalid("whole-project roots must not have parents");
      }
      if (rootId !== null && id !== rootId) {
        throw invalid("snapshot root does not match rootId");
      }
    }
    if (!STATES.has(raw.state)) {
      throw invalid("snapshot node state is invalid");
    }
    const children = dataArray(raw.children, "snapshot node children", MAX_NODES);
    const effectivePoints =
      raw.effectivePoints === null
        ? null
        : POINTS.has(raw.effectivePoints)
          ? raw.effectivePoints
          : (() => {
              throw invalid("snapshot effective points are invalid");
            })();
    if (children.length > 0 && effectivePoints !== null) {
      throw invalid("parent nodes cannot have effective points");
    }
    textValue(raw.description, "snapshot node description");
    textValue(raw.acceptance, "snapshot node acceptance");
    textValue(raw.evidence, "snapshot node evidence");
    nullableEntityId(raw.inputId, "snapshot node inputId");
    idArray(raw.questionIds, "snapshot node questionIds", 50);
    const node = {
      id,
      title: textValue(raw.title, "snapshot node title", { empty: false }),
      parentId,
      category: textValue(raw.category, "snapshot node category", {
        empty: false,
      }),
      state: raw.state,
      effectivePoints,
      depth: entry.depth,
      children: [],
    };
    byId.set(id, node);
    flat.push(node);
    if (flat.length > MAX_NODES) throw invalid("snapshot exceeds 10000 nodes");
    if (entry.parent) entry.parent.children.push(node);
    else roots.push(node);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      pending.push({
        value: children[index],
        parent: node,
        depth: entry.depth + 1,
      });
    }
  }

  const leafIds = new Set(
    flat.filter((node) => node.children.length === 0).map((node) => node.id),
  );
  const progress = validateProgress(snapshot.progress, project, rootId, leafIds);
  return { project, rootId, roots, flat, byId, leafIds, progress };
}

function pointsValue(value, name) {
  if (value !== null && !POINTS.has(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function scheduleInput(value) {
  const checked = openDataObject(value, "schedule input");
  const allowed = [
    "snapshot",
    "history",
    "workloads",
    "generatedAt",
    "pointsPerDay",
    "calendar",
    "timeZone",
    "calendarSchedule",
  ];
  if (
    Object.keys(checked).some((key) => !allowed.includes(key)) ||
    ["snapshot", "history", "workloads", "generatedAt"].some(
      (key) => !Object.hasOwn(checked, key),
    )
  ) {
    throw invalid(
      invalidKeysMessage(
        "schedule input",
        Object.keys(checked),
        ["snapshot", "history", "workloads", "generatedAt"],
        allowed.slice(4),
      ),
    );
  }
  const calendarExplicit = Object.hasOwn(checked, "calendar");
  const calendarMode = calendarExplicit
    ? calendarValue(checked.calendar)
    : "continuous";
  const hasTimeZoneProperty = Object.hasOwn(checked, "timeZone");
  const hasTimeZone = hasTimeZoneProperty && checked.timeZone !== null;
  const hasPointsPerDay = Object.hasOwn(checked, "pointsPerDay");
  const hasCalendarSchedule = Object.hasOwn(checked, "calendarSchedule");
  if (calendarMode === "continuous" && hasTimeZone) {
    throw invalid("timeZone cannot be used with the continuous calendar");
  }
  if (calendarMode === "custom") {
    if (!hasCalendarSchedule || checked.calendarSchedule === null) {
      throw invalid("calendarSchedule is required with the custom calendar");
    }
    if (hasTimeZoneProperty) {
      throw invalid("timeZone cannot be used with the custom calendar");
    }
    if (hasPointsPerDay) {
      throw invalid("pointsPerDay cannot be used with the custom calendar");
    }
  } else if (hasCalendarSchedule) {
    throw invalid("calendarSchedule can only be used with the custom calendar");
  }
  return {
    ...checked,
    pointsPerDay: hasPointsPerDay ? checked.pointsPerDay : null,
    calendarMode,
    calendarExplicit,
    hasTimeZone,
  };
}

function workloadMap(value, leafIds) {
  const result = new Map();
  const add = (nodeIdValue, points, name) => {
    const nodeId = entityId(nodeIdValue, `${name}.nodeId`);
    if (!leafIds.has(nodeId)) throw invalid(`${name}.nodeId is not a leaf`);
    if (result.has(nodeId)) throw invalid("workloads contain duplicate node IDs");
    result.set(nodeId, pointsValue(points, `${name}.effectivePoints`));
  };

  if (Array.isArray(value)) {
    const entries = dataArray(value, "workloads", MAX_NODES);
    entries.forEach((entry, index) => {
      const name = `workloads[${index}]`;
      const checked = openDataObject(entry, name);
      if (
        Object.keys(checked).some((key) => !WORKLOAD_KEYS.includes(key)) ||
        !Object.hasOwn(checked, "nodeId") ||
        !Object.hasOwn(checked, "effectivePoints")
      ) {
        throw invalid(
          invalidKeysMessage(
            name,
            Object.keys(checked),
            ["nodeId", "effectivePoints"],
            ["proposal", "confirmed"],
          ),
        );
      }
      add(checked.nodeId, checked.effectivePoints, name);
    });
    return result;
  }

  if (value instanceof Map && Object.getPrototypeOf(value) === Map.prototype) {
    if (value.size > MAX_NODES) throw invalid("workloads is too large");
    for (const [nodeId, entry] of value) {
      if (entry !== null && typeof entry === "object") {
        const checked = openDataObject(entry, `workloads[${String(nodeId)}]`);
        if (!Object.hasOwn(checked, "effectivePoints")) {
          throw invalid("workload entry is missing effectivePoints");
        }
        add(nodeId, checked.effectivePoints, `workloads[${String(nodeId)}]`);
      } else {
        add(nodeId, entry, `workloads[${String(nodeId)}]`);
      }
    }
    return result;
  }

  const object = openDataObject(value, "workloads");
  const entries = Object.entries(object);
  if (entries.length > MAX_NODES) throw invalid("workloads is too large");
  for (const [nodeId, entry] of entries) {
    if (entry !== null && typeof entry === "object") {
      const checked = openDataObject(entry, `workloads.${nodeId}`);
      if (!Object.hasOwn(checked, "effectivePoints")) {
        throw invalid("workload entry is missing effectivePoints");
      }
      add(nodeId, checked.effectivePoints, `workloads.${nodeId}`);
    } else {
      add(nodeId, entry, `workloads.${nodeId}`);
    }
  }
  return result;
}

function transitionState(record, nextState, at) {
  if (!STATES.has(nextState)) throw invalid("history contains an invalid state");
  if (record.state === nextState) return;
  if (nextState === "in_progress") {
    if (record.roundStart === null) record.roundStart = at;
  } else if (["done", "planned", "cancelled"].includes(nextState)) {
    if (nextState === "done") {
      record.lastDoneAt = at;
      record.lastDoneStart = record.roundStart;
    }
    record.roundStart = null;
  }
  record.state = nextState;
}

function validateHistory(value, projectRevision, currentNodes) {
  const values = dataArray(value, "history");
  if (values.length !== projectRevision) {
    throw invalid("history does not cover the snapshot revision");
  }
  const records = new Map();
  const entries = values.map((entry, index) => {
    const checked = dataObject(entry, HISTORY_KEYS, `history[${index}]`);
    const revision = safeInteger(checked.revision, `history[${index}].revision`, {
      zero: false,
    });
    if (revision !== index + 1) {
      throw invalid("history revisions must be complete and ordered");
    }
    textValue(checked.actor, `history[${index}].actor`);
    textValue(checked.reason, `history[${index}].reason`);
    const createdAt = utcMilliseconds(
      checked.createdAt,
      `history[${index}].createdAt`,
    );
    const changes = dataArray(
      checked.changes,
      `history[${index}].changes`,
      1000,
    );
    for (let changeIndex = 0; changeIndex < changes.length; changeIndex += 1) {
      const change = openDataObject(
        changes[changeIndex],
        `history[${index}].changes[${changeIndex}]`,
      );
      if (change.op === "node.add") {
        const id = entityId(change.id, "history node id");
        if (records.has(id)) throw invalid("history adds a node more than once");
        const record = {
          state: null,
          roundStart: null,
          lastDoneAt: null,
          lastDoneStart: null,
        };
        records.set(id, record);
        transitionState(record, change.state ?? "planned", createdAt);
      } else if (change.op === "node.update") {
        const id = entityId(change.id, "history node id");
        const patch = openDataObject(change.patch, "history node patch");
        if (Object.hasOwn(patch, "state")) {
          const record = records.get(id);
          if (!record) throw invalid("history updates a node before it is added");
          transitionState(record, patch.state, createdAt);
        }
      }
    }
    return { revision, createdAt };
  });

  for (const node of currentNodes) {
    const record = records.get(node.id);
    if (!record || record.state !== node.state) {
      throw invalid("history node states do not match the snapshot");
    }
  }
  return { entries, records, createdAt: entries[0].createdAt };
}

function calendarValue(value) {
  if (typeof value !== "string" || !CALENDARS.has(value)) {
    throw invalid('calendar must be "workweek", "continuous", or "custom"');
  }
  return value;
}

function reportInstant(value, name, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  const source = textValue(value, name, { empty: false });
  if (!/^\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2})$/.test(source)) {
    throw invalid(`${name} must be an ISO timestamp with an offset`);
  }
  const milliseconds = Date.parse(source);
  if (!Number.isSafeInteger(milliseconds)) {
    throw invalid(`${name} must be a valid timestamp`);
  }
  return milliseconds;
}

function nullableOwner(value, name) {
  if (value === null) return null;
  return textValue(value, name, { empty: false });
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

function reportWaitsFor(value, name) {
  const ids = idArray(value, name);
  const sorted = [...ids].sort(compareCodePoints);
  if (ids.some((id, index) => id !== sorted[index])) {
    throw invalid(`${name} must be sorted`);
  }
  return ids;
}

function validateCalendarSchedule(value, snapshot, generatedAt, points) {
  const report = dataObject(value, CALENDAR_REPORT_KEYS, "calendarSchedule");
  if (report.contract !== "pm.calendar-schedule" || report.version !== 1) {
    throw invalid("calendarSchedule contract is not supported");
  }
  if (report.projectId !== snapshot.project.id || report.revision !== snapshot.project.revision) {
    throw invalid("calendarSchedule project or revision does not match the snapshot");
  }
  if (report.rootId !== null) {
    throw invalid("calendarSchedule rootId must be null");
  }
  if (report.generatedAt !== new Date(generatedAt).toISOString()) {
    throw invalid("calendarSchedule generatedAt does not match generatedAt");
  }
  if (report.calendar !== "custom") {
    throw invalid("calendarSchedule calendar must be custom");
  }
  if (typeof report.calendarDigest !== "string" || !/^[0-9a-f]{64}$/.test(report.calendarDigest)) {
    throw invalid("calendarSchedule calendarDigest is invalid");
  }
  const timeZone = createWorkCalendar(timeZoneValue(report.timeZone)).timeZone;
  const workers = safeInteger(report.workers, "calendarSchedule.workers", { zero: false });
  if (workers > 64) throw invalid("calendarSchedule.workers is invalid");
  const pointsPerDay = validatePointsPerDay(report.pointsPerDay);
  if (![null, "explicit"].includes(report.velocitySource)) {
    throw invalid("calendarSchedule velocitySource is invalid");
  }
  if ((pointsPerDay === null) !== (report.velocitySource === null)) {
    throw invalid("calendarSchedule velocity does not match its source");
  }

  const byId = new Map();
  const tasks = dataArray(report.tasks, "calendarSchedule.tasks", MAX_NODES).map((value, index) => {
    const name = `calendarSchedule.tasks[${index}]`;
    const task = dataObject(value, CALENDAR_TASK_KEYS, name);
    const id = entityId(task.id, `${name}.id`);
    if (byId.has(id)) throw invalid("calendarSchedule contains duplicate task IDs");
    if (!["planned", "in_progress"].includes(task.state)) {
      throw invalid(`${name}.state is invalid`);
    }
    const start = reportInstant(task.start, `${name}.start`);
    const end = reportInstant(task.end, `${name}.end`);
    if (end < start) throw invalid(`${name} ends before it starts`);
    const workMinutes = task.workMinutes;
    if (typeof workMinutes !== "number" || !Number.isFinite(workMinutes) || workMinutes <= 0) {
      throw invalid(`${name}.workMinutes is invalid`);
    }
    createWorkCalendar(timeZoneValue(task.timeZone));
    const entry = {
      id,
      title: textValue(task.title, `${name}.title`, { empty: false }),
      state: task.state,
      owner: nullableOwner(task.owner, `${name}.owner`),
      points: pointsValue(task.points, `${name}.points`),
      timeZone: task.timeZone,
      workMinutes,
      start,
      end,
      waitsFor: reportWaitsFor(task.waitsFor, `${name}.waitsFor`),
    };
    byId.set(id, { kind: "task", entry });
    return entry;
  });
  const unscheduled = dataArray(
    report.unscheduled,
    "calendarSchedule.unscheduled",
    MAX_NODES,
  ).map((value, index) => {
    const name = `calendarSchedule.unscheduled[${index}]`;
    const item = dataObject(value, CALENDAR_UNSCHEDULED_KEYS, name);
    const id = entityId(item.id, `${name}.id`);
    if (byId.has(id)) throw invalid("calendarSchedule contains duplicate task IDs");
    if (!["planned", "in_progress", "blocked"].includes(item.state)) {
      throw invalid(`${name}.state is invalid`);
    }
    if (!CALENDAR_UNSCHEDULED_REASONS.has(item.reason)) {
      throw invalid(`${name}.reason is invalid`);
    }
    const entry = {
      id,
      title: textValue(item.title, `${name}.title`, { empty: false }),
      state: item.state,
      owner: nullableOwner(item.owner, `${name}.owner`),
      points: pointsValue(item.points, `${name}.points`),
      reason: item.reason,
      waitsFor: reportWaitsFor(item.waitsFor, `${name}.waitsFor`),
    };
    byId.set(id, { kind: "unscheduled", entry });
    return entry;
  });

  for (const node of snapshot.flat) {
    if (node.children.length > 0) continue;
    const reported = byId.get(node.id);
    if (["done", "cancelled"].includes(node.state)) {
      if (reported) throw invalid("calendarSchedule includes a closed task");
      continue;
    }
    if (!reported) throw invalid("calendarSchedule does not cover every open leaf");
    const entry = reported.entry;
    if (entry.title !== node.title || entry.state !== node.state || entry.points !== points.get(node.id)) {
      throw invalid("calendarSchedule task does not match the snapshot");
    }
    if (node.state === "blocked" && (reported.kind !== "unscheduled" || entry.reason !== "blocked")) {
      throw invalid("calendarSchedule blocked task is invalid");
    }
  }
  if (
    snapshot.rootId === null &&
    [...byId.keys()].some((id) => !snapshot.leafIds.has(id))
  ) {
    throw invalid("calendarSchedule contains an unknown task");
  }
  const finishAt = reportInstant(report.finishAt, "calendarSchedule.finishAt", { nullable: true });
  const maximumEnd = tasks.reduce((maximum, task) => Math.max(maximum, task.end), -Infinity);
  const expectedFinish = Number.isFinite(maximumEnd) ? maximumEnd : null;
  if (finishAt !== expectedFinish) {
    throw invalid("calendarSchedule finishAt does not match its tasks");
  }
  return {
    calendarDigest: report.calendarDigest,
    timeZone,
    workers,
    pointsPerDay,
    velocitySource: report.velocitySource,
    finishAt,
    tasks,
    unscheduled,
    byId,
  };
}

function timeZoneValue(value) {
  if (typeof value !== "string") {
    throw invalid("timeZone must be a valid IANA time zone name");
  }
  return value;
}

function validatePointsPerDay(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1000) {
    throw invalid("pointsPerDay must be a positive number no greater than 1000");
  }
  const rounded = Math.round(value * 1000) / 1000;
  if (Math.abs(rounded - value) > Number.EPSILON * Math.max(1, Math.abs(value)) * 4) {
    throw invalid("pointsPerDay must have at most three decimal places");
  }
  return value;
}

function checkedPointSum(total, value) {
  const next = total + value;
  if (!Number.isSafeInteger(next)) {
    throw invalid("workload total exceeds the safe integer range");
  }
  return next;
}

function addDuration(
  cursor,
  points,
  pointsPerDay,
  dayMilliseconds,
  continuous,
) {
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

function modelNodes(snapshot, points, history) {
  const byId = new Map();
  const roots = [];
  const flat = [];
  for (const source of snapshot.flat) {
    const node = {
      id: source.id,
      title: source.title,
      parentId: source.parentId,
      category: source.category,
      state: source.state,
      effectivePoints:
        source.children.length === 0 ? points.get(source.id) : null,
      depth: source.depth,
      start: null,
      end: null,
      startType: null,
      endType: null,
      estimated: false,
      completionOnly: false,
      unscheduledReason: null,
      unscheduledDescendants: 0,
      children: [],
    };
    byId.set(node.id, node);
    flat.push(node);
    const parent = source.parentId === null ? null : byId.get(source.parentId);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  for (const node of flat) {
    if (node.children.length > 0) continue;
    const stateRecord = history.records.get(node.id);
    if (node.state === "done") {
      node.start = stateRecord.lastDoneStart;
      node.end = stateRecord.lastDoneAt;
      node.startType = node.start === null ? null : "actual";
      node.endType = "actual";
      node.completionOnly = node.start === null;
    } else if (node.state === "in_progress") {
      node.start = stateRecord.roundStart;
      node.startType = "actual";
    } else if (node.state === "blocked") {
      node.unscheduledReason = "blocked";
    } else if (node.state === "cancelled") {
      node.unscheduledReason = "cancelled";
    }
  }
  return { roots, flat, byId };
}

function aggregateParents(flat) {
  for (let index = flat.length - 1; index >= 0; index -= 1) {
    const node = flat[index];
    if (node.children.length === 0) {
      node.estimated =
        node.startType === "estimated" || node.endType === "estimated";
      node.completionOnly = node.start === null && node.end !== null;
      node.unscheduledDescendants = node.unscheduledReason === null ? 0 : 1;
      continue;
    }
    let start = null;
    let startType = null;
    let end = null;
    let endType = null;
    let estimated = false;
    let unscheduledDescendants = 0;
    for (const child of node.children) {
      if (child.start !== null && (start === null || child.start < start)) {
        start = child.start;
        startType = child.startType;
      } else if (
        child.start !== null &&
        child.start === start &&
        child.startType === "estimated"
      ) {
        startType = "estimated";
      }
      if (child.end !== null && (end === null || child.end > end)) {
        end = child.end;
        endType = child.endType;
      } else if (
        child.end !== null &&
        child.end === end &&
        child.endType === "estimated"
      ) {
        endType = "estimated";
      }
      estimated ||= child.estimated;
      unscheduledDescendants += child.unscheduledDescendants;
    }
    node.start = start;
    node.end = end;
    node.startType = startType;
    node.endType = endType;
    node.estimated = estimated;
    node.completionOnly = start === null && end !== null;
    node.unscheduledDescendants = unscheduledDescendants;
  }
}

function summarize(flat) {
  const summary = {
    rows: flat.length,
    tasks: 0,
    estimated: 0,
    actual: 0,
    unscheduled: 0,
    blocked: 0,
    cancelled: 0,
    unestimable: 0,
  };
  for (const node of flat) {
    if (node.children.length > 0) continue;
    summary.tasks += 1;
    if (node.estimated) summary.estimated += 1;
    if (node.state === "done" && node.end !== null) summary.actual += 1;
    if (node.unscheduledReason !== null) {
      summary.unscheduled += 1;
      if (node.unscheduledReason === "blocked") summary.blocked += 1;
      else if (node.unscheduledReason === "cancelled") summary.cancelled += 1;
      else summary.unestimable += 1;
    }
  }
  return summary;
}

function flatten(nodes) {
  const flat = [];
  const pending = [...nodes].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    flat.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      pending.push(node.children[index]);
    }
  }
  return flat;
}

function cloneSubtree(root) {
  const rootClone = { ...root, depth: 0, children: [] };
  const pending = [{ source: root, target: rootClone }];
  while (pending.length > 0) {
    const { source, target } = pending.pop();
    for (const child of source.children) {
      const clone = {
        ...child,
        depth: child.depth - root.depth,
        children: [],
      };
      target.children.push(clone);
      pending.push({ source: child, target: clone });
    }
  }
  return rootClone;
}

export function buildSchedule(value) {
  const input = scheduleInput(value);
  const snapshot = validateSnapshot(input.snapshot);
  const generatedAt = utcMilliseconds(input.generatedAt, "generatedAt");
  const override = validatePointsPerDay(input.pointsPerDay);
  const workCalendar =
    input.calendarMode === "workweek"
      ? createWorkCalendar(
          input.hasTimeZone
            ? timeZoneValue(input.timeZone)
            : systemTimeZone(),
        )
      : null;
  if (
    input.calendarMode === "workweek" &&
    generatedAt < MIN_WORKWEEK_GENERATED_MS
  ) {
    throw invalid(
      "generatedAt must be on or after 1973-01-01T00:00:00.000Z for workweek",
    );
  }
  const outputTimeZone =
    input.calendarMode === "continuous"
      ? "UTC"
      : input.calendarMode === "workweek"
        ? workCalendar.timeZone
        : null;
  const history = validateHistory(
    input.history,
    snapshot.project.revision,
    snapshot.flat,
  );
  const workloadPoints = workloadMap(input.workloads, snapshot.leafIds);
  const points = new Map();
  for (const node of snapshot.flat) {
    if (node.children.length > 0) continue;
    const workloadPoint = workloadPoints.has(node.id)
      ? workloadPoints.get(node.id)
      : node.effectivePoints;
    if (
      workloadPoints.has(node.id) &&
      workloadPoint !== node.effectivePoints
    ) {
      throw invalid("workload points do not match the snapshot");
    }
    points.set(node.id, workloadPoint);
  }

  let completedLeaves = 0;
  let completedPoints = 0;
  for (const node of snapshot.flat) {
    if (node.children.length === 0 && node.state === "done") {
      completedLeaves += 1;
      const point = points.get(node.id);
      if (point !== null) completedPoints = checkedPointSum(completedPoints, point);
    }
  }
  const elapsedDays = Math.max(1, (generatedAt - history.createdAt) / DAY_MS);
  const automaticCalendarVelocity =
    completedLeaves === 0
      ? 0
      : completedPoints === 0
        ? null
        : completedPoints / elapsedDays;
  const automatic =
    automaticCalendarVelocity === null
      ? null
      : automaticCalendarVelocity *
        (input.calendarMode === "workweek" ? 7 / 5 : 1);
  const calendarReport =
    input.calendarMode === "custom"
      ? validateCalendarSchedule(input.calendarSchedule, snapshot, generatedAt, points)
      : null;
  const pointsPerDay = calendarReport
    ? calendarReport.pointsPerDay
    : override ?? automatic;
  const velocitySource = calendarReport
    ? calendarReport.velocitySource
    : override !== null
      ? "specified"
      : automatic === null
        ? "unavailable"
        : "automatic";
  const effectiveVelocity =
    pointsPerDay !== null && Number.isFinite(pointsPerDay) && pointsPerDay > 0
      ? pointsPerDay
      : null;

  const model = modelNodes(snapshot, points, history);
  const schedulable = [
    ...model.flat.filter(
      (node) => node.children.length === 0 && node.state === "in_progress",
    ),
    ...model.flat.filter(
      (node) => node.children.length === 0 && node.state === "planned",
    ),
  ];
  const continuous = input.calendarMode === "continuous";
  let finishAt = null;
  if (calendarReport) {
    for (const node of model.flat) {
      if (node.children.length > 0 || ["done", "cancelled"].includes(node.state)) continue;
      const reported = calendarReport.byId.get(node.id);
      if (reported.kind === "unscheduled") {
        if (node.state !== "blocked") node.unscheduledReason = reported.entry.reason;
        continue;
      }
      if (node.state === "planned") {
        node.start = reported.entry.start;
        node.startType = "estimated";
      }
      node.end = reported.entry.end;
      node.endType = "estimated";
      node.estimated = true;
    }
    finishAt = model.flat.reduce(
      (maximum, node) =>
        node.children.length === 0 && node.endType === "estimated"
          ? Math.max(maximum ?? -Infinity, node.end)
          : maximum,
      null,
    );
  } else {
    const dayMilliseconds = continuous ? DAY_MS : workCalendar.dayMilliseconds;
    let cursor = continuous
      ? generatedAt
      : workCalendar.toWorkMilliseconds(generatedAt);
    for (const node of schedulable) {
      if (node.effectivePoints === null) {
        node.unscheduledReason = "missing_points";
        continue;
      }
      if (effectiveVelocity === null) {
        node.unscheduledReason = "no_velocity";
        continue;
      }
      const endCursor = addDuration(
        cursor,
        node.effectivePoints,
        effectiveVelocity,
        dayMilliseconds,
        continuous,
      );
      if (node.state === "planned") {
        node.start = continuous
          ? cursor
          : workCalendar.toEpochMilliseconds(cursor, "start");
        node.startType = "estimated";
      }
      node.end = continuous
        ? endCursor
        : workCalendar.toEpochMilliseconds(endCursor, "end");
      node.endType = "estimated";
      node.estimated = true;
      cursor = endCursor;
      finishAt = node.end;
    }
  }
  aggregateParents(model.flat);
  const summary = summarize(model.flat);

  return {
    contract: "pm.gantt-schedule",
    version: 1,
    project: {
      ...snapshot.project,
      createdAt: history.createdAt,
    },
    rootId: snapshot.rootId,
    generatedAt,
    ...(input.calendarExplicit
      ? input.calendarMode === "custom"
        ? {
            calendar: "custom",
            timeZone: calendarReport.timeZone,
            calendarDigest: calendarReport.calendarDigest,
          }
        : { calendar: input.calendarMode, timeZone: outputTimeZone }
      : {}),
    progress: snapshot.progress,
    velocity: {
      pointsPerDay,
      source: velocitySource,
      completedPoints,
      elapsedDays,
    },
    forecast: {
      finishAt,
      unscheduled: summary.unscheduled,
    },
    summary,
    nodes: model.roots,
  };
}

export function selectScheduleRoot(schedule, options) {
  const checked = dataObject(options, ["rootId", "progress"], "selection options");
  const rootId = entityId(checked.rootId, "rootId");
  if (
    schedule === null ||
    typeof schedule !== "object" ||
    schedule.contract !== "pm.gantt-schedule" ||
    schedule.version !== 1 ||
    !Array.isArray(schedule.nodes)
  ) {
    throw invalid("schedule contract is not supported");
  }
  let found = null;
  const pending = [...schedule.nodes];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node.id === rootId) {
      found = node;
      break;
    }
    for (const child of node.children) pending.push(child);
  }
  if (!found) throw codedError("NOT_FOUND", "root node was not found");
  const root = cloneSubtree(found);
  const flat = flatten([root]);
  const leafIds = new Set(
    flat.filter((node) => node.children.length === 0).map((node) => node.id),
  );
  const progress = validateProgress(
    checked.progress,
    schedule.project,
    rootId,
    leafIds,
  );
  const forecast =
    schedule.calendar === "custom"
      ? {
          ...schedule.forecast,
          finishAt: flat.reduce(
            (maximum, node) =>
              node.children.length === 0 && node.endType === "estimated"
                ? Math.max(maximum ?? -Infinity, node.end)
                : maximum,
            null,
          ),
        }
      : schedule.forecast;
  return {
    ...schedule,
    rootId,
    progress,
    forecast,
    summary: summarize(flat),
    nodes: [root],
  };
}
