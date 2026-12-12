import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const PAGE_URL = new URL("../src/monitor-page.js", import.meta.url).href;
const SERVER_URL = new URL("../src/monitor-server.js", import.meta.url).href;
const USAGE_URL = new URL("../src/usage-log.js", import.meta.url).href;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function workspace(t, prefix = "pm-monitor-page-") {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = path.join(root, "state");
  const home = path.join(root, "home");
  const roots = { claudeCode: path.join(root, "claude"), pi: path.join(root, "pi") };
  await Promise.all(Object.values({ state, home, ...roots }).map((directory) => mkdir(directory, { recursive: true })));
  return {
    root, state, roots,
    env: { ...process.env, HOME: home, PM_SKILL_STATE_DIR: state },
  };
}

async function closeServer(server) {
  if (!server?.listening) return;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function start(t, options) {
  const { startMonitorServer } = await import(SERVER_URL);
  const result = await startMonitorServer(options);
  t.after(() => closeServer(result.server));
  return result;
}

function request(base, route, { host } = {}) {
  const target = new URL(route, base);
  return new Promise((resolve, reject) => {
    const call = http.request(target, {
      headers: host === undefined ? {} : { Host: host },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        headers: response.headers,
        text: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    call.once("error", reject);
    call.end();
  });
}

function json(response) {
  return JSON.parse(response.text);
}

function assertHeaders(response) {
  assert.equal(response.headers["content-security-policy"], CSP);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-frame-options"], "DENY");
  assert.equal(response.headers["access-control-allow-origin"], undefined);
}

function splitSelector(selector) {
  return selector.trim().split(/\s+/u);
}

function matchesSimple(node, selector) {
  if (!(node instanceof FakeNode)) return false;
  let rest = selector;
  const tag = rest.match(/^[a-z][a-z0-9-]*/iu)?.[0];
  if (tag) {
    if (node.tagName !== tag.toUpperCase()) return false;
    rest = rest.slice(tag.length);
  }
  for (const match of rest.matchAll(/#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=["']?([^\]"']+)["']?)?\]/gu)) {
    if (match[1] && node.id !== match[1]) return false;
    if (match[2] && !node.classList.contains(match[2])) return false;
    if (match[3]) {
      const value = node.getAttribute(match[3]);
      if (value === null || (match[4] !== undefined && value !== match[4])) return false;
    }
  }
  return true;
}

// The rightmost compound must match the node itself; only the others may match ancestors.
function matchesSelector(node, selector) {
  const parts = splitSelector(selector);
  if (!matchesSimple(node, parts.at(-1))) return false;
  let current = node.parentNode;
  for (let index = parts.length - 2; index >= 0; index -= 1) {
    while (current && !matchesSimple(current, parts[index])) current = current.parentNode;
    if (!current) return false;
    current = current.parentNode;
  }
  return true;
}

class FakeNode {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this._kids = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this._text = "";
    this.value = "";
    this.checked = false;
    this.open = false;
    this.hidden = false;
    this.style = {};
    this.classList = {
      add: (...names) => this.setAttribute("class", [...new Set([...this.className.split(/\s+/u).filter(Boolean), ...names])].join(" ")),
      remove: (...names) => this.setAttribute("class", this.className.split(/\s+/u).filter((name) => name && !names.includes(name)).join(" ")),
      contains: (name) => this.className.split(/\s+/u).includes(name),
      toggle: (name, force) => {
        const present = this.classList.contains(name);
        const add = force === undefined ? !present : force;
        if (add) this.classList.add(name); else this.classList.remove(name);
        return add;
      },
    };
  }
  get id() { return this.getAttribute("id") ?? ""; }
  set id(value) { this.setAttribute("id", value); }
  get className() { return this.getAttribute("class") ?? ""; }
  set className(value) { this.setAttribute("class", value); }
  // Like a real HTMLCollection: indexable, iterable, length and item(), but no array methods.
  get children() {
    const kids = this._kids;
    const collection = { length: kids.length, item: (index) => kids[index] ?? null, [Symbol.iterator]: () => kids[Symbol.iterator]() };
    kids.forEach((kid, index) => { collection[index] = kid; });
    return Object.freeze(collection);
  }
  get firstChild() { return this._kids[0] ?? null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    return this.parentNode._kids[this.parentNode._kids.indexOf(this) + 1] ?? null;
  }
  get textContent() { return this._text + this._kids.map((child) => child.textContent).join(""); }
  set textContent(value) {
    this._text = String(value ?? "");
    for (const child of this._kids) child.parentNode = null;
    this._kids = [];
  }
  setAttribute(name, value) {
    this.attributes.set(String(name), String(value));
    if (name === "value") this.value = String(value);
    if (name === "open") this.open = true;
    if (name === "hidden") this.hidden = true;
  }
  getAttribute(name) { return this.attributes.get(String(name)) ?? null; }
  hasAttribute(name) { return this.attributes.has(String(name)); }
  removeAttribute(name) {
    this.attributes.delete(String(name));
    if (name === "open") this.open = false;
    if (name === "hidden") this.hidden = false;
  }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  appendChild(node) {
    if (!(node instanceof FakeNode)) {
      const text = new FakeNode("#text", this.ownerDocument);
      text._text = String(node);
      node = text;
    }
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this._kids.push(node);
    if (this.isConnected) this.ownerDocument.mutations.appends += 1;
    return node;
  }
  insertBefore(node, reference) {
    if (reference === null) return this.appendChild(node);
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = this._kids.indexOf(reference);
    if (index < 0) throw new Error("reference is not a child");
    node.parentNode = this;
    this._kids.splice(index, 0, node);
    if (this.isConnected) this.ownerDocument.mutations.appends += 1;
    return node;
  }
  removeChild(node) {
    const index = this._kids.indexOf(node);
    if (index < 0) throw new Error("node is not a child");
    this._kids.splice(index, 1);
    node.parentNode = null;
    if (this.isConnected) this.ownerDocument.mutations.removals += 1;
    return node;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  replaceChildren(...nodes) {
    while (this.firstChild) this.removeChild(this.firstChild);
    this.append(...nodes);
  }
  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  dispatch(type, init = {}) {
    const event = {
      type, target: this, currentTarget: this, key: init.key,
      preventDefault() { this.defaultPrevented = true; },
      ...init,
    };
    for (const listener of this.listeners.get(type) ?? []) listener.call(this, event);
    return event;
  }
  focus() { this.ownerDocument.activeElement = this; }
  // Only changes to the live tree count as DOM mutations, as in a browser.
  get isConnected() {
    let current = this;
    while (current) {
      if (current === this.ownerDocument) return true;
      current = current.parentNode;
    }
    return false;
  }
  querySelectorAll(selector) {
    const selectors = selector.split(",").map((item) => item.trim());
    const result = [];
    const visit = (node) => {
      for (const child of node._kids) {
        if (selectors.some((item) => matchesSelector(child, item))) result.push(child);
        visit(child);
      }
    };
    visit(this);
    return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector) {
    for (let node = this; node; node = node.parentNode) if (matchesSelector(node, selector)) return node;
    return null;
  }
}

class FakeDocument extends FakeNode {
  constructor() {
    super("#document", null);
    this.ownerDocument = this;
    this.hidden = false;
    this.activeElement = null;
    this.mutations = { appends: 0, removals: 0 };
  }
  createElement(name) { return new FakeNode(name, this); }
  createElementNS(_namespace, name) { return new FakeNode(name, this); }
  createTextNode(text) { const node = new FakeNode("#text", this); node._text = String(text); return node; }
  getElementById(id) { return this.querySelector(`#${id}`); }
  resetMutations() { this.mutations = { appends: 0, removals: 0 }; }
}

function parsePage(html) {
  const document = new FakeDocument();
  const stack = [document];
  const voidTags = new Set(["META", "LINK", "INPUT", "BR", "HR", "IMG"]);
  for (const token of html.matchAll(/<!--[\s\S]*?-->|<![^>]*>|<[^>]+>|[^<]+/gu)) {
    const source = token[0];
    if (source.startsWith("<!")) continue;
    if (source.startsWith("</")) { if (stack.length > 1) stack.pop(); continue; }
    if (source.startsWith("<")) {
      const name = source.match(/^<\s*([\w-]+)/u)?.[1];
      if (!name) continue;
      const node = document.createElement(name);
      for (const attribute of source.matchAll(/([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu)) {
        if (attribute[1] === name) continue;
        node.setAttribute(attribute[1], attribute[2] ?? attribute[3] ?? attribute[4] ?? "");
      }
      stack.at(-1).appendChild(node);
      if (!voidTags.has(node.tagName) && !source.endsWith("/>")) stack.push(node);
      continue;
    }
    const text = source.replace(/\s+/gu, " ");
    if (text.trim()) stack.at(-1).appendChild(document.createTextNode(text));
  }
  document.resetMutations();
  return document;
}

function defaultPayload(route) {
  if (route.startsWith("/api/summary")) return { total: 1, ok: 1, failed: 0, first: null, last: "2026-12-12T11:59:00.000Z", byTool: [] };
  if (route.startsWith("/api/calls")) return { calls: [{ id: 1, ts: "2026-12-12T11:59:00.000Z", client: "client", tool: "alpha", project: "/one", ok: 1, duration_ms: 12, args_excerpt: "a", result_excerpt: "b" }] };
  if (route.startsWith("/api/runs")) return { summary: { total: 0, ok: 0, failed: 0, cost: 0 }, runs: [] };
  if (route.startsWith("/api/conversations")) return { turns: [], skipped: [] };
  if (route.startsWith("/api/trends")) return { window: "24h", bucketMs: 3600000, buckets: [{ start: "2026-12-12T11:00:00.000Z", calls: 1, callsFailed: 0, runs: 0, runsFailed: 0, cost: 0 }] };
  throw new Error(`unexpected fetch: ${route}`);
}

async function flush() {
  for (let index = 0; index < 12; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

// A controllable clock for the page: Date.now() and new Date() read clock.now.
function fakeDate(clock) {
  return class ClockDate extends Date {
    constructor(...args) { super(...(args.length > 0 ? args : [clock.now])); }
    static now() { return clock.now; }
  };
}

async function runApp({ hash = "#overview", payload = defaultPayload, clock = null } = {}) {
  const page = await import(PAGE_URL);
  const document = parsePage(page.PAGE);
  const timers = [];
  const windowListeners = new Map();
  const location = { hash };
  const window = {
    document, location,
    addEventListener(type, listener) {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
    dispatch(type, init = {}) { for (const listener of windowListeners.get(type) ?? []) listener({ type, ...init }); },
  };
  const context = vm.createContext({
    document, window, location,
    fetch: async (route) => ({ ok: true, json: async () => structuredClone(payload(String(route))) }),
    setInterval: (callback) => { timers.push(callback); return timers.length; },
    clearInterval: () => {},
    setTimeout: (callback) => { callback(); return 1; },
    clearTimeout: () => {},
    URLSearchParams, Intl, Date: clock === null ? Date : fakeDate(clock), console,
  });
  vm.runInContext(page.APP_JS, context);
  await flush();
  document.resetMutations();
  return { page, document, window, location, timers, tick: async () => { timers.at(-1)?.(); await flush(); } };
}

function rowWithText(document, text) {
  return document.querySelectorAll("tr").find((row) => row.textContent.includes(text));
}

function tabByText(document, text) {
  return document.querySelectorAll('[role="tab"]').find((tab) => tab.textContent.includes(text));
}

function panelFor(document, tab) {
  return document.getElementById(tab.getAttribute("aria-controls"));
}

test("U1 exported format helpers cover edge values", async () => {
  const page = await import(PAGE_URL);
  assert.equal(page.formatDuration(0), "0毫秒");
  assert.equal(page.formatDuration(999), "999毫秒");
  assert.equal(page.formatDuration(1500), "1.5秒");
  assert.equal(page.formatDuration(61_000), "1分1秒");
  assert.equal(page.formatDuration(Number.NaN), "—");
  assert.equal(page.formatCost(null), "—");
  assert.equal(page.formatCost(0), "$0");
  assert.equal(page.formatCost(0.001), "<$0.01");
  assert.equal(page.formatCost(1.25), "$1.25");
  assert.equal(page.formatCost(Infinity), "—");
  const now = Date.parse("2026-12-12T12:00:00.000Z");
  assert.equal(page.formatRelative("2026-12-12T11:59:55.000Z", now), "刚刚");
  assert.equal(page.formatRelative("2026-12-12T11:59:40.000Z", now), "20秒前");
  assert.equal(page.formatRelative("2026-12-12T11:58:00.000Z", now), "2分钟前");
  assert.equal(page.formatRelative("2026-12-12T10:00:00.000Z", now), "2小时前");
  assert.equal(page.formatRelative("2026-12-10T12:00:00.000Z", now), "2天前");
  assert.equal(page.formatRelative("2026-12-13T12:00:00.000Z", now), "—");
  assert.equal(page.formatRelative("bad", now), "—");
  assert.equal(page.formatLocalTime("bad"), "—");
  assert.match(page.formatLocalTime("2026-12-12T12:00:00.000Z"), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u);
});

test("U2 trends aggregate calls, runs, failures, costs, and validate requests", async (t) => {
  const fixture = await workspace(t, "pm-monitor-trends-");
  const { openUsageLog, usageLogPath } = await import(USAGE_URL);
  const log = openUsageLog({ env: fixture.env });
  const now = Date.UTC(2026, 11, 12, 12, 0, 0);
  const call = (ts, ok) => log.record({ ts, client: "fixture", server_pid: 1, tool: "pm_tree", ok, duration_ms: 10, arguments: {}, result: {} });
  const run = (ts, ok, cost) => log.recordRun({ ts, kind: "write", ok, duration_ms: 20, cost, prompt: "p", output: "o" });
  call("2026-12-12T11:57:00.000Z", true);
  call("2026-12-12T11:52:00.000Z", false);
  call("2026-12-11T12:30:00.000Z", true);
  run("2026-12-12T11:56:00.000Z", true, 1.25);
  run("2026-12-12T10:30:00.000Z", false, 0.5);
  run("2026-12-09T08:00:00.000Z", true, 2);
  log.close();
  const { url } = await start(t, { usagePath: usageLogPath({ env: fixture.env }), roots: fixture.roots, now: () => now });

  for (const [window, bucketMs, count] of [["1h", 300000, 12], ["24h", 3600000, 24], ["7d", 86400000, 7]]) {
    const response = await request(url, `/api/trends?window=${window}`);
    assert.equal(response.status, 200, response.text);
    assertHeaders(response);
    const body = json(response);
    assert.equal(body.window, window);
    assert.equal(body.bucketMs, bucketMs);
    assert.equal(body.buckets.length, count);
    assert.deepEqual([...body.buckets].sort((a, b) => a.start.localeCompare(b.start)), body.buckets);
    assert.ok(body.buckets.some((bucket) => bucket.calls === 0 && bucket.runs === 0), `${window} includes empty buckets`);
  }
  const hour = json(await request(url, "/api/trends?window=1h"));
  assert.equal(hour.buckets.reduce((sum, bucket) => sum + bucket.calls, 0), 2);
  assert.equal(hour.buckets.reduce((sum, bucket) => sum + bucket.callsFailed, 0), 1);
  assert.equal(hour.buckets.reduce((sum, bucket) => sum + bucket.runs, 0), 1);
  assert.equal(hour.buckets.reduce((sum, bucket) => sum + bucket.cost, 0), 1.25);
  const all = json(await request(url, "/api/trends?window=all"));
  assert.equal(all.window, "all");
  assert.equal(all.bucketMs, 86400000);
  assert.ok(all.buckets.length > 0 && all.buckets.length <= 90);
  assert.equal(all.buckets.reduce((sum, bucket) => sum + bucket.calls, 0), 3);
  assert.equal(all.buckets.reduce((sum, bucket) => sum + bucket.runs, 0), 3);
  assert.equal(all.buckets.reduce((sum, bucket) => sum + bucket.cost, 0), 3.75);

  const bad = await request(url, "/api/trends?window=month");
  assert.equal(bad.status, 400);
  assert.equal(json(bad).error.code, "INVALID_ARGUMENT");
  assertHeaders(bad);
  const port = new URL(url).port;
  const hostile = await request(url, "/api/trends", { host: `evil.example:${port}` });
  assert.equal(hostile.status, 421);
  assertHeaders(hostile);
});

test("U3-U5 identical refreshes do not mutate rows; keyed rows and details survive", async () => {
  let calls = defaultPayload("/api/calls");
  const app = await runApp({ payload: (route) => route.startsWith("/api/calls") ? calls : defaultPayload(route) });
  const original = rowWithText(app.document, "alpha");
  assert.ok(original);
  const details = original.querySelector("details");
  assert.ok(details);
  details.open = true;
  await app.tick();
  assert.deepEqual(app.document.mutations, { appends: 0, removals: 0 });
  assert.equal(rowWithText(app.document, "alpha"), original);

  calls = { calls: [
    { id: 2, ts: "2026-12-12T11:59:30.000Z", client: "client", tool: "beta", project: "/two", ok: 0, duration_ms: 20, args_excerpt: "c", result_excerpt: "d" },
    ...calls.calls,
  ] };
  app.document.resetMutations();
  await app.tick();
  assert.equal(rowWithText(app.document, "alpha"), original);
  assert.equal(details.open, true);
  assert.ok(rowWithText(app.document, "beta"));
  assert.equal(app.document.mutations.removals, 0);
  assert.equal(app.document.mutations.appends, 1, "only the new keyed row is inserted");
});

test("U6 hidden pages stop polling and visibility restores one immediate refresh", async () => {
  let requests = 0;
  const app = await runApp({ payload: (route) => { requests += 1; return defaultPayload(route); } });
  const perRefresh = requests;
  app.document.hidden = true;
  app.document.dispatch("visibilitychange");
  await app.tick();
  assert.equal(requests, perRefresh);
  app.document.hidden = false;
  app.document.dispatch("visibilitychange");
  await flush();
  assert.equal(requests, perRefresh * 2);
});

test("U7 tabs restore hash, support arrows, and expose only the active panel", async () => {
  const app = await runApp({ hash: "#runs" });
  const tabs = app.document.querySelectorAll('[role="tab"]');
  assert.deepEqual(tabs.map((tab) => tab.textContent.trim()), ["总览", "MCP调用", "无头派工", "对话记录"]);
  const active = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
  assert.equal(active.textContent.trim(), "无头派工");
  assert.equal(panelFor(app.document, active).hidden, false);
  for (const tab of tabs.filter((item) => item !== active)) assert.equal(panelFor(app.document, tab).hidden, true);
  active.dispatch("keydown", { key: "ArrowRight" });
  assert.equal(app.document.activeElement, tabs[3]);
  tabs[3].dispatch("keydown", { key: "Enter" });
  assert.equal(app.location.hash, "#conversations");
  assert.equal(tabs[3].getAttribute("aria-selected"), "true");
  assert.equal(panelFor(app.document, tabs[3]).hidden, false);
});

test("U8 calls sorting toggles aria-sort; search filters and reports counts", async () => {
  const calls = { calls: [
    { id: 1, ts: "2026-12-12T11:00:00.000Z", client: "client", tool: "alpha", project: "/one", ok: 1, duration_ms: 10, args_excerpt: "a", result_excerpt: "a" },
    { id: 2, ts: "2026-12-12T12:00:00.000Z", client: "client", tool: "beta", project: "/two", ok: 0, duration_ms: 20, args_excerpt: "b", result_excerpt: "b" },
  ] };
  const app = await runApp({ hash: "#calls", payload: (route) => route.startsWith("/api/calls") ? calls : defaultPayload(route) });
  const tab = tabByText(app.document, "MCP调用");
  const panel = panelFor(app.document, tab);
  const table = panel.querySelector("table");
  const header = table.querySelectorAll("th").find((node) => node.textContent.includes("时间"));
  assert.equal(header.getAttribute("aria-sort"), "descending");
  const body = table.querySelector("tbody");
  const before = Array.from(body.children).map((row) => row.textContent);
  header.dispatch("click");
  assert.equal(header.getAttribute("aria-sort"), "ascending");
  assert.deepEqual(Array.from(body.children).map((row) => row.textContent), [...before].reverse());
  const search = panel.querySelector('input[type="search"]');
  assert.ok(search);
  search.value = "ALPHA";
  search.dispatch("input");
  const visible = Array.from(body.children).filter((row) => !row.hidden);
  assert.equal(visible.length, 1);
  assert.match(panel.textContent, /显示 1 \/ 2/u);
});

test("U9 exact empty states are rendered", async () => {
  const app = await runApp({ payload: (route) => {
    if (route.startsWith("/api/summary")) return { total: 0, ok: 0, failed: 0, first: null, last: null, byTool: [] };
    if (route.startsWith("/api/calls")) return { calls: [] };
    if (route.startsWith("/api/runs")) return { summary: { total: 0, ok: 0, failed: 0, cost: 0 }, runs: [] };
    if (route.startsWith("/api/conversations")) return { turns: [], skipped: [] };
    return defaultPayload(route);
  } });
  const text = app.document.textContent;
  assert.ok(text.includes("暂无MCP调用。注册：claude mcp add --scope user pm-skill -- node <技能目录>/src/mcp-server.js；已运行的会话需 /mcp 重连。"));
  assert.ok(text.includes("暂无派工记录。headless-cli run、jobs 或 queue 完成后出现。"));
  assert.ok(text.includes("所选时间范围内没有用到本技能的对话。"));
});

test("U10 charts create one focusable column per bucket, an empty note, and tables", async () => {
  const buckets = [
    { start: "2026-12-12T09:00:00.000Z", calls: 0, callsFailed: 0, runs: 0, runsFailed: 0, cost: 0 },
    { start: "2026-12-12T10:00:00.000Z", calls: 2, callsFailed: 1, runs: 0, runsFailed: 0, cost: 0 },
    { start: "2026-12-12T11:00:00.000Z", calls: 1, callsFailed: 0, runs: 0, runsFailed: 0, cost: 0 },
  ];
  const app = await runApp({ payload: (route) => route.startsWith("/api/trends") ? { window: "24h", bucketMs: 3600000, buckets } : defaultPayload(route) });
  const overview = panelFor(app.document, tabByText(app.document, "总览"));
  const charts = overview.querySelectorAll("svg");
  assert.equal(charts.length, 3);
  for (const chart of charts) {
    const columns = chart.querySelectorAll('[tabindex="0"][aria-label]');
    assert.equal(columns.length, buckets.length);
    for (const column of columns) assert.ok(column.getAttribute("aria-label").length > 0);
  }
  assert.ok(overview.textContent.includes("该时间范围内没有数据"), "zero run and cost charts show the note");
  const tables = overview.querySelectorAll("details").filter((node) => node.querySelector("summary")?.textContent.includes("数据表"));
  assert.equal(tables.length, 3);
});

test("U11 page assets contain no unsafe DOM construction APIs", async (t) => {
  const page = await import(PAGE_URL);
  const fixture = await workspace(t, "pm-monitor-assets-");
  const { url } = await start(t, { usagePath: path.join(fixture.state, "missing.sqlite"), roots: fixture.roots });
  const served = await request(url, "/app.js");
  assert.equal(served.status, 200);
  const sources = [page.APP_JS, await import("node:fs/promises").then(({ readFile }) => readFile(new URL(PAGE_URL), "utf8")), served.text];
  for (const source of sources) {
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"]) {
      assert.equal(source.includes(banned), false, banned);
    }
  }
});

test("relative times refresh on every tick even when the data is unchanged", async () => {
  const clock = { now: Date.parse("2026-12-12T11:59:05.000Z") };
  const app = await runApp({ hash: "#calls", clock });
  const row = rowWithText(app.document, "alpha");
  assert.ok(row);
  const timeCell = row.children[0];
  assert.equal(timeCell.textContent.trim(), "刚刚");
  clock.now += 10 * 60 * 1000;
  app.document.resetMutations();
  await app.tick();
  assert.equal(rowWithText(app.document, "alpha"), row, "the row is kept");
  assert.equal(timeCell.textContent.trim(), "10分钟前");
  assert.deepEqual(app.document.mutations, { appends: 0, removals: 0 }, "only text changes");
});

// ---- Round-1 review regressions (main agent) ----

function payloadWith(overrides) {
  return (route) => {
    for (const [prefix, value] of Object.entries(overrides)) {
      if (route.startsWith(prefix)) return typeof value === "function" ? value() : value;
    }
    return defaultPayload(route);
  };
}

test("R1 a cached row filtered out by search can be dropped on the next refresh without array methods", async () => {
  let calls = { calls: [
    { id: 1, ts: "2026-12-12T11:59:00.000Z", client: "c", tool: "alpha", project: "/one", ok: 1, duration_ms: 1, args_excerpt: "a", result_excerpt: "b" },
  ] };
  const app = await runApp({ hash: "#calls", payload: payloadWith({ "/api/calls": () => calls }) });
  const search = app.document.getElementById("calls-search");
  search.value = "alpha";
  search.dispatch("input");
  calls = { calls: [
    { id: 2, ts: "2026-12-12T11:59:30.000Z", client: "c", tool: "beta", project: "/two", ok: 1, duration_ms: 1, args_excerpt: "c", result_excerpt: "d" },
    ...calls.calls,
  ] };
  await app.tick();
  calls = { calls: calls.calls.filter((call) => call.id !== 2) };
  await app.tick();
  assert.equal(app.document.getElementById("error").hidden, true, app.document.getElementById("error").textContent);
  assert.equal(rowWithText(app.document, "beta"), undefined);
});

test("R3 chart bars never intercept pointer events meant for the hit area", async () => {
  const page = await import(PAGE_URL);
  assert.match(page.APP_CSS, /\.chart-bar\{[^}]*pointer-events:\s*none/u);
});

test("R4 opened details nested inside a conversation call stay open when the row is rebuilt", async () => {
  let result = "first";
  const turns = () => ({ turns: [{ host: "pi", sessionId: "s", file: "/f.jsonl", project: "/p", ts: "2026-12-12T11:59:00.000Z", sidechain: false, userText: "hi",
    calls: [{ kind: "mcp", tool: "pm_brief", input: "in", result, isError: false, ts: "2026-12-12T11:59:00.000Z" }] }], skipped: [] });
  const app = await runApp({ hash: "#conversations", payload: payloadWith({ "/api/conversations": turns }) });
  const row = rowWithText(app.document, "pm_brief");
  const inputDetails = row.querySelectorAll("details").find((node) => node.querySelector("summary")?.textContent.includes("输入"));
  assert.ok(inputDetails);
  inputDetails.open = true;
  result = "second";
  await app.tick();
  const again = rowWithText(app.document, "pm_brief");
  const reopened = again.querySelectorAll("details").find((node) => node.querySelector("summary")?.textContent.includes("输入"));
  assert.equal(reopened.open, true);
  assert.ok(again.textContent.includes("second"));
});

test("R5 an opened chart data table stays open when the trends change", async () => {
  let calls = 1;
  const trends = () => ({ window: "24h", bucketMs: 3600000, buckets: [{ start: "2026-12-12T11:00:00.000Z", calls, callsFailed: 0, runs: 0, runsFailed: 0, cost: 0 }] });
  const app = await runApp({ hash: "#overview", payload: payloadWith({ "/api/trends": trends }) });
  const tables = () => app.document.querySelectorAll("details").filter((node) => node.querySelector("summary")?.textContent.includes("数据表"));
  assert.equal(tables().length, 3);
  tables()[0].open = true;
  calls = 2;
  await app.tick();
  assert.equal(tables()[0].open, true);
  assert.ok(tables()[0].textContent.includes("2"));
});

test("R6 the overview counts every conversation turn in range, not just the listed ones", async () => {
  const turns = Array.from({ length: 50 }, (_, index) => ({ host: "pi", sessionId: "s", file: `/f${index}.jsonl`, project: "/p",
    ts: new Date(Date.UTC(2026, 11, 12, 11, 0, index)).toISOString(), sidechain: false, userText: "u", calls: [] }));
  const app = await runApp({ hash: "#overview", payload: payloadWith({ "/api/conversations": { turns, skipped: [], total: 51 } }) });
  const card = app.document.querySelectorAll(".tile").find((node) => node.textContent.includes("对话轮"));
  assert.ok(card.textContent.includes("51"), card.textContent);
});

test("R6 scanConversations reports the total before the limit", async (t) => {
  const { scanConversations } = await import("../src/transcripts.js");
  const base = mkdtempSync(path.join(os.tmpdir(), "pm-total-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const directory = path.join(base, "claude", "project");
  mkdirSync(directory, { recursive: true });
  const records = [];
  for (let index = 0; index < 3; index += 1) {
    const ts = new Date(Date.UTC(2026, 11, 12, 10, index)).toISOString();
    records.push({ type: "user", timestamp: ts, sessionId: "s", cwd: "/w", message: { content: `q${index}` } });
    records.push({ type: "assistant", timestamp: ts, sessionId: "s", cwd: "/w", message: { content: [{ type: "tool_use", id: `t${index}`, name: "mcp__pm-skill__pm_brief", input: {} }] } });
  }
  writeFileSync(path.join(directory, "s.jsonl"), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  const result = await scanConversations({ roots: { claudeCode: path.join(base, "claude") }, limit: 1 });
  assert.equal(result.turns.length, 1);
  assert.equal(result.total, 3);
});

test("R8 search is re-applied when a row's relative time text changes", async () => {
  const clock = { now: Date.parse("2026-12-12T11:59:55.000Z") };
  const app = await runApp({ hash: "#calls", clock });
  const search = app.document.getElementById("calls-search");
  search.value = "55秒前";
  search.dispatch("input");
  const row = rowWithText(app.document, "alpha");
  assert.equal(row.hidden, false);
  clock.now += 10_000;
  await app.tick();
  assert.equal(row.hidden, true, "the row no longer matches the search text");
  assert.ok(app.document.getElementById("calls-count").textContent.includes("0 / 1"));
});

test("R9 cached rows hidden by search still age, so they reappear when the search matches", async () => {
  const clock = { now: Date.parse("2026-12-12T12:00:00.000Z") };
  let calls = { calls: [] };
  const app = await runApp({ hash: "#calls", clock, payload: payloadWith({ "/api/calls": () => calls }) });
  const search = app.document.getElementById("calls-search");
  search.value = "1分钟前";
  search.dispatch("input");
  calls = { calls: [{ id: 7, ts: "2026-12-12T12:00:00.000Z", client: "c", tool: "gamma", project: "/g", ok: 1, duration_ms: 1, args_excerpt: "a", result_excerpt: "b" }] };
  await app.tick();
  assert.equal(rowWithText(app.document, "gamma"), undefined, "a fresh call does not match yet");
  clock.now += 65_000;
  await app.tick();
  const row = rowWithText(app.document, "gamma");
  assert.ok(row, "the row is attached once its time text matches");
  assert.equal(row.hidden, false);
  assert.ok(app.document.getElementById("calls-count").textContent.includes("1 / 1"));
});
