import {
  chmodSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runJobs, validateJobs } from "./headless-jobs.js";
import { commonGitDir, runWorker, validateTask } from "./headless.js";

const PI_RUN_OPTIONS = new Set([
  "model",
  "mode",
  "cwd",
  "prompt-file",
  "out",
  "cli",
  "sandbox",
  "timeout",
]);
const COMMAND_RUN_OPTIONS = new Set(["cwd", "prompt-file", "out", "timeout"]);
const JOB_OPTIONS = new Set([
  "file",
  "out-dir",
  "concurrency",
  "repeat",
  "interval",
  "max-time",
]);
const JOB_FLAGS = new Set(["stop-on-fail"]);
const MAX_TIMER_SECONDS = 2_147_483;

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function helpPayload() {
  return {
    usage: "node src/headless-cli.js <run|jobs> [options]",
    commands: {
      run: [
        "run --cwd DIR --out FILE --model P/ID --mode read-only|write --prompt-file FILE [--cli pi] [--sandbox bwrap|none] [--timeout SECONDS]",
        "run --cwd DIR --out FILE [--prompt-file FILE] [--timeout SECONDS] -- COMMAND [ARGS...]",
      ],
      jobs: "jobs --file JOBS.json --out-dir DIR [--concurrency N] [--repeat N] [--interval SECONDS] [--max-time SECONDS] [--stop-on-fail]",
    },
  };
}

function parseOptionPairs(tokens, allowedValues, allowedFlags = new Set()) {
  const options = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw cliError("INVALID_ARGUMENT", "unexpected positional argument");
    }
    const name = token.slice(2);
    if (!allowedValues.has(name) && !allowedFlags.has(name)) {
      throw cliError("INVALID_ARGUMENT", "unknown option");
    }
    if (Object.hasOwn(options, name)) {
      throw cliError("INVALID_ARGUMENT", "duplicate option");
    }
    if (allowedFlags.has(name)) {
      options[name] = true;
      continue;
    }
    const value = tokens[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw cliError("INVALID_ARGUMENT", "option value is missing");
    }
    options[name] = value;
    index += 1;
  }
  return options;
}

function requireOptions(options, names) {
  for (const name of names) {
    if (!Object.hasOwn(options, name)) {
      throw cliError("INVALID_ARGUMENT", "required option is missing");
    }
  }
}

function parseRun(argv) {
  const delimiter = argv.indexOf("--", 1);
  if (delimiter === -1) {
    const options = parseOptionPairs(argv.slice(1), PI_RUN_OPTIONS);
    requireOptions(options, ["model", "mode", "cwd", "prompt-file", "out"]);
    return { command: "run", kind: "pi", options, workerCommand: null };
  }

  const options = parseOptionPairs(argv.slice(1, delimiter), COMMAND_RUN_OPTIONS);
  requireOptions(options, ["cwd", "out"]);
  const workerCommand = argv.slice(delimiter + 1);
  if (workerCommand.length === 0) {
    throw cliError("INVALID_ARGUMENT", "command is missing");
  }
  return { command: "run", kind: "command", options, workerCommand };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv[0] === "run") return parseRun(argv);
  if (argv[0] === "jobs") {
    const options = parseOptionPairs(argv.slice(1), JOB_OPTIONS, JOB_FLAGS);
    requireOptions(options, ["file", "out-dir"]);
    return { command: "jobs", options };
  }
  throw cliError("INVALID_ARGUMENT", "unknown command");
}

function timeoutValue(value) {
  if (value === undefined) return 1800;
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)$/.test(value)) {
    throw cliError("INVALID_ARGUMENT", "timeout is invalid");
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > MAX_TIMER_SECONDS) {
    throw cliError("INVALID_ARGUMENT", "timeout is invalid");
  }
  return number;
}

function integerValue(value, fallback, name, { positive = false } = {}) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)$/.test(value)) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || (positive ? number < 1 : number < 0)) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  return number;
}

function secondsValue(value, fallback, name) {
  if (value === undefined) return fallback;
  if (
    typeof value !== "string" ||
    !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)
  ) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > MAX_TIMER_SECONDS) {
    throw cliError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  return number;
}

function readUtf8(path, message) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    throw cliError("INVALID_ARGUMENT", message);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw cliError("INVALID_ARGUMENT", `${message}; file is not valid UTF-8`);
  }
}

function readPrompt(path) {
  return readUtf8(path, "prompt file could not be read");
}

function prospectivePath(path) {
  const absolute = resolve(path);
  let parent;
  try {
    parent = realpathSync(dirname(absolute));
  } catch {
    throw cliError("INVALID_ARGUMENT", "out parent must be an existing directory");
  }
  return join(parent, basename(absolute));
}

function prepareOut(path, cwd) {
  if (typeof path !== "string" || path.trim().length === 0) {
    throw cliError("INVALID_ARGUMENT", "out is invalid");
  }
  const output = prospectivePath(path);
  try {
    lstatSync(output);
    throw cliError("INVALID_ARGUMENT", "out already exists");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const relation = relative(cwd, output);
  if (relation === "" || (!relation.startsWith("..") && !isAbsolute(relation))) {
    throw cliError("INVALID_ARGUMENT", "out must be outside cwd");
  }
  return output;
}

function publicResult(result, out) {
  const { text: _text, ...fields } = result;
  return { ...fields, out };
}

function readJobsDocument(path) {
  let file;
  try {
    file = realpathSync(path);
    if (!statSync(file).isFile()) throw new Error("not a file");
  } catch {
    throw cliError("INVALID_ARGUMENT", "jobs file could not be read");
  }
  const text = readUtf8(file, "jobs file could not be read");
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw cliError("INVALID_ARGUMENT", "jobs file is not valid JSON");
  }
  return { value, baseDir: dirname(file) };
}

async function runOne(parsed, deps) {
  const options = parsed.options;
  let task;
  let gitDir = null;
  if (parsed.kind === "pi") {
    task = validateTask({
      cli: options.cli ?? "pi",
      model: options.model,
      mode: options.mode,
      cwd: options.cwd,
      prompt: readPrompt(options["prompt-file"]),
      timeoutSeconds: timeoutValue(options.timeout),
      sandbox: options.sandbox ?? "bwrap",
    });
    if (task.sandbox === "bwrap") gitDir = commonGitDir(task.cwd);
  } else {
    task = validateTask({
      command: parsed.workerCommand,
      cwd: options.cwd,
      ...(Object.hasOwn(options, "prompt-file")
        ? { prompt: readPrompt(options["prompt-file"]) }
        : {}),
      timeoutSeconds: timeoutValue(options.timeout),
    });
  }

  const out = prepareOut(options.out, task.cwd);
  const worker = deps.runWorker ?? runWorker;
  const result = await worker(task, { gitDir });
  if (!result.ok) {
    return { result: publicResult(result, out), exitCode: 2 };
  }
  try {
    writeFileSync(out, result.text, { encoding: "utf8", flag: "wx", mode: 0o600 });
    chmodSync(out, 0o600);
  } catch {
    throw cliError("INVALID_ARGUMENT", "out could not be written");
  }
  return { result: publicResult(result, out), exitCode: 0 };
}

async function runMany(parsed, deps) {
  const options = parsed.options;
  const source = readJobsDocument(options.file);
  const jobs = validateJobs(source.value, { baseDir: source.baseDir });
  const runner = deps.runJobs ?? runJobs;
  const result = await runner(
    jobs,
    {
      outDir: options["out-dir"],
      concurrency: integerValue(options.concurrency, 1, "concurrency", {
        positive: true,
      }),
      repeat: integerValue(options.repeat, 1, "repeat"),
      intervalSeconds: secondsValue(options.interval, 0, "interval"),
      maxTimeSeconds: Object.hasOwn(options, "max-time")
        ? secondsValue(options["max-time"], null, "max-time")
        : null,
      stopOnFail: options["stop-on-fail"] === true,
      onResult:
        typeof deps.writeLine === "function"
          ? (entry) => deps.writeLine(entry)
          : null,
      signal: deps.signal ?? null,
    },
    {
      ...(typeof deps.runWorker === "function" ? { runWorker: deps.runWorker } : {}),
      ...(typeof deps.now === "function" ? { now: deps.now } : {}),
      ...(typeof deps.sleep === "function" ? { sleep: deps.sleep } : {}),
    },
  );
  const summary = result.summary;
  const exitCode = summary.failed > 0 || summary.stoppedBy === "signal" ? 2 : 0;
  return { result, exitCode };
}

export async function run(argv, deps = {}) {
  const parsed = parseArguments(argv);
  if (parsed.help) return { result: helpPayload(), exitCode: 0 };
  return parsed.command === "run" ? runOne(parsed, deps) : runMany(parsed, deps);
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
    const outcome = await run(process.argv.slice(2), {
      writeLine: (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`),
    });
    process.stdout.write(`${JSON.stringify(outcome.result)}\n`);
    process.exitCode = outcome.exitCode;
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
