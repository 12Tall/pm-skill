import { createHash } from "node:crypto";
import {
  applyConstraintChange,
  ensureConstraintExtension,
} from "./constraint-store.js";

const PREFIX = "pm_project_error_";
const TABLES = Object.freeze({
  schema: `${PREFIX}schema`,
  patterns: `${PREFIX}patterns`,
  links: `${PREFIX}links`,
});
const OBJECTS = new Set(Object.values(TABLES));
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const CATEGORIES = new Set([
  "test_ci_failure",
  "review_bug",
  "runtime_tool_error",
]);
const LINK_KINDS = new Set(["review", "commit", "node", "ci"]);
const EXPECTED_COLUMNS = new Map([
  [TABLES.schema, ["id", "version"]],
  [TABLES.patterns, [
    "id", "category", "signature", "signature_key", "first_seen_at", "last_seen_at",
    "count", "recurring", "prevention", "constraint_id", "created_revision",
    "updated_revision",
  ]],
  [TABLES.links, ["pattern_id", "kind", "target_id", "position"]],
]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidState(message = "error pattern extension is invalid") {
  return codedError("INVALID_STATE", message);
}

function invalidArgument(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function identifierKey(value) {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    result += code >= 65 && code <= 90
      ? String.fromCharCode(code + 32)
      : value[index];
  }
  return result;
}

function signatureKey(value) {
  return value.trim().toLowerCase();
}

function validId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function validTargetId(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validRevision(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validIsoTimestamp(value) {
  return typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) &&
    Number.isFinite(Date.parse(value));
}

function normalizeTimestamp(value) {
  if (!validIsoTimestamp(value)) throw invalidArgument("occurredAt must be an ISO timestamp");
  return new Date(value).toISOString();
}

function extensionObjects(db) {
  return db.prepare(`
    SELECT name, type
    FROM sqlite_master
    WHERE type IN ('table', 'view', 'trigger', 'index')
    ORDER BY name ASC
  `).all().map((row) => ({ ...row, key: identifierKey(row.name) }))
    .filter((row) => row.key.startsWith(PREFIX));
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_xinfo(${table})`).all();
}

function exactColumns(db, table, expected) {
  const columns = tableColumns(db, table);
  return columns.length === expected.length && columns.every(
    (column, index) => column.name === expected[index] && column.hidden === 0,
  );
}

function normalizedSql(sql) {
  return sql.trim().split(/\s+/u).join(" ");
}

const TABLE_SQL = new Map([
  [TABLES.schema, `CREATE TABLE ${TABLES.schema} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL CHECK (version = 1)
    )`],
  [TABLES.patterns, `CREATE TABLE ${TABLES.patterns} (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL CHECK (category IN ('test_ci_failure','review_bug','runtime_tool_error')),
      signature TEXT NOT NULL CHECK (signature <> ''),
      signature_key TEXT NOT NULL CHECK (signature_key <> ''),
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      count INTEGER NOT NULL CHECK (count >= 1),
      recurring INTEGER NOT NULL CHECK (recurring IN (0,1)),
      prevention TEXT NOT NULL DEFAULT '',
      constraint_id TEXT,
      created_revision INTEGER NOT NULL CHECK (created_revision > 0),
      updated_revision INTEGER NOT NULL CHECK (updated_revision >= created_revision),
      UNIQUE (category,signature_key)
    )`],
  [TABLES.links, `CREATE TABLE ${TABLES.links} (
      pattern_id TEXT NOT NULL REFERENCES ${TABLES.patterns}(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('review','commit','node','ci')),
      target_id TEXT NOT NULL,
      position INTEGER NOT NULL CHECK (position >= 0),
      PRIMARY KEY (pattern_id,kind,target_id),
      UNIQUE (pattern_id,position)
    )`],
]);

function requireExactTableSql(db) {
  for (const [table, expected] of TABLE_SQL) {
    const row = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(table);
    if (typeof row?.sql !== "string" || normalizedSql(row.sql) !== normalizedSql(expected)) {
      throw invalidState();
    }
  }
}

function createExtension(db) {
  for (const sql of TABLE_SQL.values()) db.exec(sql);
  db.exec(`INSERT INTO ${TABLES.schema} (id,version) VALUES (1,1)`);
}

function withSavepoint(db, action) {
  db.exec("SAVEPOINT pm_error_pattern_store");
  try {
    const result = action();
    db.exec("RELEASE SAVEPOINT pm_error_pattern_store");
    return result;
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT pm_error_pattern_store");
    db.exec("RELEASE SAVEPOINT pm_error_pattern_store");
    throw error;
  }
}

function validateRows(db) {
  const ids = new Set();
  const keys = new Set();
  for (const row of db.prepare(`SELECT * FROM ${TABLES.patterns}`).all()) {
    const key = `${row.category}\u0000${row.signature_key}`;
    if (!validId(row.id) || ids.has(row.id) || !CATEGORIES.has(row.category) ||
      typeof row.signature !== "string" || row.signature.trim().length === 0 ||
      row.signature_key !== signatureKey(row.signature) || keys.has(key) ||
      !validIsoTimestamp(row.first_seen_at) || !validIsoTimestamp(row.last_seen_at) ||
      Date.parse(row.last_seen_at) < Date.parse(row.first_seen_at) ||
      !Number.isSafeInteger(row.count) || row.count < 1 ||
      ![0, 1].includes(row.recurring) || row.recurring !== (row.count >= 2 ? 1 : 0) ||
      typeof row.prevention !== "string" ||
      (row.constraint_id !== null && !validId(row.constraint_id)) ||
      !validRevision(row.created_revision) || !validRevision(row.updated_revision) ||
      row.created_revision > row.updated_revision) throw invalidState();
    ids.add(row.id);
    keys.add(key);
  }

  const links = new Set();
  const positions = new Set();
  for (const row of db.prepare(`SELECT * FROM ${TABLES.links}`).all()) {
    const link = `${row.pattern_id}\u0000${row.kind}\u0000${row.target_id}`;
    const position = `${row.pattern_id}\u0000${row.position}`;
    if (!ids.has(row.pattern_id) || !LINK_KINDS.has(row.kind) || !validTargetId(row.target_id) ||
      !Number.isSafeInteger(row.position) || row.position < 0 || links.has(link) ||
      positions.has(position)) throw invalidState();
    links.add(link);
    positions.add(position);
  }
}

export function hasErrorPatternExtension(db) {
  const objects = extensionObjects(db);
  if (objects.length === 0) return false;
  const byKey = new Map();
  for (const object of objects) {
    if (byKey.has(object.key)) throw invalidState();
    byKey.set(object.key, object);
  }
  if (objects.length !== OBJECTS.size ||
    [...OBJECTS].some((name) => byKey.get(name)?.type !== "table") ||
    [...byKey.keys()].some((name) => !OBJECTS.has(name))) throw invalidState();
  for (const [table, columns] of EXPECTED_COLUMNS) {
    if (!exactColumns(db, table, columns)) throw invalidState();
  }
  const schemaRows = db.prepare(`SELECT id,version FROM ${TABLES.schema}`).all();
  if (schemaRows.length !== 1 || schemaRows[0].id !== 1 ||
    !Number.isSafeInteger(schemaRows[0].version)) throw invalidState();
  if (schemaRows[0].version !== 1) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "error pattern schema version is not supported",
    );
  }
  requireExactTableSql(db);
  validateRows(db);
  return true;
}

export function ensureErrorPatternExtension(db) {
  if (hasErrorPatternExtension(db)) return true;
  withSavepoint(db, () => createExtension(db));
  return true;
}

function validateEntry(entry, revision) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw invalidArgument("entry must be an object");
  }
  if (Object.hasOwn(entry, "id") && !validId(entry.id)) {
    throw invalidArgument("id is invalid");
  }
  if (!CATEGORIES.has(entry.category)) throw invalidArgument("category is invalid");
  if (typeof entry.signature !== "string" || entry.signature.trim().length === 0) {
    throw invalidArgument("signature must be a non-empty string");
  }
  if (Object.hasOwn(entry, "prevention") && typeof entry.prevention !== "string") {
    throw invalidArgument("prevention must be a string");
  }
  if (!validRevision(revision)) throw invalidArgument("revision is invalid");
  const links = entry.links ?? [];
  if (!Array.isArray(links)) throw invalidArgument("links must be an array");
  for (const link of links) {
    if (!link || typeof link !== "object" || Array.isArray(link) ||
      !LINK_KINDS.has(link.kind) || !validTargetId(link.targetId)) {
      throw invalidArgument("link is invalid");
    }
  }
  return {
    links,
    occurredAt: entry.occurredAt === undefined
      ? new Date().toISOString()
      : normalizeTimestamp(entry.occurredAt),
  };
}

function nextId(db) {
  const ids = new Set(db.prepare(`SELECT id FROM ${TABLES.patterns}`).all()
    .map((row) => row.id));
  let maximum = 0;
  for (const id of ids) {
    const match = /^ERR-(\d+)$/u.exec(id);
    if (!match) continue;
    const number = Number(match[1]);
    if (Number.isSafeInteger(number) && number > 0) maximum = Math.max(maximum, number);
  }
  let number = maximum < Number.MAX_SAFE_INTEGER ? maximum + 1 : 1;
  while (number <= Number.MAX_SAFE_INTEGER) {
    const id = `ERR-${String(number).padStart(3, "0")}`;
    if (!ids.has(id)) return id;
    number += 1;
  }
  throw codedError("CONFLICT", "no safe error pattern id is available");
}

function appendLinks(db, patternId, links) {
  const existing = new Set(db.prepare(`
    SELECT kind,target_id FROM ${TABLES.links} WHERE pattern_id = ?
  `).all(patternId).map((row) => `${row.kind}\u0000${row.target_id}`));
  let position = db.prepare(`
    SELECT COALESCE(MAX(position),-1) + 1 AS next_position
    FROM ${TABLES.links} WHERE pattern_id = ?
  `).get(patternId).next_position;
  const insert = db.prepare(`
    INSERT INTO ${TABLES.links} (pattern_id,kind,target_id,position) VALUES (?,?,?,?)
  `);
  for (const link of links) {
    const key = `${link.kind}\u0000${link.targetId}`;
    if (existing.has(key)) continue;
    insert.run(patternId, link.kind, link.targetId, position);
    existing.add(key);
    position += 1;
  }
}

function linksFor(db, patternId) {
  return db.prepare(`
    SELECT kind,target_id FROM ${TABLES.links}
    WHERE pattern_id = ?
    ORDER BY position ASC, kind COLLATE BINARY ASC, target_id COLLATE BINARY ASC
  `).all(patternId).map((row) => ({ kind: row.kind, targetId: row.target_id }));
}

function patternObject(db, row) {
  return {
    id: row.id,
    category: row.category,
    signature: row.signature,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    count: row.count,
    recurring: row.recurring === 1,
    prevention: row.prevention,
    constraintId: row.constraint_id,
    links: linksFor(db, row.id),
    createdRevision: row.created_revision,
    updatedRevision: row.updated_revision,
  };
}

export function recordErrorPattern(db, entry, revision = 1) {
  const validated = validateEntry(entry, revision);
  ensureErrorPatternExtension(db);
  return withSavepoint(db, () => {
    const key = signatureKey(entry.signature);
    const current = db.prepare(`
      SELECT * FROM ${TABLES.patterns} WHERE category = ? AND signature_key = ?
    `).get(entry.category, key);
    let id;
    if (current) {
      id = current.id;
      const prevention = typeof entry.prevention === "string" && entry.prevention.length > 0
        ? entry.prevention
        : current.prevention;
      const occurredTime = Date.parse(validated.occurredAt);
      const firstSeenAt = occurredTime < Date.parse(current.first_seen_at)
        ? validated.occurredAt
        : current.first_seen_at;
      const lastSeenAt = occurredTime > Date.parse(current.last_seen_at)
        ? validated.occurredAt
        : current.last_seen_at;
      db.prepare(`
        UPDATE ${TABLES.patterns}
        SET first_seen_at = ?, last_seen_at = ?, count = count + 1, recurring = 1,
            prevention = ?, updated_revision = ?
        WHERE id = ?
      `).run(firstSeenAt, lastSeenAt, prevention, revision, id);
    } else {
      id = entry.id ?? nextId(db);
      if (db.prepare(`SELECT 1 AS present FROM ${TABLES.patterns} WHERE id = ?`).get(id)) {
        throw codedError("CONFLICT", "error pattern id already exists");
      }
      db.prepare(`
        INSERT INTO ${TABLES.patterns} (
          id,category,signature,signature_key,first_seen_at,last_seen_at,count,recurring,
          prevention,constraint_id,created_revision,updated_revision
        ) VALUES (?,?,?,?,?,?,1,0,?,NULL,?,?)
      `).run(
        id, entry.category, entry.signature, key, validated.occurredAt, validated.occurredAt,
        entry.prevention ?? "", revision, revision,
      );
    }
    appendLinks(db, id, validated.links);
    return getErrorPattern(db, id);
  });
}

function validateFilter(filter) {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) {
    throw invalidArgument("filter must be an object");
  }
  if (Object.hasOwn(filter, "category") && !CATEGORIES.has(filter.category)) {
    throw invalidArgument("category filter is invalid");
  }
  if (Object.hasOwn(filter, "recurring") && typeof filter.recurring !== "boolean") {
    throw invalidArgument("recurring filter must be boolean");
  }
}

export function listErrorPatterns(db, filter = {}, present = true) {
  validateFilter(filter);
  if (!present) return [];
  const clauses = [];
  const parameters = [];
  if (Object.hasOwn(filter, "category")) {
    clauses.push("category = ?");
    parameters.push(filter.category);
  }
  if (Object.hasOwn(filter, "recurring")) {
    clauses.push("recurring = ?");
    parameters.push(filter.recurring ? 1 : 0);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  return db.prepare(`
    SELECT * FROM ${TABLES.patterns}
    ${where}
    ORDER BY first_seen_at ASC, id COLLATE BINARY ASC
  `).all(...parameters).map((row) => patternObject(db, row));
}

export function getErrorPattern(db, id, present = true) {
  if (!validId(id)) throw invalidArgument("id is invalid");
  if (!present) return null;
  const row = db.prepare(`SELECT * FROM ${TABLES.patterns} WHERE id = ?`).get(id);
  return row ? patternObject(db, row) : null;
}

function defaultConstraintId(patternId) {
  const candidate = `ERRC-${patternId}`;
  if (candidate.length <= 80) return candidate;
  const digest = createHash("sha256").update(candidate).digest("hex").slice(0, 16);
  return `${candidate.slice(0, 63)}-${digest}`;
}

function defaultConstraintTitle(pattern) {
  // 保留换行供派工按原规则显示，避免 NUL 等控制字符通过约束标题进入提示。
  const cleaned = pattern.signature.replace(/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, " ").trim() || pattern.id;
  return Array.from(`防范反复错误：${cleaned}`).slice(0, 200).join("").trim();
}

function validateConstraintOptions(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw invalidArgument("options must be an object");
  }
  const limits = {
    rule: 4000,
    scope: 4000,
    forbidden: 4000,
    verification: 4000,
  };
  for (const [field, maximum] of Object.entries(limits)) {
    const value = options[field];
    if (typeof value !== "string" || value.trim().length === 0 ||
      value !== value.trim() || Array.from(value).length > maximum) {
      throw invalidArgument(`${field} must be a non-empty trimmed string`);
    }
  }
  if (!validId(options.sourceInputId)) {
    throw invalidArgument("sourceInputId is invalid");
  }
  if (Object.hasOwn(options, "constraintId") && !validId(options.constraintId)) {
    throw invalidArgument("constraintId is invalid");
  }
  if (Object.hasOwn(options, "title")) {
    if (typeof options.title !== "string" || options.title.trim().length === 0 ||
      options.title !== options.title.trim() || Array.from(options.title).length > 200) {
      throw invalidArgument("title must be a non-empty trimmed string");
    }
  }
  const nodeIds = options.nodeIds ?? [];
  if (!Array.isArray(nodeIds) || nodeIds.some((id) => !validId(id)) ||
    new Set(nodeIds).size !== nodeIds.length) {
    throw invalidArgument("nodeIds must be an array of unique valid ids");
  }
  return nodeIds;
}

export function proposeConstraintFromErrorPattern(db, patternId, options, revision = 1) {
  if (!validId(patternId)) throw invalidArgument("patternId is invalid");
  if (!validRevision(revision)) throw invalidArgument("revision is invalid");
  const present = hasErrorPatternExtension(db);
  const pattern = getErrorPattern(db, patternId, present);
  if (pattern === null) throw codedError("NOT_FOUND", "error pattern was not found");
  if (!pattern.recurring) throw invalidState("error pattern is not recurring");
  if (pattern.constraintId !== null) {
    throw codedError("CONFLICT", "error pattern already has a constraint");
  }
  const nodeIds = validateConstraintOptions(options);
  const constraintId = options.constraintId ?? defaultConstraintId(patternId);
  if (!validId(constraintId)) throw invalidArgument("constraintId is invalid");
  const title = options.title ?? defaultConstraintTitle(pattern);
  if (title !== title.trim() || Array.from(title).length > 200) {
    throw invalidArgument("title is invalid");
  }

  return withSavepoint(db, () => {
    const constraintPresent = ensureConstraintExtension(db);
    applyConstraintChange(db, {
      op: "constraint.add",
      id: constraintId,
      title,
      rule: options.rule,
      scope: options.scope,
      forbidden: options.forbidden,
      verification: options.verification,
      status: "proposed",
      sourceInputId: options.sourceInputId,
      confirmedInputId: null,
      nodeIds,
    }, revision, constraintPresent);
    db.prepare(`
      UPDATE ${TABLES.patterns}
      SET constraint_id = ?, updated_revision = ?
      WHERE id = ?
    `).run(constraintId, revision, patternId);
    return {
      pattern: getErrorPattern(db, patternId),
      constraintId,
      status: "proposed",
    };
  });
}

export function linkErrorConstraint(db, patternId, constraintId, revision = 1) {
  if (!validId(patternId)) throw invalidArgument("patternId is invalid");
  if (!validId(constraintId)) throw invalidArgument("constraintId is invalid");
  if (!validRevision(revision)) throw invalidArgument("revision is invalid");
  ensureErrorPatternExtension(db);
  const result = db.prepare(`
    UPDATE ${TABLES.patterns}
    SET constraint_id = ?, updated_revision = ?
    WHERE id = ?
  `).run(constraintId, revision, patternId);
  if (result.changes === 0) throw codedError("NOT_FOUND", "error pattern was not found");
  return getErrorPattern(db, patternId);
}
