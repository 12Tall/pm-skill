import { invalidKeysMessage } from "./key-errors.js";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  agentPromptIndexOf,
  assertAgentModeSupported,
  assertAgentSandboxSupported,
  assertKindHeadless,
  commonGitDir,
  markAgentPromptIndex,
  materializeKindTask,
  runWorker as defaultRunWorker,
  validateKindTask,
  validateTask,
} from "./headless.js";
import {
  assertControlDirPaths,
  createRunController,
  runHostedWorker,
} from "./run-control.js";
import { prepareSqliteCli } from "./sqlite-cli.js";
import { appendNodePrompt, appendSecuritySection, globalSecuritySection } from "./node-dispatch.js";
import { TASK_KINDS, resolveTaskModel } from "./task-models.js";
import { assertCgroupRoot } from "./cgroup-freeze.js";

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const JOB_KEYS = [
  "name",
  "cli",
  "model",
  "effort",
  "kind",
  "node",
  "project",
  "mode",
  "cwd",
  "prompt",
  "promptFile",
  "timeoutSeconds",
  "sandbox",
  "command",
];
const RUN_OPTION_KEYS = [
  "outDir",
  "concurrency",
  "repeat",
  "intervalSeconds",
  "maxTimeSeconds",
  "stopOnFail",
  "onResult",
  "signal",
  "controlDir",
  "cgroupRoot",
  "onPauseWarning",
];
const DEP_KEYS = ["runWorker", "now", "sleep"];
const MAX_TIMER_SECONDS = 2_147_483;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function plainDataObject(value, allowed, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      !allowed.includes(key) ||
      !descriptor?.enumerable ||
      !("value" in descriptor)
    ) {
      throw invalid(invalidKeysMessage(name, keys, [], allowed));
    }
  }
  return value;
}

function denseArray(value, name) {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid(`${name} must be a non-empty array`);
  }
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} must be a dense array`);
    }
    result.push(descriptor.value);
  }
  if (Reflect.ownKeys(value).length !== value.length + 1) {
    throw invalid(`${name} must be a dense array`);
  }
  return result;
}

function existingDirectory(value, name) {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw invalid(`${name} must be an absolute path`);
  }
  try {
    const path = realpathSync(value);
    if (!statSync(path).isDirectory()) throw new Error("not a directory");
    return path;
  } catch {
    throw invalid(`${name} must be an existing directory`);
  }
}

function isAbortSignal(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.aborted === "boolean" &&
    typeof value.addEventListener === "function" &&
    typeof value.removeEventListener === "function"
  );
}

function resolveJobPath(baseDir, value) {
  if (typeof value !== "string") return value;
  return isAbsolute(value) ? value : resolve(baseDir, value);
}

export function validateJobs(value, optionsValue) {
  const options = plainDataObject(optionsValue, ["baseDir"], "jobs options");
  if (!Object.hasOwn(options, "baseDir")) {
    throw invalid("jobs options.baseDir is required");
  }
  const baseDir = existingDirectory(options.baseDir, "jobs options.baseDir");
  const document = plainDataObject(value, ["jobs"], "jobs document");
  if (!Object.hasOwn(document, "jobs")) {
    throw invalid("jobs document.jobs is required");
  }

  const names = new Set();
  const jobs = denseArray(document.jobs, "jobs document.jobs").map((entry) => {
    const job = plainDataObject(entry, JOB_KEYS, "job");
    if (!Object.hasOwn(job, "name") || !NAME_PATTERN.test(job.name)) {
      throw invalid("job.name is invalid");
    }
    if (names.has(job.name)) throw invalid("job.name must be unique");
    names.add(job.name);

    const hasPrompt = Object.hasOwn(job, "prompt");
    const hasPromptFile = Object.hasOwn(job, "promptFile");
    if (hasPrompt && hasPromptFile) {
      throw invalid("job.prompt and job.promptFile cannot both be used");
    }

    let promptFile = null;
    if (hasPromptFile) {
      if (
        typeof job.promptFile !== "string" ||
        job.promptFile.trim().length === 0 ||
        job.promptFile.includes("\0")
      ) {
        throw invalid("job.promptFile is invalid");
      }
      promptFile = resolveJobPath(baseDir, job.promptFile);
    }

    const hasKind = Object.hasOwn(job, "kind");
    const hasNode = Object.hasOwn(job, "node");
    const hasProject = Object.hasOwn(job, "project");
    if ((hasKind || hasNode) !== hasProject || (hasKind && hasNode)) {
      throw invalid("job kind or node must be used with project");
    }
    if (hasProject) {
      if (typeof job.project !== "string" || !isAbsolute(job.project)) {
        throw invalid("job.project must be an absolute path");
      }
    }
    if (hasKind) {
      if (!TASK_KINDS.includes(job.kind)) throw invalid("job.kind is invalid");
      if (
        Object.hasOwn(job, "command") ||
        Object.hasOwn(job, "model") ||
        Object.hasOwn(job, "effort")
      ) {
        throw invalid("job.kind cannot be used with model, effort, or command");
      }
    }
    if (hasNode) {
      if (
        typeof job.node !== "string" ||
        !/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(job.node)
      ) {
        throw invalid("job.node is invalid");
      }
      if (
        Object.hasOwn(job, "command") ||
        Object.hasOwn(job, "model") ||
        Object.hasOwn(job, "effort")
      ) {
        throw invalid("job.node cannot be used with kind, model, effort, or command");
      }
    }

    const taskValue = {};
    for (const key of JOB_KEYS) {
      if (
        key === "name" ||
        key === "promptFile" ||
        key === "kind" ||
        key === "node" ||
        key === "project" ||
        !Object.hasOwn(job, key)
      ) {
        continue;
      }
      taskValue[key] = job[key];
    }
    taskValue.cwd = resolveJobPath(baseDir, taskValue.cwd);
    if (hasPromptFile || (hasNode && !hasPrompt)) {
      taskValue.prompt = "prompt loaded from plan";
    }
    const task = hasKind || hasNode
      ? validateKindTask(taskValue)
      : validateTask(taskValue);
    const dispatch = hasKind
      ? { kind: job.kind, project: job.project }
      : hasNode
        ? { node: job.node, project: job.project }
        : {};
    if (hasPromptFile || (hasNode && !hasPrompt)) {
      const { prompt: _prompt, ...withoutPrompt } = task;
      return {
        name: job.name,
        ...withoutPrompt,
        ...dispatch,
        ...(hasPromptFile ? { promptFile } : {}),
      };
    }
    return { name: job.name, ...task, ...dispatch };
  });

  return { jobs };
}

function nodeTaskForDispatch(job) {
  const source = { ...job, prompt: "prompt loaded from plan" };
  delete source.name;
  delete source.kind;
  delete source.node;
  delete source.project;
  delete source.promptFile;
  delete source.writes;
  return validateKindTask(source);
}

async function prepareNodePlans(jobs) {
  const nodeJobs = jobs.filter((job) => Object.hasOwn(job, "node"));
  if (nodeJobs.length === 0) return new Map();
  prepareSqliteCli();
  const { ProjectStore } = await import("./project-store.js");
  const plans = new Map();
  for (const job of nodeJobs) {
    const store = new ProjectStore(job.project);
    try {
      plans.set(
        job.name,
        store.nodeDispatch(job.node, {
          task: nodeTaskForDispatch(job),
          ...(Object.hasOwn(job, "prompt")
            ? { extraPrompt: job.prompt }
            : {}),
        }),
      );
    } finally {
      store.close();
    }
  }
  return plans;
}

export function resolveJobsTaskModels(jobs, nodePlans = new Map()) {
  const plans = jobs.map((job) => ({
    job,
    selected: Object.hasOwn(job, "node")
      ? (nodePlans.get(job.name)?.selected ?? null)
      : null,
  }));
  if (plans.some(({ job }) => Object.hasOwn(job, "kind"))) prepareSqliteCli();

  for (const plan of plans) {
    if (Object.hasOwn(plan.job, "kind")) {
      plan.selected = resolveTaskModel({
        project: plan.job.project,
        kind: plan.job.kind,
      });
    }
    if (Object.hasOwn(plan.job, "node") && plan.selected === null) {
      throw invalid("node dispatch plan is missing");
    }
  }
  for (const { job, selected } of plans) {
    if (selected !== null && !Object.hasOwn(job, "node")) {
      assertKindHeadless(job, selected);
    }
  }
  for (const { job, selected } of plans) {
    if (selected !== null && !Object.hasOwn(job, "node")) {
      assertAgentModeSupported(job, selected);
    }
  }
  for (const { job, selected } of plans) {
    if (selected !== null && !Object.hasOwn(job, "node")) {
      assertAgentSandboxSupported(job, selected);
    }
  }

  return plans.map(({ job, selected }) => {
    if (selected === null) {
      return {
        ...job,
        ...(Object.hasOwn(job, "command") ? { command: [...job.command] } : {}),
      };
    }
    const nodePlan = Object.hasOwn(job, "node") ? nodePlans.get(job.name) : null;
    const source = { ...job };
    delete source.name;
    delete source.kind;
    delete source.node;
    delete source.project;
    delete source.promptFile;
    delete source.writes;
    const promptFile = Object.hasOwn(job, "promptFile") ? job.promptFile : null;
    const securitySection = nodePlan === null ? globalSecuritySection(job.project, job.kind) : "";
    source.prompt = nodePlan?.prompt ?? (promptFile !== null
      ? "prompt loaded from file"
      : appendSecuritySection(source.prompt, securitySection));
    const materialized = materializeKindTask(source, selected);
    const resolved = {
      name: job.name,
      ...materialized.task,
      kind: materialized.dispatch.kind,
      effort: materialized.dispatch.effort,
      ...(nodePlan !== null ? { node: job.node } : {}),
      ...(Object.hasOwn(materialized.dispatch, "agent")
        ? {
            agent: materialized.dispatch.agent,
            promptIndex: materialized.promptIndex,
          }
        : {}),
      ...(promptFile !== null ? { promptFile } : {}),
      ...(securitySection && promptFile !== null ? { securitySection } : {}),
      ...(nodePlan !== null && promptFile !== null
        ? { nodePrompt: nodePlan.prompt }
        : {}),
      ...(Object.hasOwn(job, "writes") ? { writes: [...job.writes] } : {}),
    };
    if (promptFile !== null) delete resolved.prompt;
    return resolved;
  });
}

function nonNegativeInteger(value, fallback, name) {
  const result = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(result) || result < 0) {
    throw invalid(`${name} is invalid`);
  }
  return result;
}

function secondsValue(value, fallback, name, { nullable = false } = {}) {
  if (value === undefined) return fallback;
  if (nullable && value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_TIMER_SECONDS
  ) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function validateRunOptions(value) {
  const options = plainDataObject(value, RUN_OPTION_KEYS, "jobs run options");
  if (!Object.hasOwn(options, "outDir")) {
    throw invalid("jobs run options.outDir is required");
  }
  if (typeof options.outDir !== "string" || options.outDir.trim().length === 0) {
    throw invalid("jobs run options.outDir is invalid");
  }
  const concurrency = nonNegativeInteger(
    options.concurrency,
    1,
    "jobs run options.concurrency",
  );
  if (concurrency < 1) throw invalid("jobs run options.concurrency is invalid");
  const repeat = nonNegativeInteger(options.repeat, 1, "jobs run options.repeat");
  const intervalSeconds = secondsValue(
    options.intervalSeconds,
    0,
    "jobs run options.intervalSeconds",
  );
  const maxTimeSeconds = secondsValue(
    options.maxTimeSeconds,
    null,
    "jobs run options.maxTimeSeconds",
    { nullable: true },
  );
  const stopOnFail = options.stopOnFail ?? false;
  if (typeof stopOnFail !== "boolean") {
    throw invalid("jobs run options.stopOnFail is invalid");
  }
  const onResult = options.onResult ?? null;
  if (onResult !== null && typeof onResult !== "function") {
    throw invalid("jobs run options.onResult is invalid");
  }
  const signal = options.signal ?? null;
  if (signal !== null && !isAbortSignal(signal)) {
    throw invalid("jobs run options.signal is invalid");
  }
  const controlDir = options.controlDir ?? null;
  if (
    controlDir !== null &&
    (typeof controlDir !== "string" ||
      controlDir.trim().length === 0 ||
      controlDir.includes("\0"))
  ) {
    throw invalid("jobs run options.controlDir is invalid");
  }
  const cgroupRoot = options.cgroupRoot ?? null;
  if (cgroupRoot !== null && (typeof cgroupRoot !== "string" || cgroupRoot.trim() === "" || cgroupRoot.includes("\0"))) {
    throw invalid("jobs run options.cgroupRoot is invalid");
  }
  if (cgroupRoot !== null && controlDir === null) throw invalid("cgroupRoot requires controlDir");
  const onPauseWarning = options.onPauseWarning ?? null;
  if (onPauseWarning !== null && typeof onPauseWarning !== "function") {
    throw invalid("jobs run options.onPauseWarning is invalid");
  }
  return {
    outDir: options.outDir,
    concurrency,
    repeat,
    intervalSeconds,
    maxTimeSeconds,
    stopOnFail,
    onResult,
    signal,
    controlDir,
    cgroupRoot,
    onPauseWarning,
  };
}

function defaultSleep(milliseconds, options = {}) {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolvePromise, rejectPromise) => {
    const signal = options.signal ?? null;
    let timer = null;
    const abort = () => {
      if (timer !== null) clearTimeout(timer);
      const error = new Error("sleep stopped");
      error.name = "AbortError";
      rejectPromise(error);
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolvePromise();
    }, milliseconds);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function validateDeps(value) {
  const deps = plainDataObject(value, DEP_KEYS, "jobs deps");
  for (const key of Reflect.ownKeys(deps)) {
    if (typeof deps[key] !== "function") {
      throw invalid(`jobs deps.${key} must be a function`);
    }
  }
  return {
    runWorker: deps.runWorker ?? defaultRunWorker,
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? defaultSleep,
  };
}

function clockMilliseconds(now) {
  const value = now();
  const milliseconds = value instanceof Date ? value.getTime() : value;
  if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds)) {
    throw invalid("jobs clock returned an invalid time");
  }
  return milliseconds;
}

function prospectiveDirectory(path) {
  const absolute = resolve(path);
  let parent;
  try {
    parent = realpathSync(dirname(absolute));
  } catch {
    throw invalid("out-dir parent must be an existing directory");
  }
  return join(parent, basename(absolute));
}

function prepareOutDirectory(path, jobs) {
  const outDir = prospectiveDirectory(path);
  try {
    lstatSync(outDir);
    throw invalid("out-dir already exists");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  for (const job of jobs) {
    const relation = relative(job.cwd, outDir);
    if (relation === "" || (!relation.startsWith("..") && !isAbsolute(relation))) {
      throw invalid("out-dir must be outside every job cwd");
    }
  }
  return outDir;
}

function openResults(path) {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o600,
    );
    chmodSync(path, 0o600);
    return fd;
  } catch {
    if (fd !== undefined) closeSync(fd);
    throw invalid("results file could not be created");
  }
}

function readPromptFile(path) {
  try {
    const bytes = readFileSync(path);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function combinePromptFile(job, prompt) {
  return Object.hasOwn(job, "nodePrompt")
    ? appendNodePrompt(job.nodePrompt, prompt)
    : appendSecuritySection(prompt, job.securitySection);
}

function preflightPromptFiles(jobs) {
  for (const job of jobs) {
    if (!Object.hasOwn(job, "nodePrompt") && !Object.hasOwn(job, "securitySection")) continue;
    const prompt = readPromptFile(job.promptFile);
    if (prompt !== null) combinePromptFile(job, prompt);
  }
}

function validAgentPrompt(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !value.includes("\0") &&
    Buffer.byteLength(value, "utf8") <= 100000
  );
}

function zeroUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function failedResult(reason, durationMs = 0) {
  return {
    ok: false,
    reason,
    text: "",
    stderr: "",
    exitCode: null,
    signal: null,
    durationMs,
    model: null,
    usage: zeroUsage(),
    turns: 0,
  };
}

function thrownReason(error) {
  if (typeof error?.code === "string" && error.code.length > 0) {
    return error.code.toLowerCase();
  }
  return "worker_error";
}

function materializeTask(job) {
  const promptIndex = Object.hasOwn(job, "promptIndex")
    ? job.promptIndex
    : null;
  const task = { ...job };
  delete task.name;
  delete task.kind;
  delete task.node;
  delete task.project;
  delete task.agent;
  delete task.promptIndex;
  delete task.nodePrompt;
  delete task.securitySection;
  if (Object.hasOwn(task, "command")) {
    task.command = [...task.command];
    if (Object.hasOwn(job, "agent")) delete task.effort;
  }
  if (Object.hasOwn(job, "promptFile")) {
    delete task.promptFile;
    const prompt = readPromptFile(job.promptFile);
    if (prompt === null) return { task: null, reason: "prompt_unreadable" };
    try {
      task.prompt = combinePromptFile(job, prompt);
    } catch {
      return { task: null, reason: "invalid_task" };
    }
  }
  if (Object.hasOwn(job, "agent") && !validAgentPrompt(task.prompt)) {
    return { task: null, reason: "invalid_task" };
  }
  try {
    const checked = validateTask(task);
    return {
      task:
        promptIndex === null
          ? checked
          : markAgentPromptIndex(checked, promptIndex),
      reason: null,
    };
  } catch {
    return { task: null, reason: "invalid_task" };
  }
}

function stdoutMetadata(result, isCommand) {
  const stdoutBytes = Number.isSafeInteger(result.stdoutBytes) && result.stdoutBytes >= 0
    ? result.stdoutBytes
    : null;
  const stdoutTruncated = typeof result.stdoutTruncated === "boolean"
    ? result.stdoutTruncated
    : null;
  if (isCommand) {
    return {
      stdoutBytes: stdoutBytes ?? 0,
      stdoutTruncated: stdoutTruncated ?? false,
    };
  }
  return {
    ...(stdoutBytes === null ? {} : { stdoutBytes }),
    ...(stdoutTruncated === null ? {} : { stdoutTruncated }),
  };
}

function publicResult(round, job, result, out) {
  const visible = {
    round,
    name: job.name,
    ok: result.ok === true,
    reason: result.reason ?? null,
    exitCode: result.exitCode ?? null,
    signal: result.signal ?? null,
    durationMs:
      typeof result.durationMs === "number" && Number.isFinite(result.durationMs)
        ? Math.max(0, result.durationMs)
        : 0,
    model: typeof result.model === "string" ? result.model : null,
    ...stdoutMetadata(result, Object.hasOwn(job, "command")),
    usage:
      result.usage !== null && typeof result.usage === "object"
        ? {
            input: Number.isFinite(result.usage.input) ? result.usage.input : 0,
            output: Number.isFinite(result.usage.output) ? result.usage.output : 0,
            cacheRead: Number.isFinite(result.usage.cacheRead) ? result.usage.cacheRead : 0,
            cacheWrite: Number.isFinite(result.usage.cacheWrite) ? result.usage.cacheWrite : 0,
            cost: Number.isFinite(result.usage.cost) ? result.usage.cost : 0,
          }
        : zeroUsage(),
  };
  if (Object.hasOwn(job, "kind")) {
    visible.kind = job.kind;
    visible.effort = job.effort;
    if (Object.hasOwn(job, "node")) visible.node = job.node;
    if (Object.hasOwn(job, "agent")) visible.agent = job.agent;
  }
  visible.out = out;
  return visible;
}

export async function runJobs(jobsValue, optionsValue, depsValue = {}) {
  const document = Array.isArray(jobsValue) ? { jobs: jobsValue } : jobsValue;
  const checked = validateJobs(document, { baseDir: "/" });
  const options = validateRunOptions(optionsValue);
  const outDir = prepareOutDirectory(options.outDir, checked.jobs);
  const nodePlans = await prepareNodePlans(checked.jobs);
  const normalized = { jobs: resolveJobsTaskModels(checked.jobs, nodePlans) };
  preflightPromptFiles(normalized.jobs);
  const deps = validateDeps(depsValue);
  const gitDirs = new Map(
    normalized.jobs.map((job) => [
      job.name,
      !Object.hasOwn(job, "command") && job.sandbox === "bwrap"
        ? commonGitDir(job.cwd)
        : null,
    ]),
  );

  let resolvedCgroupRoot = null;
  if (options.cgroupRoot !== null) {
    const cgroupInfo = await assertCgroupRoot(options.cgroupRoot, [
      outDir,
      options.controlDir,
      ...normalized.jobs.map((job) => job.cwd),
    ]);
    resolvedCgroupRoot = cgroupInfo.rootDir;
  }
  const effectiveOptions =
    resolvedCgroupRoot !== null
      ? { ...options, cgroupRoot: resolvedCgroupRoot }
      : options;
  if (options.controlDir !== null) {
    return runControlledJobs(
      normalized.jobs,
      effectiveOptions,
      deps,
      depsValue,
      outDir,
      gitDirs,
    );
  }

  const startedAt = clockMilliseconds(deps.now);
  const deadline = options.maxTimeSeconds === null
    ? null
    : startedAt + options.maxTimeSeconds * 1000;
  mkdirSync(outDir, { mode: 0o700 });
  chmodSync(outDir, 0o700);
  const resultsFd = openResults(join(outDir, "results.jsonl"));
  const activeControllers = new Set();
  let waitController = null;
  let deadlineController = null;
  let deadlineFinished = false;
  let stoppedBy = null;
  let completed = 0;
  let failed = 0;
  let rounds = 0;

  function requestStop(reason, abortRunning) {
    if (stoppedBy === null) stoppedBy = reason;
    if (abortRunning) {
      for (const controller of activeControllers) controller.abort();
    }
    waitController?.abort();
  }

  function checkDeadline() {
    if (deadline !== null && clockMilliseconds(deps.now) >= deadline) {
      requestStop("max-time", true);
    }
  }

  const hostSignal = () => requestStop("signal", true);
  const externalSignal = () => requestStop("signal", true);
  process.on("SIGINT", hostSignal);
  process.on("SIGTERM", hostSignal);
  options.signal?.addEventListener("abort", externalSignal, { once: true });
  if (options.signal?.aborted) externalSignal();

  if (deadline !== null && stoppedBy === null) {
    const remaining = options.maxTimeSeconds * 1000;
    if (remaining === 0) {
      requestStop("max-time", true);
    } else {
      deadlineController = new AbortController();
      Promise.resolve()
        .then(() => deps.sleep(remaining, { signal: deadlineController.signal }))
        .then(() => {
          if (!deadlineFinished && !deadlineController.signal.aborted) {
            requestStop("max-time", true);
          }
        })
        .catch((error) => {
          if (!deadlineController.signal.aborted && error?.name !== "AbortError") {
            requestStop("max-time", true);
          }
        });
    }
  }

  async function waitBetweenRounds() {
    if (options.intervalSeconds <= 0 || stoppedBy !== null) return;
    waitController = new AbortController();
    try {
      await deps.sleep(options.intervalSeconds * 1000, {
        signal: waitController.signal,
      });
    } catch (error) {
      if (!waitController.signal.aborted && error?.name !== "AbortError") throw error;
    } finally {
      waitController = null;
    }
    checkDeadline();
  }

  async function executeJob(job, round, roundDir, controller) {
    const taskStarted = clockMilliseconds(deps.now);
    const materialized = materializeTask(job);
    let result;
    if (materialized.task === null) {
      result = failedResult(
        materialized.reason,
        Math.max(0, clockMilliseconds(deps.now) - taskStarted),
      );
    } else {
      try {
        result = await deps.runWorker(materialized.task, {
          signal: controller.signal,
          gitDir: gitDirs.get(job.name) ?? null,
        });
      } catch (error) {
        result = failedResult(
          thrownReason(error),
          Math.max(0, clockMilliseconds(deps.now) - taskStarted),
        );
      }
    }

    const out = join(roundDir, `${job.name}.txt`);
    writeFileSync(out, typeof result.text === "string" ? result.text : "", {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    chmodSync(out, 0o600);
    const stderr = typeof result.stderr === "string" ? result.stderr : "";
    if (stderr.length > 0) {
      const stderrOut = join(roundDir, `${job.name}.stderr.txt`);
      writeFileSync(stderrOut, stderr.slice(-4000), {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      chmodSync(stderrOut, 0o600);
    }
    const visible = publicResult(round, job, result, out);
    writeSync(resultsFd, `${JSON.stringify(visible)}\n`);
    if (options.onResult !== null) await options.onResult(visible);
    if (visible.ok) completed += 1;
    else failed += 1;
    if (!visible.ok && options.stopOnFail) requestStop("fail", false);
    return visible;
  }

  try {
    while (stoppedBy === null) {
      if (options.repeat !== 0 && rounds >= options.repeat) {
        stoppedBy = "repeat";
        break;
      }
      checkDeadline();
      if (stoppedBy !== null) break;

      const round = rounds + 1;
      const roundDir = join(outDir, `round-${round}`);
      mkdirSync(roundDir, { mode: 0o700 });
      chmodSync(roundDir, 0o700);
      const active = new Map();
      let nextIndex = 0;
      let finishedInRound = 0;
      let roundHadStoppedTask = false;

      function launch(index) {
        const job = normalized.jobs[index];
        const controller = new AbortController();
        activeControllers.add(controller);
        const promise = executeJob(job, round, roundDir, controller)
          .then((result) => {
            if (result.reason === "stopped") roundHadStoppedTask = true;
            return { index, result };
          })
          .finally(() => {
            activeControllers.delete(controller);
            finishedInRound += 1;
          });
        active.set(index, promise);
      }

      while (nextIndex < normalized.jobs.length || active.size > 0) {
        checkDeadline();
        while (
          stoppedBy === null &&
          nextIndex < normalized.jobs.length &&
          active.size < options.concurrency
        ) {
          launch(nextIndex);
          nextIndex += 1;
        }
        if (active.size === 0) break;
        const settled = await Promise.race(active.values());
        active.delete(settled.index);
      }

      if (
        finishedInRound === normalized.jobs.length &&
        !roundHadStoppedTask
      ) {
        rounds += 1;
      }
      if (stoppedBy !== null) break;
      if (options.repeat !== 0 && rounds >= options.repeat) {
        stoppedBy = "repeat";
        break;
      }
      await waitBetweenRounds();
    }
  } finally {
    deadlineFinished = true;
    deadlineController?.abort();
    waitController?.abort();
    for (const controller of activeControllers) controller.abort();
    process.removeListener("SIGINT", hostSignal);
    process.removeListener("SIGTERM", hostSignal);
    options.signal?.removeEventListener("abort", externalSignal);
    closeSync(resultsFd);
  }

  return { summary: { rounds, completed, failed, stoppedBy } };
}

async function runControlledJobs(
  jobs,
  options,
  deps,
  rawDeps,
  outDir,
  gitDirs,
) {
  assertControlDirPaths(options.controlDir, [
    outDir,
    ...jobs.map((job) => job.cwd),
  ]);
  const controller = createRunController({
    controlDir: options.controlDir,
    mode: "jobs",
    jobNames: jobs.map((job) => job.name),
    ...(options.onPauseWarning !== null
      ? { onPauseWarning: options.onPauseWarning }
      : {}),
    now: deps.now,
  });

  const useHostedWorker = !Object.hasOwn(rawDeps, "runWorker");
  let resultsFd = null;
  const activeControllers = new Set();
  let waitController = null;
  let deadlineController = null;
  let deadlineFinished = false;
  let stoppedBy = null;
  let abortingRunning = false;
  let pauseWarned = false;
  let signalCount = 0;
  let completed = 0;
  let failed = 0;
  let rounds = 0;
  let wakeDirty = false;
  let wakeResolve = null;

  function triggerWake() {
    wakeDirty = true;
    if (wakeResolve !== null) {
      const resolveWake = wakeResolve;
      wakeResolve = null;
      resolveWake({ type: "wake" });
    }
  }

  function waitForWake() {
    if (wakeDirty) {
      wakeDirty = false;
      return Promise.resolve({ type: "wake" });
    }
    return new Promise((resolvePromise) => {
      wakeResolve = resolvePromise;
    });
  }

  function emitPauseWarningOnce(names) {
    if (pauseWarned || names.length === 0) return;
    pauseWarned = true;
    const message = `Paused jobs: ${names.join(", ")}; run control resume or press Ctrl-C again to stop.`;
    if (options.onPauseWarning !== null) {
      options.onPauseWarning(message);
    } else {
      process.stderr.write(`${message}\n`);
    }
  }

  function requestStop(reason, abortRunning) {
    const firstStop = stoppedBy === null;
    if (firstStop) stoppedBy = reason;
    const newlyAborting = abortRunning && !abortingRunning;
    if (newlyAborting) {
      abortingRunning = true;
      for (const abortCtrl of activeControllers) abortCtrl.abort();
    }
    if (firstStop || newlyAborting) {
      waitController?.abort();
      triggerWake();
    }
  }

  const startedAt = clockMilliseconds(deps.now);
  const deadline =
    options.maxTimeSeconds === null
      ? null
      : startedAt + options.maxTimeSeconds * 1000;

  function checkDeadline() {
    if (!abortingRunning && deadline !== null && clockMilliseconds(deps.now) >= deadline) {
      requestStop("max-time", true);
    }
  }

  const hostSignal = () => {
    signalCount += 1;
    if (signalCount === 1) {
      const paused = controller.pausedJobNames();
      if (paused.length > 0) {
        requestStop("signal", false);
        emitPauseWarningOnce(paused);
        return;
      }
    }
    requestStop("signal", true);
  };
  const externalSignal = () => requestStop("signal", true);
  const unsubscribeWake = controller.onWake(triggerWake);

  try {
    mkdirSync(outDir, { mode: 0o700 });
    chmodSync(outDir, 0o700);
    resultsFd = openResults(join(outDir, "results.jsonl"));

    process.on("SIGINT", hostSignal);
    process.on("SIGTERM", hostSignal);
    options.signal?.addEventListener("abort", externalSignal, { once: true });
    if (options.signal?.aborted) externalSignal();

    if (deadline !== null && stoppedBy === null) {
      const remaining = options.maxTimeSeconds * 1000;
      if (remaining === 0) {
        requestStop("max-time", true);
      } else {
        deadlineController = new AbortController();
        Promise.resolve()
          .then(() => deps.sleep(remaining, { signal: deadlineController.signal }))
          .then(() => {
            if (!deadlineFinished && !deadlineController.signal.aborted) {
              requestStop("max-time", true);
            }
          })
          .catch((error) => {
            if (
              !deadlineController.signal.aborted &&
              error?.name !== "AbortError"
            ) {
              requestStop("max-time", true);
            }
          });
      }
    }

    async function waitBetweenRounds() {
      if (options.intervalSeconds <= 0 || stoppedBy !== null) return;
      waitController = new AbortController();
      try {
        await deps.sleep(options.intervalSeconds * 1000, {
          signal: waitController.signal,
        });
      } catch (error) {
        if (!waitController.signal.aborted && error?.name !== "AbortError") {
          throw error;
        }
      } finally {
        waitController = null;
      }
      checkDeadline();
    }

    async function executeJob(job, round, roundDir, jobAbortController) {
      const taskStarted = clockMilliseconds(deps.now);
      const materialized = materializeTask(job);
      let result;
      if (materialized.task === null) {
        result = failedResult(
          materialized.reason,
          Math.max(0, clockMilliseconds(deps.now) - taskStarted),
        );
      } else {
        try {
          const promptIndex = agentPromptIndexOf(materialized.task);
          const worker = useHostedWorker ? runHostedWorker : deps.runWorker;
          result = await worker(materialized.task, {
            signal: jobAbortController.signal,
            gitDir: gitDirs.get(job.name) ?? null,
            ...(options.cgroupRoot !== null
              ? { cgroupRoot: options.cgroupRoot }
              : {}),
            onControl: (ctrl) => controller.setControl(job.name, ctrl),
            ...(useHostedWorker && promptIndex !== undefined
              ? { agentPromptIndex: promptIndex }
              : {}),
          });
        } catch (error) {
          result = failedResult(
            thrownReason(error),
            Math.max(0, clockMilliseconds(deps.now) - taskStarted),
          );
        } finally {
          controller.setControl(job.name, null);
        }
      }

      await controller.markJobFinished(job.name, result);

      const out = join(roundDir, `${job.name}.txt`);
      writeFileSync(out, typeof result.text === "string" ? result.text : "", {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      chmodSync(out, 0o600);
      const stderr = typeof result.stderr === "string" ? result.stderr : "";
      if (stderr.length > 0) {
        const stderrOut = join(roundDir, `${job.name}.stderr.txt`);
        writeFileSync(stderrOut, stderr.slice(-4000), {
          encoding: "utf8",
          flag: "wx",
          mode: 0o600,
        });
        chmodSync(stderrOut, 0o600);
      }
      const visible = publicResult(round, job, result, out);
      writeSync(resultsFd, `${JSON.stringify(visible)}\n`);
      if (options.onResult !== null) await options.onResult(visible);
      if (visible.ok) completed += 1;
      else failed += 1;
      if (!visible.ok && options.stopOnFail) {
        requestStop("fail", false);
        const paused = controller.pausedJobNames();
        if (paused.length > 0) emitPauseWarningOnce(paused);
      }
      return visible;
    }

    while (stoppedBy === null) {
      if (options.repeat !== 0 && rounds >= options.repeat) {
        stoppedBy = "repeat";
        break;
      }
      checkDeadline();
      if (stoppedBy !== null) break;

      const round = rounds + 1;
      if (round > 1) await controller.beginRound(round);
      const roundDir = join(outDir, `round-${round}`);
      mkdirSync(roundDir, { mode: 0o700 });
      chmodSync(roundDir, 0o700);

      const active = new Map();
      const launched = new Set();
      let finishedInRound = 0;
      let roundHadStoppedTask = false;

      function launch(index) {
        const job = jobs[index];
        const jobAbortController = new AbortController();
        activeControllers.add(jobAbortController);
        const promise = executeJob(job, round, roundDir, jobAbortController)
          .then((result) => {
            if (result.reason === "stopped") roundHadStoppedTask = true;
            return { type: "settled", index, result };
          })
          .finally(() => {
            active.delete(index);
            activeControllers.delete(jobAbortController);
            finishedInRound += 1;
            triggerWake();
          });
        active.set(index, promise);
      }

      async function markRemainingUnstartedStopped() {
        const states = controller.jobStates();
        const unstarted = [];
        for (let index = 0; index < jobs.length; index += 1) {
          if (launched.has(index)) continue;
          const state = states.get(jobs[index].name);
          if (state === "waiting" || state === "held") {
            unstarted.push(jobs[index].name);
          }
        }
        if (unstarted.length > 0) {
          roundHadStoppedTask = true;
          await controller.markJobsStopped(unstarted);
        }
      }

      while (true) {
        wakeDirty = false;
        checkDeadline();

        if (stoppedBy !== null) {
          await markRemainingUnstartedStopped();
          if (!abortingRunning) {
            const paused = controller.pausedJobNames();
            if (paused.length > 0) emitPauseWarningOnce(paused);
          }
          if (active.size === 0) break;
          await Promise.race([...active.values(), waitForWake()]);
          continue;
        }

        const states = controller.jobStates();
        for (let index = 0; index < jobs.length; index += 1) {
          if (stoppedBy !== null) break;
          if (active.size >= options.concurrency) break;
          if (launched.has(index)) continue;
          const job = jobs[index];
          if (states.get(job.name) !== "waiting") continue;
          const transitioned = await controller.markJobRunning(job.name);
          if (!transitioned) continue;
          launched.add(index);
          if (stoppedBy !== null) {
            roundHadStoppedTask = true;
            await controller.markJobsStopped([job.name]);
            break;
          }
          launch(index);
        }

        if (stoppedBy !== null) continue;

        const nextStates = controller.jobStates();
        const hasWaiting = jobs.some(
          (job, idx) => !launched.has(idx) && nextStates.get(job.name) === "waiting",
        );
        const hasHeld = jobs.some(
          (job, idx) => !launched.has(idx) && nextStates.get(job.name) === "held",
        );

        if (active.size === 0 && !hasWaiting && !hasHeld) {
          break;
        }
        if (hasWaiting && active.size < options.concurrency) {
          continue;
        }
        if (active.size > 0) {
          await Promise.race([...active.values(), waitForWake()]);
        } else {
          await waitForWake();
        }
      }

      if (finishedInRound === jobs.length && !roundHadStoppedTask) {
        rounds += 1;
      }
      if (stoppedBy !== null) break;
      if (options.repeat !== 0 && rounds >= options.repeat) {
        stoppedBy = "repeat";
        break;
      }
      await waitBetweenRounds();
    }
    if (stoppedBy !== null && stoppedBy !== "repeat") {
      await controller.markJobsStopped(jobs.map((job) => job.name));
    }
  } finally {
    unsubscribeWake();
    deadlineFinished = true;
    deadlineController?.abort();
    waitController?.abort();
    for (const abortCtrl of activeControllers) abortCtrl.abort();
    process.removeListener("SIGINT", hostSignal);
    process.removeListener("SIGTERM", hostSignal);
    options.signal?.removeEventListener("abort", externalSignal);
    if (resultsFd !== null) closeSync(resultsFd);
    await controller.finalize();
  }

  return { summary: { rounds, completed, failed, stoppedBy } };
}
