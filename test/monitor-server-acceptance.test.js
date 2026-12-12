import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  openUsageLog,
  readCalls,
  summarize,
  usageLogPath,
} from "../src/usage-log.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const MONITOR_URL = pathToFileURL(path.join(ROOT, "src/monitor-server.js")).href;
const MONITOR_CLI = path.join(ROOT, "src/monitor-cli.js");
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const EMPTY_SUMMARY = {
  total: 0,
  ok: 0,
  failed: 0,
  byTool: [],
  byProject: [],
  byClient: [],
  first: null,
  last: null,
};

async function monitorApi() {
  return import(MONITOR_URL);
}

async function workspace(t, prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = path.join(root, "state");
  const home = path.join(root, "home");
  const roots = {
    claudeCode: path.join(root, "claude-projects"),
    pi: path.join(root, "pi-sessions"),
  };
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(roots.claudeCode, { recursive: true }),
    mkdir(roots.pi, { recursive: true }),
  ]);
  const env = {
    ...process.env,
    HOME: home,
    PM_SKILL_STATE_DIR: state,
    PM_SKILL_CLAUDE_PROJECTS: roots.claudeCode,
    PM_SKILL_PI_SESSIONS: roots.pi,
  };
  return { root, state, home, roots, env };
}

function makeUsageFixture(state) {
  const options = { env: { ...process.env, PM_SKILL_STATE_DIR: state }, home: state };
  const log = openUsageLog(options);
  log.record({
    ts: "2026-12-12T08:00:00.000Z",
    client: "acceptance-client",
    client_version: "1.0.0",
    server_pid: 101,
    tool: "pm_tree",
    capability: "plan.tree",
    project: "/fixture/alpha",
    ok: true,
    duration_ms: 12,
    arguments: { project: "/fixture/alpha", payload: "<img src=x onerror=alert(1)>" },
    result: { ok: true },
  });
  log.record({
    ts: "2026-12-12T09:00:00.000Z",
    client: "acceptance-client",
    client_version: "1.0.0",
    server_pid: 101,
    tool: "pm_brief",
    capability: "plan.brief",
    project: "/fixture/beta",
    ok: false,
    error_code: "FIXTURE_ERROR",
    duration_ms: 34,
    arguments: { project: "/fixture/beta" },
    result: { error: "fixture" },
  });
  log.close();
  return usageLogPath(options);
}

async function writeJsonl(file, rows) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

async function makeTranscriptFixtures(roots) {
  await writeJsonl(path.join(roots.claudeCode, "project-a", "claude.jsonl"), [
    {
      type: "user",
      timestamp: "2026-12-12T10:00:00.000Z",
      sessionId: "claude-session",
      cwd: "/fixture/claude",
      message: { role: "user", content: "Claude fixture" },
    },
    {
      type: "assistant",
      timestamp: "2026-12-12T10:00:01.000Z",
      sessionId: "claude-session",
      cwd: "/fixture/claude",
      message: {
        content: [{
          type: "tool_use",
          id: "claude-call",
          name: "mcp__pm-skill__pm_tree",
          input: { project: "/fixture/claude" },
        }],
      },
    },
  ]);
  await writeJsonl(path.join(roots.pi, "project-b", "pi.jsonl"), [
    {
      type: "session",
      id: "pi-session",
      timestamp: "2026-12-12T11:00:00.000Z",
      cwd: "/fixture/pi",
    },
    {
      type: "message",
      timestamp: "2026-12-12T11:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "Pi fixture" }] },
    },
    {
      type: "message",
      timestamp: "2026-12-12T11:00:01.000Z",
      message: {
        role: "assistant",
        content: [{
          type: "toolCall",
          id: "pi-call",
          name: "pm_skill_brief",
          arguments: { project: "/fixture/pi" },
        }],
      },
    },
  ]);
}

async function closeServer(server) {
  if (!server?.listening) return;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function startServer(t, options) {
  const { startMonitorServer } = await monitorApi();
  const started = await startMonitorServer(options);
  t.after(() => closeServer(started.server));
  return started;
}

function request(url, route, { method = "GET", headers = {} } = {}) {
  const target = new URL(route, url);
  return new Promise((resolve, reject) => {
    const request = http.request(target, { method, headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        headers: response.headers,
        text: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.once("error", reject);
    request.end();
  });
}

function json(response) {
  assert.doesNotThrow(() => JSON.parse(response.text), response.text);
  return JSON.parse(response.text);
}

function assertError(response, status, code) {
  assert.equal(response.status, status, response.text);
  const body = json(response);
  assert.equal(body.error?.code, code);
  assert.equal(typeof body.error?.message, "string");
  return body;
}

function assertSecurityHeaders(response) {
  assert.equal(response.headers["content-security-policy"], CSP);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-frame-options"], "DENY");
  assert.equal(response.headers["access-control-allow-origin"], undefined);
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

test("S1 summary and calls match usage-log readers; a missing DB is empty", async (t) => {
  const fixture = await workspace(t, "pm-monitor-s1-");
  const usagePath = makeUsageFixture(fixture.state);
  const { url } = await startServer(t, { usagePath, roots: fixture.roots });

  const summary = await request(url, "/api/summary");
  assert.equal(summary.status, 200);
  assert.deepEqual(json(summary), summarize(usagePath));

  const calls = await request(url, "/api/calls?limit=1&tool=pm_tree&project=%2Ffixture%2Falpha&since=2026-12-12T07%3A00%3A00.000Z");
  assert.equal(calls.status, 200);
  assert.deepEqual(json(calls), {
    calls: readCalls(usagePath, {
      limit: 1,
      tool: "pm_tree",
      project: "/fixture/alpha",
      since: "2026-12-12T07:00:00.000Z",
    }),
  });

  const missingPath = path.join(fixture.root, "missing", "usage.sqlite");
  const missing = await startServer(t, { usagePath: missingPath, roots: fixture.roots });
  assert.deepEqual(json(await request(missing.url, "/api/summary")), EMPTY_SUMMARY);
  assert.deepEqual(json(await request(missing.url, "/api/calls")), { calls: [] });
});

test("S2 conversations return fixtures and validate host, since, and limit", async (t) => {
  const fixture = await workspace(t, "pm-monitor-s2-");
  await makeTranscriptFixtures(fixture.roots);
  const { url } = await startServer(t, {
    usagePath: path.join(fixture.root, "missing.sqlite"),
    roots: fixture.roots,
  });

  const all = json(await request(url, "/api/conversations"));
  assert.deepEqual(all.turns.map((turn) => turn.sessionId), ["pi-session", "claude-session"]);
  assert.deepEqual(all.skipped, []);

  const pi = json(await request(url, "/api/conversations?host=pi"));
  assert.deepEqual(pi.turns.map((turn) => turn.host), ["pi"]);
  const claude = json(await request(url, "/api/conversations?host=claude-code"));
  assert.deepEqual(claude.turns.map((turn) => turn.host), ["claude-code"]);
  const recent = json(await request(url, "/api/conversations?since=2026-12-12T10%3A30%3A00.000Z"));
  assert.deepEqual(recent.turns.map((turn) => turn.sessionId), ["pi-session"]);
  const limited = json(await request(url, "/api/conversations?limit=1"));
  assert.deepEqual(limited.turns.map((turn) => turn.sessionId), ["pi-session"]);

  for (const query of [
    "limit=0", "limit=501", "limit=1.5", "limit=nope",
    "since=not-a-date", "host=other", "extra=1",
  ]) {
    assertError(await request(url, `/api/conversations?${query}`), 400, "INVALID_ARGUMENT");
  }
  for (const query of ["limit=0", "limit=1001", "limit=1.5", "since=nope", "extra=1"]) {
    assertError(await request(url, `/api/calls?${query}`), 400, "INVALID_ARGUMENT");
  }
});

test("S3 rejects an untrusted Host before returning fixture data", async (t) => {
  const fixture = await workspace(t, "pm-monitor-s3-");
  const usagePath = makeUsageFixture(fixture.state);
  const { url } = await startServer(t, { usagePath, roots: fixture.roots });
  const port = new URL(url).port;
  const response = await request(url, "/api/calls", { headers: { Host: `evil.example:${port}` } });
  assertError(response, 421, "MISDIRECTED_REQUEST");
  assert.equal(response.text.includes("pm_tree"), false);
  assert.equal(response.text.includes("fixture/alpha"), false);
});

test("S4 methods, paths, query keys, and internal failures use JSON errors", async (t) => {
  const fixture = await workspace(t, "pm-monitor-s4-");
  const { url } = await startServer(t, {
    usagePath: path.join(fixture.root, "missing.sqlite"),
    roots: fixture.roots,
    scan: async () => { throw new Error(`/secret/${fixture.root}/stack`); },
  });
  for (const method of ["POST", "PUT", "DELETE"]) {
    assertError(await request(url, "/api/summary", { method }), 405, "METHOD_NOT_ALLOWED");
  }
  assertError(await request(url, "/unknown"), 404, "NOT_FOUND");
  assertError(await request(url, "/api/summary?extra=1"), 400, "INVALID_ARGUMENT");
  const failure = await request(url, "/api/conversations");
  const body = assertError(failure, 500, "INTERNAL_ERROR");
  assert.equal(body.error.message, "operation failed");
  assert.equal(failure.text.includes(fixture.root), false);
  assert.equal(failure.text.includes("stack"), false);
});

test("S5 every response class has security headers and no CORS", async (t) => {
  const fixture = await workspace(t, "pm-monitor-s5-");
  const { url } = await startServer(t, {
    usagePath: path.join(fixture.root, "missing.sqlite"),
    roots: fixture.roots,
  });
  const port = new URL(url).port;
  const responses = [
    await request(url, "/"),
    await request(url, "/app.js"),
    await request(url, "/app.css"),
    await request(url, "/api/summary"),
    await request(url, "/api/calls?limit=bad"),
    await request(url, "/missing"),
    await request(url, "/", { method: "POST" }),
    await request(url, "/api/summary", { headers: { Host: `evil.example:${port}` } }),
    await request(url, "/", { method: "HEAD" }),
  ];
  for (const response of responses) assertSecurityHeaders(response);
  assert.equal(responses.at(-1).text, "");
});

test("S6 page assets are external and client code avoids unsafe DOM APIs", async (t) => {
  const fixture = await workspace(t, "pm-monitor-s6-");
  const { url } = await startServer(t, {
    usagePath: path.join(fixture.root, "missing.sqlite"),
    roots: fixture.roots,
  });
  const htmlResponse = await request(url, "/");
  const scriptResponse = await request(url, "/app.js");
  const cssResponse = await request(url, "/app.css");
  assert.match(htmlResponse.headers["content-type"], /^text\/html; charset=utf-8$/i);
  assert.match(scriptResponse.headers["content-type"], /^text\/javascript; charset=utf-8$/i);
  assert.match(cssResponse.headers["content-type"], /^text\/css; charset=utf-8$/i);

  const scripts = [...htmlResponse.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)];
  assert.ok(scripts.length >= 1);
  for (const [, attributes, body] of scripts) {
    assert.match(attributes, /\bsrc=["']\/app\.js["']/u);
    assert.equal(body.trim(), "");
  }
  assert.doesNotMatch(htmlResponse.text, /\sstyle\s*=/iu);
  assert.doesNotMatch(htmlResponse.text, /\son[a-z]+\s*=/iu);
  assert.match(htmlResponse.text, /\/app\.css/u);
  assert.match(`${htmlResponse.text}\n${scriptResponse.text}`, /总览/u);
  assert.match(`${htmlResponse.text}\n${scriptResponse.text}`, /MCP调用/u);
  assert.match(`${htmlResponse.text}\n${scriptResponse.text}`, /对话记录/u);
  assert.match(`${htmlResponse.text}\n${scriptResponse.text}`, /暂停/u);
  assert.match(scriptResponse.text, /5000/u);
  assert.doesNotMatch(
    scriptResponse.text,
    /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval)\b|\bnew\s+Function\b|\.on[a-z]+\s*=/u,
  );
  assert.match(scriptResponse.text, /createElement/u);
  assert.match(scriptResponse.text, /textContent/u);
  assert.match(cssResponse.text, /prefers-color-scheme/u);
  assert.match(cssResponse.text, /@media/u);
});

test("S7 hostile fixture text is returned only as JSON text", async (t) => {
  const fixture = await workspace(t, "pm-monitor-s7-");
  const usagePath = makeUsageFixture(fixture.state);
  const { url } = await startServer(t, { usagePath, roots: fixture.roots });
  const response = await request(url, "/api/calls?tool=pm_tree");
  assert.match(response.headers["content-type"], /^application\/json(?:; charset=utf-8)?$/i);
  const [call] = json(response).calls;
  assert.equal(call.args_excerpt.includes("<img src=x onerror=alert(1)>"), true);
  assert.equal(response.text.includes("<script"), false);
});

test("S8 conversation results are cached and concurrent scans are coalesced", async (t) => {
  const fixture = await workspace(t, "pm-monitor-s8-");
  let clock = 1_000;
  let scans = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const scan = async () => {
    scans += 1;
    await gate;
    return { turns: [{ host: "pi", sessionId: `scan-${scans}` }], skipped: [] };
  };
  const { url } = await startServer(t, {
    usagePath: path.join(fixture.root, "missing.sqlite"),
    roots: fixture.roots,
    scan,
    cacheMs: 100,
    now: () => clock,
  });

  const first = request(url, "/api/conversations?limit=7&host=pi");
  const concurrent = request(url, "/api/conversations?limit=7&host=pi");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(scans, 1);
  release();
  assert.deepEqual(json(await first), json(await concurrent));
  await request(url, "/api/conversations?limit=7&host=pi");
  assert.equal(scans, 1);
  clock += 101;
  await request(url, "/api/conversations?limit=7&host=pi");
  assert.equal(scans, 2);
});

test("S9 startMonitorServer listens only on 127.0.0.1", async (t) => {
  const fixture = await workspace(t, "pm-monitor-s9-");
  const { server, url } = await startServer(t, {
    usagePath: path.join(fixture.root, "missing.sqlite"),
    roots: fixture.roots,
  });
  const address = server.address();
  assert.equal(address.address, "127.0.0.1");
  assert.equal(address.family, "IPv4");
  assert.equal(url, `http://127.0.0.1:${address.port}/`);
});

function waitForUrlLine(child) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`serve URL timeout: ${stderr}`)), 5_000);
    const cleanup = () => clearTimeout(timer);
    child.stderr.setEncoding("utf8");
    child.stdout.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      cleanup();
      try {
        const line = JSON.parse(stdout.slice(0, newline));
        resolve({ line, stdout, getStderr: () => stderr });
      } catch (error) {
        reject(error);
      }
    });
    child.once("error", (error) => { cleanup(); reject(error); });
    child.once("exit", (code) => {
      if (!stdout.includes("\n")) {
        cleanup();
        reject(new Error(`serve exited ${code}: ${stderr}`));
      }
    });
  });
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

test("S10 CLI serve prints URL, serves, stops on SIGTERM, and rejects port 70000", async (t) => {
  const fixture = await workspace(t, "pm-monitor-s10-");
  const child = spawn(process.execPath, [MONITOR_CLI, "serve", "--port", "0"], {
    cwd: ROOT,
    env: fixture.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await waitForExit(child);
    }
  });
  const output = await waitForUrlLine(child);
  assert.deepEqual(Object.keys(output.line), ["url"]);
  assert.match(output.line.url, /^http:\/\/127\.0\.0\.1:\d+\/$/u);
  assert.deepEqual(json(await request(output.line.url, "/api/summary")), EMPTY_SUMMARY);
  child.kill("SIGTERM");
  // Windows cannot deliver SIGTERM: kill() terminates the process, so only POSIX exits 0.
  assert.deepEqual(await waitForExit(child), process.platform === "win32" ? { code: null, signal: "SIGTERM" } : { code: 0, signal: null });
  assert.equal(output.getStderr(), "");

  const invalid = spawnSync(process.execPath, [MONITOR_CLI, "serve", "--port", "70000"], {
    cwd: ROOT,
    env: fixture.env,
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  const error = JSON.parse(invalid.stderr.trim());
  assert.equal(error.error?.code, "INVALID_ARGUMENT");
});

test("S11 serving every route leaves the usage database bytes unchanged", async (t) => {
  const fixture = await workspace(t, "pm-monitor-s11-");
  const usagePath = makeUsageFixture(fixture.state);
  const before = await readFile(usagePath);
  const beforeHash = sha256(before);
  const { url } = await startServer(t, { usagePath, roots: fixture.roots });
  for (const route of [
    "/", "/app.js", "/app.css", "/api/summary", "/api/calls",
    "/api/calls?limit=1&tool=pm_tree", "/api/conversations", "/missing",
  ]) {
    await request(url, route);
  }
  await request(url, "/api/summary", { method: "POST" });
  const after = await readFile(usagePath);
  assert.equal(sha256(after), beforeHash);
  assert.deepEqual(after, before);
  assert.deepEqual(readFileSync(usagePath), before);
});
