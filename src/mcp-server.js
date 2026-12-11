import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

import { run as runRuntimeCli } from "./cli.js";
import { DOCUMENT_KIND_VALUES } from "./document-store.js";
import { run as runProjectCli } from "./project-cli.js";
import { prepareSqliteCli } from "./sqlite-cli.js";
import { TASK_KINDS } from "./task-models.js";

const PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const LATEST_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0];
const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;
const INSTRUCTIONS =
  "| 用途 | 规则 |\n| --- | --- |\n| 查询 | 传入目标项目绝对路径；结果来自现有计划库。 |\n| 写入 | pm_apply 与 pm_doc_write 要求当前 revision；冲突返回 STALE_REVISION。 |\n| 边界 | 不提供建档、运行配置确认、恢复或结构升级。 |";

function objectSchema(properties, required = []) {
  return {
    type: "object",
    additionalProperties: false,
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

const stringProperty = { type: "string", minLength: 1 };
const projectProperty = {
  type: "string",
  minLength: 1,
  description: "目标项目的绝对路径",
};
const revisionProperty = { type: "integer", minimum: 1 };

function annotations(readOnly) {
  return {
    readOnlyHint: readOnly,
    destructiveHint: false,
    idempotentHint: readOnly,
    openWorldHint: false,
  };
}

const TOOLS = [
  {
    name: "pm_info",
    title: "项目信息",
    description: "读取项目名称、目标、revision 与数据库路径。",
    inputSchema: objectSchema({ project: projectProperty }, ["project"]),
    annotations: annotations(true),
  },
  {
    name: "pm_brief",
    title: "项目简报",
    description: "读取项目当前简报。",
    inputSchema: objectSchema({ project: projectProperty }, ["project"]),
    annotations: annotations(true),
  },
  {
    name: "pm_next",
    title: "下一个问题",
    description: "读取下一个待答澄清问题。",
    inputSchema: objectSchema({ project: projectProperty }, ["project"]),
    annotations: annotations(true),
  },
  {
    name: "pm_tree",
    title: "计划树",
    description: "读取完整计划树或指定根节点的子树。",
    inputSchema: objectSchema({ project: projectProperty, root: stringProperty }, ["project"]),
    annotations: annotations(true),
  },
  {
    name: "pm_progress",
    title: "加权进度",
    description: "读取完整计划或指定子树的加权进度。",
    inputSchema: objectSchema({ project: projectProperty, root: stringProperty }, ["project"]),
    annotations: annotations(true),
  },
  {
    name: "pm_docs",
    title: "文档列表",
    description: "按文档类型或计划节点筛选文档索引。",
    inputSchema: objectSchema({
      project: projectProperty,
      kind: { type: "string", enum: DOCUMENT_KIND_VALUES },
      nodeId: stringProperty,
    }, ["project"]),
    annotations: annotations(true),
  },
  {
    name: "pm_doc_read",
    title: "读取文档",
    description: "按文档 ID 读取文档记录。",
    inputSchema: objectSchema({ project: projectProperty, id: stringProperty }, ["project", "id"]),
    annotations: annotations(true),
  },
  {
    name: "pm_doc_check",
    title: "检查文件文档",
    description: "核对文件文档的路径、字节数与 SHA-256。",
    inputSchema: objectSchema({ project: projectProperty }, ["project"]),
    annotations: annotations(true),
  },
  {
    name: "pm_apply",
    title: "应用原子批次",
    description: "直接应用一个计划库原子变更批次，不创建临时文件。",
    inputSchema: objectSchema({ project: projectProperty, batch: { type: "object" } }, ["project", "batch"]),
    annotations: annotations(false),
  },
  {
    name: "pm_doc_write",
    title: "写入文档",
    description: "以单操作原子批次新增、更新或移除文档。",
    inputSchema: objectSchema({
      project: projectProperty,
      expectedRevision: revisionProperty,
      actor: stringProperty,
      reason: stringProperty,
      op: { type: "string", enum: ["add", "update", "remove"] },
      id: stringProperty,
      kind: { type: "string", enum: DOCUMENT_KIND_VALUES },
      title: stringProperty,
      body: { type: "string" },
      path: stringProperty,
      sha256: { type: "string" },
      bytes: { type: "integer", minimum: 0 },
      nodeId: { type: ["string", "null"] },
      inputId: { type: ["string", "null"] },
      patch: { type: "object" },
    }, ["project", "expectedRevision", "actor", "reason", "op"]),
    annotations: annotations(false),
  },
  {
    name: "pm_runtime_show",
    title: "运行配置",
    description: "读取项目数据库中的运行配置。",
    inputSchema: objectSchema({ project: projectProperty }, ["project"]),
    annotations: annotations(true),
  },
  {
    name: "pm_runtime_check",
    title: "检查运行授权",
    description: "检查宿主与运行配置 revision 是否已确认。",
    inputSchema: objectSchema({
      project: projectProperty,
      host: stringProperty,
      revision: revisionProperty,
    }, ["project", "host", "revision"]),
    annotations: annotations(true),
  },
  {
    name: "pm_runtime_model",
    title: "任务模型",
    description: "读取已确认运行配置中指定任务类型的模型。",
    inputSchema: objectSchema({
      project: projectProperty,
      host: stringProperty,
      revision: revisionProperty,
      kind: { type: "string", enum: TASK_KINDS },
    }, ["project", "host", "revision", "kind"]),
    annotations: annotations(true),
  },
  {
    name: "pm_runtime_defaults",
    title: "运行配置默认值",
    description: "生成 team、current 或 recommended 运行配置候选。",
    inputSchema: objectSchema({
      host: stringProperty,
      preset: { type: "string", enum: ["team", "current", "recommended"] },
    }, ["host"]),
    annotations: annotations(true),
  },
];

const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function valueMatchesSchema(value, schema) {
  if (Array.isArray(schema.type)) {
    return schema.type.some((type) => valueMatchesSchema(value, { ...schema, type }));
  }
  if (schema.type === "string") {
    return typeof value === "string" &&
      (schema.minLength === undefined || Array.from(value).length >= schema.minLength) &&
      (schema.enum === undefined || schema.enum.includes(value));
  }
  if (schema.type === "integer") {
    return Number.isSafeInteger(value) &&
      (schema.minimum === undefined || value >= schema.minimum);
  }
  if (schema.type === "null") return value === null;
  if (schema.type === "object") return isPlainObject(value);
  return true;
}

function validateArguments(tool, value) {
  if (!isPlainObject(value)) {
    throw codedError("INVALID_ARGUMENT", "arguments must be an object");
  }
  const schema = tool.inputSchema;
  const keys = Object.keys(value);
  const allowed = Object.keys(schema.properties);
  const missing = (schema.required ?? []).filter((key) => !Object.hasOwn(value, key));
  if (missing.length > 0) {
    throw codedError("INVALID_ARGUMENT", `required argument is missing: ${missing.join(", ")}`);
  }
  const extra = keys.filter((key) => !allowed.includes(key));
  if (extra.length > 0) {
    throw codedError("INVALID_ARGUMENT", `unknown argument: ${extra.join(", ")}`);
  }
  for (const key of keys) {
    if (!valueMatchesSchema(value[key], schema.properties[key])) {
      throw codedError("INVALID_ARGUMENT", `${key} has an invalid value`);
    }
  }
  if (Object.hasOwn(value, "project") && !isAbsolute(value.project)) {
    throw codedError("INVALID_ARGUMENT", "project must be an absolute path");
  }
  return value;
}

function projectArgs(command, args, mappings = []) {
  const argv = [command, "--project", args.project];
  for (const [field, option = field] of mappings) {
    if (Object.hasOwn(args, field)) argv.push(`--${option}`, String(args[field]));
  }
  return argv;
}

async function runtimeDbPath(project) {
  const info = await runProjectCli(["info", "--project", project]);
  return info.dbPath;
}

async function applyDirect(project, batch) {
  prepareSqliteCli();
  const { validateBatch } = await import("./project-validation.js");
  const checked = validateBatch(batch);
  const { ProjectStore } = await import("./project-store.js");
  const store = new ProjectStore(project);
  try {
    return store.apply(checked);
  } finally {
    store.close();
  }
}

function documentBatch(args) {
  let change;
  if (args.op === "update") {
    change = { op: "doc.update" };
    if (Object.hasOwn(args, "id")) change.id = args.id;
    if (Object.hasOwn(args, "patch")) change.patch = args.patch;
  } else if (args.op === "remove") {
    change = { op: "doc.remove" };
    if (Object.hasOwn(args, "id")) change.id = args.id;
  } else {
    change = { op: "doc.add" };
    for (const field of [
      "id", "kind", "title", "body", "path", "sha256", "bytes", "nodeId", "inputId",
    ]) {
      if (Object.hasOwn(args, field)) change[field] = args[field];
    }
  }
  return {
    expectedRevision: args.expectedRevision,
    actor: args.actor,
    reason: args.reason,
    changes: [change],
  };
}

async function callTool(name, rawArguments) {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) return { rpcError: { code: -32602, message: "unknown tool name" } };
  try {
    const args = validateArguments(tool, rawArguments ?? {});
    let result;
    switch (name) {
      case "pm_info":
        result = await runProjectCli(projectArgs("info", args));
        break;
      case "pm_brief":
        result = await runProjectCli(projectArgs("brief", args));
        break;
      case "pm_next":
        result = await runProjectCli(projectArgs("next", args));
        break;
      case "pm_tree":
        result = await runProjectCli(projectArgs("tree", args, [["root"]]));
        break;
      case "pm_progress":
        result = await runProjectCli(projectArgs("progress", args, [["root"]]));
        break;
      case "pm_docs":
        result = await runProjectCli(projectArgs("docs", args, [["kind"], ["nodeId", "node"]]));
        break;
      case "pm_doc_read":
        result = await runProjectCli(projectArgs("doc", args, [["id"]]));
        break;
      case "pm_doc_check":
        result = await runProjectCli(projectArgs("doc-check", args));
        break;
      case "pm_apply":
        result = await applyDirect(args.project, args.batch);
        break;
      case "pm_doc_write":
        result = await applyDirect(args.project, documentBatch(args));
        break;
      case "pm_runtime_show":
        result = await runRuntimeCli(["show", "--db", await runtimeDbPath(args.project)]);
        break;
      case "pm_runtime_check":
        result = await runRuntimeCli([
          "check", "--db", await runtimeDbPath(args.project),
          "--host", args.host, "--revision", String(args.revision),
        ]);
        break;
      case "pm_runtime_model":
        result = await runRuntimeCli([
          "model", "--db", await runtimeDbPath(args.project),
          "--host", args.host, "--revision", String(args.revision), "--kind", args.kind,
        ]);
        break;
      case "pm_runtime_defaults": {
        const argv = ["defaults", "--host", args.host];
        if (Object.hasOwn(args, "preset")) argv.push("--preset", args.preset);
        result = await runRuntimeCli(argv);
        break;
      }
      default:
        throw codedError("INTERNAL_ERROR", "tool dispatch is incomplete");
    }
    const text = JSON.stringify(result);
    return {
      result: {
        content: [{ type: "text", text }],
        structuredContent: result,
        isError: false,
      },
    };
  } catch (error) {
    const failure = {
      error: {
        code: typeof error?.code === "string" ? error.code : "INTERNAL_ERROR",
        message: typeof error?.message === "string" && error.message.length > 0
          ? error.message
          : "operation failed",
      },
    };
    return {
      result: {
        content: [{ type: "text", text: JSON.stringify(failure) }],
        structuredContent: failure,
        isError: true,
      },
    };
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function handleRequest(request) {
  if (!isPlainObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return rpcError(null, -32600, "invalid request");
  }
  if (request.method.startsWith("notifications/")) return null;
  const id = Object.hasOwn(request, "id") ? request.id : null;
  switch (request.method) {
    case "initialize": {
      const requested = request.params?.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : LATEST_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "pm-skill", version: PACKAGE_VERSION },
          instructions: INSTRUCTIONS,
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    case "tools/call": {
      if (!isPlainObject(request.params) || typeof request.params.name !== "string") {
        return rpcError(id, -32602, "invalid tools/call params");
      }
      const called = await callTool(request.params.name, request.params.arguments);
      if (called.rpcError) return rpcError(id, called.rpcError.code, called.rpcError.message);
      return { jsonrpc: "2.0", id, result: called.result };
    }
    default:
      return rpcError(id, -32601, "method not found");
  }
}

function writeResponse(response) {
  if (response !== null) process.stdout.write(`${JSON.stringify(response)}\n`);
}

export async function runServer(input = process.stdin) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      writeResponse(rpcError(null, -32700, "parse error"));
      continue;
    }
    writeResponse(await handleRequest(request));
  }
}

function helpPayload() {
  return { usage: "node src/mcp-server.js" };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === "--help") {
    process.stdout.write(`${JSON.stringify(helpPayload())}\n`);
  } else if (argv.length > 0) {
    process.stderr.write(`${JSON.stringify({ error: { code: "INVALID_ARGUMENT", message: "no arguments are accepted" } })}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.on("error", (error) => {
      if (error.code === "EPIPE") process.exit(0);
      throw error;
    });
    await runServer();
  }
}
