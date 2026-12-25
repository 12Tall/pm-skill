import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  lstat,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  MAX_COMPACTIONS,
  decideCompaction,
} from "../../src/compaction-policy.js";
import {
  latestSessionCheckpoint,
  saveSessionCheckpoint,
} from "../../src/session-checkpoint.js";
import { renderSessionInjection } from "../../src/project-rules.js";
import { pendingStagedNotice } from "../../src/pmp-hook-helper.js";
import { ensurePrivateDirectoryTree, stateRoot } from "../../src/state-dir.js";
import { isMainModule } from "../../src/is-main.js";

const HOOK_NAME = "pm-compaction-limit";
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?$/;
const SCRIPT_PATH = fileURLToPath(import.meta.url);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function parseOptions(argv, allowed, required) {
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!allowed.has(name)) throw invalid("unknown option");
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    if (value.length === 0 || value.includes("\0")) throw invalid(`${name} is invalid`);
    options[name] = value;
    index += 1;
  }
  for (const name of required) {
    if (!Object.hasOwn(options, name)) throw invalid("required option is missing");
  }
  return options;
}

function parseArguments(argv) {
  if (
    (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) ||
    (argv.length === 2 && ["hook", "hooks", "restore"].includes(argv[0]) && argv[1] === "--help")
  ) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");
  const command = argv[0];
  if (command === "hook" || command === "hooks") {
    return {
      command,
      options: parseOptions(argv, new Set(["project"]), ["project"]),
    };
  }
  if (command === "restore") {
    return {
      command,
      options: parseOptions(argv, new Set(["project", "exclude"]), ["project"]),
    };
  }
  throw invalid("unknown command");
}

function helpPayload() {
  return {
    usage: "node hosts/antigravity/compaction-guard.js <hook|hooks|restore> [options]",
    commands: {
      hook: "hook --project DIR",
      hooks: "hooks --project DIR",
      restore: "restore --project DIR [--exclude SESSION_ID]",
    },
  };
}

async function projectDirectory(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw invalid("project is invalid");
  }
  const candidate = resolve(value);
  let canonical;
  try {
    canonical = await realpath(candidate);
    const metadata = await stat(canonical);
    if (!metadata.isDirectory()) throw new Error("not a directory");
  } catch {
    throw invalid("project directory does not exist");
  }
  return canonical;
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function shellCommand(parts) {
  return parts.map(shellQuote).join(" ");
}

async function executablePaths() {
  return {
    node: await realpath(process.execPath),
    script: await realpath(SCRIPT_PATH),
  };
}

async function restoreCommand(project) {
  try {
    const paths = await executablePaths();
    return shellCommand([paths.node, paths.script, "restore", "--project", project]);
  } catch {
    return shellCommand([process.execPath, SCRIPT_PATH, "restore", "--project", project]);
  }
}

function stopDecision(message) {
  return {
    injectSteps: [{ errorMessage: { userMessage: message } }],
    terminationBehavior: "terminate",
  };
}

function injectionDecision(project) {
  return {
    injectSteps: [
      { systemMessage: { systemMessage: renderSessionInjection(project) } },
    ],
  };
}

function errorText(error) {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : String(error);
}

async function readStdin() {
  const decoder = new StringDecoder("utf8");
  let text = "";
  for await (const chunk of process.stdin) text += decoder.write(chunk);
  return text + decoder.end();
}

function parseHookInput(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("stdin is not valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("stdin is not a JSON object");
  }
  return value;
}

function validSessionId(value) {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

function transcriptPath(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new Error("transcriptPath is unavailable");
  }
  return value;
}

function parseTranscriptLine(line) {
  const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
  let record;
  try {
    record = JSON.parse(normalized);
  } catch {
    throw codedError(
      "INVALID_TRANSCRIPT_JSON_LINE",
      "transcript contains an invalid JSON line",
    );
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("transcript contains a non-object JSON line");
  }
  return record;
}

function observeRecord(state, record, conversationId) {
  if (
    Object.hasOwn(record, "conversationId") &&
    record.conversationId !== conversationId
  ) {
    return;
  }
  if (record.type !== "CHECKPOINT") return;
  if (Object.hasOwn(record, "status") && record.status !== "DONE") return;
  state.count += 1;
  state.summary = typeof record.content === "string" ? record.content : null;
}

async function readCheckpointCount(path, conversationId) {
  let metadata;
  try {
    metadata = await lstat(path);
  } catch (error) {
    throw new Error(`transcript cannot be read: ${errorText(error)}`);
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("transcriptPath is not a regular file");
  }

  const state = { count: 0, summary: null };
  const decoder = new StringDecoder("utf8");
  let pending = "";
  try {
    for await (const chunk of createReadStream(path)) {
      pending += decoder.write(chunk);
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        const record = parseTranscriptLine(pending.slice(0, newline));
        observeRecord(state, record, conversationId);
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    }
    pending += decoder.end();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("transcript ")) throw error;
    throw new Error(`transcript cannot be read: ${errorText(error)}`);
  }

  if (pending.length > 0) {
    try {
      observeRecord(state, parseTranscriptLine(pending), conversationId);
    } catch (error) {
      if (error?.code !== "INVALID_TRANSCRIPT_JSON_LINE") throw error;
      // Antigravity may be in the middle of appending its final JSONL record.
    }
  }
  return state;
}

function injectionStatePath(project, conversationId, create) {
  const projectHash = createHash("sha256").update(project).digest("hex").slice(0, 32);
  const directory = join(stateRoot(), "mandatory-injections", projectHash);
  if (create) ensurePrivateDirectoryTree(directory);
  return join(directory, `${conversationId}.json`);
}

async function readInjectedCount(project, conversationId) {
  const path = injectionStatePath(project, conversationId, false);
  let metadata;
  try {
    metadata = await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 1024) {
    throw new Error("mandatory injection state is invalid");
  }
  const value = JSON.parse(await readFile(path, "utf8"));
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !Number.isSafeInteger(value.checkpointCount) ||
    value.checkpointCount < 0
  ) {
    throw new Error("mandatory injection state is invalid");
  }
  return value.checkpointCount;
}

async function writeInjectedCount(project, conversationId, checkpointCount) {
  const path = injectionStatePath(project, conversationId, true);
  const existing = await lstat(path).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (existing !== null && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new Error("mandatory injection state is invalid");
  }
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let handle = null;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify({ checkpointCount })}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, path);
    await chmod(path, 0o600);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function saveHookCheckpoint({ project, input, compactions, reason, summary }) {
  return saveSessionCheckpoint({
    cwd: project,
    sessionId: input.conversationId,
    sessionFile:
      typeof input.transcriptPath === "string" && input.transcriptPath.length > 0
        ? input.transcriptPath
        : null,
    compactions,
    reason,
    usage: null,
    summary,
    lastUserMessage: input.lastUserInput,
  });
}

async function unknownDecision(error, project, input = null) {
  const reason = errorText(error);
  let checkpointText = "";
  if (input && validSessionId(input.conversationId) && project !== null) {
    try {
      const saved = await saveHookCheckpoint({
        project,
        input,
        compactions: null,
        reason: "unknown",
        summary: null,
      });
      checkpointText = ` 现场已保存：${saved.path}。`;
    } catch (saveError) {
      checkpointText = ` 现场未保存：${errorText(saveError)}。`;
    }
  }
  return stopDecision(`压缩次数读不出来：${reason}。${checkpointText} 请新开session。`);
}

async function handleSessionStart(project, input) {
  if (project !== null && validSessionId(input.conversationId)) {
    let count = 0;
    try {
      if (typeof input.transcriptPath === "string" && input.transcriptPath.length > 0) {
        count = (await readCheckpointCount(input.transcriptPath, input.conversationId)).count;
      }
      await writeInjectedCount(project, input.conversationId, count);
    } catch {
      // 注入状态写入失败不阻断会话开始。
    }
  }
  const decision = injectionDecision(project);
  const pmpNotice = await pendingStagedNotice(project);
  const message = decision?.injectSteps?.[0]?.systemMessage;
  if (pmpNotice && typeof message?.systemMessage === "string") {
    message.systemMessage = `${message.systemMessage}\n\n${pmpNotice}`;
  }
  return decision;
}

async function runHook(options, stdinText) {
  let project = null;
  let input = null;
  try {
    input = parseHookInput(stdinText ?? await readStdin());
    if (input.hookEventName === "SessionStart") {
      try {
        project = await projectDirectory(options.project);
      } catch {
        // 会话开始必须尽量注入；项目路径只影响外部状态记录。
      }
      return handleSessionStart(project, input);
    }
    if (input.hookEventName !== "PreInvocation") return {};

    project = await projectDirectory(options.project);
    if (!validSessionId(input.conversationId)) {
      throw new Error("conversationId is unavailable");
    }
    const path = transcriptPath(input.transcriptPath);
    const counted = await readCheckpointCount(path, input.conversationId);
    const decision = decideCompaction({ status: "known", count: counted.count });
    if (decision.action !== "allow") {
      try {
        const saved = await saveHookCheckpoint({
          project,
          input,
          compactions: decision.count,
          reason: "limit",
          summary: counted.summary,
        });
        const command = await restoreCommand(project);
        return stopDecision(
          `压缩次数：${decision.count}；上限：${MAX_COMPACTIONS}。现场已保存：${saved.path}。请新开session，并运行恢复命令：${command}`,
        );
      } catch (saveError) {
        return stopDecision(
          `压缩次数：${decision.count}；上限：${MAX_COMPACTIONS}。现场未保存：${errorText(saveError)}。请新开session。`,
        );
      }
    }

    let injectedCount = null;
    try {
      injectedCount = await readInjectedCount(project, input.conversationId);
    } catch {
      // 损坏或不可读状态按未记录处理；注入本身优先。
    }
    if (counted.count <= (injectedCount ?? 0)) return {};
    try {
      await writeInjectedCount(project, input.conversationId, counted.count);
    } catch {
      // 状态写入失败不阻断本次模型调用。
    }
    return injectionDecision(project);
  } catch (error) {
    return unknownDecision(error, project, input);
  }
}

async function hooksPayload(projectValue) {
  if (process.platform === "win32") {
    throw codedError("UNSUPPORTED_PLATFORM", "hooks is not supported on Windows");
  }
  const project = await projectDirectory(projectValue);
  const paths = await executablePaths();
  const command = shellCommand([
    paths.node,
    paths.script,
    "hook",
    "--project",
    project,
  ]);
  return {
    [HOOK_NAME]: {
      PreInvocation: [
        {
          type: "command",
          command,
          timeout: 30,
        },
      ],
      SessionStart: [
        {
          type: "command",
          command,
          timeout: 30,
        },
      ],
    },
  };
}

async function restorePayload(projectValue, exclude) {
  const project = await projectDirectory(projectValue);
  if (exclude !== undefined && !validSessionId(exclude)) {
    throw invalid("exclude is invalid");
  }
  try {
    const restored = await latestSessionCheckpoint(project, exclude ?? null);
    return restored === null
      ? null
      : { path: restored.path, checkpoint: restored.checkpoint };
  } catch (error) {
    throw codedError("INVALID_CHECKPOINT", errorText(error));
  }
}

export async function run(argv, options = {}) {
  if (argv[0] === "hook") {
    try {
      const parsed = parseArguments(argv);
      if (parsed.help) return helpPayload();
      return runHook(parsed.options, options.stdinText);
    } catch (error) {
      return unknownDecision(error, null, null);
    }
  }

  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  if (parsed.command === "hooks") return hooksPayload(parsed.options.project);
  if (parsed.command === "restore") {
    return restorePayload(parsed.options.project, parsed.options.exclude);
  }
  throw invalid("unknown command");
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message =
    typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = isMainModule(import.meta.url);
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(await run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
