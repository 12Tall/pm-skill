import {
  chmodSync,
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  missingOptionMessage,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./cli-errors.js";
import { runJobs, validateJobs } from "./headless-jobs.js";
import {
  addQueueJobs,
  decideQueueJob,
  holdQueueJob,
  queueStatus,
  resumeQueueJob,
  retryQueueJob,
  runQueue,
  validateQueueJobs,
} from "./headless-queue.js";
import {
  commonGitDir,
  resolveKindTask,
  runWorker,
  validateKindTask,
  validateTask,
} from "./headless.js";
import {
  assertControlDirPaths,
  controlStatus,
  holdControlledJob,
  resumeControlledJob,
  runControlledWorker,
} from "./run-control.js";
import { assertCgroupRoot } from "./cgroup-freeze.js";
import { appendSecuritySection, globalSecuritySection } from "./node-dispatch.js";
import { prepareSqliteCli } from "./sqlite-cli.js";
import { TASK_KINDS, resolveTaskModel } from "./task-models.js";
import { openUsageLog } from "./usage-log.js";

const PI_RUN_OPTIONS = new Set([
  "model",
  "effort",
  "kind",
  "node",
  "project",
  "mode",
  "cwd",
  "prompt-file",
  "out",
  "cli",
  "sandbox",
  "timeout",
  "control-dir",
  "cgroup-root",
]);
const COMMAND_RUN_OPTIONS = new Set([
  "cwd",
  "prompt-file",
  "out",
  "timeout",
  "control-dir",
  "cgroup-root",
]);
const NODE_PROMPT_OPTIONS = new Set(["node", "project", "prompt-file"]);
const JOB_OPTIONS = new Set([
  "file",
  "out-dir",
  "concurrency",
  "repeat",
  "interval",
  "max-time",
  "control-dir",
  "cgroup-root",
]);
const JOB_FLAGS = new Set(["stop-on-fail"]);
const CONTROL_STATUS_OPTIONS = new Set(["dir"]);
const CONTROL_JOB_OPTIONS = new Set(["dir", "job"]);
const QUEUE_START_OPTIONS = new Set([
  "dir",
  "file",
  "concurrency",
  "max-concurrency",
  "cgroup-root",
]);
const QUEUE_START_FLAGS = new Set(["exit-when-idle"]);
const QUEUE_ADD_OPTIONS = new Set(["dir", "file"]);
const QUEUE_DECIDE_OPTIONS = new Set(["dir", "job", "action"]);
const QUEUE_JOB_OPTIONS = new Set(["dir", "job"]);
const QUEUE_STATUS_OPTIONS = new Set(["dir"]);
const MAX_TIMER_SECONDS = 2_147_483;

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function helpPayload() {
  return {
    usage: "node src/headless-cli.js <run|node-prompt|jobs|queue|control> [options]",
    commands: {
      run: [
        "run --cwd DIR --out FILE --model P/ID --mode read-only|write --prompt-file FILE [--effort low|medium|high|xhigh|max] [--cli pi] [--sandbox bwrap|none] [--timeout SECONDS] [--control-dir DIR] [--cgroup-root DIR]",
        "run --cwd DIR --out FILE --kind KIND --project ROOT --mode read-only|write --prompt-file FILE [--cli pi] [--sandbox bwrap|none] [--timeout SECONDS] [--control-dir DIR] [--cgroup-root DIR]",
        "run --node NODE --project ROOT --cwd DIR --mode read-only|write --out FILE [--prompt-file EXTRA] [--cli pi] [--sandbox bwrap|none] [--timeout SECONDS] [--control-dir DIR] [--cgroup-root DIR]",
        "run --cwd DIR --out FILE [--prompt-file FILE] [--timeout SECONDS] [--control-dir DIR] [--cgroup-root DIR] -- COMMAND [ARGS...]",
      ],
      "node-prompt": "node-prompt --node NODE --project ROOT [--prompt-file EXTRA]",
      jobs: "jobs --file JOBS.json --out-dir DIR [--concurrency N] [--repeat N] [--interval SECONDS] [--max-time SECONDS] [--stop-on-fail] [--control-dir DIR] [--cgroup-root DIR]",
      queue: [
        "queue start --dir DIR [--file JOBS.json] [--concurrency N|auto] [--max-concurrency N] [--exit-when-idle] [--cgroup-root DIR]",
        "queue add --dir DIR --file JOBS.json",
        "queue decide --dir DIR --job NAME --action after|first|drop",
        "queue hold|resume|retry --dir DIR --job NAME (running pause: Linux queue pi bwrap/none, agent, and command tasks)",
        "queue status --dir DIR",
      ],
      control: [
        "control status --dir DIR",
        "control hold --dir DIR [--job NAME]",
        "control resume --dir DIR [--job NAME]",
      ],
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
      throw cliError(
        "INVALID_ARGUMENT",
        unknownOptionMessage([...allowedValues, ...allowedFlags]),
      );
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
  const missing = names.filter((name) => !Object.hasOwn(options, name));
  if (missing.length > 0) {
    throw cliError("INVALID_ARGUMENT", missingOptionMessage(missing));
  }
}

function parseRun(argv) {
  const delimiter = argv.indexOf("--", 1);
  if (delimiter === -1) {
    const options = parseOptionPairs(argv.slice(1), PI_RUN_OPTIONS);
    requireOptions(options, ["mode", "cwd", "out"]);
    const hasKind = Object.hasOwn(options, "kind");
    const hasNode = Object.hasOwn(options, "node");
    const hasProject = Object.hasOwn(options, "project");
    if ((hasKind || hasNode) !== hasProject || (hasKind && hasNode)) {
      throw cliError(
        "INVALID_ARGUMENT",
        "kind or node must be used with project",
      );
    }
    if (hasKind) {
      requireOptions(options, ["prompt-file"]);
      if (!TASK_KINDS.includes(options.kind)) {
        throw cliError("INVALID_ARGUMENT", "kind is invalid");
      }
      if (Object.hasOwn(options, "model") || Object.hasOwn(options, "effort")) {
        throw cliError(
          "INVALID_ARGUMENT",
          "kind cannot be used with model or effort",
        );
      }
    } else if (hasNode) {
      if (!/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(options.node)) {
        throw cliError("INVALID_ARGUMENT", "node is invalid");
      }
      if (Object.hasOwn(options, "model") || Object.hasOwn(options, "effort")) {
        throw cliError(
          "INVALID_ARGUMENT",
          "node cannot be used with kind, model, effort, or command",
        );
      }
    } else {
      requireOptions(options, ["model", "prompt-file"]);
    }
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

function parseQueue(argv) {
  const subcommand = argv[1];
  if (subcommand === "start") {
    const options = parseOptionPairs(
      argv.slice(2),
      QUEUE_START_OPTIONS,
      QUEUE_START_FLAGS,
    );
    requireOptions(options, ["dir"]);
    return { command: "queue", subcommand, options };
  }
  if (subcommand === "add") {
    const options = parseOptionPairs(argv.slice(2), QUEUE_ADD_OPTIONS);
    requireOptions(options, ["dir", "file"]);
    return { command: "queue", subcommand, options };
  }
  if (subcommand === "decide") {
    const options = parseOptionPairs(argv.slice(2), QUEUE_DECIDE_OPTIONS);
    requireOptions(options, ["dir", "job", "action"]);
    return { command: "queue", subcommand, options };
  }
  if (["hold", "resume", "retry"].includes(subcommand)) {
    const options = parseOptionPairs(argv.slice(2), QUEUE_JOB_OPTIONS);
    requireOptions(options, ["dir", "job"]);
    return { command: "queue", subcommand, options };
  }
  if (subcommand === "status") {
    const options = parseOptionPairs(argv.slice(2), QUEUE_STATUS_OPTIONS);
    requireOptions(options, ["dir"]);
    return { command: "queue", subcommand, options };
  }
  throw cliError(
    "INVALID_ARGUMENT",
    unknownCommandMessage(
      ["start", "add", "decide", "hold", "resume", "retry", "status"],
      "unknown queue command",
    ),
  );
}

function parseControl(argv) {
  const subcommand = argv[1];
  if (subcommand === "status") {
    const options = parseOptionPairs(argv.slice(2), CONTROL_STATUS_OPTIONS);
    requireOptions(options, ["dir"]);
    return { command: "control", subcommand, options };
  }
  if (subcommand === "hold" || subcommand === "resume") {
    const options = parseOptionPairs(argv.slice(2), CONTROL_JOB_OPTIONS);
    requireOptions(options, ["dir"]);
    return { command: "control", subcommand, options };
  }
  throw cliError(
    "INVALID_ARGUMENT",
    unknownCommandMessage(["status", "hold", "resume"], "unknown control command"),
  );
}

function parseArguments(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    return { help: true };
  }
  if (argv[0] === "run") return parseRun(argv);
  if (argv[0] === "node-prompt") {
    const options = parseOptionPairs(argv.slice(1), NODE_PROMPT_OPTIONS);
    requireOptions(options, ["node", "project"]);
    if (!/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(options.node)) {
      throw cliError("INVALID_ARGUMENT", "node is invalid");
    }
    return { command: "node-prompt", options };
  }
  if (argv[0] === "jobs") {
    const options = parseOptionPairs(argv.slice(1), JOB_OPTIONS, JOB_FLAGS);
    requireOptions(options, ["file", "out-dir"]);
    return { command: "jobs", options };
  }
  if (argv[0] === "queue") return parseQueue(argv);
  if (argv[0] === "control") return parseControl(argv);
  throw cliError(
    "INVALID_ARGUMENT",
    unknownCommandMessage(["run", "node-prompt", "jobs", "queue", "control"]),
  );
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

function publicResult(result, out, dispatch = null) {
  const { text: _text, ...fields } = result;
  if (dispatch !== null) {
    return {
      ...fields,
      kind: dispatch.kind,
      effort: dispatch.effort,
      ...(Object.hasOwn(dispatch, "node") ? { node: dispatch.node } : {}),
      ...(Object.hasOwn(dispatch, "agent") ? { agent: dispatch.agent } : {}),
      out,
    };
  }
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
  if (Object.hasOwn(options, "cgroup-root") && !Object.hasOwn(options, "control-dir")) {
    throw cliError("INVALID_ARGUMENT", "--cgroup-root requires --control-dir");
  }
  let task;
  let dispatch = null;
  let gitDir = null;
  let prevalidatedOut = null;
  if (parsed.kind === "pi") {
    if (
      Object.hasOwn(options, "kind") ||
      Object.hasOwn(options, "node")
    ) {
      const hasNode = Object.hasOwn(options, "node");
      const extraPrompt = Object.hasOwn(options, "prompt-file")
        ? readPrompt(options["prompt-file"])
        : null;
      const taskValue = {
        ...(Object.hasOwn(options, "cli") ? { cli: options.cli } : {}),
        mode: options.mode,
        cwd: options.cwd,
        prompt: hasNode ? "prompt loaded from plan" : extraPrompt,
        timeoutSeconds: timeoutValue(options.timeout),
        ...(Object.hasOwn(options, "sandbox")
          ? { sandbox: options.sandbox }
          : {}),
      };
      const preliminary = validateKindTask(taskValue);
      prevalidatedOut = prepareOut(options.out, preliminary.cwd);
      prepareSqliteCli();
      if (hasNode) {
        const { ProjectStore } = await import("./project-store.js");
        const store = new ProjectStore(options.project);
        let plan;
        try {
          plan = store.nodeDispatch(options.node, {
            task: preliminary,
            ...(extraPrompt !== null ? { extraPrompt } : {}),
          });
        } finally {
          store.close();
        }
        ({ task, dispatch } = resolveKindTask(
          { ...preliminary, prompt: plan.prompt },
          plan.selected,
        ));
        dispatch = { ...dispatch, node: plan.node };
      } else {
        const selected = resolveTaskModel({
          project: options.project,
          kind: options.kind,
        });
        const section = globalSecuritySection(options.project, options.kind);
        const prompt = appendSecuritySection(preliminary.prompt, section);
        ({ task, dispatch } = resolveKindTask({ ...preliminary, prompt }, selected));
      }
    } else {
      task = validateTask({
        cli: options.cli ?? "pi",
        model: options.model,
        mode: options.mode,
        cwd: options.cwd,
        prompt: readPrompt(options["prompt-file"]),
        timeoutSeconds: timeoutValue(options.timeout),
        sandbox: options.sandbox ?? "bwrap",
        ...(Object.hasOwn(options, "effort") ? { effort: options.effort } : {}),
      });
    }
    if (!Object.hasOwn(task, "command") && task.sandbox === "bwrap") {
      gitDir = commonGitDir(task.cwd);
    }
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

  const out = prevalidatedOut ?? prepareOut(options.out, task.cwd);
  let result;
  if (Object.hasOwn(options, "control-dir")) {
    let resolvedCgroupRoot = null;
    if (Object.hasOwn(options, "cgroup-root")) {
      const cgroupInfo = await assertCgroupRoot(options["cgroup-root"], [
        task.cwd,
        out,
        options["control-dir"],
      ]);
      resolvedCgroupRoot = cgroupInfo.rootDir;
    }
    assertControlDirPaths(options["control-dir"], [task.cwd, out]);
    const warningSink = (message) => {
      if (typeof deps.writeWarning === "function") {
        deps.writeWarning(`${message}\n`);
      } else {
        process.stderr.write(`${message}\n`);
      }
    };
    const controlled = deps.runControlledWorker ?? runControlledWorker;
    result = await controlled(
      task,
      { gitDir },
      {
        controlDir: options["control-dir"],
        ...(resolvedCgroupRoot !== null
          ? { cgroupRoot: resolvedCgroupRoot }
          : {}),
        onPauseWarning: warningSink,
      },
    );
  } else {
    const worker = deps.runWorker ?? runWorker;
    result = await worker(task, { gitDir });
  }
  if (!result.ok) {
    return { result: publicResult(result, out, dispatch), exitCode: 2 };
  }
  try {
    writeFileSync(out, result.text, { encoding: "utf8", flag: "wx", mode: 0o600 });
    chmodSync(out, 0o600);
  } catch {
    throw cliError("INVALID_ARGUMENT", "out could not be written");
  }
  return { result: publicResult(result, out, dispatch), exitCode: 0 };
}

async function runNodePrompt(parsed) {
  const options = parsed.options;
  const extraPrompt = Object.hasOwn(options, "prompt-file")
    ? readPrompt(options["prompt-file"])
    : null;
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  const store = new ProjectStore(options.project);
  try {
    const plan = store.nodeDispatch(options.node, {
      ...(extraPrompt !== null ? { extraPrompt } : {}),
    });
    return { result: plan.prompt, exitCode: 0, raw: true };
  } finally {
    store.close();
  }
}

async function runMany(parsed, deps) {
  const options = parsed.options;
  if (Object.hasOwn(options, "cgroup-root") && !Object.hasOwn(options, "control-dir")) {
    throw cliError("INVALID_ARGUMENT", "--cgroup-root requires --control-dir");
  }
  const source = readJobsDocument(options.file);
  const jobs = validateJobs(source.value, { baseDir: source.baseDir });
  const prompts = new Map(jobs.jobs.map((job) => {
    if (Object.hasOwn(job, "prompt")) return [job.name, job.prompt ?? ""];
    if (!Object.hasOwn(job, "promptFile")) return [job.name, ""];
    try {
      return [job.name, readPrompt(job.promptFile)];
    } catch {
      return [job.name, ""];
    }
  }));
  const jobsByName = new Map(jobs.jobs.map((job) => [job.name, job]));
  const recorder = createUsageRunRecorder(deps);
  const runner = deps.runJobs ?? runJobs;
  const hasControlDir = Object.hasOwn(options, "control-dir");
  const warningSink = (message) => {
    if (typeof deps.writeWarning === "function") {
      deps.writeWarning(`${message}\n`);
    } else {
      process.stderr.write(`${message}\n`);
    }
  };
  let result;
  try {
    result = await runner(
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
        onResult: async (entry) => {
        if (typeof deps.writeLine === "function") await deps.writeLine(entry);
        const job = jobsByName.get(entry.name) ?? {};
        await recorder.record({
          ts: new Date().toISOString(),
          kind: entry.kind ?? null,
          via: Object.hasOwn(entry, "agent")
            ? "agent"
            : Object.hasOwn(job, "command") ? "command" : "pi",
          model: entry.model ?? null,
          effort: entry.effort ?? null,
          mode: job.mode ?? null,
          node: entry.node ?? null,
          project: job.project ?? null,
          ok: entry.ok === true,
          reason: entry.reason ?? null,
          exit_code: entry.exitCode ?? null,
          signal: entry.signal ?? null,
          duration_ms: entry.durationMs ?? 0,
          input_tokens: entry.usage?.input ?? null,
          output_tokens: entry.usage?.output ?? null,
          cost: entry.usage?.cost ?? null,
          prompt: prompts.get(entry.name) ?? "",
          output: outputSnapshot(entry.out),
          source: "jobs",
          job_name: entry.name,
          });
        },
        signal: deps.signal ?? null,
        ...(hasControlDir
          ? {
              controlDir: options["control-dir"],
              ...(Object.hasOwn(options, "cgroup-root")
                ? { cgroupRoot: options["cgroup-root"] }
                : {}),
              onPauseWarning: warningSink,
            }
          : {}),
      },
      {
        ...(typeof deps.runWorker === "function" ? { runWorker: deps.runWorker } : {}),
        ...(typeof deps.now === "function" ? { now: deps.now } : {}),
        ...(typeof deps.sleep === "function" ? { sleep: deps.sleep } : {}),
      },
    );
  } finally {
    await recorder.close();
  }
  const summary = result.summary;
  const exitCode = summary.failed > 0 || summary.stoppedBy === "signal" ? 2 : 0;
  return { result, exitCode };
}

async function runQueueCommand(parsed, deps) {
  const { subcommand, options } = parsed;
  if (subcommand === "status") {
    const status = (deps.queueStatus ?? queueStatus)(options.dir);
    return { result: status, exitCode: 0 };
  }
  if (subcommand === "add") {
    const source = readJobsDocument(options.file);
    const jobs = validateQueueJobs(source.value, { baseDir: source.baseDir });
    const result = await (deps.addQueueJobs ?? addQueueJobs)(
      options.dir,
      jobs,
      { baseDir: "/" },
    );
    return { result, exitCode: 0 };
  }
  if (subcommand === "decide") {
    if (!["after", "first", "drop"].includes(options.action)) {
      throw cliError("INVALID_ARGUMENT", "decision action is invalid");
    }
    const result = await (deps.decideQueueJob ?? decideQueueJob)(
      options.dir,
      options.job,
      options.action,
    );
    return { result, exitCode: 0 };
  }
  if (subcommand === "hold") {
    const result = await (deps.holdQueueJob ?? holdQueueJob)(options.dir, options.job);
    return { result, exitCode: 0 };
  }
  if (subcommand === "resume") {
    const result = await (deps.resumeQueueJob ?? resumeQueueJob)(options.dir, options.job);
    return { result, exitCode: 0 };
  }
  if (subcommand === "retry") {
    const result = await (deps.retryQueueJob ?? retryQueueJob)(options.dir, options.job);
    return { result, exitCode: 0 };
  }

  let jobs = null;
  if (Object.hasOwn(options, "file")) {
    const source = readJobsDocument(options.file);
    jobs = validateQueueJobs(source.value, { baseDir: source.baseDir });
  }
  const automatic = options.concurrency === "auto";
  if (!automatic && Object.hasOwn(options, "max-concurrency")) {
    throw cliError(
      "INVALID_ARGUMENT",
      "max-concurrency requires --concurrency auto",
    );
  }
  const concurrency = automatic
    ? "auto"
    : integerValue(options.concurrency, 1, "concurrency", { positive: true });
  const maxConcurrency = automatic
    ? integerValue(options["max-concurrency"], 8, "max-concurrency", {
        positive: true,
      })
    : null;
  if (maxConcurrency !== null && maxConcurrency > 64) {
    throw cliError("INVALID_ARGUMENT", "max-concurrency is invalid");
  }

  const runner = deps.runQueue ?? runQueue;
  const recorder = createUsageRunRecorder(deps);
  const runOptions = {
    dir: options.dir,
    jobs,
    concurrency,
    exitWhenIdle: options["exit-when-idle"] === true,
    onState:
      typeof deps.writeLine === "function"
        ? (entry) => deps.writeLine(entry)
        : null,
    signal: deps.signal ?? null,
    ...(recorder.enabled
      ? {
          onJobResult: (entry) => recorder.record({
            ts: new Date().toISOString(),
            kind: entry.kind ?? null,
            via: Object.hasOwn(entry, "agent")
              ? "agent"
              : entry.model === null ? "command" : "pi",
            model: entry.model ?? null,
            effort: entry.effort ?? null,
            mode: entry.mode ?? null,
            node: entry.node ?? null,
            project: null,
            ok: entry.ok === true,
            reason: entry.reason ?? null,
            exit_code: entry.exitCode ?? null,
            signal: entry.signal ?? null,
            duration_ms: entry.durationMs ?? 0,
            input_tokens: entry.usage?.input ?? null,
            output_tokens: entry.usage?.output ?? null,
            cost: entry.usage?.cost ?? null,
            prompt: entry.prompt ?? "",
            output: entry.out ?? "",
            source: "queue",
            job_name: entry.name,
          }),
        }
      : {}),
    ...(Object.hasOwn(options, "cgroup-root")
      ? { cgroupRoot: options["cgroup-root"] }
      : {}),
  };
  if (deps.runQueue === undefined) {
    runOptions.onPauseWarning = (names) => {
      const line = `Paused jobs: ${names.join(", ")}; resume or press Ctrl-C again.\n`;
      if (typeof deps.writeWarning === "function") {
        deps.writeWarning(line);
      } else {
        process.stderr.write(line);
      }
    };
  }
  if (automatic) runOptions.maxConcurrency = maxConcurrency;
  let outcome;
  try {
    outcome = await runner(
      runOptions,
      {
        ...(typeof deps.runWorker === "function" ? { runWorker: deps.runWorker } : {}),
        ...(typeof deps.readMachine === "function"
          ? { readMachine: deps.readMachine }
          : {}),
        ...(typeof deps.now === "function" ? { now: deps.now } : {}),
        ...(typeof deps.sleep === "function" ? { sleep: deps.sleep } : {}),
      },
    );
  } finally {
    await recorder.close();
  }
  return {
    result: outcome.status,
    exitCode: outcome.exitCode,
    streamOnly: typeof deps.writeLine === "function",
  };
}

function outputPrefix(path) {
  if (typeof path !== "string") return "";
  let descriptor;
  try {
    descriptor = openSync(path, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, length).toString("utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function outputSnapshot(path) {
  try {
    return outputPrefix(path);
  } catch {
    return "";
  }
}

function usageWarning(deps) {
  const line = `${JSON.stringify({
    warning: {
      code: "USAGE_LOG_FAILED",
      message: "usage log disabled after logging failure",
    },
  })}\n`;
  try {
    if (typeof deps.writeWarning === "function") deps.writeWarning(line);
    else process.stderr.write(line);
  } catch {}
}

function createUsageRunRecorder(deps) {
  const env = deps.env ?? process.env;
  const enabled = deps.usageLog !== undefined || env.PM_SKILL_USAGE_LOG !== "0";
  let log = null;
  let failed = false;

  function disable() {
    if (failed) return;
    failed = true;
    try {
      log?.close();
    } catch {}
    log = null;
    usageWarning(deps);
  }

  return {
    enabled,
    async record(entry) {
      if (!enabled || failed) return;
      try {
        log ??= deps.usageLog ?? openUsageLog({ env });
        log.recordRun(entry);
      } catch {
        disable();
      }
    },
    async close() {
      if (log === null) return;
      try {
        log.close();
        log = null;
      } catch {
        disable();
      }
    },
  };
}

// The prompt is read before the dispatch starts, so the log shows what the worker consumed.
function promptSnapshot(parsed) {
  if (!Object.hasOwn(parsed.options, "prompt-file")) return "";
  try {
    return readPrompt(parsed.options["prompt-file"]);
  } catch {
    return "";
  }
}

function runEntry(parsed, outcome, prompt) {
  const result = outcome.result;
  const options = parsed.options;
  const via = parsed.kind === "command"
    ? "command"
    : Object.hasOwn(result, "agent") ? "agent" : "pi";
  return {
    ts: new Date().toISOString(),
    kind: result.kind ?? options.kind ?? null,
    via,
    model: result.model ?? null,
    effort: result.effort ?? options.effort ?? null,
    mode: options.mode ?? null,
    node: result.node ?? options.node ?? null,
    project: options.project ?? null,
    ok: result.ok === true,
    reason: result.reason ?? null,
    exit_code: result.exitCode ?? null,
    signal: result.signal ?? null,
    duration_ms: result.durationMs ?? 0,
    input_tokens: result.usage?.input ?? null,
    output_tokens: result.usage?.output ?? null,
    cost: result.usage?.cost ?? null,
    prompt,
    output: outcome.exitCode === 0 ? outputPrefix(result.out) : "",
    source: "run",
    job_name: null,
  };
}

async function recordRun(parsed, outcome, prompt, deps) {
  const env = deps.env ?? process.env;
  if (deps.usageLog === undefined && env.PM_SKILL_USAGE_LOG === "0") return;
  let log = null;
  try {
    log = deps.usageLog ?? openUsageLog({ env });
    log.recordRun(runEntry(parsed, outcome, prompt));
    log.close();
  } catch {
    try {
      log?.close();
    } catch {}
    usageWarning(deps);
  }
}

async function runControlCommand(parsed, deps) {
  const { subcommand, options } = parsed;
  if (subcommand === "status") {
    const status = (deps.controlStatus ?? controlStatus)(options.dir);
    return { result: status, exitCode: 0 };
  }
  const jobOptions = Object.hasOwn(options, "job") ? { job: options.job } : {};
  if (subcommand === "hold") {
    const result = await (deps.holdControlledJob ?? holdControlledJob)(
      options.dir,
      jobOptions,
    );
    return { result, exitCode: 0 };
  }
  const result = await (deps.resumeControlledJob ?? resumeControlledJob)(
    options.dir,
    jobOptions,
  );
  return { result, exitCode: 0 };
}

export async function run(argv, deps = {}) {
  const parsed = parseArguments(argv);
  if (parsed.help) return { result: helpPayload(), exitCode: 0 };
  if (parsed.command === "run") {
    const prompt = promptSnapshot(parsed);
    const outcome = await runOne(parsed, deps);
    const recordUsage = () => recordRun(parsed, outcome, prompt, deps);
    // The CLI prints the result first, then logs, so a locked usage DB cannot delay it.
    if (deps.deferUsageLog === true) return { ...outcome, recordUsage };
    await recordUsage();
    return outcome;
  }
  if (parsed.command === "node-prompt") return runNodePrompt(parsed);
  if (parsed.command === "jobs") return runMany(parsed, deps);
  if (parsed.command === "control") return runControlCommand(parsed, deps);
  return runQueueCommand(parsed, deps);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message =
    typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

function createQueueLineWriter(stream) {
  let closed = false;

  function handleError(error) {
    if (error?.code === "EPIPE") closed = true;
  }

  function writeLine(entry) {
    if (closed) return undefined;
    const line = `${JSON.stringify(entry)}\n`;
    return new Promise((resolvePromise, reject) => {
      const finish = (error) => {
        if (error?.code === "EPIPE") {
          closed = true;
          resolvePromise();
        } else if (error) {
          reject(error);
        } else {
          resolvePromise();
        }
      };
      try {
        stream.write(line, finish);
      } catch (error) {
        finish(error);
      }
    });
  }

  stream.on("error", handleError);
  return {
    writeLine,
    dispose() {
      stream.removeListener("error", handleError);
    },
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const argv = process.argv.slice(2);
  const queueWriter =
    argv[0] === "queue" && argv[1] === "start"
      ? createQueueLineWriter(process.stdout)
      : null;
  try {
    const outcome = await run(argv, {
      deferUsageLog: true,
      writeLine:
        queueWriter?.writeLine ??
        ((entry) => process.stdout.write(`${JSON.stringify(entry)}\n`)),
    });
    if (!outcome.streamOnly) {
      const text = outcome.raw === true
        ? outcome.result
        : `${JSON.stringify(outcome.result)}\n`;
      await new Promise((resolvePromise) => {
        process.stdout.write(text, () => resolvePromise());
      });
    }
    process.exitCode = outcome.exitCode;
    if (typeof outcome.recordUsage === "function") await outcome.recordUsage();
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  } finally {
    queueWriter?.dispose();
  }
}
