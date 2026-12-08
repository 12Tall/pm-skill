import { createReadStream } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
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

async function runHook(options, stdinText) {
  let project = null;
  let input = null;
  try {
    project = await projectDirectory(options.project);
    input = parseHookInput(stdinText ?? await readStdin());
    if (input.hookEventName !== "PreInvocation") return {};
    if (!validSessionId(input.conversationId)) {
      throw new Error("conversationId is unavailable");
    }
    const path = transcriptPath(input.transcriptPath);
    const counted = await readCheckpointCount(path, input.conversationId);
    const decision = decideCompaction({ status: "known", count: counted.count });
    if (decision.action === "allow") return {};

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
  return {
    [HOOK_NAME]: {
      PreInvocation: [
        {
          type: "command",
          command: shellCommand([
            paths.node,
            paths.script,
            "hook",
            "--project",
            project,
          ]),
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

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(SCRIPT_PATH);
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(await run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
