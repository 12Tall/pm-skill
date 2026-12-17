import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { CAPABILITIES } from "../src/capabilities.js";
import {
  describeCapability,
  listCapabilities,
  listRoles,
} from "../src/capability-query.js";
import { run as runProjectCli } from "../src/project-cli.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const serverPath = fileURLToPath(new URL("../src/mcp-server.js", import.meta.url));
const metaNames = ["pm_roles", "pm_caps", "pm_cap", "pm_call"];
const legacyNames = [
  "pm_session_boot", "pm_info", "pm_brief", "pm_next", "pm_tree", "pm_progress", "pm_docs",
  "pm_doc_read", "pm_doc_check", "pm_apply", "pm_input_capture", "pm_doc_write", "pm_runtime_show",
  "pm_runtime_check", "pm_runtime_model", "pm_runtime_defaults",
  "pm_checkpoint_latest", "pm_host_check",
];
const registryMcpNames = CAPABILITIES
  .map((capability) => capability.mcp)
  .filter((name) => name !== null);

function temporaryProject(t) {
  const project = mkdtempSync(join(tmpdir(), "pm-mcp-meta-"));
  t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 5 }));
  return project;
}

async function initializedProject(t) {
  const project = temporaryProject(t);
  await runProjectCli([
    "init", "--project", project, "--name", "MCP meta", "--objective", "Test meta tools",
  ]);
  return project;
}

function startServer(t, argv = []) {
  const child = spawn(process.execPath, [serverPath, ...argv], {
    cwd: root,
    env: { ...process.env, PM_SKILL_USAGE_LOG: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let stdout = "";
  let stderr = "";
  const pending = [];
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    while (stdout.includes("\n")) {
      const newline = stdout.indexOf("\n");
      const line = stdout.slice(0, newline);
      stdout = stdout.slice(newline + 1);
      pending.shift()?.resolve(JSON.parse(line));
    }
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.once("error", (error) => {
    while (pending.length > 0) pending.shift().reject(error);
  });
  t.after(async () => {
    if (child.exitCode === null) child.stdin.end();
    await new Promise((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once("close", resolve);
    });
    assert.equal(stderr, "");
  });
  let id = 1;
  return {
    request(method, params) {
      const response = new Promise((resolve, reject) => pending.push({ resolve, reject }));
      child.stdin.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: id++,
        method,
        ...(params === undefined ? {} : { params }),
      })}\n`);
      return response;
    },
  };
}

function call(client, name, args) {
  return client.request("tools/call", { name, arguments: args });
}

function result(response) {
  assert.equal(response.error, undefined);
  assert.equal(response.result.isError, false);
  assert.deepEqual(JSON.parse(response.result.content[0].text), response.result.structuredContent);
  return response.result.structuredContent;
}

function failure(response, code, message) {
  assert.equal(response.error, undefined);
  assert.equal(response.result.isError, true);
  assert.equal(response.result.structuredContent.error.code, code);
  if (message !== undefined) assert.equal(response.result.structuredContent.error.message, message);
  assert.deepEqual(JSON.parse(response.result.content[0].text), response.result.structuredContent);
  return response.result.structuredContent.error;
}

function markdownCells(line) {
  return line.slice(1, -1).split("|").map((cell) => cell.trim());
}

test("default and all catalogs expose the required tools in order", async (t) => {
  const meta = startServer(t);
  const listed = (await meta.request("tools/list")).result.tools;
  assert.deepEqual(listed.map(({ name }) => name), metaNames);
  assert.ok(Buffer.byteLength(JSON.stringify(listed)) <= 3000);

  const all = startServer(t, ["--expose", "all"]);
  const allTools = (await all.request("tools/list")).result.tools;
  assert.deepEqual(allTools.map(({ name }) => name), [...metaNames, ...legacyNames]);
  assert.deepEqual(allTools.slice(4).map(({ name }) => name), legacyNames);
  assert.deepEqual(new Set(legacyNames), new Set(registryMcpNames));
});

test("pm_roles工具简介给出具体使用场景", async (t) => {
  const tools = (await startServer(t).request("tools/list")).result.tools;
  const description = tools.find(({ name }) => name === "pm_roles")?.description ?? "";
  for (const scene of ["需求", "甘特", "PR"]) assert.match(description, new RegExp(scene), scene);
});

test("meta schemas reject extra keys and annotations match effects", async (t) => {
  const client = startServer(t);
  const tools = (await client.request("tools/list")).result.tools;
  for (const tool of tools) assert.equal(tool.inputSchema.additionalProperties, false);
  for (const name of ["pm_roles", "pm_caps", "pm_cap"]) {
    assert.equal(tools.find((tool) => tool.name === name).annotations.readOnlyHint, true);
  }
  const callAnnotations = tools.find((tool) => tool.name === "pm_call").annotations;
  assert.equal(callAnnotations.readOnlyHint, false);
  assert.equal(callAnnotations.destructiveHint, false);
  assert.equal(callAnnotations.openWorldHint, false);
  failure(await call(client, "pm_roles", { extra: true }), "INVALID_ARGUMENT");
});

test("pm_roles maps all input to listRoles", async (t) => {
  const client = startServer(t);
  assert.deepEqual(result(await call(client, "pm_roles", {})), listRoles({}));
  assert.deepEqual(result(await call(client, "pm_roles", { all: true })), listRoles({ all: true }));
});

test("pm_caps maps role input and query errors", async (t) => {
  const client = startServer(t);
  assert.deepEqual(result(await call(client, "pm_caps", { role: "pm" })), listCapabilities("pm"));
  let expected;
  try {
    listCapabilities("secret-role");
  } catch (error) {
    expected = { code: error.code, message: error.message };
  }
  assert.deepEqual(failure(await call(client, "pm_caps", { role: "secret-role" }), expected.code), expected);
});

test("pm_cap returns callable schema or null arguments", async (t) => {
  const client = startServer(t);
  const allTools = (await startServer(t, ["--expose", "all"]).request("tools/list")).result.tools;
  const briefTool = allTools.find((tool) => tool.name === "pm_brief");
  assert.deepEqual(result(await call(client, "pm_cap", { id: "plan.brief" })), {
    ...describeCapability("plan.brief"),
    callable: true,
    arguments: briefTool.inputSchema,
  });
  assert.deepEqual(result(await call(client, "pm_cap", { id: "view.html" })), {
    ...describeCapability("view.html"),
    callable: false,
    arguments: null,
  });
  failure(await call(client, "pm_cap", { id: "unknown-secret" }), "INVALID_ARGUMENT", "unknown capability");
});

test("pm_call and an old tool name remain callable in default mode", async (t) => {
  const project = await initializedProject(t);
  const client = startServer(t);
  const direct = result(await call(client, "pm_brief", { project }));
  const indirect = result(await call(client, "pm_call", {
    capability: "plan.brief",
    arguments: { project },
  }));
  assert.deepEqual(indirect, direct);
});

test("pm_call rejects unknown, non-callable, and malformed requests", async (t) => {
  const project = await initializedProject(t);
  const client = startServer(t);
  const before = (await runProjectCli(["info", "--project", project])).revision;

  const secret = "secret-looking-capability";
  const unknown = failure(await call(client, "pm_call", {
    capability: secret,
    arguments: {},
  }), "INVALID_ARGUMENT", "unknown capability");
  assert.equal(JSON.stringify(unknown).includes(secret), false);

  failure(await call(client, "pm_call", {
    capability: "view.html",
    arguments: { project },
  }), "NOT_CALLABLE", "capability has no MCP handler; run the command from pm_cap");
  assert.equal((await runProjectCli(["info", "--project", project])).revision, before);

  failure(await call(client, "pm_call", {
    capability: "plan.brief",
    arguments: [],
  }), "INVALID_ARGUMENT");
  failure(await call(client, "pm_call", {
    capability: "plan.brief",
    arguments: { project },
    extra: true,
  }), "INVALID_ARGUMENT");
});

test("pm_call returns the mapped tool's argument error", async (t) => {
  const client = startServer(t);
  const direct = failure(await call(client, "pm_brief", { project: "relative" }), "INVALID_ARGUMENT");
  const indirect = failure(await call(client, "pm_call", {
    capability: "plan.brief",
    arguments: { project: "relative" },
  }), "INVALID_ARGUMENT");
  assert.deepEqual(indirect, direct);
});

test("pm_call plan.apply preserves stale revision and applies once", async (t) => {
  const project = await initializedProject(t);
  const client = startServer(t);
  const batch = {
    expectedRevision: 999,
    actor: "meta-test",
    reason: "stale",
    changes: [{ op: "input.add", id: "U-META", kind: "user", text: "meta", source: "test" }],
  };
  failure(await call(client, "pm_call", {
    capability: "plan.apply",
    arguments: { project, batch },
  }), "STALE_REVISION");

  batch.expectedRevision = 1;
  assert.deepEqual(result(await call(client, "pm_call", {
    capability: "plan.apply",
    arguments: { project, batch },
  })), { revision: 2, applied: 1 });
  assert.equal((await runProjectCli(["info", "--project", project])).revision, 2);
});

test("pm_call doc.write then doc.read returns the body", async (t) => {
  const project = await initializedProject(t);
  const client = startServer(t);
  result(await call(client, "pm_call", {
    capability: "doc.write",
    arguments: {
      project,
      expectedRevision: 1,
      actor: "meta-test",
      reason: "add note",
      op: "add",
      id: "DOC-META",
      kind: "note",
      title: "Meta note",
      body: "meta body",
    },
  }));
  const read = result(await call(client, "pm_call", {
    capability: "doc.read",
    arguments: { project, id: "DOC-META" },
  }));
  assert.equal(read.document.body, "meta body");
});

test("初始化说明包含公开角色场景且隐藏内部角色", async (t) => {
  const client = startServer(t);
  const initialized = await client.request("initialize", { protocolVersion: "2025-11-25" });
  const instructions = initialized.result.instructions;
  const publicRoles = listRoles().roles;
  const internalRoles = listRoles({ all: true }).roles
    .filter(({ id }) => !publicRoles.some((role) => role.id === id));
  for (const role of publicRoles) assert.ok(instructions.includes(role.when), role.id);
  for (const role of internalRoles) assert.equal(instructions.includes(role.when), false, role.id);
});

test("help, argument parsing, and initialize instructions meet the interface", async (t) => {
  const help = spawnSync(process.execPath, [serverPath, "--help"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(help.status, 0);
  assert.equal(help.stderr, "");
  assert.equal(help.stdout, '{"usage":"node src/mcp-server.js [--expose meta|all]"}\n');

  for (const argv of [["--expose", "xyz"], ["--expose"], ["extra"], ["--expose", "meta", "extra"]]) {
    const invalid = spawnSync(process.execPath, [serverPath, ...argv], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(invalid.status, 1, argv.join(" "));
    assert.equal(invalid.stdout, "", argv.join(" "));
    assert.equal(JSON.parse(invalid.stderr).error.code, "INVALID_ARGUMENT");
  }

  const client = startServer(t);
  const initialized = await client.request("initialize", { protocolVersion: "2025-11-25" });
  const instructions = initialized.result.instructions;
  assert.ok(Array.from(instructions).length <= 2000);
  assert.match(instructions, /pm_roles/);
  assert.match(instructions, /pm_call/);
  assert.match(instructions, /pm_cap/);
  assert.match(instructions, /init/);
  assert.match(instructions, /confirm/);
  assert.match(instructions, /restore/);
  assert.match(instructions, /upgrade/);
  for (const line of instructions.split("\n").filter((line) => line.startsWith("|"))) {
    for (const cell of markdownCells(line)) assert.ok(Array.from(cell).length <= 120, cell);
  }
});
