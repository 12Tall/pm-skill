import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const SERVER = path.join(ROOT, "src/mcp-server.js");
const PROJECT_CLI = path.join(ROOT, "src/project-cli.js");
const RUNTIME_CLI = path.join(ROOT, "src/cli.js");
const TOOL_NAMES = [
  "pm_session_boot", "pm_info", "pm_brief", "pm_next", "pm_tree", "pm_progress", "pm_docs",
  "pm_doc_read", "pm_doc_check", "pm_apply", "pm_input_capture", "pm_doc_write", "pm_runtime_show",
  "pm_runtime_check", "pm_runtime_model", "pm_runtime_defaults",
  "pm_checkpoint_latest", "pm_host_check",
];
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

function runJsonCli(script, args) {
  const child = spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(child.signal, null, child.stderr);
  const stdout = child.stdout.trim();
  const stderr = child.stderr.trim();
  const jsonText = stdout || stderr;
  assert.notEqual(jsonText, "", `CLI produced no JSON: ${script} ${args.join(" ")}`);
  let value;
  assert.doesNotThrow(() => { value = JSON.parse(jsonText); }, jsonText);
  return { status: child.status, value, stdout, stderr: child.stderr };
}

function projectCli(command, project, extra = []) {
  return runJsonCli(PROJECT_CLI, [command, "--project", project, ...extra]);
}

async function initProject(base, name) {
  const project = path.join(base, name);
  await mkdir(project);
  const result = projectCli("init", project, ["--name", name, "--objective", "MCP acceptance"]);
  assert.equal(result.status, 0, JSON.stringify(result.value));
  return project;
}

class RpcPeer {
  constructor() {
    this.child = spawn(process.execPath, [SERVER, "--expose", "all"], {
      cwd: ROOT,
      env: { ...process.env, PM_SKILL_USAGE_LOG: "0" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.lines = [];
    this.responses = [];
    this.waiters = [];
    this.stderr = "";
    this.buffer = "";
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => { this.stderr += chunk; });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.#consume(chunk));
  }

  #consume(chunk) {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length === 0) continue;
      this.lines.push(line);
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        parsed = { __parseError: error };
      }
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(parsed);
      else this.responses.push(parsed);
    }
  }

  next() {
    if (this.responses.length > 0) return Promise.resolve(this.responses.shift());
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  send(value) {
    this.child.stdin.write(`${JSON.stringify(value)}\n`);
    return this.next();
  }

  sendRaw(line) {
    this.child.stdin.write(`${line}\n`);
    return this.next();
  }

  notify(value) {
    this.child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  async close() {
    this.child.stdin.end();
    const exit = await new Promise((resolve, reject) => {
      this.child.once("error", reject);
      this.child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    return exit;
  }
}

function assertRpcError(response, id, code) {
  assert.equal(response.jsonrpc, "2.0");
  assert.equal(response.id, id);
  assert.equal(response.error?.code, code);
  assert.equal(typeof response.error?.message, "string");
}

function assertToolEnvelope(response, id, expected, isError = false) {
  assert.equal(response.jsonrpc, "2.0");
  assert.equal(response.id, id);
  assert.equal(response.result.isError, isError);
  assert.deepEqual(response.result.structuredContent, expected);
  assert.deepEqual(response.result.content, [{ type: "text", text: JSON.stringify(expected) }]);
}

async function callTool(peer, id, name, args) {
  return peer.send({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

function info(project) {
  const result = projectCli("info", project);
  assert.equal(result.status, 0, JSON.stringify(result.value));
  return result.value;
}

function inlineDocumentFields(kind, body) {
  if (kind === "file") {
    return {
      kind,
      title: "Acceptance document",
      path: "acceptance.txt",
      sha256: "0".repeat(64),
      bytes: Buffer.byteLength(body),
    };
  }
  return { kind, title: "Acceptance document", body };
}

async function writeBatchFile(base, name, batch) {
  const file = path.join(base, `${name}.json`);
  await writeFile(file, JSON.stringify(batch));
  return file;
}

function cliFailurePayload(result) {
  assert.notEqual(result.status, 0, "expected CLI failure");
  assert.equal(typeof result.value?.error?.code, "string");
  assert.equal(typeof result.value?.error?.message, "string");
  return result.value;
}

test("E-MCP-SERVER black-box acceptance", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "pm-mcp-acceptance-"));
  const peer = new RpcPeer();
  let nextId = 1;
  let listedTools;
  let documentKind;

  t.after(async () => {
    if (peer.child.exitCode === null) {
      const exited = new Promise((resolve) => peer.child.once("exit", resolve));
      peer.child.kill("SIGKILL");
      await exited;
    }
    await rm(temp, { recursive: true, force: true });
  });

  const mainProject = await initProject(temp, "main");

  await t.test("进程 | --help 单行 JSON 用法", () => {
    const child = spawnSync(process.execPath, [SERVER, "--help"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(child.status, 0);
    const lines = child.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), {
      usage: "node src/mcp-server.js [--expose meta|all]",
    });
  });

  await t.test("协议 | initialize 支持版本原样协商，未知版本回退最新", async () => {
    for (const version of [...PROTOCOL_VERSIONS, "unknown-version"]) {
      const id = nextId++;
      const response = await peer.send({
        jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: version },
      });
      assert.equal(response.jsonrpc, "2.0");
      assert.equal(response.id, id);
      assert.equal(response.result.protocolVersion,
        PROTOCOL_VERSIONS.includes(version) ? version : PROTOCOL_VERSIONS[0]);
      assert.deepEqual(response.result.capabilities, { tools: { listChanged: false } });
      assert.equal(response.result.serverInfo.name, "pm-skill");
      assert.match(response.result.serverInfo.version, /^\d+\.\d+\.\d+/);
      assert.ok(Array.from(response.result.instructions).length <= 2000);
    }
  });

  await t.test("协议 | notifications/* 无响应且 ping 返回空对象", async () => {
    peer.notify({ jsonrpc: "2.0", method: "notifications/initialized" });
    peer.notify({ jsonrpc: "2.0", method: "notifications/anything", params: { ignored: true } });
    const id = nextId++;
    const response = await peer.send({ jsonrpc: "2.0", id, method: "ping" });
    assert.deepEqual(response, { jsonrpc: "2.0", id, result: {} });
  });

  await t.test("协议 | -32700/-32600/-32601 与批量数组拒绝", async () => {
    assertRpcError(await peer.sendRaw("{"), null, -32700);
    for (const invalid of [null, 1, [], {}, { jsonrpc: "1.0", method: "ping" }, { jsonrpc: "2.0", method: 7 }]) {
      assertRpcError(await peer.send(invalid), null, -32600);
    }
    const id = nextId++;
    assertRpcError(await peer.send({ jsonrpc: "2.0", id, method: "not/a/method" }), id, -32601);
  });

  await t.test("工具目录 | 顺序、字段、schema 与 annotations 满足合同", async () => {
    const id = nextId++;
    const response = await peer.send({ jsonrpc: "2.0", id, method: "tools/list" });
    assert.equal(response.id, id);
    listedTools = response.result.tools.slice(4);
    assert.deepEqual(listedTools.map((tool) => tool.name), TOOL_NAMES);
    for (const tool of listedTools) {
      assert.equal(typeof tool.title, "string");
      assert.equal(typeof tool.description, "string");
      assert.ok(Array.from(tool.description).length <= 200);
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(typeof tool.annotations.readOnlyHint, "boolean");
    }
    for (const name of ["pm_apply", "pm_doc_write"]) {
      const annotations = listedTools.find((tool) => tool.name === name).annotations;
      assert.equal(annotations.destructiveHint, false);
      assert.equal(annotations.idempotentHint, false);
    }
    documentKind = listedTools.find((tool) => tool.name === "pm_doc_write")
      .inputSchema.properties.kind.enum.find((kind) => kind !== "file")
      ?? listedTools.find((tool) => tool.name === "pm_doc_write").inputSchema.properties.kind.enum[0];
  });

  await t.test("参数 | 缺字段、多字段、类型错均返回 INVALID_ARGUMENT", async () => {
    const cases = [
      {},
      { project: mainProject, extra: true },
      { project: 42 },
    ];
    for (const args of cases) {
      const response = await callTool(peer, nextId++, "pm_info", args);
      assert.equal(response.result.isError, true);
      assert.equal(response.result.structuredContent.error.code, "INVALID_ARGUMENT");
      assert.deepEqual(response.result.content, [{
        type: "text", text: JSON.stringify(response.result.structuredContent),
      }]);
    }
  });

  await t.test("边界 | 不提供的工具及未知工具返回 -32602", async () => {
    for (const name of ["pm_init", "pm_propose", "pm_confirm", "pm_revoke", "pm_backup_restore", "pm_schema_upgrade", "unknown"] ) {
      const id = nextId++;
      assertRpcError(await callTool(peer, id, name, {}), id, -32602);
    }
    const id = nextId++;
    assertRpcError(await peer.send({ jsonrpc: "2.0", id, method: "tools/call", params: {} }), id, -32602);
  });

  await t.test("只读项目工具 | info/brief/next/tree/progress/docs/doc-check 与 CLI 深度相等", async () => {
    const cases = [
      ["pm_info", "info", []],
      ["pm_brief", "brief", []],
      ["pm_next", "next", []],
      ["pm_tree", "tree", []],
      ["pm_progress", "progress", []],
      ["pm_docs", "docs", []],
      ["pm_doc_check", "doc-check", []],
    ];
    for (const [tool, command, extra] of cases) {
      const cli = projectCli(command, mainProject, extra);
      assert.equal(cli.status, 0, JSON.stringify(cli.value));
      const id = nextId++;
      assertToolEnvelope(await callTool(peer, id, tool, { project: mainProject }), id, cli.value);
    }
  });

  await t.test("pm_apply | 成功结果与 CLI 相等；STALE_REVISION 同码同消息", async () => {
    const mcpProject = await initProject(temp, "apply-mcp");
    const cliProject = await initProject(temp, "apply-cli");
    const revision = info(mcpProject).revision;
    assert.equal(info(cliProject).revision, revision);
    const batch = {
      expectedRevision: revision,
      actor: "acceptance",
      reason: "pm_apply success",
      changes: [{ op: "doc.add", id: "APPLY-DOC", ...inlineDocumentFields(documentKind, "apply body") }],
    };
    const file = await writeBatchFile(temp, "apply-success", batch);
    const cli = projectCli("apply", cliProject, ["--file", file]);
    assert.equal(cli.status, 0, JSON.stringify(cli.value));
    const id = nextId++;
    assertToolEnvelope(await callTool(peer, id, "pm_apply", { project: mcpProject, batch }), id, cli.value);

    const staleBatch = { ...batch, expectedRevision: 999999, reason: "stale" };
    const staleFile = await writeBatchFile(temp, "apply-stale", staleBatch);
    const cliFailure = cliFailurePayload(projectCli("apply", cliProject, ["--file", staleFile]));
    const staleId = nextId++;
    assertToolEnvelope(
      await callTool(peer, staleId, "pm_apply", { project: mcpProject, batch: staleBatch }),
      staleId,
      cliFailure,
      true,
    );
  });

  await t.test("pm_doc_write | add/update/remove 各与 CLI 单操作批次深度相等", async () => {
    const mcpProject = await initProject(temp, "doc-write-mcp");
    const cliProject = await initProject(temp, "doc-write-cli");
    const docId = "DOC-WRITE-1";
    const operations = [
      { op: "add", id: docId, ...inlineDocumentFields(documentKind, "initial body") },
      { op: "update", id: docId, patch: { title: "Updated title" } },
      { op: "remove", id: docId },
    ];
    for (const operation of operations) {
      const revision = info(mcpProject).revision;
      assert.equal(info(cliProject).revision, revision);
      const common = { expectedRevision: revision, actor: "acceptance", reason: `doc ${operation.op}` };
      const change = operation.op === "add"
        ? { op: "doc.add", ...operation, op: "doc.add" }
        : operation.op === "update"
          ? { op: "doc.update", id: operation.id, patch: operation.patch }
          : { op: "doc.remove", id: operation.id };
      const batch = { ...common, changes: [change] };
      const file = await writeBatchFile(temp, `doc-${operation.op}-${revision}`, batch);
      const cli = projectCli("apply", cliProject, ["--file", file]);
      assert.equal(cli.status, 0, JSON.stringify(cli.value));
      const args = { project: mcpProject, ...common, ...operation };
      const id = nextId++;
      assertToolEnvelope(await callTool(peer, id, "pm_doc_write", args), id, cli.value);
    }
  });

  await t.test("pm_doc_read | CLI 等价、业务错误等码等消息、超过 200000 码点不截断", async () => {
    const project = await initProject(temp, "long-doc");
    const body = "界".repeat(200001);
    const revision = info(project).revision;
    const addId = nextId++;
    const add = await callTool(peer, addId, "pm_doc_write", {
      project,
      expectedRevision: revision,
      actor: "acceptance",
      reason: "long content",
      op: "add",
      id: "LONG-DOC",
      ...inlineDocumentFields(documentKind, body),
    });
    assert.equal(add.result.isError, false, JSON.stringify(add.result.structuredContent));

    const cli = projectCli("doc", project, ["--id", "LONG-DOC"]);
    assert.equal(cli.status, 0, JSON.stringify(cli.value));
    const id = nextId++;
    const response = await callTool(peer, id, "pm_doc_read", { project, id: "LONG-DOC" });
    assertToolEnvelope(response, id, cli.value);
    assert.ok(Array.from(response.result.content[0].text).length > 200000);

    const missingCli = cliFailurePayload(projectCli("doc", project, ["--id", "MISSING-DOC"]));
    const missingId = nextId++;
    assertToolEnvelope(
      await callTool(peer, missingId, "pm_doc_read", { project, id: "MISSING-DOC" }),
      missingId,
      missingCli,
      true,
    );
  });

  await t.test("运行配置工具 | show/check/model/defaults 与对应 CLI stdout 深度相等", async () => {
    const dbPath = info(mainProject).dbPath;
    const cases = [
      ["pm_runtime_show", { project: mainProject }, ["show", "--db", dbPath]],
      ["pm_runtime_check", { project: mainProject, host: "acceptance-host", revision: 1 },
        ["check", "--db", dbPath, "--host", "acceptance-host", "--revision", "1"]],
      ["pm_runtime_model", { project: mainProject, host: "acceptance-host", revision: 1, kind: "write" },
        ["model", "--db", dbPath, "--host", "acceptance-host", "--revision", "1", "--kind", "write"]],
      ["pm_runtime_defaults", { host: "acceptance-host", preset: "recommended" },
        ["defaults", "--host", "acceptance-host", "--preset", "recommended"]],
    ];
    for (const [tool, args, argv] of cases) {
      const cli = runJsonCli(RUNTIME_CLI, argv);
      const id = nextId++;
      assertToolEnvelope(await callTool(peer, id, tool, args), id, cli.value, cli.status !== 0);
    }
  });

  await t.test("进程 | stdin 关闭退出码 0；stdout 每行均为合法 JSON-RPC", async () => {
    const exit = await peer.close();
    assert.deepEqual(exit, { code: 0, signal: null });
    assert.equal(peer.buffer, "");
    assert.ok(peer.lines.length > 0);
    for (const line of peer.lines) {
      const value = JSON.parse(line);
      assert.equal(value.jsonrpc, "2.0");
      assert.equal(value.__parseError, undefined);
    }
    assert.equal(peer.responses.length, 0, "unexpected response, likely emitted for a notification");
    assert.equal(peer.waiters.length, 0);
  });
});
