import { existsSync } from "node:fs";
import { createServer } from "node:http";

import { APP_CSS, APP_JS, PAGE, sinceForWindow } from "./monitor-page.js";
import { prepareSqliteCli } from "./sqlite-cli.js";
import {
  emptyRunSummary,
  readCalls,
  readRuns,
  summarize,
  summarizeRuns,
} from "./usage-log.js";
import { scanConversations } from "./transcripts.js";

export { sinceForWindow } from "./monitor-page.js";

const EMPTY_SUMMARY = Object.freeze({
  total: 0, ok: 0, failed: 0, byTool: [], byProject: [], byClient: [], first: null, last: null,
});
const SECURITY_HEADERS = Object.freeze({
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
});
const CACHE_LIMIT = 32;
const TREND_WINDOWS = Object.freeze({
  "1h": { bucketMs: 5 * 60 * 1000, count: 12, utcDay: false },
  "24h": { bucketMs: 60 * 60 * 1000, count: 24, utcDay: false },
  "7d": { bucketMs: 24 * 60 * 60 * 1000, count: 7, utcDay: true },
});

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}
function errorPayload(code, message) { return { error: { code, message } }; }
function send(response, requestMethod, status, type, value) {
  const body = typeof value === "string" ? value : JSON.stringify(value);
  const bytes = Buffer.from(body, "utf8");
  response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Content-Length": bytes.length });
  if (requestMethod === "HEAD") response.end();
  else response.end(bytes);
}
function sendJson(response, requestMethod, status, value) {
  send(response, requestMethod, status, "application/json; charset=utf-8", value);
}
function singleValues(searchParams, allowed) {
  const values = {};
  for (const key of searchParams.keys()) {
    if (!allowed.has(key)) throw invalid(`unknown query parameter: ${key}`);
    if (Object.hasOwn(values, key)) throw invalid(`query parameter is repeated: ${key}`);
    values[key] = searchParams.get(key);
  }
  return values;
}
function boundedInteger(value, fallback, minimum, maximum, name) {
  if (value === undefined) return fallback;
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) throw invalid(`${name} must be an integer`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw invalid(`${name} must be between ${minimum} and ${maximum}`);
  }
  return number;
}
function runSource(value) {
  if (value === undefined) return undefined;
  if (!["run", "jobs", "queue"].includes(value)) throw invalid("source must be run, jobs, or queue");
  return value;
}
function timestamp(value) {
  if (value === undefined) return undefined;
  if (value.length === 0 || !Number.isFinite(Date.parse(value))) throw invalid("since must be a valid timestamp");
  return value;
}
function selectedRoots(roots, host) {
  if (host === undefined) return roots;
  if (host === "claude-code") return { claudeCode: roots.claudeCode };
  if (host === "pi") return { pi: roots.pi };
  throw invalid("host must be claude-code or pi");
}
function validHost(request) {
  const port = request.socket.localPort;
  const host = request.headers.host;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}
function rowsSummary(rows, groupKey) {
  const groups = new Map();
  let ok = 0;
  for (const row of rows) {
    if (row.ok) ok += 1;
    const key = row[groupKey] ?? null;
    const group = groups.get(key) ?? { count: 0, failed: 0, duration: 0 };
    group.count += 1;
    if (!row.ok) group.failed += 1;
    group.duration += Number(row.duration_ms) || 0;
    groups.set(key, group);
  }
  return {
    total: rows.length,
    ok,
    failed: rows.length - ok,
    groups,
    first: rows.length ? rows.at(-1).ts : null,
    last: rows.length ? rows[0].ts : null,
  };
}


function floorUtcDay(ms) {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}
function trendRows(path) {
  const { DatabaseSync } = prepareSqliteCli();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
    const calls = tables.has("mcp_calls")
      ? db.prepare("SELECT ts, ok FROM mcp_calls ORDER BY ts").all().map((row) => ({ ...row })) : [];
    const runs = tables.has("headless_runs")
      ? db.prepare("SELECT ts, ok, cost FROM headless_runs ORDER BY ts").all().map((row) => ({ ...row })) : [];
    return { calls, runs };
  } finally { db.close(); }
}
export function readTrends(path, windowName = "24h", nowMs = Date.now()) {
  if (windowName !== "all" && !Object.hasOwn(TREND_WINDOWS, windowName)) throw invalid("window must be 1h, 24h, 7d, or all");
  let rows = { calls: [], runs: [] };
  if (existsSync(path)) {
    try { rows = trendRows(path); } catch { rows = { calls: [], runs: [] }; }
  }
  const times = [...rows.calls, ...rows.runs].map((row) => Date.parse(row.ts)).filter(Number.isFinite);
  let bucketMs;
  let starts;
  if (windowName === "all") {
    bucketMs = 24 * 60 * 60 * 1000;
    if (times.length === 0) starts = [];
    else {
      // A loop, not Math.min(...times): spreading 100k+ values throws RangeError.
      let minimum = Infinity;
      let maximum = -Infinity;
      for (const time of times) {
        if (time < minimum) minimum = time;
        if (time > maximum) maximum = time;
      }
      const first = floorUtcDay(minimum);
      const last = floorUtcDay(maximum);
      const count = Math.min(90, Math.floor((last - first) / bucketMs) + 1);
      const start = last - (count - 1) * bucketMs;
      starts = Array.from({ length: count }, (_, index) => start + index * bucketMs);
    }
  } else {
    const config = TREND_WINDOWS[windowName];
    bucketMs = config.bucketMs;
    const end = config.utcDay ? floorUtcDay(nowMs) : Math.floor(nowMs / bucketMs) * bucketMs;
    starts = Array.from({ length: config.count }, (_, index) => end - (config.count - 1 - index) * bucketMs);
  }
  const buckets = starts.map((start) => ({ start: new Date(start).toISOString(), calls: 0, callsFailed: 0, runs: 0, runsFailed: 0, cost: 0 }));
  const firstStart = starts[0];
  function bucketFor(ts) {
    const time = Date.parse(ts);
    if (!Number.isFinite(time) || firstStart === undefined) return null;
    const index = Math.floor((time - firstStart) / bucketMs);
    return index >= 0 && index < buckets.length ? buckets[index] : null;
  }
  for (const row of rows.calls) {
    const bucket = bucketFor(row.ts); if (!bucket) continue;
    bucket.calls += 1; if (!row.ok) bucket.callsFailed += 1;
  }
  for (const row of rows.runs) {
    const bucket = bucketFor(row.ts); if (!bucket) continue;
    bucket.runs += 1; if (!row.ok) bucket.runsFailed += 1;
    if (Number.isFinite(Number(row.cost))) bucket.cost += Number(row.cost);
  }
  return { window: windowName, bucketMs, buckets };
}

export function createMonitorServer({ usagePath, roots, scan = scanConversations, cacheMs = 10000, now = Date.now }) {
  if (typeof cacheMs !== "number" || !Number.isFinite(cacheMs) || cacheMs < 0) throw invalid("cacheMs must be a non-negative number");
  if (typeof now !== "function") throw invalid("now must be a function");
  const conversationCache = new Map();
  function evictSettled() {
    for (const [entryKey, entry] of conversationCache) {
      if (conversationCache.size <= CACHE_LIMIT) break;
      if (entry.value !== undefined) conversationCache.delete(entryKey);
    }
  }
  return createServer(async (request, response) => {
    const method = request.method ?? "GET";
    try {
      if (!validHost(request)) { sendJson(response, method, 421, errorPayload("MISDIRECTED_REQUEST", "invalid host")); return; }
      if (method !== "GET" && method !== "HEAD") { sendJson(response, method, 405, errorPayload("METHOD_NOT_ALLOWED", "GET or HEAD required")); return; }
      let url;
      try { url = new URL(request.url ?? "/", "http://127.0.0.1"); } catch { throw invalid("request URL is invalid"); }
      if (url.pathname === "/") { singleValues(url.searchParams, new Set()); send(response, method, 200, "text/html; charset=utf-8", PAGE); return; }
      if (url.pathname === "/app.js") { singleValues(url.searchParams, new Set()); send(response, method, 200, "text/javascript; charset=utf-8", APP_JS); return; }
      if (url.pathname === "/app.css") { singleValues(url.searchParams, new Set()); send(response, method, 200, "text/css; charset=utf-8", APP_CSS); return; }
      if (url.pathname === "/api/summary") {
        const query = singleValues(url.searchParams, new Set(["runs", "kind", "source", "since"]));
        const since = timestamp(query.since);
        // Totals come from SQL over every matching row; only the listed runs are limited.
        const summary = existsSync(usagePath) ? summarize(usagePath, since === undefined ? {} : { since }) : { ...EMPTY_SUMMARY };
        if (query.runs === undefined) {
          if (query.kind !== undefined || query.source !== undefined) throw invalid("kind and source require runs");
          sendJson(response, method, 200, summary); return;
        }
        const options = { limit: boundedInteger(query.runs, 100, 1, 1000, "runs") };
        if (query.kind !== undefined) options.kind = query.kind;
        const source = runSource(query.source); if (source !== undefined) options.source = source;
        if (since !== undefined) options.since = since;
        const runs = existsSync(usagePath) ? readRuns(usagePath, options) : [];
        const filters = { ...(since === undefined ? {} : { since }), ...(query.kind === undefined ? {} : { kind: query.kind }), ...(source === undefined ? {} : { source }) };
        const headless = { summary: existsSync(usagePath) ? summarizeRuns(usagePath, filters) : emptyRunSummary(), runs };
        sendJson(response, method, 200, { ...summary, headless }); return;
      }
      if (url.pathname === "/api/calls") {
        const query = singleValues(url.searchParams, new Set(["limit", "tool", "project", "since"]));
        const options = { limit: boundedInteger(query.limit, 100, 1, 1000, "limit") };
        if (query.tool !== undefined) options.tool = query.tool;
        if (query.project !== undefined) options.project = query.project;
        const since = timestamp(query.since); if (since !== undefined) options.since = since;
        sendJson(response, method, 200, { calls: existsSync(usagePath) ? readCalls(usagePath, options) : [] }); return;
      }
      if (url.pathname === "/api/runs") {
        const query = singleValues(url.searchParams, new Set(["limit", "kind", "since", "source"]));
        const options = { limit: boundedInteger(query.limit, 100, 1, 1000, "limit") };
        if (query.kind !== undefined) options.kind = query.kind;
        const source = runSource(query.source); if (source !== undefined) options.source = source;
        const since = timestamp(query.since); if (since !== undefined) options.since = since;
        const runs = existsSync(usagePath) ? readRuns(usagePath, options) : [];
        const { limit: _limit, ...filters } = options;
        const summary = existsSync(usagePath) ? summarizeRuns(usagePath, filters) : emptyRunSummary();
        sendJson(response, method, 200, { summary, runs }); return;
      }
      if (url.pathname === "/api/trends") {
        const query = singleValues(url.searchParams, new Set(["window"]));
        const windowName = query.window ?? "24h";
        sendJson(response, method, 200, readTrends(usagePath, windowName, now())); return;
      }
      if (url.pathname === "/api/conversations") {
        const query = singleValues(url.searchParams, new Set(["limit", "since", "host"]));
        const options = { roots: selectedRoots(roots, query.host), limit: boundedInteger(query.limit, 50, 1, 500, "limit"), since: timestamp(query.since) ?? null };
        const key = JSON.stringify([query.host ?? null, options.since, options.limit]);
        const currentTime = now();
        for (const [entryKey, entry] of conversationCache) if (entry.value !== undefined && currentTime - entry.created >= cacheMs) conversationCache.delete(entryKey);
        let cached = conversationCache.get(key);
        if (cached === undefined || (cached.value !== undefined && currentTime - cached.created >= cacheMs)) {
          const pending = Promise.resolve().then(() => scan(options));
          cached = { created: currentTime, pending };
          conversationCache.delete(key); conversationCache.set(key, cached); evictSettled();
          pending.then((value) => { if (conversationCache.get(key) === cached) { cached.value = value; evictSettled(); } }, () => { if (conversationCache.get(key) === cached) conversationCache.delete(key); });
        }
        sendJson(response, method, 200, cached.value ?? await cached.pending); return;
      }
      sendJson(response, method, 404, errorPayload("NOT_FOUND", "route not found"));
    } catch (error) {
      if (response.headersSent) { response.destroy(); return; }
      if (error?.code === "INVALID_ARGUMENT") { sendJson(response, method, 400, errorPayload("INVALID_ARGUMENT", error.message)); return; }
      sendJson(response, method, 500, errorPayload("INTERNAL_ERROR", "operation failed"));
    }
  });
}

export function startMonitorServer(options) {
  const { port = 0, ...serverOptions } = options;
  const server = createMonitorServer(serverOptions);
  return new Promise((resolve, reject) => {
    function failed(error) { server.removeListener("listening", listening); reject(error); }
    function listening() { server.removeListener("error", failed); const address = server.address(); resolve({ server, url: `http://127.0.0.1:${address.port}/` }); }
    server.once("error", failed); server.once("listening", listening); server.listen(port, "127.0.0.1");
  });
}
