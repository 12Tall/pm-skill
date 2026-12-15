import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import {
  getErrorPattern,
  hasErrorPatternExtension,
  listErrorPatterns,
} from "./error-pattern-store.js";
import { projectDatabasePath } from "./project-path.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const COMMANDS = {
  record: {
    required: ["project", "category", "signature"],
    values: new Set([
      "project", "category", "signature", "prevention", "link", "id", "occurred-at", "expected-revision",
    ]),
    repeatable: new Set(["link"]),
  },
  list: {
    required: ["project"],
    values: new Set(["project", "category", "recurring"]),
    repeatable: new Set(),
  },
  show: {
    required: ["project", "id"],
    values: new Set(["project", "id"]),
    repeatable: new Set(),
  },
  "propose-constraint": {
    required: [
      "project", "id", "rule", "scope", "forbidden", "verification", "source-input",
    ],
    values: new Set([
      "project", "id", "rule", "scope", "forbidden", "verification", "source-input",
      "title", "constraint-id", "node", "expected-revision",
    ]),
    repeatable: new Set(["node"]),
  },
};

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return cliError("INVALID_ARGUMENT", message);
}

function helpPayload() {
  return {
    usage: "node src/error-pattern-cli.js <command> --project ROOT [options]",
    commands: {
      record: "--project ROOT --category C --signature S [--prevention P] [--link kind:target]... [--id ID] [--occurred-at ISO] [--expected-revision N]",
      list: "--project ROOT [--category C] [--recurring true|false]",
      show: "--project ROOT --id ID",
      "propose-constraint": "--project ROOT --id PATTERN_ID --rule R --scope S --forbidden F --verification V --source-input INPUT_ID [--title T] [--constraint-id CID] [--node NID]... [--expected-revision N]",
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

  const definition = COMMANDS[command];
  const options = {};
  for (let index = 1; index < argv.length; index += 2) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!definition.values.has(name)) {
      throw invalid(unknownOptionMessage(definition.values));
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    if (definition.repeatable.has(name)) {
      (options[name] ??= []).push(value);
    } else {
      if (Object.hasOwn(options, name)) throw invalid("duplicate option");
      options[name] = value;
    }
  }

  const missing = definition.required.filter(
    (name) => !Object.hasOwn(options, name),
  );
  if (missing.length > 0) throw invalid(missingOptionMessage(missing));
  return { command, options };
}

function exactPath(value) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid("project must be a non-empty string");
  }
  return value;
}

function booleanValue(value, name) {
  if (value === "true") return true;
  if (value === "false") return false;
  throw invalid(`${name} must be true or false`);
}

function linkValue(value) {
  const separator = value.indexOf(":");
  if (separator <= 0 || separator === value.length - 1) {
    throw invalid("link must use kind:target format");
  }
  return {
    kind: value.slice(0, separator),
    targetId: value.slice(separator + 1),
  };
}

function checkProject(db) {
  let row;
  try {
    row = db.prepare("SELECT revision FROM pm_project_meta WHERE id = 1").get();
  } catch {
    throw cliError("NOT_INITIALIZED", "project database is not initialized");
  }
  if (!Number.isSafeInteger(row?.revision) || row.revision < 1) {
    throw cliError("INVALID_STATE", "project revision is invalid");
  }
}

function openReadOnly(project) {
  const { DatabaseSync } = prepareSqliteCli();
  const databasePath = projectDatabasePath(exactPath(project));
  if (!existsSync(databasePath)) {
    throw cliError("NOT_INITIALIZED", "project database is not initialized");
  }
  return new DatabaseSync(databasePath, { readOnly: true });
}

function recordOptions(options) {
  const entry = {
    category: options.category,
    signature: options.signature,
    links: (options.link ?? []).map(linkValue),
  };
  if (Object.hasOwn(options, "prevention")) entry.prevention = options.prevention;
  if (Object.hasOwn(options, "id")) entry.id = options.id;
  if (Object.hasOwn(options, "occurred-at")) entry.occurredAt = options["occurred-at"];
  return entry;
}

function proposalOptions(options) {
  const proposal = {
    rule: options.rule,
    scope: options.scope,
    forbidden: options.forbidden,
    verification: options.verification,
    sourceInputId: options["source-input"],
    nodeIds: options.node ?? [],
  };
  if (Object.hasOwn(options, "title")) proposal.title = options.title;
  if (Object.hasOwn(options, "constraint-id")) {
    proposal.constraintId = options["constraint-id"];
  }
  return proposal;
}

async function runWrite(command, options) {
  const expected = options["expected-revision"];
  if (expected !== undefined && (!/^[1-9]\d*$/u.test(expected) || !Number.isSafeInteger(Number(expected)))) {
    throw invalid("expected-revision must be a positive safe integer");
  }
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  const store = new ProjectStore(exactPath(options.project));
  try {
    const revision = expected === undefined ? store.info().revision : Number(expected);
    if (command === "record") {
      const result = store.recordErrorPattern(recordOptions(options), revision);
      if (result.recurring && result.constraintId === null) {
        return { ...result, suggestion: "propose-constraint" };
      }
      return result;
    }
    return store.proposeErrorConstraint(
      options.id,
      proposalOptions(options),
      revision,
    );
  } finally {
    store.close();
  }
}

function runRead(command, options) {
  const db = openReadOnly(options.project);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON; BEGIN");
    checkProject(db);
    const present = hasErrorPatternExtension(db);
    if (command === "list") {
      const filter = {};
      if (Object.hasOwn(options, "category")) {
        filter.category = options.category;
      }
      if (Object.hasOwn(options, "recurring")) {
        filter.recurring = booleanValue(options.recurring, "recurring");
      }
      return listErrorPatterns(db, filter, present);
    }
    const pattern = getErrorPattern(db, options.id, present);
    if (pattern === null) throw cliError("NOT_FOUND", "error pattern was not found");
    return pattern;
  } finally {
    // 关闭只读连接，同时释放本次查询的快照。
    db.close();
  }
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  if (parsed.command === "list" || parsed.command === "show") {
    return runRead(parsed.command, parsed.options);
  }
  return runWrite(parsed.command, parsed.options);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message =
    typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

export function isDirectExecution(
  moduleUrl = import.meta.url,
  argv = process.argv,
) {
  if (typeof argv[1] !== "string") return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argv[1]);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  try {
    process.stdout.write(`${JSON.stringify(await run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
