import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const COMMANDS = {
  bind: {
    required: ["project", "node", "file", "input-id", "out"],
    values: new Set(["project", "node", "file", "commit", "input-id", "out"]),
    repeated: new Set(["file"]),
  },
  check: {
    required: ["project"],
    values: new Set(["project", "node", "ref"]),
    repeated: new Set(),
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
    usage: "node src/evidence-cli.js <command> [options]",
    commands: {
      bind: "bind --project ROOT --node ID --file PATH [--file PATH]... [--commit REV] --input-id ID --out FILE",
      check: "check --project ROOT [--node ID] [--ref REF]",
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
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!definition.values.has(name)) {
      throw invalid(unknownOptionMessage(definition.values));
    }
    const value = argv[index + 1];
    if (value === undefined) {
      throw invalid("option value is missing");
    }
    if (definition.repeated.has(name)) {
      if (!Object.hasOwn(options, name)) options[name] = [];
      options[name].push(value);
    } else {
      if (Object.hasOwn(options, name)) throw invalid("duplicate option");
      options[name] = value;
    }
    index += 1;
  }
  const missing = definition.required.filter(
    (name) => !Object.hasOwn(options, name),
  );
  if (missing.length > 0) throw invalid(missingOptionMessage(missing));
  return { command, options };
}

function exactPath(value, name) {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.includes("\0")
  ) {
    throw invalid(`${name} must be a non-empty path`);
  }
  return value;
}

function entityId(value, name) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function compareCodePoints(left, right) {
  const leftIterator = left[Symbol.iterator]();
  const rightIterator = right[Symbol.iterator]();
  while (true) {
    const leftPart = leftIterator.next();
    const rightPart = rightIterator.next();
    if (leftPart.done || rightPart.done) {
      if (leftPart.done && rightPart.done) return 0;
      return leftPart.done ? -1 : 1;
    }
    const leftCodePoint = leftPart.value.codePointAt(0);
    const rightCodePoint = rightPart.value.codePointAt(0);
    if (leftCodePoint < rightCodePoint) return -1;
    if (leftCodePoint > rightCodePoint) return 1;
  }
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const keys = Object.keys(value).sort(compareCodePoints);
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw invalid("output path could not be inspected");
  }
}

function prepareOutput(value) {
  const supplied = resolve(process.cwd(), exactPath(value, "out"));
  let parent;
  try {
    parent = realpathSync(dirname(supplied));
    if (!statSync(parent).isDirectory()) throw new Error("not a directory");
  } catch {
    throw invalid("output parent must be an existing directory");
  }
  const output = join(parent, basename(supplied));
  if (lstatOrNull(output) !== null) {
    throw cliError("OUTPUT_EXISTS", "output already exists");
  }
  return output;
}

function writeExclusive(path, value) {
  const bytes = `${JSON.stringify(value)}\n`;
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let descriptor;
  let createdIdentity;
  let failure;
  try {
    descriptor = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o600,
    );
    createdIdentity = fstatSync(descriptor, { bigint: true });
    writeFileSync(descriptor, bytes, { encoding: "utf8" });
    fchmodSync(descriptor, 0o600);
    closeSync(descriptor);
    descriptor = undefined;
    return;
  } catch (error) {
    failure = error;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the original write error.
      }
    }
    if (createdIdentity !== undefined && failure !== undefined) {
      try {
        const currentIdentity = lstatSync(path, { bigint: true });
        if (
          currentIdentity.dev === createdIdentity.dev &&
          currentIdentity.ino === createdIdentity.ino
        ) {
          rmSync(path, { force: true });
        }
      } catch {
        // Preserve the original write error.
      }
    }
  }
  if (failure?.code === "EEXIST") {
    throw cliError("OUTPUT_EXISTS", "output already exists");
  }
  throw invalid("output could not be written");
}

function ensureInputAbsent(ProjectStore, project, inputId) {
  const store = new ProjectStore(project);
  try {
    try {
      store.input(inputId);
    } catch (error) {
      if (error?.code === "NOT_FOUND") return;
      throw error;
    }
    throw cliError("CONFLICT", "input id already exists");
  } finally {
    store.close();
  }
}

async function runBind(options) {
  const project = exactPath(options.project, "project");
  const nodeId = entityId(options.node, "node");
  const inputId = entityId(options["input-id"], "input-id");
  const out = prepareOutput(options.out);
  const bindingOptions = {
    nodeId,
    paths: [...options.file],
  };
  if (Object.hasOwn(options, "commit")) bindingOptions.commit = options.commit;

  prepareSqliteCli();
  const [{ createBinding }, { ProjectStore }] = await Promise.all([
    import("./evidence-binding.js"),
    import("./project-store.js"),
  ]);
  const { revision, binding } = createBinding(project, bindingOptions);
  ensureInputAbsent(ProjectStore, project, inputId);
  const batch = {
    expectedRevision: revision,
    actor: "evidence-cli",
    reason: `bind evidence for ${nodeId}`,
    changes: [
      {
        op: "input.add",
        id: inputId,
        kind: "observation",
        text: canonicalJson(binding),
        source: "evidence-cli bind",
      },
    ],
  };
  writeExclusive(out, batch);
  return {
    out,
    nodeId,
    commit: binding.commit,
    files: binding.files.length,
    inputId,
    expectedRevision: revision,
  };
}

async function runCheck(options) {
  const project = exactPath(options.project, "project");
  const checkOptions = {};
  if (Object.hasOwn(options, "node")) {
    checkOptions.nodeId = entityId(options.node, "node");
  }
  if (Object.hasOwn(options, "ref")) checkOptions.ref = options.ref;

  prepareSqliteCli();
  const { checkBindings } = await import("./evidence-binding.js");
  return checkBindings(project, checkOptions);
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();
  return parsed.command === "bind"
    ? runBind(parsed.options)
    : runCheck(parsed.options);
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
