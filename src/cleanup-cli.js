import { fileURLToPath } from "node:url";

import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const COMMANDS = Object.freeze({
  preview: {
    required: ["project"],
    values: new Set(["project", "days"]),
    flags: new Set(["list"]),
  },
  apply: {
    required: ["project", "approve"],
    values: new Set(["project", "days", "approve"]),
    flags: new Set(["list"]),
  },
});

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return cliError("INVALID_ARGUMENT", message);
}

function helpPayload() {
  return {
    usage: "node src/cleanup-cli.js <preview|apply> [options]",
    commands: {
      preview: "preview --project ROOT [--days N] [--list]",
      apply: "apply --project ROOT [--days N] --approve DIGEST [--list]",
    },
  };
}

function parseArguments(argv) {
  if (
    (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help"))
    || (argv.length === 2 && Object.hasOwn(COMMANDS, argv[0]) && argv[1] === "--help")
  ) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid(unknownCommandMessage(Object.keys(COMMANDS)));
  const command = argv[0];
  if (!Object.hasOwn(COMMANDS, command)) {
    throw invalid(unknownCommandMessage(Object.keys(COMMANDS)));
  }

  const definition = COMMANDS[command];
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (definition.flags.has(name)) {
      if (Object.hasOwn(options, name)) throw invalid("duplicate option");
      options[name] = true;
      continue;
    }
    if (!definition.values.has(name)) {
      throw invalid(unknownOptionMessage([...definition.values, ...definition.flags]));
    }
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid(missingOptionMessage([name]));
    }
    options[name] = value;
    index += 1;
  }
  const missing = definition.required.filter((name) => !Object.hasOwn(options, name));
  if (missing.length > 0) throw invalid(missingOptionMessage(missing));
  return { command, options };
}

function pathValue(value) {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw invalid("project is invalid");
  }
  return value;
}

function daysValue(value) {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/u.test(value)) {
    throw invalid("days must be an integer in the allowed range; required: integer; allowed: 1..36500");
  }
  const days = Number(value);
  if (!Number.isSafeInteger(days) || days > 36500) {
    throw invalid("days must be an integer in the allowed range; required: integer; allowed: 1..36500");
  }
  return days;
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();

  prepareSqliteCli();
  const { applyCleanup, previewCleanup } = await import("./cleanup.js");
  const common = {
    days: daysValue(parsed.options.days),
    list: parsed.options.list === true,
  };
  if (parsed.command === "preview") {
    return previewCleanup(pathValue(parsed.options.project), common);
  }
  return applyCleanup(
    pathValue(parsed.options.project),
    parsed.options.approve,
    common,
  );
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "operation failed";
  const details = {};
  if (error?.required !== undefined) details.required = error.required;
  if (error?.allowed !== undefined) details.allowed = error.allowed;
  process.stderr.write(`${JSON.stringify({ error: { code, message, ...details } })}\n`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    const result = await run(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.failedCount) process.exitCode = 1;
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
