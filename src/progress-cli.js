import { lstatSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import {
  checkProgressFile,
  readProgressSnapshot,
  renderProgressFile,
  renderProgressSummary,
  writeProgressFile,
} from "./progress-file.js";
import {
  checkHtmlPageFile,
  renderGanttPage,
  renderPlanPage,
  writeGanttPageFile,
  writePlanPageFile,
} from "./html-cli.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const COMMANDS = {
  write: {
    required: new Set(["project"]),
    values: new Set(["project", "out", "html-dir"]),
  },
  check: {
    required: new Set(["project"]),
    values: new Set(["project", "out", "html-dir"]),
  },
  show: {
    required: new Set(["project"]),
    values: new Set(["project"]),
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
    usage:
      "node src/progress-cli.js write --project ROOT [--out FILE] [--html-dir DIR]\nnode src/progress-cli.js check --project ROOT [--out FILE] [--html-dir DIR]\nnode src/progress-cli.js show --project ROOT",
    commands: {
      write: "write --project ROOT [--out FILE] [--html-dir DIR]",
      check: "check --project ROOT [--out FILE] [--html-dir DIR]",
      show: "show --project ROOT",
    },
  };
}

function parseArguments(argv) {
  if (
    (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) ||
    (argv.length === 2 &&
      Object.hasOwn(COMMANDS, argv[0]) &&
      argv[1] === "--help")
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
    if (
      typeof token !== "string" ||
      !token.startsWith("--") ||
      token.length === 2
    ) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!definition.values.has(name)) {
      throw invalid(unknownOptionMessage(definition.values));
    }
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[name] = value;
    index += 1;
  }
  const missing = [...definition.required].filter(
    (name) => !Object.hasOwn(options, name),
  );
  if (missing.length > 0) throw invalid(missingOptionMessage(missing));
  return { command, options };
}

function exactPath(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${name} must be a non-empty string`);
  }
  return value;
}

function outputPath(project, out) {
  return out === undefined
    ? resolve(project, "PROGRESS.md")
    : resolve(process.cwd(), exactPath(out, "out"));
}

function statOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw invalid("html-dir could not be inspected");
  }
}

function htmlDirectory(value, create) {
  const directory = resolve(process.cwd(), exactPath(value, "html-dir"));
  let stat = statOrNull(directory);
  if (stat === null && create) {
    const parent = dirname(directory);
    const parentStat = statOrNull(parent);
    if (
      parentStat === null ||
      parentStat.isSymbolicLink() ||
      !parentStat.isDirectory()
    ) {
      throw invalid("html-dir parent must be an existing non-symbolic directory");
    }
    try {
      mkdirSync(directory, { mode: 0o755 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw invalid("html-dir could not be created");
    }
    stat = statOrNull(directory);
  }
  if (stat !== null && (stat.isSymbolicLink() || !stat.isDirectory())) {
    throw invalid("html-dir must be a non-symbolic directory");
  }
  return directory;
}

function sqliteBusy(error) {
  const primary = Number.isInteger(error?.errcode) ? error.errcode & 0xff : null;
  return (
    primary === 5 ||
    primary === 6 ||
    /database (?:is )?locked|database table is locked/i.test(
      String(error?.message ?? ""),
    )
  );
}

async function expectedProgress(project, render = renderProgressFile) {
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  let store;
  try {
    store = new ProjectStore(project);
    const snapshot = readProgressSnapshot(store);
    const info = store.info();
    if (info.revision !== snapshot.revision) {
      throw cliError("BUSY", "project changed while the progress snapshot was read");
    }
    return {
      revision: snapshot.revision,
      updatedAt: info.updatedAt,
      contents: render(snapshot),
    };
  } catch (error) {
    if (sqliteBusy(error)) {
      throw cliError("BUSY", "project database remained busy for more than 5 seconds");
    }
    throw error;
  } finally {
    store?.close();
  }
}

async function currentRevision(project) {
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  let store;
  try {
    store = new ProjectStore(project);
    return store.info().revision;
  } catch (error) {
    if (sqliteBusy(error)) {
      throw cliError("BUSY", "project database remained busy for more than 5 seconds");
    }
    throw error;
  } finally {
    store?.close();
  }
}

function assertSameRevision(expected, pages, finalRevision) {
  if (
    pages.plan.revision !== expected.revision ||
    pages.gantt.revision !== expected.revision ||
    finalRevision !== expected.revision
  ) {
    throw cliError("BUSY", "project changed while progress snapshots were rendered");
  }
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();

  const project = exactPath(parsed.options.project, "project");
  if (parsed.command === "show") {
    const live = await expectedProgress(project, renderProgressSummary);
    return { text: live.contents };
  }
  const out = outputPath(project, parsed.options.out);
  const expected = await expectedProgress(project);
  const hasHtml = Object.hasOwn(parsed.options, "html-dir");
  let html;
  let pages;
  if (hasHtml) {
    html = htmlDirectory(
      parsed.options["html-dir"],
      parsed.command === "write",
    );
    const plan = await renderPlanPage(project, {
      rootId: null,
      details: false,
      generatedAt: expected.updatedAt,
    });
    const gantt = await renderGanttPage(project, {
      generatedAt: expected.updatedAt,
    });
    pages = { plan, gantt };
    assertSameRevision(expected, pages, await currentRevision(project));
  }
  if (parsed.command === "write") {
    const changed = writeProgressFile(out, expected.contents);
    const result = {
      out,
      revision: expected.revision,
      changed,
      bytes: Buffer.byteLength(expected.contents, "utf8"),
    };
    if (hasHtml) {
      const planPath = join(html, "plan.html");
      const ganttPath = join(html, "gantt.html");
      result.html = {
        dir: html,
        plan: {
          changed: writePlanPageFile(planPath, pages.plan.html, { skipUnchanged: true }),
          bytes: Buffer.byteLength(pages.plan.html, "utf8"),
        },
        gantt: {
          changed: writeGanttPageFile(ganttPath, pages.gantt.html, { skipUnchanged: true }),
          bytes: Buffer.byteLength(pages.gantt.html, "utf8"),
        },
      };
    }
    return result;
  }
  const progressCurrent = checkProgressFile(out, expected.contents);
  const result = {
    out,
    revision: expected.revision,
    current: progressCurrent,
  };
  if (hasHtml) {
    result.html = {
      plan: checkHtmlPageFile(join(html, "plan.html"), pages.plan.html),
      gantt: checkHtmlPageFile(join(html, "gantt.html"), pages.gantt.html),
    };
    result.current = progressCurrent && result.html.plan && result.html.gantt;
  }
  return result;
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
  const args = process.argv.slice(2);
  try {
    const result = await run(args);
    if (args[0] === "show" && typeof result.text === "string") {
      process.stdout.write(result.text);
    } else {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
    if (args[0] === "check" && result.current === false) process.exitCode = 2;
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
