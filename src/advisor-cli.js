import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import {
  buildClaudeArgv,
  buildRequest,
  requestDigest,
  runAdvisor as defaultRunAdvisor,
} from "./advisor.js";

const PREVIEW_OPTIONS = new Set(["request"]);
const RUN_OPTIONS = new Set([
  "request",
  "approve",
  "out",
  "timeout",
  "claude",
]);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message = "advisor CLI argument is invalid") {
  return cliError("INVALID_ARGUMENT", message);
}

function helpPayload() {
  return {
    usage: "node src/advisor-cli.js <preview|run> [options]",
    commands: {
      preview: "preview --request FILE",
      run: "run --request FILE --approve SHA256 --out FILE [--timeout SECONDS] [--claude PATH]",
    },
  };
}

function parseOptionPairs(tokens, allowed) {
  const options = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!allowed.has(name)) throw invalid(unknownOptionMessage(allowed));
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = tokens[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[name] = value;
    index += 1;
  }
  return options;
}

function parseArguments(argv) {
  if (
    (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) ||
    (argv.length === 2 &&
      ["preview", "run"].includes(argv[0]) &&
      argv[1] === "--help")
  ) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");
  if (argv[0] === "preview") {
    const options = parseOptionPairs(argv.slice(1), PREVIEW_OPTIONS);
    if (!Object.hasOwn(options, "request")) {
      throw invalid(missingOptionMessage(["request"]));
    }
    return { command: "preview", options };
  }
  if (argv[0] === "run") {
    const options = parseOptionPairs(argv.slice(1), RUN_OPTIONS);
    const missing = ["request", "out"].filter(
      (name) => !Object.hasOwn(options, name),
    );
    if (missing.length > 0) {
      throw invalid(missingOptionMessage(missing));
    }
    return { command: "run", options };
  }
  throw invalid(unknownCommandMessage(["preview", "run"]));
}

function pathValue(value, name) {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function timeoutValue(value) {
  if (value === undefined) return 600;
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw invalid("timeout is invalid");
  }
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout > 3600) {
    throw invalid("timeout is invalid");
  }
  return timeout;
}

function claudeValue(value) {
  if (value === undefined) return "claude";
  const path = pathValue(value, "claude");
  if (!isAbsolute(path)) throw invalid("claude must be an absolute path");
  return path;
}

function readUtf8(path, message) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    throw invalid(message);
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid(message);
  }
  return bytes.toString("utf8");
}

function readRequestDocument(value) {
  const supplied = resolve(process.cwd(), pathValue(value, "request"));
  let file;
  try {
    file = realpathSync(supplied);
    if (!statSync(file).isFile()) throw new Error("not a file");
  } catch {
    throw invalid("request file could not be read");
  }
  const text = readUtf8(file, "request file could not be read");
  let request;
  try {
    request = JSON.parse(text);
  } catch {
    throw invalid("request file is not valid JSON");
  }
  return buildRequest({ directory: dirname(file), request });
}

function previewResult(request) {
  return {
    digest: requestDigest(request),
    role: request.role,
    taskId: request.taskId,
    model: request.model,
    ...(Object.hasOwn(request, "effort") ? { effort: request.effort } : {}),
    maxBudgetUsd: request.maxBudgetUsd,
    files: request.files.map(({ path, bytes, sha256 }) => ({
      path,
      bytes,
      sha256,
    })),
    totalBytes: request.files.reduce((sum, file) => sum + file.bytes, 0),
    argv: buildClaudeArgv(request),
  };
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw invalid("output path could not be inspected");
  }
}

function prepareOutput(value) {
  const supplied = resolve(process.cwd(), pathValue(value, "out"));
  let parent;
  try {
    parent = realpathSync(dirname(supplied));
    if (!statSync(parent).isDirectory()) throw new Error("not a directory");
  } catch {
    throw invalid("output parent must be an existing directory");
  }
  const output = join(parent, basename(supplied));
  if (lstatOrNull(output) !== null) {
    throw cliError("OUTPUT_EXISTS", "output already exists");
  }
  return output;
}

function writeExclusive(path, value) {
  const bytes = `${JSON.stringify(value)}\n`;
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let descriptor;
  let created = false;
  let failure = null;
  try {
    descriptor = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o600,
    );
    created = true;
    writeFileSync(descriptor, bytes, { encoding: "utf8" });
    fchmodSync(descriptor, 0o600);
    closeSync(descriptor);
    descriptor = undefined;
    chmodSync(path, 0o600);
    return;
  } catch (error) {
    failure = error;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the original write failure.
      }
    }
    if (created && failure !== null) {
      try {
        rmSync(path, { force: true });
      } catch {
        // Preserve the original write failure.
      }
    }
  }
  if (failure?.code === "EEXIST") {
    throw cliError("OUTPUT_EXISTS", "output already exists");
  }
  throw invalid("output could not be written");
}

async function runPreview(options) {
  return previewResult(readRequestDocument(options.request));
}

async function runApproved(options, deps) {
  const timeoutSeconds = timeoutValue(options.timeout);
  const claude = claudeValue(options.claude);
  const request = readRequestDocument(options.request);
  const digest = requestDigest(request);
  if (
    !Object.hasOwn(options, "approve") ||
    typeof options.approve !== "string" ||
    !SHA256_PATTERN.test(options.approve) ||
    options.approve !== digest
  ) {
    throw cliError("NOT_APPROVED", "request digest was not approved");
  }
  const out = prepareOutput(options.out);
  const execute = typeof deps.runAdvisor === "function"
    ? deps.runAdvisor
    : defaultRunAdvisor;
  const result = await execute(request, { claude, timeoutSeconds });
  writeExclusive(out, result);
  return {
    out,
    digest,
    items: result.advice.items.length,
    costUsd: result.costUsd,
  };
}

export async function run(argv, deps = {}) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  return parsed.command === "preview"
    ? runPreview(parsed.options)
    : runApproved(parsed.options, deps);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message =
    typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(await run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
