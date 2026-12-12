import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { validateConfig } from "./runtime-config.js";
import { prepareSqliteCli } from "./sqlite-cli.js";
import {
  TASK_KINDS,
  defaultTaskModels,
  recommendedTaskModels,
  selectTaskModel,
} from "./task-models.js";

const COMMAND_OPTIONS = {
  propose: { required: ["db", "config"], allowed: ["db", "config"] },
  show: { required: ["db"], allowed: ["db"] },
  confirm: {
    required: ["db", "revision", "by", "evidence"],
    allowed: ["db", "revision", "by", "evidence"],
  },
  revoke: { required: ["db", "reason"], allowed: ["db", "reason"] },
  check: {
    required: ["db", "host", "revision"],
    allowed: ["db", "host", "revision"],
  },
  history: { required: ["db"], allowed: ["db"] },
  defaults: { required: ["host"], allowed: ["host", "preset"] },
  model: {
    required: ["db", "host", "revision", "kind"],
    allowed: ["db", "host", "revision", "kind"],
  },
};

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function helpPayload() {
  return {
    usage: "node src/cli.js <propose|show|confirm|revoke|check|history|defaults|model> [options]",
    commands: {
      propose: "--db PATH --config FILE|-",
      show: "--db PATH",
      confirm: "--db PATH --revision N --by USER --evidence TEXT",
      revoke: "--db PATH --reason TEXT",
      check: "--db PATH --host HOST --revision N",
      history: "--db PATH",
      defaults: "--host HOST [--preset team|current|recommended]",
      model: "--db PATH --host HOST --revision N --kind KIND",
    },
  };
}

function normalizedString(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw cliError("INVALID_ARGUMENT", `${name} must be a non-empty string`);
  }
  return value.trim();
}

function exactHost(value) {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 80
  ) {
    throw cliError("INVALID_ARGUMENT", "host is invalid");
  }
  return value;
}

function normalizedHost(value) {
  const host = normalizedString(value, "host");
  if (host.length > 80) throw cliError("INVALID_ARGUMENT", "host is invalid");
  return host;
}

function parseKind(value) {
  if (typeof value !== "string" || !TASK_KINDS.includes(value)) {
    throw cliError("INVALID_ARGUMENT", "kind is invalid");
  }
  return value;
}

function parseRevision(value) {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw cliError("INVALID_ARGUMENT", "revision must be a positive safe integer");
  }
  const revision = Number(value);
  if (!Number.isSafeInteger(revision)) {
    throw cliError("INVALID_ARGUMENT", "revision must be a positive safe integer");
  }
  return revision;
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv.length === 0) {
    throw cliError("INVALID_ARGUMENT", "a command is required");
  }

  const command = argv[0];
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) {
    throw cliError(
      "INVALID_ARGUMENT",
      unknownCommandMessage(Object.keys(COMMAND_OPTIONS)),
    );
  }
  const definition = COMMAND_OPTIONS[command];

  const options = {};
  for (let index = 1; index < argv.length; index += 2) {
    const token = argv[index];
    if (!token?.startsWith("--") || token.length === 2) {
      throw cliError("INVALID_ARGUMENT", "unexpected positional argument");
    }
    const name = token.slice(2);
    if (!definition.allowed.includes(name)) {
      throw cliError("INVALID_ARGUMENT", unknownOptionMessage(definition.allowed));
    }
    if (Object.hasOwn(options, name)) {
      throw cliError("INVALID_ARGUMENT", "duplicate option");
    }
    if (index + 1 >= argv.length || argv[index + 1].startsWith("--")) {
      throw cliError("INVALID_ARGUMENT", "option value is missing");
    }
    options[name] = argv[index + 1];
  }

  const missing = definition.required.filter(
    (name) => !Object.hasOwn(options, name),
  );
  if (missing.length > 0) {
    throw cliError("INVALID_ARGUMENT", missingOptionMessage(missing));
  }
  return { command, options };
}

// fromStdin is decided from the raw argv value: only a literal "-" reads
// stdin; a value that merely trims to "-" still names a file.
function readConfig(path, fromStdin = false) {
  let text;
  try {
    text = readFileSync(fromStdin ? 0 : path, "utf8");
  } catch {
    throw cliError("INVALID_ARGUMENT", "config file could not be read");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw cliError("INVALID_CONFIG", "config file is not valid JSON");
  }
}

function currentTaskModels() {
  return Object.fromEntries(
    TASK_KINDS.map((kind) => [
      kind,
      { via: "host", provider: null, model: null, effort: null },
    ]),
  );
}

function teamEvolution() {
  return {
    scheduler: { provider: "openai-codex", model: "gpt-6-astra" },
    implementer: { provider: "openai-codex", model: "gpt-5.6-sol" },
    tester: { provider: "openai-codex", model: "gpt-5.6-sol" },
  };
}

function prepareOperation(command, options) {
  if (command === "defaults") {
    const host = normalizedHost(options.host);
    const preset = options.preset ?? "team";
    if (!["team", "current", "recommended"].includes(preset)) {
      throw cliError("INVALID_ARGUMENT", "preset is invalid");
    }
    const taskModels = {
      team: () => defaultTaskModels(host),
      current: () => currentTaskModels(),
      recommended: () => recommendedTaskModels(),
    }[preset]();
    return {
      direct: validateConfig({
        schemaVersion: 3,
        hosts: preset === "recommended" ? ["*"] : [host],
        compaction: { threshold: 0.7, capability: "unknown" },
        agents: {},
        taskModels,
        evolution: preset === "team" ? teamEvolution() : null,
      }),
    };
  }

  const dbPath = normalizedString(options.db, "db");
  switch (command) {
    case "propose": {
      const configPath = normalizedString(options.config, "config");
      const config = validateConfig(readConfig(configPath, options.config === "-"));
      return { dbPath, execute: (store) => store.propose(config) };
    }
    case "show":
      return { dbPath, mustExist: true, execute: (store) => store.get() };
    case "confirm": {
      const revision = parseRevision(options.revision);
      const actor = normalizedString(options.by, "by");
      const evidence = normalizedString(options.evidence, "evidence");
      return {
        dbPath,
        execute: (store) => store.confirm({ revision, actor, evidence }),
      };
    }
    case "revoke": {
      const reason = normalizedString(options.reason, "reason");
      return { dbPath, execute: (store) => store.revoke({ reason }) };
    }
    case "check": {
      const host = exactHost(options.host);
      const revision = parseRevision(options.revision);
      return {
        dbPath,
        mustExist: true,
        execute: (store) => store.assertConfirmed({ host, revision }),
      };
    }
    case "history":
      return { dbPath, mustExist: true, execute: (store) => store.history() };
    case "model": {
      const host = exactHost(options.host);
      const revision = parseRevision(options.revision);
      const kind = parseKind(options.kind);
      return {
        dbPath,
        mustExist: true,
        readOnly: true,
        execute: (store) =>
          selectTaskModel(store.assertConfirmed({ host, revision }), kind),
      };
    }
    default:
      throw cliError(
        "INVALID_ARGUMENT",
        unknownCommandMessage(Object.keys(COMMAND_OPTIONS)),
      );
  }
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();

  const operation = prepareOperation(parsed.command, parsed.options);
  if (Object.hasOwn(operation, "direct")) return operation.direct;
  if (operation.mustExist && !existsSync(operation.dbPath)) {
    throw cliError("NOT_INITIALIZED", "project database is not initialized");
  }
  prepareSqliteCli();
  const { RuntimeStore } = await import("./store.js");
  const store = new RuntimeStore(operation.dbPath, {
    readOnly: operation.readOnly === true,
  });
  try {
    return operation.execute(store);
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
    const argv = process.argv.slice(2);
    const result = await run(argv);
    const indentation = argv[0] === "defaults" ? 2 : undefined;
    process.stdout.write(`${JSON.stringify(result, null, indentation)}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
