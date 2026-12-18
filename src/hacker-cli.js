import { fileURLToPath } from "node:url";

import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import {
  prepareLogicReview,
  recordLogicFindings,
  writeLogicPrompt,
} from "./logic-review.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const COMMANDS = Object.freeze({
  prepare: {
    required: ["project", "repo", "input", "expected-revision", "actor"],
    allowed: ["project", "repo", "input", "expected-revision", "actor", "base", "paths"],
  },
  prompt: {
    required: ["project", "repo", "plan-input", "confirm-input", "expected-revision", "actor", "out"],
    allowed: ["project", "repo", "plan-input", "confirm-input", "expected-revision", "actor", "out", "only"],
  },
  record: {
    required: ["project", "plan-input", "result", "expected-revision", "actor"],
    allowed: ["project", "plan-input", "result", "expected-revision", "actor"],
  },
});

function cliError(code, message) {
  return Object.assign(new Error(message), { code });
}

function invalid(message) {
  throw cliError("INVALID_ARGUMENT", message);
}

function helpPayload() {
  return {
    usage: "node src/hacker-cli.js <prepare|prompt|record> [options]",
    commands: {
      prepare: "prepare --project ROOT --repo DIR --input ID --expected-revision N --actor NAME [--base REF] [--paths P,...]",
      prompt: "prompt --project ROOT --repo DIR --plan-input ID --confirm-input ID --expected-revision N --actor NAME --out FILE [--only ID,...]",
      record: "record --project ROOT --plan-input ID --result FILE --expected-revision N --actor NAME",
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv.length === 0) {
    invalid(unknownCommandMessage(Object.keys(COMMANDS), "缺少子命令"));
  }
  const command = argv[0];
  if (!Object.hasOwn(COMMANDS, command)) {
    invalid(unknownCommandMessage(Object.keys(COMMANDS), "未知子命令"));
  }
  if (argv.length === 2 && argv[1] === "--help") return { help: true };
  const definition = COMMANDS[command];
  const options = {};
  for (let index = 1; index < argv.length; index += 2) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      invalid("不允许位置参数；允许选项: " + definition.allowed.map((name) => `--${name}`).join(", "));
    }
    const name = token.slice(2);
    if (!definition.allowed.includes(name)) {
      invalid(unknownOptionMessage(definition.allowed, "未知选项"));
    }
    if (Object.hasOwn(options, name)) invalid(`选项--${name}不得重复`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      invalid(missingOptionMessage([name], "选项缺少值"));
    }
    options[name] = value;
  }
  const missing = definition.required.filter((name) => !Object.hasOwn(options, name));
  if (missing.length > 0) invalid(missingOptionMessage(missing, "缺少必填选项"));
  return { command, options };
}

function nonEmpty(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid(`${name}必须是非空字符串`);
  }
  return value.trim();
}

function id(value, name) {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/u.test(value)) {
    invalid(`${name}格式无效；允许字母开头及字母、数字、_、.、:、-，最多80字符`);
  }
  return value;
}

function revision(value) {
  if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value)) {
    invalid("expected-revision必须是正整数");
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number)) invalid("expected-revision必须是安全正整数");
  return number;
}

function commaList(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    invalid(`${name}必须是逗号分隔的非空值`);
  }
  const items = value.split(",");
  if (items.some((item) => item.length === 0)) {
    invalid(`${name}不得包含空值`);
  }
  return items;
}

async function execute(command, options) {
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  const project = nonEmpty(options.project, "project");
  const store = new ProjectStore(project);
  try {
    if (command === "prepare") {
      return prepareLogicReview(store, {
        inputId: id(options.input, "input"),
        expectedRevision: revision(options["expected-revision"]),
        actor: nonEmpty(options.actor, "actor"),
        repo: nonEmpty(options.repo, "repo"),
        base: Object.hasOwn(options, "base") ? nonEmpty(options.base, "base") : "main",
        paths: Object.hasOwn(options, "paths") ? commaList(options.paths, "paths") : [],
      });
    }
    if (command === "prompt") {
      return writeLogicPrompt(store, {
        planInput: id(options["plan-input"], "plan-input"),
        confirmInput: id(options["confirm-input"], "confirm-input"),
        expectedRevision: revision(options["expected-revision"]),
        actor: nonEmpty(options.actor, "actor"),
        repo: nonEmpty(options.repo, "repo"),
        out: nonEmpty(options.out, "out"),
        only: Object.hasOwn(options, "only") ? options.only : null,
      });
    }
    return recordLogicFindings(store, {
      planInput: id(options["plan-input"], "plan-input"),
      result: nonEmpty(options.result, "result"),
      expectedRevision: revision(options["expected-revision"]),
      actor: nonEmpty(options.actor, "actor"),
    });
  } finally {
    store.close();
  }
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  return execute(parsed.command, parsed.options);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "操作失败";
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
