import { fileURLToPath } from "node:url";

import {
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { scanConversations, transcriptRoots } from "./transcripts.js";

const COMMANDS = {
  conversations: new Set(["limit", "since", "host"]),
};

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function helpPayload() {
  return {
    usage: "node src/monitor-cli.js <command> [options]",
    commands: {
      conversations: "conversations [--limit N] [--since ISO] [--host claude-code|pi]",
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

  const allowed = COMMANDS[command];
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!allowed.has(name)) throw invalid(unknownOptionMessage(allowed));
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[name] = value;
    index += 1;
  }
  return { command, options };
}

function limitValue(value) {
  if (value === undefined) return 100;
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) throw invalid("limit is invalid");
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw invalid("limit is invalid");
  return number;
}

function sinceValue(value) {
  if (value === undefined) return null;
  if (!Number.isFinite(Date.parse(value))) throw invalid("since is invalid");
  return value;
}

function selectedRoots(roots, host) {
  if (host === undefined) return roots;
  if (host === "claude-code") return { claudeCode: roots.claudeCode };
  if (host === "pi") return { pi: roots.pi };
  throw invalid("host must be claude-code or pi");
}

export async function run(argv, { env = process.env, home } = {}) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  const roots = transcriptRoots({ env, ...(home === undefined ? {} : { home }) });
  return scanConversations({
    roots: selectedRoots(roots, parsed.options.host),
    limit: limitValue(parsed.options.limit),
    since: sinceValue(parsed.options.since),
  });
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
    process.stdout.write(`${JSON.stringify(await run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
