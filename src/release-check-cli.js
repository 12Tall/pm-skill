import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { unknownCommandMessage, unknownOptionMessage } from "./cli-errors.js";
import { checkRelease } from "./release-check.js";
import { isMainModule } from "./is-main.js";

const SKILL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OPTIONS = new Set(["skill", "remote", "timeout"]);

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function helpPayload() {
  return {
    usage: "node src/release-check-cli.js <command> [options]",
    commands: {
      check: "check [--skill DIR] [--remote URL] [--timeout SECONDS]",
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");
  if (argv[0] !== "check") throw invalid(unknownCommandMessage(["check"]));

  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!OPTIONS.has(name)) throw invalid(unknownOptionMessage(OPTIONS));
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[name] = value;
    index += 1;
  }

  const timeout = options.timeout === undefined ? 10 : Number(options.timeout);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120) {
    throw invalid("timeout must be an integer from 1 to 120");
  }
  if (options.skill !== undefined && (options.skill.length === 0 || options.skill.includes("\0"))) {
    throw invalid("skill is invalid");
  }
  if (options.remote !== undefined && (options.remote.length === 0 || options.remote.includes("\0"))) {
    throw invalid("remote is invalid");
  }
  return {
    skillDir: resolve(options.skill ?? SKILL_ROOT),
    remote: options.remote,
    timeoutMs: timeout * 1000,
  };
}

export function run(argv) {
  const parsed = parseArguments(argv);
  return parsed.help ? helpPayload() : checkRelease(parsed);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = isMainModule(import.meta.url);
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
