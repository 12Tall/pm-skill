import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { reorganizeStagedProposal } from "./pmp-reorg.js";
import {
  applyStagedProposals,
  createStagedProposal,
  discardStagedProposal,
  listStagedProposals,
} from "./pmp-store.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const SCRIPT_PATH = fileURLToPath(import.meta.url);

const COMMANDS = {
  capture: {
    required: ["project"],
    values: new Set(["project", "text", "source", "actor"]),
    flags: new Set(["stdin", "sync", "no-model"]),
  },
  analyze: {
    required: ["project", "id"],
    values: new Set(["project", "id"]),
    flags: new Set(),
  },
  status: {
    required: ["project"],
    values: new Set(["project"]),
    flags: new Set(["all"]),
  },
  apply: {
    required: ["project"],
    values: new Set(["project", "id", "actor"]),
    flags: new Set(["confirm-conflicts"]),
  },
  discard: {
    required: ["project", "id"],
    values: new Set(["project", "id", "reason"]),
    flags: new Set(),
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
    usage: "node src/pmp-cli.js <command> --project ROOT [options]",
    commands: {
      capture:
        "capture --project ROOT (--text TEXT | --stdin) [--source SOURCE] [--actor NAME] [--sync] [--no-model]",
      analyze: "analyze --project ROOT --id ID",
      status: "status --project ROOT [--all]",
      apply: "apply --project ROOT [--id ID] [--confirm-conflicts] [--actor NAME]",
      discard: "discard --project ROOT --id ID [--reason TEXT]",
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

  const spec = COMMANDS[command];
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (spec.flags.has(name)) {
      if (Object.hasOwn(options, name)) throw invalid(`duplicate option: --${name}`);
      options[name] = true;
      continue;
    }
    if (!spec.values.has(name)) {
      throw invalid(unknownOptionMessage(name, [...spec.values, ...spec.flags]));
    }
    if (Object.hasOwn(options, name)) throw invalid(`duplicate option: --${name}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid(`option value is missing: --${name}`);
    }
    options[name] = value;
    index += 1;
  }

  for (const required of spec.required) {
    if (!Object.hasOwn(options, required)) {
      throw invalid(missingOptionMessage(required));
    }
  }
  return { command, options };
}

function spawnBackgroundAnalysis(projectRoot, proposalId) {
  const child = spawn(
    process.execPath,
    [SCRIPT_PATH, "analyze", "--project", projectRoot, "--id", proposalId],
    {
      cwd: projectRoot,
      detached: true,
      stdio: "ignore",
    },
  );
  child.unref();
}

export async function run(argv, deps = {}) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();

  const { command, options } = parsed;
  if (command === "capture") {
    let text = options.text;
    if (options.stdin) {
      text = readFileSync(0, "utf8");
    }
    if (typeof text !== "string" || text.trim().length === 0) {
      throw invalid("capture requires --text or --stdin with non-empty text");
    }
    const created = createStagedProposal(options.project, {
      text: text.trim(),
      source: options.source ?? "direct:user:pmp",
      actor: options.actor ?? "pmp",
    });
    if (options.sync) {
      return reorganizeStagedProposal(options.project, created.id, {
        runModel: deps.runModel,
      });
    }
    if (!options["no-model"]) {
      const spawner = deps.spawnAnalysis ?? spawnBackgroundAnalysis;
      spawner(options.project, created.id);
      return { ...created, backgroundAnalysis: true };
    }
    return created;
  }

  if (command === "analyze") {
    return reorganizeStagedProposal(options.project, options.id, {
      runModel: deps.runModel,
    });
  }

  if (command === "status") {
    const proposals = listStagedProposals(options.project, {
      all: Boolean(options.all),
    });
    const counts = {
      analyzing: 0,
      staged: 0,
      conflict: 0,
      applied: 0,
      discarded: 0,
      failed: 0,
    };
    for (const item of proposals) {
      if (Object.hasOwn(counts, item.status)) counts[item.status] += 1;
    }
    return { counts, proposals };
  }

  if (command === "apply") {
    return applyStagedProposals(options.project, {
      id: options.id,
      actor: options.actor ?? "pmp-apply",
      confirmConflicts: Boolean(options["confirm-conflicts"]),
    });
  }

  if (command === "discard") {
    return discardStagedProposal(options.project, options.id, {
      reason: options.reason,
    });
  }

  throw invalid("unknown command");
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(SCRIPT_PATH);
if (isMain) {
  prepareSqliteCli();
  try {
    const output = await run(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
    process.exitCode = 1;
  }
}
