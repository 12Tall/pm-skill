import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BOOTSTRAP_BEGIN,
  BOOTSTRAP_END,
  inspectBootstrapBlock,
  renderBootstrapBlock,
} from "../../src/bootstrap-block.js";
import {
  MANDATORY_BEGIN,
  MANDATORY_END,
  renderMandatoryBlock,
} from "../../src/mandatory-rules.js";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const COMPACTION_SETTINGS_PATH = fileURLToPath(new URL("./compaction-settings.js", import.meta.url));
const SKILL_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const MCP_SCHEMA = "https://pi.dev/schemas/mcp.schema.json";
const MODEL_QUERY_TIMEOUT_MS = 45_000;
const MODEL_QUERY_MAX_BUFFER = 8 * 1024 * 1024;

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return failure("INVALID_ARGUMENT", message);
}

function unsafe(message) {
  return failure("UNSAFE_PATH", message);
}

function invalidSettings(message) {
  return failure("INVALID_SETTINGS", message);
}

function conflict(message) {
  return failure("CONFLICT", message);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function helpPayload() {
  return {
    usage: "node hosts/pi/project-setup.js --project DIR [--write] [--pi COMMAND] [--model PROVIDER/ID]... [--skip-models]",
    options: {
      syntax: "--project ROOT [--write] [--pi COMMAND] [--model PROVIDER/ID]... [--skip-models]",
      project: "existing non-symbolic project directory",
      write: "write the planned project files",
      pi: "pi command (default: pi)",
      model: "exact PROVIDER/ID; repeatable",
      "skip-models": "do not query pi or change modelOverrides",
    },
  };
}

function optionValue(argv, index) {
  const value = argv[index + 1];
  if (value === undefined || typeof value !== "string" || value.startsWith("--")) {
    throw invalid("option value is missing");
  }
  if (value.length === 0 || value.trim().length === 0 || value.includes("\0")) {
    throw invalid("option value is invalid");
  }
  return value;
}

function validModel(value) {
  const slash = value.indexOf("/");
  return slash > 0 && slash < value.length - 1 &&
    !value.slice(0, slash).includes("/") && value.trim() === value;
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  const options = { write: false, skipModels: false, pi: "pi", models: [] };
  const seen = new Set();
  const selected = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help") throw invalid("--help must be used alone");
    if (token === "--write" || token === "--skip-models") {
      if (seen.has(token)) throw invalid("duplicate option");
      seen.add(token);
      if (token === "--write") options.write = true;
      else options.skipModels = true;
      continue;
    }
    if (token === "--project" || token === "--pi" || token === "--model") {
      const value = optionValue(argv, index);
      index += 1;
      if (token === "--model") {
        if (!validModel(value)) throw invalid("model must be PROVIDER/ID");
        if (selected.has(value)) throw invalid("duplicate model");
        selected.add(value);
        options.models.push(value);
      } else {
        if (seen.has(token)) throw invalid("duplicate option");
        seen.add(token);
        options[token.slice(2)] = value;
      }
      continue;
    }
    if (typeof token !== "string" || !token.startsWith("--")) {
      throw invalid("unexpected positional argument");
    }
    throw invalid("unknown option");
  }
  if (!Object.hasOwn(options, "project")) throw invalid("--project is required");
  if (options.skipModels && options.models.length > 0) {
    throw invalid("--skip-models and --model cannot be used together");
  }
  return { help: false, ...options };
}

async function projectDirectory(value) {
  const requested = resolve(value);
  let details;
  try {
    details = await lstat(requested);
  } catch {
    throw invalid("project must be an existing directory");
  }
  if (details.isSymbolicLink()) throw unsafe("project must not be a symbolic link");
  if (!details.isDirectory()) throw invalid("project must be an existing directory");
  try {
    return await realpath(requested);
  } catch {
    throw invalid("project must be an existing directory");
  }
}

function markerIndexes(bytes, marker) {
  const result = [];
  const needle = Buffer.from(marker);
  let cursor = 0;
  while ((cursor = bytes.indexOf(needle, cursor)) !== -1) {
    result.push(cursor);
    cursor += needle.length;
  }
  return result;
}

function inspectBlock(bytes, begin, end, rendered) {
  const begins = markerIndexes(bytes, begin);
  const ends = markerIndexes(bytes, end);
  if (begins.length === 0 && ends.length === 0) return { status: "missing" };
  if (begins.length !== 1 || ends.length !== 1 || begins[0] > ends[0]) {
    return { status: "conflict" };
  }
  let blockEnd = ends[0] + Buffer.byteLength(end);
  if (bytes[blockEnd] === 0x0d && bytes[blockEnd + 1] === 0x0a) blockEnd += 2;
  else if (bytes[blockEnd] === 0x0a) blockEnd += 1;
  return {
    status: bytes.subarray(begins[0], blockEnd).equals(Buffer.from(rendered))
      ? "current"
      : "stale",
    start: begins[0],
    end: blockEnd,
  };
}

function appendBlock(bytes, block) {
  if (bytes.length === 0) return Buffer.from(block);
  const text = bytes.toString("utf8");
  const separator = text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return Buffer.concat([bytes, Buffer.from(`${separator}${block}`)]);
}

function replaceRange(bytes, inspected, block) {
  return Buffer.concat([
    bytes.subarray(0, inspected.start),
    Buffer.from(block),
    bytes.subarray(inspected.end),
  ]);
}

function mergeAgents(bytes) {
  const bootstrapBefore = inspectBootstrapBlock(bytes);
  const mandatoryBefore = inspectBlock(
    bytes,
    MANDATORY_BEGIN,
    MANDATORY_END,
    renderMandatoryBlock(),
  );
  if (bootstrapBefore.status === "conflict" || mandatoryBefore.status === "conflict") {
    throw conflict("AGENTS.md contains conflicting managed markers");
  }
  if (
    bootstrapBefore.status !== "missing" &&
    mandatoryBefore.status !== "missing" &&
    bootstrapBefore.start < mandatoryBefore.end &&
    mandatoryBefore.start < bootstrapBefore.end
  ) {
    throw conflict("AGENTS.md contains overlapping managed blocks");
  }

  let desired = bytes;
  if (mandatoryBefore.status === "stale") {
    desired = replaceRange(desired, mandatoryBefore, renderMandatoryBlock());
  } else if (mandatoryBefore.status === "missing") {
    desired = appendBlock(desired, renderMandatoryBlock());
  }

  let bootstrapNow = inspectBootstrapBlock(desired);
  let mandatoryNow = inspectBlock(
    desired,
    MANDATORY_BEGIN,
    MANDATORY_END,
    renderMandatoryBlock(),
  );
  if (bootstrapNow.status === "stale") {
    desired = replaceRange(desired, bootstrapNow, renderBootstrapBlock());
    bootstrapNow = inspectBootstrapBlock(desired);
    mandatoryNow = inspectBlock(desired, MANDATORY_BEGIN, MANDATORY_END, renderMandatoryBlock());
  }
  if (bootstrapNow.status === "missing") {
    desired = Buffer.concat([
      desired.subarray(0, mandatoryNow.start),
      Buffer.from(`${renderBootstrapBlock()}\n`),
      desired.subarray(mandatoryNow.start),
    ]);
  } else if (bootstrapNow.start > mandatoryNow.start) {
    const without = Buffer.concat([
      desired.subarray(0, bootstrapNow.start),
      desired.subarray(bootstrapNow.end),
    ]);
    mandatoryNow = inspectBlock(without, MANDATORY_BEGIN, MANDATORY_END, renderMandatoryBlock());
    desired = Buffer.concat([
      without.subarray(0, mandatoryNow.start),
      Buffer.from(`${renderBootstrapBlock()}\n`),
      without.subarray(mandatoryNow.start),
    ]);
  }
  return { desired, bootstrapBefore, mandatoryBefore };
}

async function readRegular(path, kind) {
  let details;
  try {
    details = await lstatOrNull(path);
  } catch {
    throw kind === "settings" ? invalidSettings(`${path} cannot be read`) : unsafe(`${path} is unsafe`);
  }
  if (details === null) return { stat: null, bytes: null, mode: kind === "agents" ? 0o644 : 0o600 };
  if (details.isSymbolicLink()) throw unsafe(`${path} must not be a symbolic link`);
  if (!details.isFile()) {
    if (kind === "settings") throw invalidSettings(`${path} must be a regular file`);
    throw unsafe(`${path} must be a regular file`);
  }
  try {
    return { stat: details, bytes: await readFile(path), mode: details.mode & 0o777 };
  } catch {
    throw kind === "settings" ? invalidSettings(`${path} cannot be read`) : unsafe(`${path} cannot be read`);
  }
}

function parseJsonObject(record, label) {
  if (record.bytes === null) return {};
  try {
    const value = JSON.parse(record.bytes.toString("utf8"));
    if (!isObject(value)) throw new Error("not object");
    return value;
  } catch {
    throw invalidSettings(`${label} must contain a JSON object`);
  }
}

function validateSettings(value) {
  for (const key of ["skills", "extensions"]) {
    if (Object.hasOwn(value, key) &&
        (!Array.isArray(value[key]) || value[key].some((entry) => typeof entry !== "string"))) {
      throw invalidSettings(`${key} must be an array of strings`);
    }
  }
  if (Object.hasOwn(value, "compaction") && !isObject(value.compaction)) {
    throw invalidSettings("compaction must be an object");
  }
  if (Object.hasOwn(value.compaction ?? {}, "modelOverrides") &&
      !isObject(value.compaction.modelOverrides)) {
    throw invalidSettings("compaction.modelOverrides must be an object");
  }
  for (const entry of Object.values(value.compaction?.modelOverrides ?? {})) {
    if (!isObject(entry)) throw invalidSettings("modelOverrides entries must be objects");
  }
}

function validateMcp(value) {
  if (Object.hasOwn(value, "mcpServers") && !isObject(value.mcpServers)) {
    throw invalidSettings("mcpServers must be an object");
  }
  if (
    isObject(value.mcpServers) &&
    Object.hasOwn(value.mcpServers, "pm-skill") &&
    !isObject(value.mcpServers["pm-skill"])
  ) {
    throw invalidSettings("mcpServers.pm-skill must be an object");
  }
}

async function canonicalEntry(entry, project) {
  const path = isAbsolute(entry) ? entry : resolve(project, entry);
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

async function ensurePathEntry(entries, canonical, project) {
  for (const entry of entries) {
    if (await canonicalEntry(entry, project) === canonical) return entries;
  }
  return [...entries, canonical];
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
}

function fileStatus(record, desired) {
  if (record.bytes === null) return "missing";
  return record.bytes.equals(desired) ? "current" : "different";
}

function sameStat(left, right) {
  return left !== null && right !== null &&
    left.dev === right.dev && left.ino === right.ino && left.mode === right.mode &&
    left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

async function assertUnchanged(path, record) {
  const current = await lstatOrNull(path).catch(() => null);
  if (record.stat === null) {
    if (current !== null) throw conflict(`${path} changed before writing`);
    return;
  }
  if (current === null || current.isSymbolicLink() || !current.isFile() ||
      !sameStat(record.stat, current)) {
    throw conflict(`${path} changed before writing`);
  }
  const bytes = await readFile(path).catch(() => null);
  if (bytes === null || !bytes.equals(record.bytes)) {
    throw conflict(`${path} changed before writing`);
  }
}

async function atomicWrite(path, desired, record) {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  let handle = null;
  try {
    handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, record.mode);
    await handle.writeFile(desired);
    await handle.sync();
    await handle.chmod(record.mode);
    await handle.close();
    handle = null;
    await assertUnchanged(path, record);
    if (record.stat === null) {
      try {
        await link(temporary, path);
      } catch (error) {
        if (error?.code === "EEXIST") throw conflict(`${path} changed before writing`);
        throw error;
      }
    } else {
      await rename(temporary, path);
    }
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function ensurePiDirectory(path, expected) {
  if (expected === null) {
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  const current = await lstatOrNull(path);
  if (current === null || current.isSymbolicLink() || !current.isDirectory()) {
    throw unsafe(".pi must be a real directory");
  }
  if (expected !== null && !sameStat(expected, current)) {
    throw conflict(".pi changed before writing");
  }
}

async function queryModelOverrides(piCommand, requestedModels) {
  const args = [COMPACTION_SETTINGS_PATH, "--pi", piCommand];
  for (const model of requestedModels) args.push("--model", model);
  return new Promise((resolveQuery, rejectQuery) => {
    execFile(
      process.execPath,
      args,
      {
        encoding: "utf8",
        timeout: MODEL_QUERY_TIMEOUT_MS,
        maxBuffer: MODEL_QUERY_MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          try {
            const payload = JSON.parse(stdout);
            if (!isObject(payload) || !Array.isArray(payload.models) || !Array.isArray(payload.needsWindow)) {
              rejectQuery(failure("INVALID_MODEL_LIST", "pi returned an invalid model list"));
              return;
            }
            resolveQuery(payload);
          } catch {
            rejectQuery(failure("INVALID_MODEL_LIST", "pi returned an invalid model list"));
          }
          return;
        }
        try {
          const parsed = JSON.parse(String(stderr ?? "").trim());
          if (typeof parsed?.error?.code === "string") {
            rejectQuery(failure(parsed.error.code, parsed.error.message || "pi model query failed"));
            return;
          }
        } catch {
          // 忽略非 JSON 错误输出，回退到标准错误码。
        }
        if (error.killed) {
          rejectQuery(failure("PI_TIMEOUT", "pi model discovery timed out"));
          return;
        }
        rejectQuery(failure("PI_UNAVAILABLE", "pi is unavailable"));
      },
    );
  });
}

export async function setupProject(options = {}) {
  if (typeof options.project !== "string" || options.project.length === 0 ||
      options.project.includes("\0")) {
    throw invalid("project must be an existing directory");
  }
  const project = await projectDirectory(options.project);
  const write = options.write === true;
  const skipModels = options.skipModels === true;
  const piCommand = options.pi === undefined ? "pi" : options.pi;
  if (typeof piCommand !== "string" || piCommand.trim().length === 0 || piCommand.includes("\0")) {
    throw invalid("pi must not be empty");
  }
  const requestedModels = options.models === undefined ? [] : options.models;
  if (!Array.isArray(requestedModels) || requestedModels.some((model) => !validModel(model)) ||
      new Set(requestedModels).size !== requestedModels.length) {
    throw invalid("models must contain distinct PROVIDER/ID values");
  }
  if (skipModels && requestedModels.length > 0) {
    throw invalid("--skip-models and --model cannot be used together");
  }

  const skillRoot = await realpath(SKILL_ROOT);
  const canonicalSkill = await realpath(join(skillRoot, "SKILL.md"));
  const canonicalExtension = await realpath(join(skillRoot, "hosts/pi/compaction-guard.js"));
  const canonicalPmpExtension = await realpath(join(skillRoot, "hosts/pi/pmp-extension.js"));
  const canonicalMcpServerPath = await realpath(join(skillRoot, "src/mcp-server.js"));
  const canonicalNodePath = await realpath(process.execPath);
  const agentsPath = join(project, "AGENTS.md");
  const piDirectory = join(project, ".pi");
  const settingsPath = join(piDirectory, "settings.json");
  const mcpPath = join(piDirectory, "mcp.json");

  const piStat = await lstatOrNull(piDirectory).catch(() => { throw unsafe(".pi cannot be inspected"); });
  if (piStat !== null && (piStat.isSymbolicLink() || !piStat.isDirectory())) {
    throw unsafe(".pi must be a real directory");
  }

  const agentsRecord = await readRegular(agentsPath, "agents");
  const settingsRecord = await readRegular(settingsPath, "settings");
  const mcpRecord = await readRegular(mcpPath, "settings");
  const agentsCurrent = agentsRecord.bytes ?? Buffer.alloc(0);
  const agentsPlan = mergeAgents(agentsCurrent);
  const settings = parseJsonObject(settingsRecord, ".pi/settings.json");
  const mcp = parseJsonObject(mcpRecord, ".pi/mcp.json");
  validateSettings(settings);
  validateMcp(mcp);

  let modelPayload = null;
  if (!skipModels) {
    modelPayload = await queryModelOverrides(piCommand, requestedModels);
  }

  const skills = await ensurePathEntry(settings.skills ?? [], canonicalSkill, project);
  let extensions = await ensurePathEntry(settings.extensions ?? [], canonicalExtension, piDirectory);
  const projectPmpExtension = project === skillRoot
    ? await lstatOrNull(join(piDirectory, "extensions/pmp.js"))
    : null;
  if (!projectPmpExtension?.isFile()) {
    extensions = await ensurePathEntry(extensions, canonicalPmpExtension, piDirectory);
  }
  const currentCompaction = settings.compaction ?? {};
  const currentOverrides = currentCompaction.modelOverrides ?? {};
  const modelOverrides = { ...currentOverrides };
  if (modelPayload !== null) {
    for (const model of modelPayload.models) {
      const existing = Object.hasOwn(currentOverrides, model.model)
        ? currentOverrides[model.model]
        : {};
      Object.defineProperty(modelOverrides, model.model, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: { ...existing, reserveTokens: model.reserveTokens },
      });
    }
  }
  const mergedSettings = {
    ...settings,
    skills,
    extensions,
    compaction: {
      ...currentCompaction,
      enabled: true,
      ...(modelPayload === null && !Object.hasOwn(currentCompaction, "modelOverrides")
        ? {}
        : { modelOverrides }),
    },
  };
  const existingPmSkill = isObject(mcp.mcpServers) && Object.hasOwn(mcp.mcpServers, "pm-skill")
    ? { ...mcp.mcpServers["pm-skill"] }
    : {};
  if (existingPmSkill.enabled === false) existingPmSkill.enabled = true;
  const mergedMcp = {
    ...mcp,
    ...(!Object.hasOwn(mcp, "$schema") ? { $schema: MCP_SCHEMA } : {}),
    mcpServers: {
      ...(mcp.mcpServers ?? {}),
      "pm-skill": {
        ...existingPmSkill,
        command: canonicalNodePath,
        args: [canonicalMcpServerPath],
      },
    },
  };
  const settingsDesired = jsonBytes(mergedSettings);
  const mcpDesired = jsonBytes(mergedMcp);
  const plans = [
    { path: agentsPath, record: agentsRecord, desired: agentsPlan.desired, inPi: false },
    { path: settingsPath, record: settingsRecord, desired: settingsDesired, inPi: true },
    { path: mcpPath, record: mcpRecord, desired: mcpDesired, inPi: true },
  ];

  let written = false;
  const writtenPaths = new Set();
  if (write) {
    const needsPiDir = plans.some((plan) => plan.inPi && !plan.record.bytes?.equals(plan.desired));
    if (needsPiDir) await ensurePiDirectory(piDirectory, piStat);
    for (const plan of plans) {
      if (plan.record.bytes?.equals(plan.desired)) continue;
      await atomicWrite(plan.path, plan.desired, plan.record);
      written = true;
      writtenPaths.add(plan.path);
    }
  }

  return {
    project,
    skillRoot,
    write,
    written,
    files: {
      agentsMd: {
        path: agentsPath,
        status: fileStatus(agentsRecord, agentsPlan.desired),
        written: writtenPaths.has(agentsPath),
        bootstrapStatus: agentsPlan.bootstrapBefore.status,
        mandatoryStatus: agentsPlan.mandatoryBefore.status,
      },
      piSettings: {
        path: settingsPath,
        status: fileStatus(settingsRecord, settingsDesired),
        written: writtenPaths.has(settingsPath),
        content: mergedSettings,
      },
      piMcp: {
        path: mcpPath,
        status: fileStatus(mcpRecord, mcpDesired),
        written: writtenPaths.has(mcpPath),
        content: mergedMcp,
      },
    },
    models: modelPayload === null
      ? { status: "skipped", threshold: 0.7, count: 0, needsWindow: [] }
      : {
          status: "queried",
          threshold: 0.7,
          count: modelPayload.models.length,
          needsWindow: modelPayload.needsWindow,
        },
    commands: ["/pm-restore", "/pm-checkpoint", "/pmp"],
    notices: [
      ".pi/ 含本机绝对路径，请决定是否加入 .gitignore。",
      "启动 pi 后请信任项目；已打开的 session 使用 /reload。",
    ],
  };
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  return setupProject(parsed);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(SCRIPT_PATH)) {
  try {
    process.stdout.write(`${JSON.stringify(await run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
