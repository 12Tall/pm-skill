import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { validateBatch, validateProject } from "./project-validation.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const COMMANDS = {
  init: {
    required: ["project", "name", "objective"],
    allowed: ["project", "name", "objective"],
  },
  info: { required: ["project"], allowed: ["project"] },
  apply: {
    required: ["project", "file"],
    allowed: ["project", "file"],
  },
  input: {
    required: ["project", "id"],
    allowed: ["project", "id"],
  },
  tree: { required: ["project"], allowed: ["project", "root"] },
  next: { required: ["project"], allowed: ["project"] },
  brief: { required: ["project"], allowed: ["project", "limit"] },
  history: {
    required: ["project"],
    allowed: ["project", "after", "limit"],
  },
  workload: {
    required: ["project", "id"],
    allowed: ["project", "id"],
  },
  progress: {
    required: ["project"],
    allowed: ["project", "root"],
  },
};

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function helpPayload() {
  return {
    usage: "node src/project-cli.js <command> --project ROOT [options]",
    commands: {
      init: "--project ROOT --name NAME --objective TEXT",
      info: "--project ROOT",
      apply: "--project ROOT --file JSON",
      input: "--project ROOT --id ID",
      tree: "--project ROOT [--root ID]",
      next: "--project ROOT",
      brief: "--project ROOT [--limit N]",
      history: "--project ROOT [--after N] [--limit N]",
      workload: "--project ROOT --id NODE_ID",
      progress: "--project ROOT [--root NODE_ID]",
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv.length === 0) {
    throw cliError("INVALID_ARGUMENT", "a command is required");
  }
  const command = argv[0];
  if (!Object.hasOwn(COMMANDS, command)) {
    throw cliError("INVALID_ARGUMENT", "unknown command");
  }
  const definition = COMMANDS[command];
  const options = {};
  for (let index = 1; index < argv.length; index += 2) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw cliError("INVALID_ARGUMENT", "unexpected positional argument");
    }
    const name = token.slice(2);
    if (!definition.allowed.includes(name)) {
      throw cliError("INVALID_ARGUMENT", "unknown option");
    }
    if (Object.hasOwn(options, name)) {
      throw cliError("INVALID_ARGUMENT", "duplicate option");
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw cliError("INVALID_ARGUMENT", "option value is missing");
    }
    options[name] = value;
  }
  for (const name of definition.required) {
    if (!Object.hasOwn(options, name)) {
      throw cliError("INVALID_ARGUMENT", "required option is missing");
    }
  }
  return { command, options };
}

function exactPath(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw cliError("INVALID_ARGUMENT", `${name} must be a non-empty string`);
  }
  return value;
}

function idValue(value, name) {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(value)) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  return value;
}

function integerValue(value, name, { zero = false, max = null } = {}) {
  const pattern = zero ? /^(0|[1-9]\d*)$/ : /^[1-9]\d*$/;
  if (typeof value !== "string" || !pattern.test(value)) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  const number = Number(value);
  if (
    !Number.isSafeInteger(number) ||
    (!zero && number < 1) ||
    (max !== null && number > max)
  ) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  return number;
}

function readJson(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw cliError("INVALID_ARGUMENT", "JSON file could not be read");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw cliError("INVALID_ARGUMENT", "JSON file is invalid");
  }
}

function prepare(command, options) {
  const projectDir = exactPath(options.project, "project");
  switch (command) {
    case "init": {
      const project = validateProject({
        name: options.name,
        objective: options.objective,
      });
      return {
        execute: ({ ProjectStore }) => ProjectStore.initialize(projectDir, project),
      };
    }
    case "info":
      return { execute: ({ store }) => store.info() };
    case "apply": {
      const file = exactPath(options.file, "file");
      const batch = validateBatch(readJson(file));
      return { execute: ({ store }) => store.apply(batch) };
    }
    case "input": {
      const id = idValue(options.id, "id");
      return { execute: ({ store }) => store.input(id) };
    }
    case "tree": {
      const rootId = Object.hasOwn(options, "root")
        ? idValue(options.root, "root")
        : null;
      return { execute: ({ store }) => store.tree({ rootId }) };
    }
    case "next":
      return { execute: ({ store }) => store.nextQuestion() };
    case "brief": {
      const limit = Object.hasOwn(options, "limit")
        ? integerValue(options.limit, "limit", { max: 50 })
        : 10;
      return { execute: ({ store }) => store.brief({ limit }) };
    }
    case "history": {
      const after = Object.hasOwn(options, "after")
        ? integerValue(options.after, "after", { zero: true })
        : 0;
      const limit = Object.hasOwn(options, "limit")
        ? integerValue(options.limit, "limit", { max: 50 })
        : 20;
      return { execute: ({ store }) => store.history({ after, limit }) };
    }
    case "workload": {
      const id = idValue(options.id, "id");
      return { execute: ({ store }) => store.workload(id) };
    }
    case "progress": {
      const rootId = Object.hasOwn(options, "root")
        ? idValue(options.root, "root")
        : null;
      return { execute: ({ store }) => store.progress({ rootId }) };
    }
    default:
      throw cliError("INVALID_ARGUMENT", "unknown command");
  }
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  const projectDir = exactPath(parsed.options.project, "project");
  const operation = prepare(parsed.command, parsed.options);
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  if (parsed.command === "init") return operation.execute({ ProjectStore });

  const store = new ProjectStore(projectDir);
  try {
    return operation.execute({ store });
  } finally {
    store.close();
  }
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
