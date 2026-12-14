import { fileURLToPath } from "node:url";

import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { deliveryReport, verifyDelivery } from "./delivery.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const COMMANDS = {
  verify: {
    required: [
      "project", "constraint", "artifact", "platform", "executor",
      "expected-revision", "actor",
    ],
    allowed: [
      "project", "constraint", "artifact", "platform", "executor",
      "expected-revision", "actor", "node", "sha", "timeout",
    ],
  },
  report: {
    required: ["project", "root"],
    allowed: ["project", "root", "release-input"],
  },
};

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function helpPayload() {
  return {
    usage: "node src/delivery-cli.js <verify|report> [options]",
    commands: {
      verify: "--project ROOT --constraint ID --artifact PATH --platform NAME --executor NAME --expected-revision N --actor NAME [--node ID] [--sha SHA] [--timeout SECONDS] -- <命令> [参数...]",
      report: "--project ROOT --root NODE [--release-input ID]",
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) return { help: true };
  if (argv.length === 0) throw invalid("a command is required");
  const command = argv[0];
  if (!Object.hasOwn(COMMANDS, command)) {
    throw invalid(unknownCommandMessage(Object.keys(COMMANDS)));
  }
  const definition = COMMANDS[command];
  const separator = argv.indexOf("--", 1);
  const optionTokens = separator === -1 ? argv.slice(1) : argv.slice(1, separator);
  const checkCommand = separator === -1 ? [] : argv.slice(separator + 1);
  if (command === "report" && separator !== -1) throw invalid("report does not accept a check command");
  if (command === "verify" && checkCommand.length === 0) throw invalid("a check command is required after --");
  const options = {};
  for (let index = 0; index < optionTokens.length;) {
    const token = optionTokens[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!definition.allowed.includes(name)) throw invalid(unknownOptionMessage(definition.allowed));
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = optionTokens[index + 1];
    if (value === undefined || value.startsWith("--")) throw invalid("option value is missing");
    options[name] = value;
    index += 2;
  }
  const missing = definition.required.filter((name) => !Object.hasOwn(options, name));
  if (missing.length > 0) throw invalid(missingOptionMessage(missing));
  return { command, options, checkCommand };
}

function nonEmpty(value, name, { trim = false } = {}) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${name} must be a non-empty string`);
  }
  return trim ? value.trim() : value;
}

function positiveInteger(value, name) {
  if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value)) throw invalid(`${name} is invalid`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw invalid(`${name} is invalid`);
  return number;
}

function timeoutValue(value) {
  if (value === undefined) return 600;
  if (!/^(?:\d+\.?\d*|\.\d+)$/u.test(value)) throw invalid("timeout is invalid");
  const timeout = Number(value);
  if (!Number.isFinite(timeout) || timeout <= 0) throw invalid("timeout is invalid");
  return timeout;
}

function optionalSha(value) {
  if (value === undefined) return null;
  if (!/^[0-9a-f]{40}$/u.test(value)) throw invalid("sha is invalid");
  return value;
}

async function withStore(project, callback) {
  // 与其它CLI一致：先屏蔽node:sqlite实验警告再加载计划库模块，stderr只留错误JSON。
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  const store = new ProjectStore(nonEmpty(project, "project"));
  try {
    return callback(store);
  } finally {
    store.close();
  }
}

async function runVerify(options, checkCommand) {
  return withStore(options.project, (store) => verifyDelivery(store, {
    project: options.project,
    constraintId: nonEmpty(options.constraint, "constraint", { trim: true }),
    artifact: nonEmpty(options.artifact, "artifact"),
    platform: nonEmpty(options.platform, "platform", { trim: true }),
    executor: nonEmpty(options.executor, "executor", { trim: true }),
    expectedRevision: positiveInteger(options["expected-revision"], "expected-revision"),
    actor: nonEmpty(options.actor, "actor", { trim: true }),
    nodeId: options.node === undefined ? null : nonEmpty(options.node, "node", { trim: true }),
    sha: optionalSha(options.sha),
    timeoutSeconds: timeoutValue(options.timeout),
    command: checkCommand,
  }));
}

async function runReport(options) {
  return withStore(options.project, (store) => deliveryReport(store, {
    project: options.project,
    rootId: nonEmpty(options.root, "root", { trim: true }),
    releaseInputId: options["release-input"] === undefined
      ? null
      : nonEmpty(options["release-input"], "release-input", { trim: true }),
  }));
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  return parsed.command === "verify"
    ? runVerify(parsed.options, parsed.checkCommand)
    : runReport(parsed.options);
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
