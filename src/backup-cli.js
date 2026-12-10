import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const COMMANDS = {
  backup: {
    required: ["project"],
    values: new Set(["project", "out"]),
    flags: new Set(),
  },
  check: {
    required: ["file"],
    values: new Set(["file"]),
    flags: new Set(),
  },
  restore: {
    required: ["project", "file"],
    values: new Set(["project", "file"]),
    flags: new Set(["replace"]),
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
    usage: "node src/backup-cli.js <command> [options]",
    commands: {
      backup: "backup --project ROOT [--out FILE]",
      check: "check --file FILE",
      restore: "restore --project ROOT --file FILE [--replace]",
    },
  };
}

function parseArguments(argv) {
  if (
    (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) ||
    (argv.length === 2 && Object.hasOwn(COMMANDS, argv[0]) && argv[1] === "--help")
  ) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");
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
      throw invalid(
        unknownOptionMessage([...definition.values, ...definition.flags]),
      );
    }
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[name] = value;
    index += 1;
  }
  const missing = definition.required.filter(
    (name) => !Object.hasOwn(options, name),
  );
  if (missing.length > 0) throw invalid(missingOptionMessage(missing));
  return { command, options };
}

function exactPath(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${name} must be a non-empty string`);
  }
  return value;
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();

  const operation = (() => {
    switch (parsed.command) {
      case "backup":
        return {
          name: "backupProject",
          args: [
            exactPath(parsed.options.project, "project"),
            Object.hasOwn(parsed.options, "out")
              ? { out: exactPath(parsed.options.out, "out") }
              : {},
          ],
        };
      case "check":
        return {
          name: "checkBackup",
          args: [exactPath(parsed.options.file, "file")],
        };
      case "restore":
        return {
          name: "restoreProject",
          args: [
            exactPath(parsed.options.project, "project"),
            exactPath(parsed.options.file, "file"),
            { replace: parsed.options.replace === true },
          ],
        };
      default:
        throw invalid(unknownCommandMessage(Object.keys(COMMANDS)));
    }
  })();

  prepareSqliteCli();
  const module = await import("./project-backup.js");
  return module[operation.name](...operation.args);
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
