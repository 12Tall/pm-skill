#!/usr/bin/env node

import { fileURLToPath } from "node:url";

import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import {
  createTaskBranch,
  mergeTaskBranches,
  removeTaskBranches,
  statusTaskBranches,
} from "./task-branch.js";

const COMMANDS = ["create", "status", "merge", "remove"];
const HELP = {
  usage: "node src/task-branch-cli.js COMMAND [OPTIONS]",
  commands: {
    create: "create --project ROOT --branch NAME --base REF [--path DIR]",
    status: "status --project ROOT [--into BRANCH]",
    merge: "merge --project ROOT --branch B [--branch B ...] [--into BRANCH]",
    remove: "remove --project ROOT --branch B [--branch B ...] [--into BRANCH]",
  },
};

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return failure("INVALID_ARGUMENT", message);
}

function allowedOptions(command) {
  if (command === "create") return ["project", "branch", "base", "path"];
  if (command === "status") return ["project", "into"];
  return ["project", "branch", "into"];
}

function parseOptions(command, argv) {
  const optionNames = allowedOptions(command);
  const allowed = new Set(optionNames.map((name) => `--${name}`));
  const options = {};
  const branches = [];
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (!allowed.has(option)) throw invalid(unknownOptionMessage(optionNames));
    if (option !== "--branch" && seen.has(option)) throw invalid("duplicate option");
    seen.add(option);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    if (option === "--branch") branches.push(value);
    else options[option.slice(2)] = value;
    index += 1;
  }
  if (!Object.hasOwn(options, "project")) throw invalid(missingOptionMessage(["project"]));

  if (command === "create") {
    const missing = [];
    if (branches.length === 0) missing.push("branch");
    if (!Object.hasOwn(options, "base")) missing.push("base");
    if (missing.length > 0) throw invalid(missingOptionMessage(missing));
    if (branches.length !== 1) throw invalid("create accepts one branch");
    return { ...options, branch: branches[0] };
  }
  if (command === "status") return options;
  if (branches.length === 0) throw invalid(missingOptionMessage(["branch"]));
  return { ...options, branches };
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  if (argv.length === 0) throw invalid("a command is required");
  if (!COMMANDS.includes(argv[0])) throw invalid(unknownCommandMessage(COMMANDS));
  return { command: argv[0], options: parseOptions(argv[0], argv.slice(1)) };
}

export function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return HELP;
  if (parsed.command === "create") return createTaskBranch(parsed.options);
  if (parsed.command === "status") return statusTaskBranches(parsed.options);
  if (parsed.command === "merge") return mergeTaskBranches(parsed.options);
  return removeTaskBranches(parsed.options);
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
    process.stdout.write(`${JSON.stringify(run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
