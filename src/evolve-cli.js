import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const DEFINITIONS = {
  cycle: {
    required: ["project"],
    values: new Set(["project", "root", "node", "timeout"]),
    flags: new Set(["push"]),
  },
  eligible: {
    required: ["project"],
    values: new Set(["project", "root"]),
    flags: new Set(),
  },
};
const SUCCESS_STATUSES = new Set(["delivered", "ready", "no_work", "needs_user"]);

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function helpPayload() {
  return {
    usage: "node src/evolve-cli.js <cycle|eligible> --project ROOT [options]",
    commands: {
      cycle: "--project ROOT [--root ID] [--node ID] [--push] [--timeout SECONDS]",
      eligible: "--project ROOT [--root ID]",
    },
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  const command = argv[0];
  if (!Object.hasOwn(DEFINITIONS, command)) {
    throw cliError(
      "INVALID_ARGUMENT",
      unknownCommandMessage(Object.keys(DEFINITIONS)),
    );
  }
  const definition = DEFINITIONS[command];
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw cliError("INVALID_ARGUMENT", "unexpected positional argument");
    }
    const name = token.slice(2);
    if (!definition.values.has(name) && !definition.flags.has(name)) {
      throw cliError(
        "INVALID_ARGUMENT",
        unknownOptionMessage([...definition.values, ...definition.flags]),
      );
    }
    if (Object.hasOwn(options, name)) {
      throw cliError("INVALID_ARGUMENT", "duplicate option");
    }
    if (definition.flags.has(name)) {
      options[name] = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw cliError("INVALID_ARGUMENT", "option value is missing");
    }
    options[name] = value;
    index += 1;
  }
  const missing = definition.required.filter(
    (name) => !Object.hasOwn(options, name),
  );
  if (missing.length > 0) {
    throw cliError("INVALID_ARGUMENT", missingOptionMessage(missing));
  }
  return { command, options };
}

function timeoutValue(value) {
  if (value === undefined) return 1800;
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw cliError("INVALID_ARGUMENT", "timeout is invalid");
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > 7200) {
    throw cliError("INVALID_ARGUMENT", "timeout is invalid");
  }
  return number;
}

function pathValue(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  return value;
}

function idValue(value, name) {
  if (value !== null && (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(value))) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  return value;
}

function openQuestionIds(store) {
  const open = new Set();
  let after = 0;
  while (true) {
    const page = store.history({ after, limit: 50 });
    if (page.length === 0) break;
    for (const entry of page) {
      for (const change of entry.changes) {
        if (change?.op === "question.add") open.add(change.id);
        if (change?.op === "question.answer") open.delete(change.id);
      }
      after = entry.revision;
    }
    if (page.length < 50) break;
  }
  return open;
}

function scopedEligible(evolve, store, rootId) {
  const forest = store.tree();
  const eligible = evolve.listEligible(forest, openQuestionIds(store));
  if (rootId === null) return eligible;
  let root = null;
  function find(nodes) {
    for (const node of nodes) {
      if (node.id === rootId) {
        root = node;
        return;
      }
      find(node.children ?? []);
      if (root) return;
    }
  }
  find(forest);
  if (!root) throw cliError("NOT_FOUND", "root node was not found");
  const ids = new Set();
  function collect(node) {
    ids.add(node.id);
    for (const child of node.children ?? []) collect(child);
  }
  collect(root);
  return eligible.filter((node) => ids.has(node.id));
}

export async function run(argv, deps = {}) {
  const parsed = parseArguments(argv);
  if (parsed.help) return { result: helpPayload(), exitCode: 0 };
  const projectValue = pathValue(parsed.options.project, "project");
  const evolve = await import("./evolve.js");
  const project = evolve.assertThisRepository(projectValue);
  const root = idValue(parsed.options.root ?? null, "root");
  const node = idValue(parsed.options.node ?? null, "node");
  const timeoutSeconds = timeoutValue(parsed.options.timeout);

  prepareSqliteCli();
  if (parsed.command === "eligible") {
    const { ProjectStore } = await import("./project-store.js");
    const store = new ProjectStore(project);
    try {
      const result = scopedEligible(evolve, store, root);
      return { result, exitCode: 0 };
    } finally {
      store.close();
    }
  }

  const onProgress = (phase) => process.stderr.write(`${phase}\n`);
  process.on("pm-evolve-progress", onProgress);
  try {
    const result = await evolve.runCycle(
      {
        project,
        root,
        node,
        push: parsed.options.push === true,
        timeoutSeconds,
      },
      deps,
    );
    return { result, exitCode: SUCCESS_STATUSES.has(result.status) ? 0 : 2 };
  } finally {
    process.removeListener("pm-evolve-progress", onProgress);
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
    const outcome = await run(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(outcome.result)}\n`);
    process.exitCode = outcome.exitCode;
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
