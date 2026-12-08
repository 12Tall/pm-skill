import { createReadStream } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

export const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?$/;

export function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function invalidArgument(message) {
  return codedError("INVALID_ARGUMENT", message);
}

export function errorText(error) {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : String(error);
}

export function validSessionId(value) {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

export function parseOptions(argv, allowed, required) {
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalidArgument("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!allowed.has(name)) throw invalidArgument("unknown option");
    if (Object.hasOwn(options, name)) throw invalidArgument("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalidArgument("option value is missing");
    }
    if (value.length === 0 || value.includes("\0")) {
      throw invalidArgument(`${name} is invalid`);
    }
    options[name] = value;
    index += 1;
  }
  for (const name of required) {
    if (!Object.hasOwn(options, name)) throw invalidArgument("required option is missing");
  }
  return options;
}

export function parseHookArguments(argv) {
  if (
    (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) ||
    (argv.length === 2 && ["hook", "hooks", "restore"].includes(argv[0]) && argv[1] === "--help")
  ) {
    return { help: true };
  }
  if (argv.length === 0) throw invalidArgument("a command is required");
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
  throw invalidArgument("unknown command");
}

export async function projectDirectory(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw invalidArgument("project is invalid");
  }
  const candidate = resolve(value);
  try {
    const canonical = await realpath(candidate);
    const metadata = await stat(canonical);
    if (!metadata.isDirectory()) throw new Error("not a directory");
    return canonical;
  } catch {
    throw invalidArgument("project directory does not exist");
  }
}

export function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function shellCommand(parts) {
  return parts.map(shellQuote).join(" ");
}

export async function executablePaths(scriptPath) {
  return {
    node: await realpath(process.execPath),
    script: await realpath(scriptPath),
  };
}

export async function readStdin(stream = process.stdin) {
  const decoder = new StringDecoder("utf8");
  let text = "";
  for await (const chunk of stream) text += decoder.write(chunk);
  return text + decoder.end();
}

export function parseHookInput(text) {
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

function parseJsonLine(line, label) {
  const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
  let record;
  try {
    record = JSON.parse(normalized);
  } catch {
    throw codedError(
      "INVALID_TRANSCRIPT_JSON_LINE",
      `${label} contains an invalid JSON line`,
    );
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new Error(`${label} contains a non-object JSON line`);
  }
  return record;
}

export async function readJsonLines(path, observe, { label = "transcript" } = {}) {
  let metadata;
  try {
    metadata = await lstat(path);
  } catch (error) {
    throw new Error(`${label} cannot be read: ${errorText(error)}`);
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${label} path is not a regular file`);
  }

  const decoder = new StringDecoder("utf8");
  let pending = "";
  try {
    for await (const chunk of createReadStream(path)) {
      pending += decoder.write(chunk);
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        observe(parseJsonLine(pending.slice(0, newline), label));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    }
    pending += decoder.end();
  } catch (error) {
    if (error?.code === "INVALID_TRANSCRIPT_JSON_LINE") throw error;
    if (error instanceof Error && error.message.startsWith(`${label} contains`)) {
      throw error;
    }
    throw new Error(`${label} cannot be read: ${errorText(error)}`);
  }

  if (pending.length > 0) {
    try {
      observe(parseJsonLine(pending, label));
    } catch (error) {
      if (error?.code !== "INVALID_TRANSCRIPT_JSON_LINE") throw error;
    }
  }
}

export function printJsonFailure(error, stream = process.stderr) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message =
    typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "operation failed";
  stream.write(`${JSON.stringify({ error: { code, message } })}\n`);
}
