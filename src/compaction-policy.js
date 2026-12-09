import { invalidKeysMessage } from "./key-errors.js";
export const MAX_COMPACTIONS = 5;

const BASELINE_TYPE = "pm-compaction-baseline";
const CHECKPOINT_CONTRACT = "pm.session-checkpoint";
const CHECKPOINT_VERSION = 1;
const CHECKPOINT_KEYS = [
  "contract",
  "version",
  "sessionId",
  "sessionFile",
  "createdAt",
  "compactions",
  "reason",
  "usage",
  "summary",
  "lastUserMessage",
  "git",
  "plan",
];
const CHECKPOINT_INPUT_KEYS = CHECKPOINT_KEYS.slice(2);
const GIT_KEYS = ["branch", "head", "changedFiles"];
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?$/;
const MAX_DEPTH = 16;
const MAX_NODES = 20_000;
const MAX_TOTAL_STRING_UNITS = 2_000_000;
const MAX_OBJECT_KEYS = 500;
const MAX_ARRAY_LENGTH = 2_000;
const MAX_SUMMARY_UNITS = 32_000;
const MAX_USER_MESSAGE_UNITS = 4_000;
const MAX_CHANGED_FILES = 200;
const MAX_PATH_UNITS = 32_000;
const MAX_REASON_UNITS = 200;

function invalid(message = "Invalid compaction policy argument") {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function fail(message) {
  throw invalid(message);
}

function guarded(operation) {
  try {
    return operation();
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw error;
    throw invalid();
  }
}

function defineData(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function snapshotData(root) {
  const holder = {};
  const active = new Set();
  const stack = [{ kind: "visit", value: root, target: holder, key: "value", depth: 0 }];
  let nodes = 0;
  let stringUnits = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame.kind === "exit") {
      active.delete(frame.value);
      continue;
    }

    const { value, target, key, depth } = frame;
    nodes += 1;
    if (nodes > MAX_NODES || depth > MAX_DEPTH) fail();

    if (value === null || typeof value === "boolean") {
      defineData(target, key, value);
      continue;
    }

    if (typeof value === "string") {
      stringUnits += value.length;
      if (stringUnits > MAX_TOTAL_STRING_UNITS) fail();
      defineData(target, key, value);
      continue;
    }

    if (typeof value === "number") {
      if (!Number.isFinite(value) || Object.is(value, -0)) fail();
      defineData(target, key, value);
      continue;
    }

    if (typeof value !== "object" || active.has(value)) fail();

    const prototype = Object.getPrototypeOf(value);
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype && prototype !== null) fail();
      if (value.length > MAX_ARRAY_LENGTH) fail();

      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.some((ownKey) => typeof ownKey === "symbol")) fail();
      if (ownKeys.length !== value.length + 1 || !ownKeys.includes("length")) fail();

      const copy = [];
      defineData(target, key, copy);
      active.add(value);
      stack.push({ kind: "exit", value });
      for (let index = value.length - 1; index >= 0; index -= 1) {
        const name = String(index);
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) fail();
        stack.push({
          kind: "visit",
          value: descriptor.value,
          target: copy,
          key: name,
          depth: depth + 1,
        });
      }
      continue;
    }

    if (prototype !== Object.prototype && prototype !== null) fail();
    const ownKeys = Reflect.ownKeys(value);
    if (
      ownKeys.some((ownKey) => typeof ownKey !== "string") ||
      ownKeys.length > MAX_OBJECT_KEYS
    ) {
      fail();
    }

    const descriptors = [];
    for (const ownKey of ownKeys) {
      if (ownKey.length > 300 || ownKey.includes("\0")) fail();
      const descriptor = Object.getOwnPropertyDescriptor(value, ownKey);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) fail();
      descriptors.push([ownKey, descriptor.value]);
    }

    const copy = {};
    defineData(target, key, copy);
    active.add(value);
    stack.push({ kind: "exit", value });
    for (let index = descriptors.length - 1; index >= 0; index -= 1) {
      const [name, child] = descriptors[index];
      stack.push({ kind: "visit", value: child, target: copy, key: name, depth: depth + 1 });
    }
  }

  return holder.value;
}

function requireClosedObject(value, keys, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${name} must be an object`);
  }
  const actual = Object.keys(value);
  if (
    actual.length !== keys.length ||
    actual.some((key) => !keys.includes(key)) ||
    keys.some((key) => !Object.hasOwn(value, key))
  ) {
    fail(invalidKeysMessage(name, actual, keys));
  }
}

function requireNullableString(value, name, maxLength, { nonEmpty = true } = {}) {
  if (value === null) return;
  if (
    typeof value !== "string" ||
    value.length > maxLength ||
    value.includes("\0") ||
    (nonEmpty && value.trim().length === 0)
  ) {
    fail(`${name} is invalid`);
  }
}

function requireSessionId(value) {
  if (typeof value !== "string" || !SESSION_ID_PATTERN.test(value)) {
    fail("sessionId is invalid");
  }
}

function requireCreatedAt(value) {
  if (typeof value !== "string" || value.length > 40) fail("createdAt is invalid");
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) {
    fail("createdAt is invalid");
  }
}

function requireCompactions(value) {
  if (
    value !== null &&
    (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0))
  ) {
    fail("compactions is invalid");
  }
}

function validateGit(value) {
  if (value === null) return;
  requireClosedObject(value, GIT_KEYS, "git");
  requireNullableString(value.branch, "git.branch", 1_000);
  requireNullableString(value.head, "git.head", 1_000);
  if (!Array.isArray(value.changedFiles) || value.changedFiles.length > MAX_CHANGED_FILES) {
    fail("git.changedFiles is invalid");
  }
  for (const path of value.changedFiles) {
    requireNullableString(path, "git.changedFiles[]", MAX_PATH_UNITS);
    if (path === null) fail("git.changedFiles[] is invalid");
  }
}

function validateCheckpointUnchecked(value) {
  requireClosedObject(value, CHECKPOINT_KEYS, "checkpoint");
  if (value.contract !== CHECKPOINT_CONTRACT || value.version !== CHECKPOINT_VERSION) {
    fail("checkpoint contract is invalid");
  }

  requireSessionId(value.sessionId);
  requireNullableString(value.sessionFile, "sessionFile", MAX_PATH_UNITS);
  requireCreatedAt(value.createdAt);
  requireCompactions(value.compactions);
  requireNullableString(value.reason, "reason", MAX_REASON_UNITS);
  if (value.reason === null) fail("reason is invalid");

  if (
    value.usage !== null &&
    (typeof value.usage !== "object" || Array.isArray(value.usage))
  ) {
    fail("usage is invalid");
  }
  requireNullableString(value.summary, "summary", MAX_SUMMARY_UNITS, { nonEmpty: false });
  requireNullableString(value.lastUserMessage, "lastUserMessage", MAX_USER_MESSAGE_UNITS, {
    nonEmpty: false,
  });
  validateGit(value.git);
  return value;
}

function ownDataValue(value, key) {
  if (value === null || typeof value !== "object") return { ok: false };
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !Object.hasOwn(descriptor, "value")) return { ok: false };
  return { ok: true, value: descriptor.value };
}

function baselineValue(entry, sessionId) {
  const customType = ownDataValue(entry, "customType");
  if (!customType.ok || customType.value !== BASELINE_TYPE) return { matches: false };

  const dataDescriptor = ownDataValue(entry, "data");
  if (!dataDescriptor.ok) return { error: "compaction baseline is unreadable" };
  const data = dataDescriptor.value;
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { error: "compaction baseline is invalid" };
  }
  const prototype = Object.getPrototypeOf(data);
  if (prototype !== Object.prototype && prototype !== null) {
    return { error: "compaction baseline is invalid" };
  }
  const keys = Reflect.ownKeys(data);
  if (
    keys.length !== 2 ||
    keys.some((key) => typeof key !== "string") ||
    !keys.includes("sessionId") ||
    !keys.includes("baseline")
  ) {
    return { error: "compaction baseline is invalid" };
  }

  const storedSessionId = ownDataValue(data, "sessionId");
  const storedBaseline = ownDataValue(data, "baseline");
  if (!storedSessionId.ok || !storedBaseline.ok) {
    return { error: "compaction baseline is unreadable" };
  }
  if (typeof storedSessionId.value !== "string" || !SESSION_ID_PATTERN.test(storedSessionId.value)) {
    return { error: "compaction baseline is invalid" };
  }
  if (
    !Number.isSafeInteger(storedBaseline.value) ||
    storedBaseline.value < 0 ||
    Object.is(storedBaseline.value, -0)
  ) {
    return { error: "compaction baseline is invalid" };
  }
  if (storedSessionId.value !== sessionId) return { matches: false };
  return { matches: true, baseline: storedBaseline.value };
}

export function countCompactions(entries, sessionId) {
  try {
    if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
      return { status: "unknown", reason: "session id is unavailable" };
    }
    if (!Array.isArray(entries)) {
      return { status: "unknown", reason: "session entries are unavailable" };
    }

    let total = 0;
    let baseline = null;
    for (let index = 0; index < entries.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(entries, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, "value")) {
        return { status: "unknown", reason: "session entries are unreadable" };
      }
      const entry = descriptor.value;
      const type = ownDataValue(entry, "type");
      if (!type.ok || typeof type.value !== "string") {
        return { status: "unknown", reason: "session entries are unreadable" };
      }
      if (type.value === "compaction") total += 1;
      if (type.value !== "custom") continue;

      const candidate = baselineValue(entry, sessionId);
      if (candidate.error) return { status: "unknown", reason: candidate.error };
      if (!candidate.matches) continue;
      if (baseline !== null && baseline !== candidate.baseline) {
        return { status: "unknown", reason: "compaction baselines conflict" };
      }
      baseline = candidate.baseline;
    }

    const effectiveBaseline = baseline ?? 0;
    if (effectiveBaseline > total) {
      return { status: "unknown", reason: "compaction baseline exceeds entry count" };
    }
    return { status: "known", count: total - effectiveBaseline };
  } catch {
    return { status: "unknown", reason: "session entries are unreadable" };
  }
}

export function decideCompaction(countResult) {
  if (
    countResult?.status === "known" &&
    Number.isSafeInteger(countResult.count) &&
    countResult.count >= 0
  ) {
    if (countResult.count < MAX_COMPACTIONS) {
      return { action: "allow", count: countResult.count };
    }
    return { action: "deny", reason: "limit", count: countResult.count };
  }
  return { action: "deny", reason: "unknown", count: null };
}

export function createCheckpoint(input) {
  return guarded(() => {
    const copy = snapshotData(input);
    if (copy === null || typeof copy !== "object" || Array.isArray(copy)) {
      fail("checkpoint input must be an object");
    }
    const keys = Object.keys(copy);
    if (keys.some((key) => !CHECKPOINT_INPUT_KEYS.includes(key))) {
      fail(invalidKeysMessage("checkpoint input", keys, [], CHECKPOINT_INPUT_KEYS));
    }

    const checkpoint = {
      contract: CHECKPOINT_CONTRACT,
      version: CHECKPOINT_VERSION,
      sessionId: copy.sessionId,
      sessionFile: copy.sessionFile ?? null,
      createdAt: copy.createdAt,
      compactions: copy.compactions ?? null,
      reason: copy.reason,
      usage: copy.usage ?? null,
      summary: copy.summary ?? null,
      lastUserMessage: copy.lastUserMessage ?? null,
      git: copy.git ?? null,
      plan: copy.plan ?? null,
    };
    return validateCheckpointUnchecked(checkpoint);
  });
}

export function validateCheckpoint(value) {
  return guarded(() => validateCheckpointUnchecked(snapshotData(value)));
}
