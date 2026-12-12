import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  createMonitorServer,
  startMonitorServer,
} from "../src/monitor-server.js";
import {
  openUsageLog,
  readCalls,
  summarize,
  usageLogPath,
} from "../src/usage-log.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "src", "monitor-cli.js");
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function temporaryDirectory(t, prefix = "pm-monitor-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function rootsAt(base) {
  return { claudeCode: join(base, "claude"), pi: join(base, "pi") };
}

function transcript(root, project, name, records) {
  const directory = join(root, project);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, name), `${records.map(JSON.stringify).join("\n")}\n`);
}

function fixtureLog(t) {
  const state = temporaryDirectory(t, "pm-monitor-state-");
  const env = { PM_SKILL_STATE_DIR: state };
  const log = openUsageLog({ env });
  const rows = [
    ["2026-12-12T10:00:00.000Z", "alpha", "/one", true, "ok"],
    ["2026-12-12T11:00:00.000Z", "beta", "/two", false, "failed"],
    ["2026-12-12T12:00:00.000Z", "alpha", "/one", true, "<img src=x onerror=alert(1)>"],
  ];
  for (const [ts, tool, project, ok, argument] of rows) {
    log.record({
      ts,
      client: "fixture-client",
      client_version: "1",
      server_pid: process.pid,
      tool,
      capability: null,
      project,
      ok,
      error_code: ok ? null : "FAIL",
      duration_ms: ok ? 12 : 25,
      arguments: argument,
      result: { ok },
    });
  }
  log.close();
  return usageLogPath({ env });
}

function httpCall(url, path, { method = "GET", host } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const call = request({
      hostname: "127.0.0.1",
      port: target.port,
      path,
      method,
      headers: { Host: host ?? `127.0.0.1:${target.port}` },
    }, (response) => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    call.once("error", reject);
    call.end();
  });
}

async function listening(t, options) {
  const started = await startMonitorServer(options);
  t.after(() => new Promise((resolve, reject) => {
    started.server.close((error) => error ? reject(error) : resolve());
  }));
  return started;
}

function json(response) {
  return JSON.parse(response.body);
}

function hash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function outputLine(child) {
  return new Promise((resolve, reject) => {
    let text = "";
    const timeout = setTimeout(() => reject(new Error("CLI output timed out")), 5000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      text += chunk;
      const index = text.indexOf("\n");
      if (index === -1) return;
      clearTimeout(timeout);
      resolve(text.slice(0, index));
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

function childExit(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

test("S1 summary and calls match usage readers and missing databases are empty", async (t) => {
  const usagePath = fixtureLog(t);
  const roots = rootsAt(temporaryDirectory(t));
  const { url } = await listening(t, { usagePath, roots });

  assert.deepEqual(json(await httpCall(url, "/api/summary")), summarize(usagePath));
  assert.deepEqual(json(await httpCall(url, "/api/calls?limit=2&tool=alpha&project=%2Fone&since=2026-12-12T09%3A00%3A00Z")), {
    calls: readCalls(usagePath, {
      limit: 2,
      tool: "alpha",
      project: "/one",
      since: "2026-12-12T09:00:00Z",
    }),
  });

  const missing = join(temporaryDirectory(t), "missing.sqlite");
  const empty = await listening(t, { usagePath: missing, roots });
  assert.deepEqual(json(await httpCall(empty.url, "/api/summary")), {
    total: 0, ok: 0, failed: 0, byTool: [], byProject: [], byClient: [], first: null, last: null,
  });
  assert.deepEqual(json(await httpCall(empty.url, "/api/calls")), { calls: [] });
});

test("S2 conversation filters work and invalid query values return 400", async (t) => {
  const base = temporaryDirectory(t);
  const roots = rootsAt(base);
  transcript(roots.claudeCode, "project", "claude.jsonl", [
    { type: "user", sessionId: "c", cwd: "/claude", message: { content: "claude user" } },
    { type: "assistant", timestamp: "2026-12-12T10:00:00Z", sessionId: "c", cwd: "/claude", message: { content: [
      { type: "tool_use", id: "c1", name: "mcp__pm-skill__pm_tree", input: {} },
    ] } },
  ]);
  transcript(roots.pi, "project", "pi.jsonl", [
    { type: "session", id: "p", cwd: "/pi" },
    { type: "message", message: { role: "user", content: "pi user" } },
    { type: "message", timestamp: "2026-12-12T12:00:00Z", message: { role: "assistant", content: [
      { type: "toolCall", id: "p1", name: "pm_skill_tree", arguments: {} },
    ] } },
  ]);
  const usagePath = join(base, "missing.sqlite");
  const { url } = await listening(t, { usagePath, roots, cacheMs: 0 });

  const all = json(await httpCall(url, "/api/conversations?limit=1"));
  assert.equal(all.turns.length, 1);
  assert.equal(all.turns[0].host, "pi");
  const claude = json(await httpCall(url, "/api/conversations?host=claude-code&since=2026-12-12T09%3A00%3A00Z"));
  assert.deepEqual(claude.turns.map((turn) => turn.host), ["claude-code"]);
  const recent = json(await httpCall(url, "/api/conversations?since=2026-12-12T11%3A00%3A00Z"));
  assert.deepEqual(recent.turns.map((turn) => turn.host), ["pi"]);

  for (const path of [
    "/api/conversations?limit=0",
    "/api/conversations?limit=501",
    "/api/conversations?limit=x",
    "/api/conversations?host=other",
    "/api/conversations?since=bad",
  ]) {
    const response = await httpCall(url, path);
    assert.equal(response.status, 400, path);
    assert.equal(json(response).error.code, "INVALID_ARGUMENT");
  }
});

test("S3-S7 routing, headers, assets, and hostile text are safe", async (t) => {
  const usagePath = fixtureLog(t);
  const roots = rootsAt(temporaryDirectory(t));
  const { url } = await listening(t, { usagePath, roots });
  const port = new URL(url).port;

  const evil = await httpCall(url, "/api/calls", { host: `evil.example:${port}` });
  assert.equal(evil.status, 421);
  assert.equal(evil.body.includes("fixture-client"), false);
  for (const method of ["POST", "PUT", "DELETE"]) {
    assert.equal((await httpCall(url, "/api/summary", { method })).status, 405);
  }
  assert.equal((await httpCall(url, "/missing")).status, 404);
  assert.equal((await httpCall(url, "/api/calls?extra=1")).status, 400);
  assert.equal((await httpCall(url, "/api/calls?limit=1001")).status, 400);

  const responses = [
    await httpCall(url, "/"),
    await httpCall(url, "/app.js"),
    await httpCall(url, "/app.css"),
    await httpCall(url, "/api/summary"),
    await httpCall(url, "/missing"),
    evil,
  ];
  for (const response of responses) {
    assert.equal(response.headers["content-security-policy"], CSP);
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["referrer-policy"], "no-referrer");
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-frame-options"], "DENY");
    assert.equal(response.headers["access-control-allow-origin"], undefined);
  }

  const page = responses[0].body;
  assert.doesNotMatch(page, /<script(?:\s[^>]*)?>\s*[^<\s]/iu);
  assert.equal(page.includes("style="), false);
  const script = responses[1].body;
  for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"]) {
    assert.equal(script.includes(banned), false, banned);
  }
  const calls = await httpCall(url, "/api/calls?tool=alpha");
  assert.match(calls.body, /<img src=x onerror=alert\(1\)>/u);
  assert.match(calls.headers["content-type"], /^application\/json/u);
});

test("S8 conversation cache reuses results, deduplicates in-flight scans, and expires", async (t) => {
  const base = temporaryDirectory(t);
  let clock = 1000;
  let scans = 0;
  let release;
  const firstScan = new Promise((resolve) => { release = resolve; });
  const scan = async () => {
    scans += 1;
    if (scans === 1) await firstScan;
    return { turns: [{ host: "pi", calls: [] }], skipped: [] };
  };
  const { url } = await listening(t, {
    usagePath: join(base, "missing.sqlite"),
    roots: rootsAt(base),
    scan,
    cacheMs: 100,
    now: () => clock,
  });

  const first = httpCall(url, "/api/conversations?limit=10");
  const second = httpCall(url, "/api/conversations?limit=10");
  for (let attempt = 0; scans === 0 && attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(scans, 1);
  release();
  await Promise.all([first, second]);
  await httpCall(url, "/api/conversations?limit=10");
  assert.equal(scans, 1);
  clock += 101;
  await httpCall(url, "/api/conversations?limit=10");
  assert.equal(scans, 2);
});

test("S9 servers listen only on 127.0.0.1", async (t) => {
  const base = temporaryDirectory(t);
  const started = await listening(t, {
    usagePath: join(base, "missing.sqlite"),
    roots: rootsAt(base),
  });
  assert.equal(started.server.address().address, "127.0.0.1");
});

test("S10 CLI serves, answers, stops on SIGTERM, and rejects an invalid port", async (t) => {
  const base = temporaryDirectory(t);
  const state = join(base, "state");
  const roots = rootsAt(base);
  mkdirSync(state);
  mkdirSync(roots.claudeCode, { recursive: true });
  mkdirSync(roots.pi, { recursive: true });
  const child = spawn(process.execPath, [CLI, "serve", "--port", "0"], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: join(base, "home"),
      PM_SKILL_STATE_DIR: state,
      PM_SKILL_CLAUDE_PROJECTS: roots.claudeCode,
      PM_SKILL_PI_SESSIONS: roots.pi,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const line = JSON.parse(await outputLine(child));
  assert.match(line.url, /^http:\/\/127\.0\.0\.1:\d+\/$/u);
  assert.deepEqual(json(await httpCall(line.url, "/api/summary")), {
    total: 0, ok: 0, failed: 0, byTool: [], byProject: [], byClient: [], first: null, last: null,
  });
  const exit = childExit(child);
  child.kill("SIGTERM");
  // Windows cannot deliver SIGTERM: kill() terminates the process, so only POSIX exits 0.
  assert.deepEqual(await exit, process.platform === "win32" ? { code: null, signal: "SIGTERM" } : { code: 0, signal: null });
  assert.equal(stderr, "");

  const invalid = spawnSync(process.execPath, [CLI, "serve", "--port", "70000"], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: join(base, "home"),
      PM_SKILL_STATE_DIR: state,
      PM_SKILL_CLAUDE_PROJECTS: roots.claudeCode,
      PM_SKILL_PI_SESSIONS: roots.pi,
    },
  });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.equal(JSON.parse(invalid.stderr).error.code, "INVALID_ARGUMENT");

  const blocker = createHttpServer();
  await new Promise((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const occupiedPort = blocker.address().port;
  const occupied = spawnSync(process.execPath, [CLI, "serve", "--port", String(occupiedPort)], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: join(base, "home"),
      PM_SKILL_STATE_DIR: state,
      PM_SKILL_CLAUDE_PROJECTS: roots.claudeCode,
      PM_SKILL_PI_SESSIONS: roots.pi,
    },
  });
  assert.equal(occupied.status, 1);
  assert.equal(occupied.stdout, "");
  assert.equal(JSON.parse(occupied.stderr).error.code, "EADDRINUSE");
});

test("S11 serving every route does not change usage database bytes", async (t) => {
  const usagePath = fixtureLog(t);
  const before = hash(usagePath);
  const roots = rootsAt(temporaryDirectory(t));
  const { url } = await listening(t, { usagePath, roots });
  for (const path of ["/", "/app.js", "/app.css", "/api/summary", "/api/calls", "/api/conversations", "/missing"]) {
    await httpCall(url, path);
  }
  assert.equal(hash(usagePath), before);
});

test("internal failures expose only a stable error", async (t) => {
  const base = temporaryDirectory(t);
  const server = createMonitorServer({
    usagePath: join(base, "missing.sqlite"),
    roots: rootsAt(base),
    scan: async () => { throw new Error(`/secret/${base}`); },
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const response = await httpCall(`http://127.0.0.1:${address.port}/`, "/api/conversations");
  assert.equal(response.status, 500);
  assert.deepEqual(json(response), { error: { code: "INTERNAL_ERROR", message: "operation failed" } });
  assert.equal(response.body.includes(base), false);
});

test("conversation cache stays bounded when the query changes every refresh", async (t) => {
  const base = temporaryDirectory(t);
  let scans = 0;
  const scan = async () => {
    scans += 1;
    return { turns: [], skipped: [] };
  };
  const { url } = await listening(t, {
    usagePath: join(base, "missing.sqlite"),
    roots: rootsAt(base),
    scan,
    cacheMs: 60 * 60 * 1000,
    now: () => 1000,
  });
  const since = (index) => new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString();
  for (let index = 0; index < 40; index += 1) {
    await httpCall(url, `/api/conversations?since=${encodeURIComponent(since(index))}`);
  }
  assert.equal(scans, 40);
  await httpCall(url, `/api/conversations?since=${encodeURIComponent(since(39))}`);
  assert.equal(scans, 40, "the newest key is still cached");
  await httpCall(url, `/api/conversations?since=${encodeURIComponent(since(0))}`);
  assert.equal(scans, 41, "the oldest key was evicted");
});

test("the page floors its conversation window to the minute so refreshes share a cache entry", async (t) => {
  const { sinceForWindow } = await import("../src/monitor-server.js");
  const windowMs = 24 * 60 * 60 * 1000;
  const first = Date.UTC(2026, 11, 12, 10, 30, 5, 123);
  assert.equal(sinceForWindow(first, windowMs), "2026-12-11T10:30:00.000Z");
  assert.equal(sinceForWindow(first + 5000, windowMs), sinceForWindow(first, windowMs));
  const base = temporaryDirectory(t);
  const { url } = await listening(t, { usagePath: join(base, "missing.sqlite"), roots: rootsAt(base) });
  const app = await httpCall(url, "/app.js");
  assert.match(app.body, /sinceForWindow\(Date\.now\(\)/u);
  assert.doesNotMatch(app.body, /new Date\(Date\.now\(\) - Number\(windowMs\)\)/u);
});

test("a superseded page refresh does not overwrite newer filter results", async (t) => {
  const vm = await import("node:vm");
  const base = temporaryDirectory(t);
  const { url } = await listening(t, { usagePath: join(base, "missing.sqlite"), roots: rootsAt(base) });
  const source = (await httpCall(url, "/app.js")).body;
  class FakeNode {
    constructor(name) {
      this.name = name;
      this.children = [];
      this.textContent = "";
      this.value = "";
      this.className = "";
      this.listeners = {};
    }
    get firstChild() { return this.children[0] ?? null; }
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); }
    append(...nodes) { this.children.push(...nodes); }
    addEventListener(type, listener) { this.listeners[type] = listener; }
  }
  const nodes = new Map();
  const byId = (id) => {
    if (!nodes.has(id)) nodes.set(id, new FakeNode(id));
    return nodes.get(id);
  };
  byId("window").value = "86400000";
  const pending = [];
  const context = vm.createContext({
    document: { getElementById: byId, createElement: (name) => new FakeNode(name) },
    fetch: (path) => new Promise((resolve) => pending.push({ path, resolve })),
    setInterval: () => 1,
    clearInterval: () => {},
    URLSearchParams,
  });
  vm.runInContext(source, context);
  const flush = async () => {
    for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const body = (path, label) => {
    if (path.startsWith("/api/summary")) return { total: 0, ok: 0, failed: 0, last: null, byTool: [] };
    if (path.startsWith("/api/calls")) return { calls: [] };
    return { turns: [{ ts: label, host: label, project: null, userText: null, calls: [] }], skipped: [] };
  };
  const respond = (entry, label) => entry.resolve({ ok: true, json: async () => body(entry.path, label) });
  assert.equal(pending.length, 3);
  byId("host").value = "pi";
  byId("host").listeners.change();
  assert.equal(pending.length, 6);
  assert.match(pending[5].path, /host=pi/u);
  for (const entry of pending.slice(3)) respond(entry, "pi");
  await flush();
  for (const entry of pending.slice(0, 3)) respond(entry, "all");
  await flush();
  const rows = byId("conversations").children;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].children[1].textContent, "pi");
});

test("capacity eviction never drops an in-flight conversation scan", async (t) => {
  const base = temporaryDirectory(t);
  const counts = new Map();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const heldSince = "2026-11-30T00:00:00.000Z";
  const scan = async ({ since }) => {
    counts.set(since, (counts.get(since) ?? 0) + 1);
    if (since === heldSince) await held;
    return { turns: [], skipped: [] };
  };
  const { url } = await listening(t, {
    usagePath: join(base, "missing.sqlite"),
    roots: rootsAt(base),
    scan,
    cacheMs: 60 * 60 * 1000,
    now: () => 1000,
  });
  const path = (since) => `/api/conversations?since=${encodeURIComponent(since)}`;
  const first = httpCall(url, path(heldSince));
  for (let attempt = 0; !counts.has(heldSince) && attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  for (let index = 0; index < 40; index += 1) {
    await httpCall(url, path(new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString()));
  }
  const second = httpCall(url, path(heldSince));
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  await Promise.all([first, second]);
  assert.equal(counts.get(heldSince), 1);
});

test("timer ticks do not supersede a slow refresh, so it still renders", async (t) => {
  const vm = await import("node:vm");
  const base = temporaryDirectory(t);
  const { url } = await listening(t, { usagePath: join(base, "missing.sqlite"), roots: rootsAt(base) });
  const source = (await httpCall(url, "/app.js")).body;
  class FakeNode {
    constructor(name) {
      this.name = name;
      this.children = [];
      this.textContent = "";
      this.value = "";
      this.className = "";
      this.listeners = {};
    }
    get firstChild() { return this.children[0] ?? null; }
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); }
    append(...nodes) { this.children.push(...nodes); }
    addEventListener(type, listener) { this.listeners[type] = listener; }
  }
  const nodes = new Map();
  const byId = (id) => {
    if (!nodes.has(id)) nodes.set(id, new FakeNode(id));
    return nodes.get(id);
  };
  byId("window").value = "86400000";
  const pending = [];
  let tick = null;
  const context = vm.createContext({
    document: { getElementById: byId, createElement: (name) => new FakeNode(name) },
    fetch: (path) => new Promise((resolve) => pending.push({ path, resolve })),
    setInterval: (callback) => { tick = callback; return 1; },
    clearInterval: () => {},
    URLSearchParams,
  });
  vm.runInContext(source, context);
  const flush = async () => {
    for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  assert.equal(pending.length, 3);
  tick();
  tick();
  assert.equal(pending.length, 3, "ticks wait for the running refresh");
  for (const entry of pending) {
    const body = entry.path.startsWith("/api/summary")
      ? { total: 0, ok: 0, failed: 0, last: null, byTool: [] }
      : entry.path.startsWith("/api/calls")
        ? { calls: [] }
        : { turns: [{ ts: "slow", host: "pi", project: null, userText: null, calls: [] }], skipped: [] };
    entry.resolve({ ok: true, json: async () => body });
  }
  await flush();
  assert.equal(byId("conversations").children.length, 1);
  tick();
  assert.equal(pending.length, 6, "the next tick refreshes again");
});

test("settled scans restore the cache limit without waiting for a new query", async (t) => {
  const base = temporaryDirectory(t);
  const counts = new Map();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const scan = async ({ since }) => {
    counts.set(since, (counts.get(since) ?? 0) + 1);
    await held;
    return { turns: [], skipped: [] };
  };
  const { url } = await listening(t, {
    usagePath: join(base, "missing.sqlite"),
    roots: rootsAt(base),
    scan,
    cacheMs: 60 * 60 * 1000,
    now: () => 1000,
  });
  const since = (index) => new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString();
  const path = (index) => `/api/conversations?since=${encodeURIComponent(since(index))}`;
  const requests = [];
  for (let index = 0; index < 33; index += 1) requests.push(httpCall(url, path(index)));
  for (let attempt = 0; counts.size < 33 && attempt < 200; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  release();
  await Promise.all(requests);
  await httpCall(url, path(32));
  assert.equal(counts.get(since(32)), 1, "the newest settled entry is kept");
  await httpCall(url, path(0));
  assert.equal(counts.get(since(0)), 2, "the oldest settled entry was evicted");
});
