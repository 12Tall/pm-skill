import { chmodSync, lstatSync } from "node:fs";
import { join } from "node:path";

import { excerpt } from "./redact.js";
import { prepareSqliteCli } from "./sqlite-cli.js";
import { ensurePrivateDirectoryTree, stateRoot } from "./state-dir.js";

const SCHEMA_VERSION = "1";
const DEFAULT_LIMIT = 200;
const RUN_SOURCES = new Set(["run", "jobs", "queue"]);

const EMPTY_SUMMARY = Object.freeze({
  total: 0,
  ok: 0,
  failed: 0,
  byTool: [],
  byProject: [],
  byClient: [],
  first: null,
  last: null,
});

// A fresh object per call: callers may mutate the arrays.
// Idempotent under concurrent writers: a column another process added first is not an error.
export function addColumnIfMissing(db, table, column, type, { assumeMissing = false } = {}) {
  if (!/^[a-z_]+$/u.test(table) || !/^[a-z_]+$/u.test(column) || !/^[A-Z]+$/u.test(type)) {
    throw new Error("invalid column definition");
  }
  if (!assumeMissing && tableColumns(db, table).has(column)) return false;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    return true;
  } catch (error) {
    if (/duplicate column name/iu.test(String(error?.message))) return false;
    throw error;
  }
}

export function emptyRunSummary() {
  return { total: 0, ok: 0, failed: 0, cost: 0, byKind: [], bySource: [], first: null, last: null };
}

function boundedText(value, maximum) {
  if (value === undefined || value === null) return null;
  return Array.from(String(value)).slice(0, maximum).join("");
}

function hasTable(db, name) {
  return db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name) !== undefined;
}

function tableColumns(db, name) {
  return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((row) => row.name));
}

function checkedSource(value) {
  if (value !== undefined && !RUN_SOURCES.has(value)) {
    throw usageError("source must be run, jobs, or queue");
  }
  return value;
}

function checkedLimit(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    const error = new Error("limit must be a non-negative safe integer");
    error.code = "INVALID_ARGUMENT";
    throw error;
  }
  return value;
}

function openReadOnly(path) {
  const { DatabaseSync } = prepareSqliteCli();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 2000");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function usageError(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

export function usageLogPath(options) {
  return join(stateRoot(options), "usage.sqlite");
}

export function openUsageLog(options = {}) {
  const env = options.env ?? process.env;
  if (env.PM_SKILL_USAGE_LOG === "0") {
    return { record: () => null, recordRun: () => null, close: () => {} };
  }
  const root = ensurePrivateDirectoryTree(stateRoot(options));
  const path = join(root, "usage.sqlite");
  // SQLite follows symlinks: refuse a symlinked (or non-regular) database or
  // sidecar so writes can never land outside the state directory.
  for (const candidate of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    let stat = null;
    try {
      stat = lstatSync(candidate);
    } catch (error) {
      if (error?.code !== "ENOENT") throw usageError("usage log path could not be inspected");
    }
    if (stat !== null && (stat.isSymbolicLink() || !stat.isFile())) {
      throw usageError("usage log path is unsafe");
    }
  }
  const { DatabaseSync } = prepareSqliteCli();
  const db = new DatabaseSync(path);
  let closed = false;

  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 2000");
    db.exec(`
      CREATE TABLE IF NOT EXISTS pm_usage_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp_calls (
        id INTEGER PRIMARY KEY,
        ts TEXT NOT NULL,
        client TEXT,
        client_version TEXT,
        server_pid INTEGER NOT NULL,
        tool TEXT NOT NULL,
        capability TEXT,
        project TEXT,
        ok INTEGER NOT NULL,
        error_code TEXT,
        duration_ms INTEGER NOT NULL,
        args_excerpt TEXT NOT NULL,
        result_excerpt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mcp_calls_ts ON mcp_calls(ts);
      CREATE TABLE IF NOT EXISTS headless_runs (
        id INTEGER PRIMARY KEY,
        ts TEXT NOT NULL,
        kind TEXT,
        via TEXT,
        model TEXT,
        effort TEXT,
        mode TEXT,
        node TEXT,
        project TEXT,
        ok INTEGER NOT NULL,
        reason TEXT,
        exit_code INTEGER,
        signal TEXT,
        duration_ms INTEGER NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cost REAL,
        prompt_excerpt TEXT NOT NULL,
        output_excerpt TEXT NOT NULL,
        source TEXT,
        job_name TEXT
      );
      CREATE INDEX IF NOT EXISTS headless_runs_ts ON headless_runs(ts);
    `);
    db.prepare(
      "INSERT OR IGNORE INTO pm_usage_meta (key, value) VALUES ('schema_version', ?)",
    ).run(SCHEMA_VERSION);
    const version = db.prepare(
      "SELECT value FROM pm_usage_meta WHERE key = 'schema_version'",
    ).get()?.value;
    if (version !== SCHEMA_VERSION) {
      const error = new Error("usage log schema version is not supported");
      error.code = "UNSUPPORTED_SCHEMA_VERSION";
      throw error;
    }
    addColumnIfMissing(db, "headless_runs", "source", "TEXT");
    addColumnIfMissing(db, "headless_runs", "job_name", "TEXT");
    if ((options.platform ?? process.platform) !== "win32") chmodSync(path, 0o600);
  } catch (error) {
    db.close();
    throw error;
  }

  const insert = db.prepare(`
    INSERT INTO mcp_calls (
      ts, client, client_version, server_pid, tool, capability, project,
      ok, error_code, duration_ms, args_excerpt, result_excerpt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const trim = db.prepare(`
    DELETE FROM mcp_calls
    WHERE id < (
      SELECT id FROM mcp_calls ORDER BY id DESC LIMIT 1 OFFSET 99999
    )
  `);
  const insertRun = db.prepare(`
    INSERT INTO headless_runs (
      ts, kind, via, model, effort, mode, node, project, ok, reason,
      exit_code, signal, duration_ms, input_tokens, output_tokens, cost,
      prompt_excerpt, output_excerpt, source, job_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const trimRuns = db.prepare(`
    DELETE FROM headless_runs
    WHERE id < (
      SELECT id FROM headless_runs ORDER BY id DESC LIMIT 1 OFFSET 99999
    )
  `);

  return {
    record(entry) {
      if (closed) {
        const error = new Error("usage log is closed");
        error.code = "INVALID_STATE";
        throw error;
      }
      const result = insert.run(
        entry.ts,
        entry.client ?? null,
        entry.client_version ?? null,
        entry.server_pid,
        entry.tool,
        entry.capability ?? null,
        entry.project ?? null,
        entry.ok ? 1 : 0,
        entry.error_code ?? null,
        entry.duration_ms,
        excerpt(entry.arguments, 2048),
        excerpt(entry.result, 2048),
      );
      const id = Number(result.lastInsertRowid);
      if (id % 1000 === 0) trim.run();
      return id;
    },
    recordRun(entry) {
      if (closed) {
        const error = new Error("usage log is closed");
        error.code = "INVALID_STATE";
        throw error;
      }
      const source = checkedSource(entry.source ?? "run");
      const result = insertRun.run(
        entry.ts,
        entry.kind ?? null,
        entry.via ?? null,
        boundedText(entry.model, 200),
        entry.effort ?? null,
        entry.mode ?? null,
        entry.node ?? null,
        boundedText(entry.project, 1024),
        entry.ok ? 1 : 0,
        boundedText(entry.reason, 200),
        entry.exit_code ?? null,
        entry.signal ?? null,
        entry.duration_ms,
        entry.input_tokens ?? null,
        entry.output_tokens ?? null,
        entry.cost ?? null,
        excerpt(entry.prompt, 1024),
        excerpt(entry.output, 1024),
        source,
        boundedText(entry.job_name, 200),
      );
      const id = Number(result.lastInsertRowid);
      if (id % 1000 === 0) trimRuns.run();
      return id;
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

export function readCalls(path, {
  limit = DEFAULT_LIMIT,
  project,
  tool,
  since,
} = {}) {
  checkedLimit(limit);
  const filters = [];
  const values = [];
  if (project !== undefined) {
    filters.push("project = ?");
    values.push(project);
  }
  if (tool !== undefined) {
    filters.push("tool = ?");
    values.push(tool);
  }
  if (since !== undefined) {
    filters.push("ts >= ?");
    values.push(since);
  }
  const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
  const db = openReadOnly(path);
  try {
    return db.prepare(`
      SELECT id, ts, client, client_version, server_pid, tool, capability,
        project, ok, error_code, duration_ms, args_excerpt, result_excerpt
      FROM mcp_calls
      ${where}
      ORDER BY id DESC
      LIMIT ?
    `).all(...values, limit).map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

export function readRuns(path, {
  limit = DEFAULT_LIMIT,
  kind,
  since,
  source,
} = {}) {
  checkedLimit(limit);
  checkedSource(source);
  const filters = [];
  const values = [];
  if (kind !== undefined) {
    filters.push("kind = ?");
    values.push(kind);
  }
  if (since !== undefined) {
    filters.push("ts >= ?");
    values.push(since);
  }
  const db = openReadOnly(path);
  try {
    if (!hasTable(db, "headless_runs")) return [];
    const columns = tableColumns(db, "headless_runs");
    if (source !== undefined) {
      if (!columns.has("source")) return [];
      filters.push("source = ?");
      values.push(source);
    }
    const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
    const sourceColumn = columns.has("source") ? "source" : "NULL AS source";
    const jobNameColumn = columns.has("job_name") ? "job_name" : "NULL AS job_name";
    return db.prepare(`
      SELECT id, ts, kind, via, model, effort, mode, node, project, ok,
        reason, exit_code, signal, duration_ms, input_tokens, output_tokens,
        cost, prompt_excerpt, output_excerpt, ${sourceColumn}, ${jobNameColumn}
      FROM headless_runs
      ${where}
      ORDER BY id DESC
      LIMIT ?
    `).all(...values, limit).map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

// Optional filters match readRuns; totals always cover every matching row.
export function summarizeRuns(path, { since, kind, source } = {}) {
  checkedSource(source);
  const db = openReadOnly(path);
  try {
    if (!hasTable(db, "headless_runs")) return emptyRunSummary();
    const columns = tableColumns(db, "headless_runs");
    const sourceColumn = columns.has("source") ? "source" : "NULL";
    const filters = [];
    const values = [];
    if (since !== undefined) { filters.push("ts >= ?"); values.push(since); }
    if (kind !== undefined) { filters.push("kind = ?"); values.push(kind); }
    if (source !== undefined) { filters.push(`${sourceColumn} = ?`); values.push(source); }
    const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
    const totals = db.prepare(`
      SELECT COUNT(*) AS total,
        COALESCE(SUM(ok), 0) AS ok,
        COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failed,
        COALESCE(SUM(cost), 0) AS cost,
        MIN(ts) AS first,
        MAX(ts) AS last
      FROM headless_runs
      ${where}
    `).get(...values);
    if (totals.total === 0) return emptyRunSummary();
    return {
      total: totals.total,
      ok: totals.ok,
      failed: totals.failed,
      cost: totals.cost,
      byKind: db.prepare(`
        SELECT kind, model, COUNT(*) AS count,
          SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failed,
          AVG(duration_ms) AS avgMs,
          COALESCE(SUM(cost), 0) AS cost
        FROM headless_runs
        ${where}
        GROUP BY kind, model
        ORDER BY count DESC, kind ASC, model ASC
      `).all(...values).map((row) => ({ ...row })),
      bySource: db.prepare(`
        SELECT ${sourceColumn} AS source, COUNT(*) AS count,
          SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failed,
          COALESCE(SUM(cost), 0) AS cost
        FROM headless_runs
        ${where}
        GROUP BY ${sourceColumn}
        ORDER BY count DESC, source ASC
      `).all(...values).map((row) => ({ ...row })),
      first: totals.first,
      last: totals.last,
    };
  } finally {
    db.close();
  }
}

export function summarize(path, { since } = {}) {
  const db = openReadOnly(path);
  try {
    const where = since === undefined ? "" : "WHERE ts >= ?";
    const values = since === undefined ? [] : [since];
    const totals = db.prepare(`
      SELECT COUNT(*) AS total,
        COALESCE(SUM(ok), 0) AS ok,
        COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failed,
        MIN(ts) AS first,
        MAX(ts) AS last
      FROM mcp_calls
      ${where}
    `).get(...values);
    if (totals.total === 0) return { ...EMPTY_SUMMARY };
    return {
      total: totals.total,
      ok: totals.ok,
      failed: totals.failed,
      byTool: db.prepare(`
        SELECT tool, COUNT(*) AS count,
          SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failed,
          AVG(duration_ms) AS avgMs
        FROM mcp_calls
        ${where}
        GROUP BY tool
        ORDER BY count DESC, tool ASC
      `).all(...values).map((row) => ({ ...row })),
      byProject: db.prepare(`
        SELECT project, COUNT(*) AS count
        FROM mcp_calls
        ${where}
        GROUP BY project
        ORDER BY count DESC, project ASC
      `).all(...values).map((row) => ({ ...row })),
      byClient: db.prepare(`
        SELECT client, COUNT(*) AS count
        FROM mcp_calls
        ${where}
        GROUP BY client
        ORDER BY count DESC, client ASC
      `).all(...values).map((row) => ({ ...row })),
      first: totals.first,
      last: totals.last,
    };
  } finally {
    db.close();
  }
}

