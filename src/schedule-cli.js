import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { prepareSqliteCli } from "./sqlite-cli.js";

const COMMANDS = {
  plan: {
    required: ["project"],
    values: new Set([
      "project",
      "root",
      "workers",
      "points-per-day",
      "time-zone",
      "calendar-file",
    ]),
    flags: new Set(["continuous"]),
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
    usage: "node src/schedule-cli.js <command> [options]",
    commands: {
      plan:
        "plan --project ROOT [--calendar-file FILE] [--root ID] [--workers N] [--points-per-day X] [--time-zone ZONE] [--continuous]",
    },
  };
}

function parseArguments(argv) {
  if (
    (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) ||
    (argv.length === 2 && argv[0] === "plan" && argv[1] === "--help")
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
    if (definition.flags.has(name)) {
      if (Object.hasOwn(options, name)) throw invalid("duplicate option");
      options[name] = true;
      continue;
    }
    if (!definition.values.has(name)) {
      throw invalid(
        unknownOptionMessage([...definition.values, ...definition.flags]),
      );
    }
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[name] = value;
    index += 1;
  }
  const missing = definition.required.filter(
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

function entityId(value, name) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(value)
  ) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function workersValue(value) {
  if (!/^[1-9]\d*$/.test(value)) throw invalid("workers is invalid");
  const workers = Number(value);
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 64) {
    throw invalid("workers is invalid");
  }
  return workers;
}

function pointsPerDayValue(value) {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/.test(value)) {
    throw invalid("points-per-day is invalid");
  }
  const pointsPerDay = Number(value);
  if (!Number.isFinite(pointsPerDay) || pointsPerDay <= 0 || pointsPerDay > 1000) {
    throw invalid("points-per-day is invalid");
  }
  return pointsPerDay;
}

export async function run(argv) {
  const parsed = parseArguments(argv);
  if (parsed.help) return helpPayload();

  const projectDir = exactPath(parsed.options.project, "project");
  const rootId = Object.hasOwn(parsed.options, "root")
    ? entityId(parsed.options.root, "root")
    : null;
  const workers = Object.hasOwn(parsed.options, "workers")
    ? workersValue(parsed.options.workers)
    : null;
  const pointsPerDay = Object.hasOwn(parsed.options, "points-per-day")
    ? pointsPerDayValue(parsed.options["points-per-day"])
    : null;
  const continuous = parsed.options.continuous === true;
  const hasTimeZone = Object.hasOwn(parsed.options, "time-zone");
  const hasCalendarFile = Object.hasOwn(parsed.options, "calendar-file");
  if (continuous && hasTimeZone) {
    throw invalid("time-zone cannot be used with continuous");
  }
  if (hasCalendarFile && continuous) {
    throw invalid("calendar-file cannot be used with continuous");
  }
  if (hasCalendarFile && hasTimeZone) {
    throw invalid("calendar-file cannot be used with time-zone");
  }
  let workCalendar = null;
  if (hasCalendarFile) {
    const calendarPath = exactPath(parsed.options["calendar-file"], "calendar-file");
    let source;
    try {
      source = readFileSync(calendarPath);
    } catch {
      throw invalid("calendar-file could not be read");
    }
    if (source.byteLength > 1024 * 1024) throw invalid("calendar-file exceeds 1 MiB");
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(source);
      workCalendar = JSON.parse(text);
    } catch {
      throw invalid("calendar-file must contain valid UTF-8 JSON");
    }
  }

  prepareSqliteCli();
  const { planSchedule } = await import("./schedule.js");
  const scheduleOptions = {
    rootId,
    workers,
    pointsPerDay,
    generatedAt: new Date().toISOString(),
    calendar: hasCalendarFile ? "custom" : continuous ? "continuous" : "workweek",
  };
  if (hasTimeZone) scheduleOptions.timeZone = parsed.options["time-zone"];
  if (hasCalendarFile) scheduleOptions.workCalendar = workCalendar;
  return planSchedule(projectDir, scheduleOptions);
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
