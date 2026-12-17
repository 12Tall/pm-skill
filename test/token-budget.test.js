import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CAPABILITIES } from "../src/capabilities.js";
import { describeCapability, listRoles } from "../src/capability-query.js";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BASELINE_PATH = join(ROOT, "test", "fixtures", "token-budget-baseline.json");
const MCP_SERVER = join(ROOT, "src", "mcp-server.js");
const TOP_LEVEL_KEYS = ["capabilities", "files", "mcp", "newRoleMaxBytes"];
const STATIC_FILES = ["SKILL.md", "src/bootstrap-block.js", "src/mandatory-rules.js"];
const EXISTING_ROLES = new Set([
  "roles/admin.md",
  "roles/dispatch.md",
  "roles/evolve.md",
  "roles/git.md",
  "roles/hacker.md",
  "roles/pm.md",
  "roles/report.md",
  "roles/review.md",
]);

function normalizedText(path) {
  return readFileSync(path, "utf8").replaceAll("\r\n", "\n");
}

function bytes(value) {
  return Buffer.byteLength(value.replaceAll("\r\n", "\n"), "utf8");
}

function roleFiles() {
  return readdirSync(join(ROOT, "roles"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => `roles/${entry.name}`)
    .sort();
}

function readBaseline() {
  return JSON.parse(normalizedText(BASELINE_PATH));
}

function assertObject(value, label) {
  assert.equal(value !== null && typeof value === "object" && !Array.isArray(value), true, `${label} must be an object`);
}

function assertExactSortedKeys(value, expected, label) {
  assertObject(value, label);
  assert.deepEqual(Object.keys(value), expected, `${label} keys must be closed and sorted`);
}

function assertPositiveInteger(value, label) {
  assert.equal(Number.isSafeInteger(value) && value > 0, true, `${label} must be a positive safe integer`);
}

function ratchet(label, actual, expected) {
  assertPositiveInteger(actual, `${label} actual`);
  if (actual > expected) assert.fail(`${label} exceeds baseline: ${actual} > ${expected}`);
  if (actual < expected) assert.fail(`${label} must lower baseline: ${expected} -> ${actual}`);
}

function queryMcp() {
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", clientInfo: { name: "token-budget-test", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  ];
  const result = spawnSync(process.execPath, [MCP_SERVER], {
    cwd: ROOT,
    env: { ...process.env, PM_SKILL_USAGE_LOG: "0" },
    input: `${requests.map((request) => JSON.stringify(request)).join("\n")}\n`,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.signal, null);
  const responses = result.stdout.trim().split(/\r?\n/u).map((line) => JSON.parse(line));
  assert.equal(responses.length, 2, result.stdout);
  return {
    initialize: responses.find((response) => response.id === 1),
    toolsList: responses.find((response) => response.id === 2),
  };
}

test("T1 token budget baseline has the closed sorted format", () => {
  const baseline = readBaseline();
  const files = [...STATIC_FILES, ...roleFiles()].sort();
  assertExactSortedKeys(baseline, TOP_LEVEL_KEYS, "baseline");
  assertExactSortedKeys(baseline.capabilities, ["maxSummaryCodePoints"], "capabilities");
  assert.equal(baseline.capabilities.maxSummaryCodePoints, 120);
  assertExactSortedKeys(baseline.files, files, "files");
  for (const path of files) assertPositiveInteger(baseline.files[path], `files.${path}`);
  assertExactSortedKeys(baseline.mcp, ["instructionsBytes", "maxMetaTools", "toolsListBytes"], "mcp");
  assertPositiveInteger(baseline.mcp.instructionsBytes, "mcp.instructionsBytes");
  assert.equal(baseline.mcp.maxMetaTools, 4);
  assertPositiveInteger(baseline.mcp.toolsListBytes, "mcp.toolsListBytes");
  assert.equal(baseline.newRoleMaxBytes, 4096);
});

function validateStaticBudgets(baseline, fileSizes) {
  const current = Object.keys(fileSizes).sort();
  const currentSet = new Set(current);
  const stale = Object.keys(baseline.files).filter((path) => !currentSet.has(path));
  assert.deepEqual(stale, [], `baseline contains stale files: ${stale.join(", ")}`);

  const missing = current.filter((path) => !Object.hasOwn(baseline.files, path));
  const oversizedRoles = current
    .filter((path) => path.startsWith("roles/") && !EXISTING_ROLES.has(path))
    .map((path) => ({
      path,
      size: Math.max(fileSizes[path], baseline.files[path] ?? 0),
    }))
    .filter(({ size }) => size > baseline.newRoleMaxBytes);
  assert.deepEqual(
    oversizedRoles,
    [],
    `new role cards exceed ${baseline.newRoleMaxBytes} bytes: ${oversizedRoles.map(({ path, size }) => `${path}=${size}`).join(", ")}`,
  );
  assert.deepEqual(missing, [], `baseline is missing files: ${missing.join(", ")}`);

  for (const path of current) {
    ratchet(path, fileSizes[path], baseline.files[path]);
  }
}

test("T2 static context byte budgets only ratchet downward", () => {
  const baseline = readBaseline();
  const current = [...STATIC_FILES, ...roleFiles()].sort();
  const fileSizes = Object.fromEntries(
    current.map((path) => [path, bytes(normalizedText(join(ROOT, path)))]),
  );
  validateStaticBudgets(baseline, fileSizes);
});

test("T2b new role cards cannot bypass newRoleMaxBytes by registering in baseline", () => {
  const baseline = readBaseline();
  const current = [...STATIC_FILES, ...roleFiles()].sort();
  const fileSizes = Object.fromEntries(
    current.map((path) => [path, bytes(normalizedText(join(ROOT, path)))]),
  );
  const simulatedBaseline = {
    ...baseline,
    files: { ...baseline.files, "roles/new.md": baseline.newRoleMaxBytes + 1 },
  };
  const simulatedSizes = {
    ...fileSizes,
    "roles/new.md": baseline.newRoleMaxBytes + 1,
  };
  assert.throws(
    () => validateStaticBudgets(simulatedBaseline, simulatedSizes),
    /new role cards exceed/u,
  );
});

test("T3 MCP instructions and default meta tools only ratchet downward", () => {
  const baseline = readBaseline();
  const { initialize, toolsList } = queryMcp();
  assert.equal(typeof initialize?.result?.instructions, "string");
  const tools = toolsList?.result?.tools;
  assert.equal(Array.isArray(tools), true);
  assert.equal(
    tools.length <= baseline.mcp.maxMetaTools,
    true,
    `default tools/list has ${tools.length} tools; allowed <= ${baseline.mcp.maxMetaTools}`,
  );
  ratchet("mcp.instructionsBytes", bytes(initialize.result.instructions), baseline.mcp.instructionsBytes);
  ratchet("mcp.toolsListBytes", bytes(JSON.stringify(tools)), baseline.mcp.toolsListBytes);
});

test("T4 capability and role summaries stay compact and actionable", () => {
  const limit = readBaseline().capabilities.maxSummaryCodePoints;
  const ids = CAPABILITIES.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length, "CAPABILITIES contains duplicate ids");
  for (const capability of CAPABILITIES) {
    assert.equal(typeof capability.summary === "string" && capability.summary.length > 0, true, `${capability.id} summary is required`);
    assert.equal([...capability.summary].length <= limit, true, `${capability.id} summary exceeds ${limit} code points`);
    const described = describeCapability(capability.id);
    assert.equal(Boolean(described.run) || Boolean(described.doc), true, `${capability.id} requires run or doc`);
  }
  for (const role of listRoles({ all: true }).roles) {
    assert.equal(typeof role.when === "string" && role.when.length > 0, true, `${role.id} summary is required`);
    assert.equal([...role.when].length <= limit, true, `${role.id} summary exceeds ${limit} code points`);
  }
});
