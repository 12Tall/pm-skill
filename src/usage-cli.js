import { existsSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  emptyRunSummary,
  readCalls,
  readRuns,
  recordStage,
  summarize,
  summarizeRuns,
  summarizeStages,
  usageLogPath,
  checkedTimestamp,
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
const STAGE_NUMBERS = Object.freeze([
  "duration-ms", "tool-calls", "input-tokens", "output-tokens", "retries", "management-ms",
]);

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
      "stage-add": "stage-add --project ROOT --stage S --session-mode M [--node ID] [--duration-ms N] [--tool-calls N] [--input-tokens N] [--output-tokens N] [--retries N] [--management-ms N] [--source measured|reported] [--note TEXT]",
      stages: "stages --project ROOT [--node ID] [--since ISO] [--include-runs] [--accepted-at ISO]",
    },
  };
}

function optionRules(command) {
  if (command === "runs") return { values: ["limit", "kind", "source"], flags: [] };
  if (command === "calls") return { values: ["limit", "project", "tool"], flags: [] };
  if (command === "stage-add") {
    return {
      values: [
        "project", "stage", "session-mode", "node", ...STAGE_NUMBERS, "source", "note",
      ],
      flags: [],
    };
  }
  if (command === "stages") {
    return { values: ["project", "node", "since", "accepted-at"], flags: ["include-runs"] };
  }
  return { values: [], flags: [] };
}

function parseOptions(argv, command) {
  const options = {};
  const rules = optionRules(command);
  const valueOptions = new Set(rules.values);
  const flagOptions = new Set(rules.flags);
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!valueOptions.has(name) && !flagOptions.has(name)) throw invalid("unknown option");
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    if (flagOptions.has(name)) {
      options[name] = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw invalid("option value is missing");
    options[name] = value;
    index += 1;
  }
  return options;
}

function checkedInteger(value, name) {
  if (!/^\d+$/u.test(value)) throw invalid(`${name} is invalid`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw invalid(`${name} is invalid`);
  return number;
}

function realProject(value) {
  if (typeof value !== "string" || value.length === 0) throw invalid("project is required");
  try {
    const project = realpathSync(value);
    if (!statSync(project).isDirectory()) throw new Error("not a directory");
    return project;
  } catch {
    throw invalid("project must be an existing directory");
  }
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");
  const command = argv[0];
  if (!new Set(["summary", "calls", "runs", "stage-add", "stages"]).has(command)) {
    throw invalid("unknown command");
  }
  if (command === "summary") {
    if (argv.length !== 1) throw invalid("summary does not accept options");
    return { command, options: {} };
  }

  const options = parseOptions(argv, command);
  if (options.limit !== undefined) options.limit = checkedInteger(options.limit, "limit");
  if (command === "runs" && options.source !== undefined) {
    if (!new Set(["run", "jobs", "queue"]).has(options.source)) {
      throw invalid("source must be run, jobs, or queue");
    }
  }
  if (command === "stage-add") {
    for (const required of ["project", "stage", "session-mode"]) {
      if (!Object.hasOwn(options, required)) throw invalid(`${required} is required`);
    }
    options.project = realProject(options.project);
    for (const name of STAGE_NUMBERS) {
      if (options[name] !== undefined) options[name] = checkedInteger(options[name], name);
    }
    if (options.source !== undefined && !new Set(["measured", "reported"]).has(options.source)) {
      throw invalid("source must be measured or reported");
    }
  }
  if (command === "stages") {
    if (!Object.hasOwn(options, "project")) throw invalid("project is required");
    options.project = realProject(options.project);
  }
  return { command, options };
}

function stageRow(options) {
  return {
    project: options.project,
    stage: options.stage,
    session_mode: options["session-mode"],
    node: options.node,
    duration_ms: options["duration-ms"],
    tool_calls: options["tool-calls"],
    input_tokens: options["input-tokens"],
    output_tokens: options["output-tokens"],
    retries: options.retries,
    management_ms: options["management-ms"],
    source: options.source ?? "reported",
    note: options.note ?? "",
  };
}

function stageQuery(options) {
  return {
    project: options.project,
    node: options.node,
    since: options.since,
    includeRuns: options["include-runs"] === true,
    acceptedAt: options["accepted-at"],
  };
}

function emptyStageSummary() {
  return {
    records: 0,
    byStage: [],
    bySessionMode: { new: 0, handoff: 0, continued: 0, unknown: 0 },
    bySource: { measured: 0, reported: 0 },
    firstAcceptance: null,
    firstAcceptanceNote: "未达标或未提供",
  };
}

export async function run(argv, options = {}) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  if (parsed.command === "stage-add") {
    return { id: recordStage(options, stageRow(parsed.options)) };
  }

  // 参数先校验，再看用量库是否存在：非法时间不能因“库还没建”而被放过。
  if (parsed.command === "stages") {
    // 与库存在时同一校验（checkedTimestamp），避免两套宽严不一的规则。
    for (const name of ["since", "accepted-at"]) {
      const value = parsed.options[name];
      if (value !== undefined) checkedTimestamp(value, `--${name}`);
    }
  }
  const path = usageLogPath(options);
  if (!existsSync(path)) {
    if (parsed.command === "summary") return { ...EMPTY_SUMMARY, runs: emptyRunSummary() };
    if (parsed.command === "runs") return { runs: [] };
    if (parsed.command === "stages") return emptyStageSummary();
    return [];
  }
  if (parsed.command === "summary") return { ...summarize(path), runs: summarizeRuns(path) };
  if (parsed.command === "runs") return { runs: readRuns(path, parsed.options) };
  if (parsed.command === "stages") return summarizeStages(path, stageQuery(parsed.options));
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
