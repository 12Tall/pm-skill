import { fileURLToPath } from "node:url";

import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import {
  findProjectRule,
  readProjectRules,
  renderProjectRulesInjection,
  ruleValue,
} from "./project-rules.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const COMMANDS = {
  list: {
    required: ["project"],
    allowed: ["project"],
  },
  enable: {
    required: ["project", "rule", "input", "expected-revision", "actor"],
    allowed: [
      "project", "rule", "input", "expected-revision", "actor",
      "language", "command", "workflow", "platforms",
    ],
  },
  disable: {
    required: ["project", "rule", "input", "expected-revision", "actor"],
    allowed: ["project", "rule", "input", "expected-revision", "actor"],
  },
};

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function helpPayload() {
  return {
    usage: "node src/project-rules-cli.js <command> --project ROOT [options]",
    commands: {
      list: "--project ROOT",
      "enable|disable": "--project ROOT --rule ID|NAME --input ID --expected-revision N --actor NAME [--language L] [--command C] [--workflow F] [--platforms P]",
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
  const options = {};
  for (let index = 1; index < argv.length;) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!definition.allowed.includes(name)) throw invalid(unknownOptionMessage(definition.allowed));
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw invalid("option value is missing");
    options[name] = value;
    index += 2;
  }
  const missing = definition.required.filter((name) => !Object.hasOwn(options, name));
  if (missing.length > 0) throw invalid(missingOptionMessage(missing));
  return { command, options };
}

function nonEmpty(value, name, { trim = false } = {}) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${name} must be a non-empty string`);
  }
  return trim ? value.trim() : value;
}

function revisionValue(value) {
  if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value)) {
    throw invalid("expected-revision is invalid");
  }
  const revision = Number(value);
  if (!Number.isSafeInteger(revision)) throw invalid("expected-revision is invalid");
  return revision;
}

function selectedRule(value) {
  const rule = findProjectRule(value);
  if (!rule) throw invalid("rule is unknown");
  return rule;
}

async function writeRule(command, options) {
  const rule = selectedRule(options.rule);
  const params = {};
  for (const name of ["language", "command", "workflow", "platforms"]) {
    if (Object.hasOwn(options, name)) params[name] = options[name];
  }
  const value = ruleValue(rule, { enabled: command === "enable", params });
  // 与其它CLI一致：先屏蔽node:sqlite实验警告再加载计划库模块，stderr只留错误JSON。
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  const store = new ProjectStore(nonEmpty(options.project, "project"));
  try {
    const result = store.apply({
      expectedRevision: revisionValue(options["expected-revision"]),
      actor: nonEmpty(options.actor, "actor", { trim: true }),
      reason: `${command === "enable" ? "开启" : "关闭"}项目规则 ${rule.id} ${rule.title}`,
      changes: [{
        op: "fact.set",
        key: rule.key,
        value,
        certainty: "confirmed",
        inputId: nonEmpty(options.input, "input"),
      }],
    });
    return { revision: result.revision, rule: rule.id, key: rule.key, value };
  } finally {
    store.close();
  }
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  if (parsed.command === "list") {
    const result = readProjectRules(nonEmpty(parsed.options.project, "project"));
    return { ...result, injection: renderProjectRulesInjection(result.rules, result.hasSecurityConstraints) };
  }
  return writeRule(parsed.command, parsed.options);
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
