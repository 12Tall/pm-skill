import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

import {
  APP_JS,
  formatCost,
  formatDuration,
  formatLocalTime,
  formatRelative,
  rowKey,
  signature,
} from "../src/monitor-page.js";
import { readTrends } from "../src/monitor-server.js";
import { openUsageLog, usageLogPath } from "../src/usage-log.js";

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "pm-monitor-page-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("helpers format edge values and stable keys", () => {
  assert.equal(formatDuration(999), "999毫秒");
  assert.equal(formatDuration(1000), "1.0秒");
  assert.equal(formatDuration(59999), "60.0秒");
  assert.equal(formatDuration(60000), "1分0秒");
  assert.equal(formatDuration(-1), "—");
  assert.equal(formatCost(null), "—");
  assert.equal(formatCost(Number.NaN), "—");
  assert.equal(formatCost(0), "$0");
  assert.equal(formatCost(0.005), "<$0.01");
  assert.equal(formatCost(1.25), "$1.25");
  const now = Date.parse("2026-12-12T12:00:00.000Z");
  assert.equal(formatRelative("2026-12-12T11:59:51.000Z", now), "刚刚");
  assert.equal(formatRelative("2026-12-12T11:59:40.000Z", now), "20秒前");
  assert.equal(formatRelative("2026-12-12T11:58:00.000Z", now), "2分钟前");
  assert.equal(formatRelative("2026-12-12T10:00:00.000Z", now), "2小时前");
  assert.equal(formatRelative("2026-12-10T12:00:00.000Z", now), "2天前");
  assert.equal(formatRelative("2026-12-12T12:00:01.000Z", now), "—");
  assert.equal(formatLocalTime("bad"), "—");
  assert.match(formatLocalTime("2026-12-12T12:00:00.000Z"), /^2026-12-12 \d{2}:00:00$/u);
  assert.equal(rowKey("calls", { id: 7 }), "calls:7");
  assert.equal(rowKey("conversations", { file: "a", ts: "b" }), "a\u0000b");
  assert.equal(signature({ b: [2, 1], a: 3 }), signature({ a: 3, b: [2, 1] }));
});

test("trend buckets include gaps, failures, costs, and all-window days", (t) => {
  const state = temporaryDirectory(t);
  const env = { PM_SKILL_STATE_DIR: state };
  const log = openUsageLog({ env });
  log.record({ ts: "2026-12-12T11:05:00.000Z", client: "x", server_pid: 1, tool: "a", ok: true, duration_ms: 1, arguments: {}, result: {} });
  log.record({ ts: "2026-12-12T11:55:00.000Z", client: "x", server_pid: 1, tool: "b", ok: false, duration_ms: 1, arguments: {}, result: {} });
  log.recordRun({ ts: "2026-12-12T11:55:00.000Z", ok: false, duration_ms: 1, cost: 1.25, prompt: "p", output: "o" });
  log.close();
  const path = usageLogPath({ env });
  const now = Date.parse("2026-12-12T12:00:00.000Z");
  const hour = readTrends(path, "1h", now);
  assert.equal(hour.buckets.length, 12);
  assert.equal(hour.buckets.reduce((sum, item) => sum + item.calls, 0), 2);
  assert.equal(hour.buckets.reduce((sum, item) => sum + item.callsFailed, 0), 1);
  assert.equal(hour.buckets.reduce((sum, item) => sum + item.runsFailed, 0), 1);
  assert.equal(hour.buckets.reduce((sum, item) => sum + item.cost, 0), 1.25);
  assert.equal(readTrends(path, "24h", now).buckets.length, 24);
  assert.equal(readTrends(path, "7d", now).buckets.length, 7);
  assert.equal(readTrends(path, "all", now).buckets.length, 1);
  assert.throws(() => readTrends(path, "bad", now), (error) => error?.code === "INVALID_ARGUMENT");
});

// Minimal selector support (tag name or [attribute]), as every real element has.
function fakeMatches(node, selector) {
  const attribute = selector.match(/^\[([\w-]+)\]$/u);
  if (attribute) return node.getAttribute?.(attribute[1]) !== null && node.getAttribute?.(attribute[1]) !== undefined;
  return node.tagName === selector.toUpperCase();
}

class FakeNode {
  querySelectorAll(selector) { return descendants(this, (node) => fakeMatches(node, selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  constructor(name, counters) {
    this.name = name;
    this.tagName = name.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.attributes = {};
    this.value = "";
    this.className = "";
    this.hidden = false;
    this.open = false;
    this.counters = counters;
    this._text = "";
  }
  get firstChild() { return this.children[0] ?? null; }
  get textContent() { return this._text || this.children.map((child) => child.textContent).join(""); }
  set textContent(value) { this._text = String(value); if (this._text) this.children = []; }
  append(...nodes) {
    for (const node of nodes) {
      if (node.parentNode) node.parentNode._detach(node);
      node.parentNode = this;
      this.children.push(node);
      this.counters.appends += 1;
    }
  }
  _detach(node) { const index = this.children.indexOf(node); if (index >= 0) this.children.splice(index, 1); }
  removeChild(node) { this._detach(node); node.parentNode = null; this.counters.removals += 1; return node; }
  insertBefore(node, reference) {
    if (node.parentNode) node.parentNode._detach(node);
    const index = reference ? this.children.indexOf(reference) : -1;
    node.parentNode = this;
    if (index < 0) this.children.push(node); else this.children.splice(index, 0, node);
    this.counters.appends += 1;
    return node;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
  dispatch(type, event = {}) { for (const listener of this.listeners[type] ?? []) listener({ preventDefault() {}, ...event }); }
  focus() { this.focused = true; }
}

function descendants(node, predicate, result = []) {
  for (const child of node.children ?? []) {
    if (predicate(child)) result.push(child);
    descendants(child, predicate, result);
  }
  return result;
}

function appFixture() {
  const counters = { appends: 0, removals: 0 };
  const nodes = new Map();
  const documentListeners = {};
  const document = {
    hidden: false,
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, new FakeNode(id, counters));
      return nodes.get(id);
    },
    createElement: (name) => new FakeNode(name, counters),
    createElementNS: (_namespace, name) => new FakeNode(name, counters),
    addEventListener(type, listener) { (documentListeners[type] ??= []).push(listener); },
  };
  document.getElementById("window").value = "24h";
  const location = { hash: "#calls" };
  const windowListeners = {};
  const window = { location, addEventListener(type, listener) { (windowListeners[type] ??= []).push(listener); } };
  const pending = [];
  const intervals = [];
  const context = vm.createContext({
    document, window, location,
    fetch: (path) => new Promise((resolve) => pending.push({ path, resolve })),
    setInterval: (callback) => { intervals.push(callback); return intervals.length; },
    clearInterval: () => {},
    URLSearchParams,
  });
  vm.runInContext(APP_JS, context);
  const payload = {
    summary: { total: 1, ok: 1, failed: 0, byTool: [], last: "2026-12-12T12:00:00Z", headless: { summary: { total: 1, ok: 1, failed: 0, cost: 0.5 }, runs: [{ id: 1, ts: "2026-12-12T12:00:00Z", source: "run", kind: "write", model: "m", effort: "low", mode: "write", ok: 1, duration_ms: 1200, cost: 0.5, prompt_excerpt: "p", output_excerpt: "o" }] } },
    calls: { calls: [{ id: 1, ts: "2026-12-12T12:00:00Z", client: "c", tool: "alpha", project: "/p", ok: 1, duration_ms: 12, args_excerpt: "a", result_excerpt: "r" }] },
    conversations: { turns: [{ file: "f", ts: "2026-12-12T12:00:00Z", host: "pi", project: "/p", userText: "hello", calls: [] }], skipped: [] },
    trends: { window: "24h", bucketMs: 3600000, buckets: [{ start: "2026-12-12T11:00:00Z", calls: 0, callsFailed: 0, runs: 0, runsFailed: 0, cost: 0 }, { start: "2026-12-12T12:00:00Z", calls: 1, callsFailed: 0, runs: 1, runsFailed: 0, cost: 0 }] },
  };
  function answer(entries, data = payload) {
    for (const entry of entries) {
      const body = entry.path.startsWith("/api/summary") ? data.summary
        : entry.path.startsWith("/api/calls") ? data.calls
          : entry.path.startsWith("/api/conversations") ? data.conversations : data.trends;
      entry.resolve({ ok: true, json: async () => structuredClone(body) });
    }
  }
  async function flush() { for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve)); }
  return { counters, nodes, document, documentListeners, windowListeners, location, pending, intervals, payload, answer, flush };
}

test("fake DOM keeps keyed rows and details, skips equal payloads, and supports controls", async () => {
  const app = appFixture();
  assert.equal(app.pending.length, 4);
  app.answer(app.pending.splice(0));
  await app.flush();
  assert.equal(app.nodes.get("panel-calls").hidden, false);
  assert.equal(app.nodes.get("panel-overview").hidden, true);
  const calls = app.nodes.get("calls");
  const firstRow = calls.children[0];
  const details = descendants(firstRow, (node) => node.tagName === "DETAILS")[0];
  details.open = true;

  const beforeEqual = { ...app.counters };
  app.intervals.at(-1)();
  app.answer(app.pending.splice(0));
  await app.flush();
  assert.deepEqual(app.counters, beforeEqual);
  assert.equal(calls.children[0], firstRow);

  const changed = structuredClone(app.payload);
  changed.calls.calls.unshift({ ...changed.calls.calls[0], id: 2, tool: "beta", ts: "2026-12-12T12:01:00Z" });
  app.intervals.at(-1)();
  app.answer(app.pending.splice(0), changed);
  await app.flush();
  assert.equal(calls.children.length, 2);
  assert.equal(calls.children[1], firstRow);
  assert.equal(details.open, true);

  const sort = app.nodes.get("calls-sort-tool");
  sort.dispatch("click");
  assert.equal(sort.getAttribute("aria-sort"), "ascending");
  assert.equal(calls.children[0].children[2].textContent, "alpha");
  const search = app.nodes.get("calls-search");
  search.value = "beta";
  search.dispatch("input");
  assert.equal(app.nodes.get("calls-count").textContent, "显示 1 / 2");
  assert.equal(calls.children.filter((row) => !row.hidden).length, 1);

  app.nodes.get("tab-runs").dispatch("keydown", { key: "ArrowRight" });
  assert.equal(app.nodes.get("tab-conversations").focused, true);
  app.nodes.get("tab-runs").dispatch("keydown", { key: "Enter" });
  assert.equal(app.location.hash, "#runs");
  assert.equal(app.nodes.get("panel-runs").hidden, false);

  const charts = app.nodes.get("charts");
  const bars = descendants(charts, (node) => node.getAttribute("class") === "chart-bar");
  const focusable = descendants(charts, (node) => node.getAttribute("tabindex") === "0");
  assert.equal(bars.length, 6);
  assert.equal(focusable.length, 6);
  assert.ok(focusable.every((node) => node.getAttribute("aria-label")));
  assert.ok(descendants(charts, (node) => node.tagName === "DETAILS").length >= 3);
  assert.match(charts.textContent, /该时间范围内没有数据/u);
});

test("hidden pages stop polling and visibility restoration refreshes immediately", async () => {
  const app = appFixture();
  app.answer(app.pending.splice(0));
  await app.flush();
  app.document.hidden = true;
  for (const listener of app.documentListeners.visibilitychange) listener();
  const before = app.pending.length;
  app.intervals.at(-1)();
  assert.equal(app.pending.length, before);
  app.document.hidden = false;
  for (const listener of app.documentListeners.visibilitychange) listener();
  assert.equal(app.pending.length, before + 4);
});

test("page sources avoid unsafe markup execution APIs", () => {
  for (const banned of ["inner" + "HTML", "outer" + "HTML", "insertAdjacent" + "HTML", "document." + "write", "ev" + "al(", "new " + "Function"]) {
    assert.equal(APP_JS.includes(banned), false);
  }
});

test("overview summaries count every row in the range, not just the listed rows", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { request } = await import("node:http");
  const { openUsageLog, usageLogPath } = await import("../src/usage-log.js");
  const { startMonitorServer } = await import("../src/monitor-server.js");
  const state = mkdtempSync(join(tmpdir(), "pm-monitor-totals-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const env = { PM_SKILL_STATE_DIR: state };
  const log = openUsageLog({ env });
  const base = Date.now() - 60 * 60 * 1000;
  for (let index = 0; index < 1200; index += 1) {
    log.record({ ts: new Date(base + index * 1000).toISOString(), client: "c", client_version: "1", server_pid: 1,
      tool: "pm_roles", capability: null, project: null, ok: index % 10 !== 0, error_code: null, duration_ms: 1,
      arguments: {}, result: {} });
  }
  for (let index = 0; index < 150; index += 1) {
    log.recordRun({ ts: new Date(base + index * 1000).toISOString(), kind: "test", via: "pi", model: "m", effort: "low",
      mode: "write", node: null, project: null, ok: true, reason: null, exit_code: 0, signal: null, duration_ms: 1,
      input_tokens: 1, output_tokens: 1, cost: 0.01, prompt: "p", output: "o", source: "run", job_name: null });
  }
  log.close();
  const started = await startMonitorServer({ usagePath: usageLogPath({ env }), roots: { claudeCode: join(state, "c"), pi: join(state, "p") } });
  t.after(() => new Promise((resolve) => started.server.close(resolve)));
  const since = new Date(base - 1000).toISOString();
  const port = new URL(started.url).port;
  const body = await new Promise((resolve, reject) => {
    request({ hostname: "127.0.0.1", port, path: `/api/summary?runs=100&since=${encodeURIComponent(since)}`,
      headers: { Host: `127.0.0.1:${port}` } }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve(JSON.parse(text)));
    }).once("error", reject).end();
  });
  assert.equal(body.total, 1200);
  assert.equal(body.failed, 120);
  assert.equal(body.headless.runs.length, 100, "the list stays limited");
  assert.equal(body.headless.summary.total, 150);
  assert.equal(Math.round(body.headless.summary.cost * 100) / 100, 1.5);
  const runsBody = await new Promise((resolve, reject) => {
    request({ hostname: "127.0.0.1", port, path: `/api/runs?limit=10&since=${encodeURIComponent(since)}`,
      headers: { Host: `127.0.0.1:${port}` } }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve(JSON.parse(text)));
    }).once("error", reject).end();
  });
  assert.equal(runsBody.runs.length, 10);
  assert.equal(runsBody.summary.total, 150);
});

test("R2 /api/trends handles more timestamps than a spread call allows", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DatabaseSync } = await import("node:sqlite");
  const { openUsageLog, usageLogPath } = await import("../src/usage-log.js");
  const { readTrends } = await import("../src/monitor-server.js");
  const state = mkdtempSync(join(tmpdir(), "pm-trends-big-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const env = { PM_SKILL_STATE_DIR: state };
  openUsageLog({ env }).close();
  const path = usageLogPath({ env });
  const db = new DatabaseSync(path);
  try {
    const insert = db.prepare(`INSERT INTO mcp_calls (ts, client, client_version, server_pid, tool, capability, project, ok,
      error_code, duration_ms, args_excerpt, result_excerpt) VALUES (?, 'c', '1', 1, 'pm_roles', NULL, NULL, 1, NULL, 1, '', '')`);
    const base = Date.UTC(2026, 9, 1);
    db.exec("BEGIN");
    for (let index = 0; index < 200_000; index += 1) insert.run(new Date(base + index * 30_000).toISOString());
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  const trends = readTrends(path, "all", Date.UTC(2026, 11, 12));
  assert.ok(trends.buckets.length > 0 && trends.buckets.length <= 90);
  assert.equal(trends.buckets.reduce((sum, bucket) => sum + bucket.calls, 0) > 0, true);
});
