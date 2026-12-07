import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runWorker, validateTask } from "./headless.js";

const RUN_OPTIONS = new Set([
  "model",
  "mode",
  "cwd",
  "prompt-file",
  "out",
  "cli",
  "timeout",
]);
const REQUIRED = ["model", "mode", "cwd", "prompt-file", "out"];

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function helpPayload() {
  return {
    usage:
      "node src/headless-cli.js run --model P/ID --mode read-only|write --cwd DIR --prompt-file FILE --out FILE [--cli pi] [--timeout SECONDS]",
  };
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv[0] !== "run") {
    throw cliError("INVALID_ARGUMENT", "unknown command");
  }
  const options = {};
  for (let index = 1; index < argv.length; index += 2) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw cliError("INVALID_ARGUMENT", "unexpected positional argument");
    }
    const name = token.slice(2);
    if (!RUN_OPTIONS.has(name)) {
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
  for (const name of REQUIRED) {
    if (!Object.hasOwn(options, name)) {
      throw cliError("INVALID_ARGUMENT", "required option is missing");
    }
  }
  return { command: "run", options };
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

function readPrompt(path) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    throw cliError("INVALID_ARGUMENT", "prompt file could not be read");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw cliError("INVALID_ARGUMENT", "prompt file is not valid UTF-8");
  }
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

function commonGitDir(cwd) {
  let stat;
  try {
    stat = lstatSync(join(cwd, ".git"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw cliError("INVALID_ARGUMENT", "Git metadata could not be inspected");
  }
  if (!stat.isFile()) return null;
  const result = spawnSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd, encoding: "utf8", shell: false },
  );
  if (result.status !== 0 || result.error || result.stdout.trim().length === 0) {
    throw cliError("INVALID_ARGUMENT", "Git metadata could not be inspected");
  }
  const value = result.stdout.trim();
  if (!isAbsolute(value)) {
    throw cliError("INVALID_ARGUMENT", "Git metadata could not be inspected");
  }
  try {
    return realpathSync(value);
  } catch {
    throw cliError("INVALID_ARGUMENT", "Git metadata could not be inspected");
  }
}

function publicResult(result, out) {
  const { text: _text, ...fields } = result;
  return { ...fields, out };
}

export async function run(argv, deps = {}) {
  const parsed = parseArguments(argv);
  if (parsed.help) return { result: helpPayload(), exitCode: 0 };
  const options = parsed.options;
  const task = validateTask({
    cli: options.cli ?? "pi",
    model: options.model,
    mode: options.mode,
    cwd: options.cwd,
    prompt: readPrompt(options["prompt-file"]),
    timeoutSeconds: timeoutValue(options.timeout),
  });
  const out = prepareOut(options.out, task.cwd);
  const gitDir = commonGitDir(task.cwd);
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
