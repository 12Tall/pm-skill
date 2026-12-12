import { existsSync } from "node:fs";
import { createServer } from "node:http";

import {
  emptyRunSummary,
  readCalls,
  readRuns,
  summarize,
  summarizeRuns,
} from "./usage-log.js";
import { TASK_KINDS } from "./task-models.js";
import { scanConversations } from "./transcripts.js";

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

const SECURITY_HEADERS = Object.freeze({
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
});

const KIND_OPTIONS = TASK_KINDS
  .map((kind) => `<option value="${kind}">${kind}</option>`)
  .join("");

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MCP 本机监视</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<header>
<h1>MCP 本机监视</h1>
<div class="status"><button id="pause" type="button">暂停</button><span id="refreshed">尚未刷新</span><span id="error" role="status"></span></div>
</header>
<main>
<section aria-labelledby="summary-title"><h2 id="summary-title">汇总</h2><div id="tiles" class="tiles"></div></section>
<section aria-labelledby="tools-title"><h2 id="tools-title">按工具</h2><div class="table-wrap"><table><thead><tr><th>工具</th><th>次数</th><th>失败</th><th>平均毫秒</th></tr></thead><tbody id="tools"></tbody></table></div></section>
<section aria-labelledby="calls-title"><div class="section-head"><h2 id="calls-title">最近调用</h2><label>工具筛选 <input id="tool-filter" type="search" autocomplete="off"></label></div><div class="table-wrap"><table><thead><tr><th>时间</th><th>客户端</th><th>工具</th><th>项目</th><th>成功</th><th>毫秒</th><th>参数 / 结果</th></tr></thead><tbody id="calls"></tbody></table></div></section>
<section aria-labelledby="runs-title"><div class="section-head"><h2 id="runs-title">无头派工</h2><div class="filters"><label>类型筛选 <select id="kind-filter"><option value="">全部</option>${KIND_OPTIONS}</select></label><label>来源筛选 <select id="source-filter"><option value="">全部</option><option value="run">run</option><option value="jobs">jobs</option><option value="queue">queue</option></select></label></div></div><div id="run-tiles" class="tiles"></div><div class="table-wrap"><table><thead><tr><th>时间</th><th>来源</th><th>类型</th><th>模型</th><th>强度</th><th>模式</th><th>成功</th><th>秒</th><th>费用</th><th>摘要</th></tr></thead><tbody id="runs"></tbody></table></div></section>
<section aria-labelledby="conversations-title"><div class="section-head"><h2 id="conversations-title">对话记录</h2><div class="filters"><label>时间范围 <select id="window"><option value="3600000">1小时</option><option value="86400000" selected>24小时</option><option value="604800000">7天</option><option value="">全部</option></select></label><label>宿主 <select id="host"><option value="">全部</option><option value="claude-code">Claude Code</option><option value="pi">pi</option></select></label></div></div><div class="table-wrap"><table><thead><tr><th>时间</th><th>宿主</th><th>项目</th><th>用户文本</th><th>调用</th></tr></thead><tbody id="conversations"></tbody></table></div><p id="skipped"></p></section>
</main>
<script src="/app.js" defer></script>
</body>
</html>
`;

const CACHE_LIMIT = 32;

// Floors the window start to the minute so refreshes within a minute share a cache entry.
export function sinceForWindow(nowMs, windowMs) {
  return new Date(Math.floor((nowMs - windowMs) / 60000) * 60000).toISOString();
}

const APP_JS = `"use strict";
const byId = (id) => document.getElementById(id);
let paused = false;
let timer = null;
let generation = 0;
let running = 0;
${sinceForWindow.toString()}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function element(name, text, className) {
  const node = document.createElement(name);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}

function detail(label, value) {
  const box = element("details");
  box.append(element("summary", label));
  box.append(element("pre", value ?? ""));
  return box;
}

function cell(row, value) {
  const node = element("td", value ?? "");
  row.append(node);
  return node;
}

function showSummary(summary) {
  const tiles = byId("tiles");
  clear(tiles);
  for (const [label, value] of [["总数", summary.total], ["成功", summary.ok], ["失败", summary.failed], ["最近", summary.last ?? "—"]]) {
    const tile = element("div", null, "tile");
    tile.append(element("span", label), element("strong", value));
    tiles.append(tile);
  }
  const body = byId("tools");
  clear(body);
  for (const item of summary.byTool) {
    const row = element("tr");
    cell(row, item.tool);
    cell(row, item.count);
    cell(row, item.failed);
    cell(row, Math.round(item.avgMs));
    body.append(row);
  }
}

function showCalls(calls) {
  const body = byId("calls");
  clear(body);
  for (const call of calls) {
    const row = element("tr");
    cell(row, call.ts);
    cell(row, call.client);
    cell(row, call.tool);
    cell(row, call.project);
    cell(row, call.ok ? "是" : "否");
    cell(row, call.duration_ms);
    const extra = cell(row, "");
    extra.append(detail("参数", call.args_excerpt), detail("结果", call.result_excerpt));
    body.append(row);
  }
}

function showRuns(payload) {
  const tiles = byId("run-tiles");
  clear(tiles);
  for (const [label, value] of [["总数", payload.summary.total], ["成功", payload.summary.ok], ["失败", payload.summary.failed], ["费用", payload.summary.cost]]) {
    const tile = element("div", null, "tile");
    tile.append(element("span", label), element("strong", value));
    tiles.append(tile);
  }
  const body = byId("runs");
  clear(body);
  for (const run of payload.runs) {
    const row = element("tr");
    cell(row, run.ts);
    cell(row, (run.source ?? "—") + (run.job_name ? ": " + run.job_name : ""));
    cell(row, run.kind);
    cell(row, run.model);
    cell(row, run.effort);
    cell(row, run.mode);
    cell(row, run.ok ? "是" : "否");
    cell(row, (run.duration_ms / 1000).toFixed(3));
    cell(row, run.cost);
    const extra = cell(row, "");
    extra.append(detail("提示摘要", run.prompt_excerpt), detail("输出摘要", run.output_excerpt));
    body.append(row);
  }
}

function showConversations(payload) {
  const body = byId("conversations");
  clear(body);
  for (const turn of payload.turns) {
    const row = element("tr");
    cell(row, turn.ts);
    cell(row, turn.host);
    cell(row, turn.project);
    cell(row, turn.userText);
    const calls = cell(row, "");
    for (const call of turn.calls) {
      const box = element("div", null, "call");
      box.append(element("strong", call.kind + ":" + call.tool));
      box.append(detail("输入", call.input), detail(call.isError ? "错误结果" : "结果", call.result));
      calls.append(box);
    }
    body.append(row);
  }
  byId("skipped").textContent = payload.skipped.length ? "跳过文件：" + payload.skipped.length : "";
}

async function getJson(path) {
  const response = await fetch(path, { headers: { Accept: "application/json" } });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error?.message || "请求失败");
  return payload;
}

function conversationQuery() {
  const query = new URLSearchParams({ limit: "50" });
  const windowMs = byId("window").value;
  if (windowMs) query.set("since", sinceForWindow(Date.now(), Number(windowMs)));
  const host = byId("host").value;
  if (host) query.set("host", host);
  return query;
}

async function refresh() {
  if (paused) return;
  const current = ++generation;
  running = current;
  const callQuery = new URLSearchParams({ limit: "100" });
  const tool = byId("tool-filter").value.trim();
  if (tool) callQuery.set("tool", tool);
  const summaryQuery = new URLSearchParams({ runs: "100" });
  const kind = byId("kind-filter").value;
  if (kind) summaryQuery.set("kind", kind);
  const source = byId("source-filter").value;
  if (source) summaryQuery.set("source", source);
  try {
    const [summary, calls, conversations] = await Promise.all([
      getJson("/api/summary?" + summaryQuery),
      getJson("/api/calls?" + callQuery),
      getJson("/api/conversations?" + conversationQuery()),
    ]);
    if (current !== generation) return;
    showSummary(summary);
    showCalls(calls.calls);
    showRuns(summary.headless ?? { summary: { total: 0, ok: 0, failed: 0, cost: 0 }, runs: [] });
    showConversations(conversations);
    byId("refreshed").textContent = "最后刷新：" + new Date().toLocaleTimeString();
    byId("error").textContent = "";
  } catch (error) {
    if (current !== generation) return;
    byId("error").textContent = "刷新失败：" + error.message;
  } finally {
    if (running === current) running = 0;
  }
}

// Timer ticks wait for a running refresh; filter changes supersede it.
function tick() {
  if (running === 0) refresh();
}

function schedule() {
  if (timer !== null) clearInterval(timer);
  timer = setInterval(tick, 5000);
}

byId("pause").addEventListener("click", () => {
  paused = !paused;
  byId("pause").textContent = paused ? "继续" : "暂停";
  if (!paused) refresh();
});
byId("window").addEventListener("change", refresh);
byId("host").addEventListener("change", refresh);
byId("tool-filter").addEventListener("change", refresh);
byId("kind-filter").addEventListener("change", refresh);
byId("source-filter").addEventListener("change", refresh);
refresh();
schedule();
`;

const APP_CSS = `:root { color-scheme: light dark; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; line-height: 1.45; background: #f5f7fa; color: #17202a; }
* { box-sizing: border-box; }
body { margin: 0; }
header, main { width: min(1180px, calc(100% - 32px)); margin: 0 auto; }
header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 24px 0 12px; }
h1, h2 { margin: 0; }
h1 { font-size: 1.6rem; }
h2 { font-size: 1.15rem; }
main { padding-bottom: 48px; }
section { margin-top: 18px; padding: 18px; border: 1px solid #d7dde5; border-radius: 12px; background: #fff; }
.status, .section-head, .filters { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.section-head { justify-content: space-between; margin-bottom: 12px; }
#error { color: #b42318; font-weight: 600; }
button, input, select { font: inherit; padding: 6px 9px; border: 1px solid #aab4c0; border-radius: 6px; background: inherit; color: inherit; }
.tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-top: 12px; }
.tile { display: flex; flex-direction: column; padding: 12px; border-radius: 8px; background: #edf3fa; }
.tile strong { margin-top: 4px; font-size: 1.15rem; overflow-wrap: anywhere; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: .9rem; }
th, td { padding: 9px 8px; border-bottom: 1px solid #dfe4ea; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
th { white-space: nowrap; }
details { max-width: 34rem; }
summary { cursor: pointer; }
pre { margin: 6px 0; padding: 8px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; border-radius: 6px; background: #eef1f5; }
.call + .call { margin-top: 10px; }
#skipped { margin-bottom: 0; }
@media (prefers-color-scheme: dark) {
  :root { background: #101418; color: #e7edf3; }
  section { background: #171c21; border-color: #35404b; }
  .tile, pre { background: #222a32; }
  th, td { border-color: #35404b; }
  #error { color: #ff8f86; }
}
@media (max-width: 600px) {
  header, main { width: min(100% - 20px, 1180px); }
  header { align-items: flex-start; flex-direction: column; }
  section { padding: 12px; }
  .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  table { min-width: 720px; }
}
`;

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function errorPayload(code, message) {
  return { error: { code, message } };
}

function send(response, requestMethod, status, type, value) {
  const body = typeof value === "string" ? value : JSON.stringify(value);
  const bytes = Buffer.from(body, "utf8");
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": type,
    "Content-Length": bytes.length,
  });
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
  if (!["run", "jobs", "queue"].includes(value)) {
    throw invalid("source must be run, jobs, or queue");
  }
  return value;
}

function timestamp(value) {
  if (value === undefined) return undefined;
  if (value.length === 0 || !Number.isFinite(Date.parse(value))) {
    throw invalid("since must be a valid timestamp");
  }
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

export function createMonitorServer({
  usagePath,
  roots,
  scan = scanConversations,
  cacheMs = 10000,
  now = Date.now,
}) {
  if (typeof cacheMs !== "number" || !Number.isFinite(cacheMs) || cacheMs < 0) {
    throw invalid("cacheMs must be a non-negative number");
  }
  if (typeof now !== "function") throw invalid("now must be a function");
  const conversationCache = new Map();

  // Evict the oldest settled entries; in-flight scans stay for deduplication.
  function evictSettled() {
    for (const [entryKey, entry] of conversationCache) {
      if (conversationCache.size <= CACHE_LIMIT) break;
      if (entry.value !== undefined) conversationCache.delete(entryKey);
    }
  }

  return createServer(async (request, response) => {
    const method = request.method ?? "GET";
    try {
      if (!validHost(request)) {
        sendJson(response, method, 421, errorPayload("MISDIRECTED_REQUEST", "invalid host"));
        return;
      }
      if (method !== "GET" && method !== "HEAD") {
        sendJson(response, method, 405, errorPayload("METHOD_NOT_ALLOWED", "GET or HEAD required"));
        return;
      }

      let url;
      try {
        url = new URL(request.url ?? "/", "http://127.0.0.1");
      } catch {
        throw invalid("request URL is invalid");
      }

      if (url.pathname === "/") {
        singleValues(url.searchParams, new Set());
        send(response, method, 200, "text/html; charset=utf-8", PAGE);
        return;
      }
      if (url.pathname === "/app.js") {
        singleValues(url.searchParams, new Set());
        send(response, method, 200, "text/javascript; charset=utf-8", APP_JS);
        return;
      }
      if (url.pathname === "/app.css") {
        singleValues(url.searchParams, new Set());
        send(response, method, 200, "text/css; charset=utf-8", APP_CSS);
        return;
      }
      if (url.pathname === "/api/summary") {
        const query = singleValues(url.searchParams, new Set(["runs", "kind", "source"]));
        const summary = existsSync(usagePath) ? summarize(usagePath) : { ...EMPTY_SUMMARY };
        if (query.runs === undefined) {
          if (query.kind !== undefined || query.source !== undefined) {
            throw invalid("kind and source require runs");
          }
          sendJson(response, method, 200, summary);
          return;
        }
        const options = {
          limit: boundedInteger(query.runs, 100, 1, 1000, "runs"),
        };
        if (query.kind !== undefined) options.kind = query.kind;
        const source = runSource(query.source);
        if (source !== undefined) options.source = source;
        const headless = existsSync(usagePath)
          ? { summary: summarizeRuns(usagePath), runs: readRuns(usagePath, options) }
          : { summary: emptyRunSummary(), runs: [] };
        sendJson(response, method, 200, { ...summary, headless });
        return;
      }
      if (url.pathname === "/api/calls") {
        const query = singleValues(url.searchParams, new Set(["limit", "tool", "project", "since"]));
        const options = {
          limit: boundedInteger(query.limit, 100, 1, 1000, "limit"),
        };
        if (query.tool !== undefined) options.tool = query.tool;
        if (query.project !== undefined) options.project = query.project;
        const since = timestamp(query.since);
        if (since !== undefined) options.since = since;
        const calls = existsSync(usagePath) ? readCalls(usagePath, options) : [];
        sendJson(response, method, 200, { calls });
        return;
      }
      if (url.pathname === "/api/runs") {
        const query = singleValues(url.searchParams, new Set(["limit", "kind", "since", "source"]));
        const options = {
          limit: boundedInteger(query.limit, 100, 1, 1000, "limit"),
        };
        if (query.kind !== undefined) options.kind = query.kind;
        const source = runSource(query.source);
        if (source !== undefined) options.source = source;
        const since = timestamp(query.since);
        if (since !== undefined) options.since = since;
        const summary = existsSync(usagePath)
          ? summarizeRuns(usagePath)
          : emptyRunSummary();
        const runs = existsSync(usagePath) ? readRuns(usagePath, options) : [];
        sendJson(response, method, 200, { summary, runs });
        return;
      }
      if (url.pathname === "/api/conversations") {
        const query = singleValues(url.searchParams, new Set(["limit", "since", "host"]));
        const options = {
          roots: selectedRoots(roots, query.host),
          limit: boundedInteger(query.limit, 50, 1, 500, "limit"),
          since: timestamp(query.since) ?? null,
        };
        const key = JSON.stringify([query.host ?? null, options.since, options.limit]);
        const currentTime = now();
        for (const [entryKey, entry] of conversationCache) {
          if (entry.value !== undefined && currentTime - entry.created >= cacheMs) conversationCache.delete(entryKey);
        }
        let cached = conversationCache.get(key);
        if (cached === undefined || (cached.value !== undefined && currentTime - cached.created >= cacheMs)) {
          const pending = Promise.resolve().then(() => scan(options));
          cached = { created: currentTime, pending };
          conversationCache.delete(key);
          conversationCache.set(key, cached);
          evictSettled();
          pending.then(
            (value) => {
              if (conversationCache.get(key) !== cached) return;
              cached.value = value;
              evictSettled();
            },
            () => {
              if (conversationCache.get(key) === cached) conversationCache.delete(key);
            },
          );
        }
        const result = cached.value ?? await cached.pending;
        sendJson(response, method, 200, result);
        return;
      }
      sendJson(response, method, 404, errorPayload("NOT_FOUND", "route not found"));
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (error?.code === "INVALID_ARGUMENT") {
        sendJson(response, method, 400, errorPayload("INVALID_ARGUMENT", error.message));
        return;
      }
      sendJson(response, method, 500, errorPayload("INTERNAL_ERROR", "operation failed"));
    }
  });
}

export function startMonitorServer(options) {
  const { port = 0, ...serverOptions } = options;
  const server = createMonitorServer(serverOptions);
  return new Promise((resolve, reject) => {
    function failed(error) {
      server.removeListener("listening", listening);
      reject(error);
    }
    function listening() {
      server.removeListener("error", failed);
      const address = server.address();
      resolve({ server, url: `http://127.0.0.1:${address.port}/` });
    }
    server.once("error", failed);
    server.once("listening", listening);
    server.listen(port, "127.0.0.1");
  });
}
