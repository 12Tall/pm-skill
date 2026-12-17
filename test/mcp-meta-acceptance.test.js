import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CAPABILITIES } from "../src/capabilities.js";
import {
  describeCapability,
  listCapabilities,
  listRoles,
} from "../src/capability-query.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const SERVER = path.join(ROOT, "src/mcp-server.js");
const PROJECT_CLI = path.join(ROOT, "src/project-cli.js");
const META_NAMES = ["pm_roles", "pm_caps", "pm_cap", "pm_call"];
const LEGACY_NAMES = CAPABILITIES.filter(({ mcp }) => mcp !== null).map(({ mcp }) => mcp);

function runProcess(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

function rpc(argv, method, params = undefined) {
  const request = { jsonrpc: "2.0", id: 1, method };
  if (params !== undefined) request.params = params;
  const child = runProcess(SERVER, argv, {
    input: `${JSON.stringify(request)}\n`,
    env: { ...process.env, PM_SKILL_USAGE_LOG: "0" },
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.equal(child.signal, null);
  const lines = child.stdout.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, child.stdout);
  const response = JSON.parse(lines[0]);
  assert.equal(response.jsonrpc, "2.0");
  assert.equal(response.id, 1);
  return response;
}

function listTools(argv = []) {
  const response = rpc(argv, "tools/list");
  assert.equal(response.error, undefined, JSON.stringify(response));
  assert.ok(Array.isArray(response.result?.tools));
  return response.result.tools;
}

function callTool(name, args, argv = []) {
  return rpc(argv, "tools/call", { name, arguments: args });
}

function successfulTool(response) {
  assert.equal(response.error, undefined, JSON.stringify(response));
  assert.equal(response.result?.isError, false, JSON.stringify(response));
  return response.result;
}

function failedTool(response, code, message = undefined) {
  assert.equal(response.error, undefined, JSON.stringify(response));
  assert.equal(response.result?.isError, true, JSON.stringify(response));
  assert.equal(response.result?.structuredContent?.error?.code, code);
  if (message !== undefined) {
    assert.equal(response.result.structuredContent.error.message, message);
  }
  return response.result.structuredContent.error;
}

function runProjectCli(args) {
  const child = runProcess(PROJECT_CLI, args);
  const text = (child.stdout.trim() || child.stderr.trim());
  assert.notEqual(text, "", child.stderr);
  const value = JSON.parse(text);
  assert.equal(child.status, 0, JSON.stringify(value));
  return value;
}

async function withProject(run) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "pm-mcp-meta-acceptance-"));
  const project = path.join(temp, "project");
  try {
    await mkdir(project);
    runProjectCli(["init", "--project", project, "--name", "T", "--objective", "O"]);
    return await run(project);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function projectInfo(project) {
  return runProjectCli(["info", "--project", project]);
}

const BRIEF_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 50 },
    includeDone: { type: "boolean" },
    project: {
      type: "string",
      minLength: 1,
      description: "目标项目的绝对路径",
    },
  },
  required: ["project"],
};

test("M1 default tools/list exposes only compact meta tools", () => {
  const tools = listTools();
  assert.deepEqual(tools.map(({ name }) => name), META_NAMES);
  assert.ok(Buffer.byteLength(JSON.stringify(tools)) <= 3000);
});

test("M2 --expose all appends the registry's 18 legacy tools unchanged", () => {
  const first = listTools(["--expose", "all"]);
  const second = listTools(["--expose", "all"]);
  assert.equal(first.length, 22);
  assert.deepEqual(first.slice(0, 4).map(({ name }) => name), META_NAMES);
  assert.deepEqual(first.slice(4), second.slice(4));
  // Contract: server keeps its own legacy order; names match the registry as a set.
  assert.deepEqual(first.slice(4).map(({ name }) => name).sort(), [...LEGACY_NAMES].sort());
});

test("M3 legacy pm_brief remains callable in default mode", async () => {
  await withProject(async (project) => {
    const expected = runProjectCli(["brief", "--project", project]);
    const result = successfulTool(callTool("pm_brief", { project }));
    assert.deepEqual(result.structuredContent, expected);
  });
});

test("M4 role and capability meta queries match capability-query.js", () => {
  assert.deepEqual(
    successfulTool(callTool("pm_roles", {})).structuredContent,
    listRoles({ all: false }),
  );
  assert.deepEqual(
    successfulTool(callTool("pm_roles", { all: true })).structuredContent,
    listRoles({ all: true }),
  );
  assert.deepEqual(
    successfulTool(callTool("pm_caps", { role: "pm" })).structuredContent,
    listCapabilities("pm"),
  );
  assert.deepEqual(
    successfulTool(callTool("pm_cap", { id: "plan.brief" })).structuredContent,
    { ...describeCapability("plan.brief"), callable: true, arguments: BRIEF_SCHEMA },
  );
});

test("M5 pm_cap describes a non-callable capability", () => {
  assert.deepEqual(
    successfulTool(callTool("pm_cap", { id: "view.html" })).structuredContent,
    { ...describeCapability("view.html"), callable: false, arguments: null },
  );
});

test("M6 pm_call plan.brief is identical to direct pm_brief", async () => {
  await withProject(async (project) => {
    const direct = successfulTool(callTool("pm_brief", { project }));
    const indirect = successfulTool(callTool("pm_call", {
      capability: "plan.brief",
      arguments: { project },
    }));
    assert.deepEqual(indirect, direct);
  });
});

test("M7 pm_call plan.apply preserves stale revision and single-apply semantics", async () => {
  await withProject(async (project) => {
    const revision = projectInfo(project).revision;
    const change = { op: "doc.add", id: "M7-DOC", kind: "note", title: "M7", body: "body" };
    const staleBatch = {
      expectedRevision: revision + 10,
      actor: "acceptance",
      reason: "stale",
      changes: [change],
    };
    failedTool(callTool("pm_call", {
      capability: "plan.apply",
      arguments: { project, batch: staleBatch },
    }), "STALE_REVISION");
    assert.equal(projectInfo(project).revision, revision);

    const batch = { ...staleBatch, expectedRevision: revision, reason: "apply once" };
    successfulTool(callTool("pm_call", {
      capability: "plan.apply",
      arguments: { project, batch },
    }));
    assert.equal(projectInfo(project).revision, revision + 1);
  });
});

test("M8 pm_call doc.write then doc.read returns the body", async () => {
  await withProject(async (project) => {
    const revision = projectInfo(project).revision;
    successfulTool(callTool("pm_call", {
      capability: "doc.write",
      arguments: {
        project,
        expectedRevision: revision,
        actor: "acceptance",
        reason: "M8",
        op: "add",
        id: "M8-DOC",
        kind: "note",
        title: "M8",
        body: "M8 body",
      },
    }));
    const read = successfulTool(callTool("pm_call", {
      capability: "doc.read",
      arguments: { project, id: "M8-DOC" },
    }));
    // project-cli `doc` returns { projectId, revision, document: { ..., body } }.
  assert.equal(read.structuredContent.document.body, "M8 body");
  });
});

test("M9 non-callable pm_call changes nothing", async () => {
  await withProject(async (project) => {
    const revision = projectInfo(project).revision;
    failedTool(callTool("pm_call", {
      capability: "view.html",
      arguments: { project },
    }), "NOT_CALLABLE", "capability has no MCP handler; run the command from pm_cap");
    assert.equal(projectInfo(project).revision, revision);
  });
});

test("M10 pm_call rejects unknown capabilities and malformed inputs without echoing secrets", () => {
  const secret = "secret-token-DO-NOT-ECHO";
  const unknown = failedTool(callTool("pm_call", {
    capability: secret,
    arguments: {},
  }), "INVALID_ARGUMENT", "unknown capability");
  assert.equal(JSON.stringify(unknown).includes(secret), false);

  failedTool(callTool("pm_call", {
    capability: "plan.brief",
    arguments: {},
    extra: true,
  }), "INVALID_ARGUMENT");
  failedTool(callTool("pm_call", {
    capability: "plan.brief",
    arguments: [],
  }), "INVALID_ARGUMENT");
});

test("M11 invalid server argv exits 1 with INVALID_ARGUMENT JSON on stderr", () => {
  for (const argv of [["--expose", "xyz"], ["--expose"], ["extra"]]) {
    const child = runProcess(SERVER, argv);
    assert.equal(child.status, 1, `${argv.join(" ")}\n${child.stderr}`);
    assert.equal(child.stdout, "");
    const lines = child.stderr.trim().split("\n");
    assert.equal(lines.length, 1, child.stderr);
    assert.equal(JSON.parse(lines[0]).error.code, "INVALID_ARGUMENT");
  }
});

test("M12 initialize instructions describe the flow with short Markdown cells", () => {
  const response = rpc([], "initialize", { protocolVersion: "2025-11-25" });
  const instructions = response.result?.instructions;
  assert.equal(typeof instructions, "string");
  assert.match(instructions, /pm_roles/);
  assert.match(instructions, /pm_call/);
  assert.ok(Array.from(instructions).length <= 2000);

  const tableLines = instructions.split("\n").filter((line) => line.trim().startsWith("|"));
  assert.ok(tableLines.length >= 2, instructions);
  for (const line of tableLines) {
    const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
    for (const cell of cells) assert.ok(Array.from(cell.trim()).length <= 120, cell);
  }
});
