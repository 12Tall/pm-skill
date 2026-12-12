import { fileURLToPath } from "node:url";

import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import {
  describeCapability,
  listCapabilities,
  listRoles,
  toMarkdown,
} from "./capability-query.js";

const COMMANDS = {
  roles: {
    required: [],
    flags: new Set(["all"]),
    values: new Set(["format"]),
  },
  caps: {
    required: ["role"],
    flags: new Set(),
    values: new Set(["role", "format"]),
  },
  cap: {
    required: ["id"],
    flags: new Set(),
    values: new Set(["id", "format"]),
  },
};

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
    usage: "node src/roles-cli.js <command> [options]",
    commands: {
      roles: "roles [--all] [--format json|md]",
      caps: "caps --role ROLE [--format json|md]",
      cap: "cap --id ID [--format json|md]",
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");

  const command = argv[0];
  if (!Object.hasOwn(COMMANDS, command)) {
    throw invalid(unknownCommandMessage(Object.keys(COMMANDS)));
  }

  const definition = COMMANDS[command];
  const allowed = new Set([...definition.flags, ...definition.values]);
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!allowed.has(name)) throw invalid(unknownOptionMessage(allowed));
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");

    if (definition.flags.has(name)) {
      options[name] = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[name] = value;
    index += 1;
  }

  const missing = definition.required.filter((name) => !Object.hasOwn(options, name));
  if (missing.length > 0) throw invalid(missingOptionMessage(missing));
  if (options.format !== undefined && !["json", "md"].includes(options.format)) {
    throw invalid("format is invalid");
  }
  return { command, options };
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();

  let payload;
  if (parsed.command === "roles") payload = listRoles({ all: parsed.options.all === true });
  if (parsed.command === "caps") payload = listCapabilities(parsed.options.role);
  if (parsed.command === "cap") payload = describeCapability(parsed.options.id);

  return parsed.options.format === "md"
    ? toMarkdown(parsed.command, payload)
    : payload;
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    const result = await run(process.argv.slice(2));
    process.stdout.write(typeof result === "string" ? result : `${JSON.stringify(result)}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
