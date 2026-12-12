import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  emptyRunSummary,
  readCalls,
  readRuns,
  summarize,
  summarizeRuns,
  usageLogPath,
} from "./usage-log.js";

const EMPTY_SUMMARY = Object.freeze({
  total: 0,
  ok: 0,
  failed: 0,
  byTool: [],
  byProject: [],
  byClient: [],
  first: null,
  last: null,
});

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function helpPayload() {
  return {
    usage: "node src/usage-cli.js <command> [options]",
    commands: {
      summary: "summary",
      calls: "calls [--limit N] [--project PATH] [--tool NAME]",
      runs: "runs [--limit N] [--kind K] [--source S]",
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");
  const command = argv[0];
  if (!new Set(["summary", "calls", "runs"]).has(command)) throw invalid("unknown command");
  if (command === "summary") {
    if (argv.length !== 1) throw invalid("summary does not accept options");
    return { command, options: {} };
  }

  const options = {};
  const allowed = command === "runs"
    ? new Set(["limit", "kind", "source"])
    : new Set(["limit", "project", "tool"]);
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!allowed.has(name)) throw invalid("unknown option");
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw invalid("option value is missing");
    options[name] = value;
    index += 1;
  }
  if (options.limit !== undefined) {
    const limit = Number(options.limit);
    if (!Number.isSafeInteger(limit) || limit < 0) throw invalid("limit is invalid");
    options.limit = limit;
  }
  if (
    options.source !== undefined &&
    !new Set(["run", "jobs", "queue"]).has(options.source)
  ) {
    throw invalid("source must be run, jobs, or queue");
  }
  return { command, options };
}

export async function run(argv, options) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  const path = usageLogPath(options);
  if (!existsSync(path)) {
    if (parsed.command === "summary") {
      return {
        ...EMPTY_SUMMARY,
        runs: emptyRunSummary(),
      };
    }
    return parsed.command === "runs" ? { runs: [] } : [];
  }
  if (parsed.command === "summary") {
    return { ...summarize(path), runs: summarizeRuns(path) };
  }
  if (parsed.command === "runs") return { runs: readRuns(path, parsed.options) };
  return readCalls(path, parsed.options);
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
