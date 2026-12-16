import { invalidKeysMessage } from "./key-errors.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import {
  commonGitDir,
  markAgentPromptIndex,
  validateTask,
} from "./headless.js";
import {
  resolveJobsTaskModels,
  validateJobs,
} from "./headless-jobs.js";
import { appendSecuritySection } from "./node-dispatch.js";
import { EFFORT_LEVELS, TASK_KINDS } from "./task-models.js";
import {
  assertCgroupOutsidePaths,
  assertCgroupRoot,
  CGROUP_CONTROL_BUDGET_MS,
  removeTaskCgroup,
  terminateTaskCgroup,
} from "./cgroup-freeze.js";
import {
  decideSlots,
  readMachine as readCapacityMachine,
  recordResult,
} from "./capacity.js";
import {
  canonicalProspectivePath,
  findConflicts,
  pathContains,
  resolveJobWriteScope,
} from "./task-conflict.js";

const CONTRACT = "pm.task-queue";
const VERSION = 1;
const RUNNER_CONTRACT = "pm.task-queue-runner";
const REQUEST_CONTRACT = "pm.task-queue-request";
const RESPONSE_CONTRACT = "pm.task-queue-response";
const MANUAL_HOLD = "@user";
const REQUEST_TIMEOUT_MS = 10_000;
const CONTROL_TIMEOUT_MS = 5_000;
const POLL_MS = 40;
const MACHINE_CACHE_MS = 1_000;
const DEFAULT_MAX_CONCURRENCY = 8;
const MAX_AUTO_CONCURRENCY = 64;
const CAPACITY_REASON_CODES = new Set([
  "max",
  "cpu",
  "memory",
  "disk",
  "interface",
  "cooldown",
  "unknown",
]);
const CAPACITY_COOLDOWNS = new Set([60_000, 120_000, 240_000, 480_000, 900_000]);
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const QUEUE_JOB_KEYS = [
  "name",
  "cli",
  "model",
  "effort",
  "kind",
  "project",
  "mode",
  "cwd",
  "prompt",
  "promptFile",
  "timeoutSeconds",
  "sandbox",
  "command",
  "writes",
];
const PREPARED_QUEUE_JOB_KEYS = [
  "name",
  "cli",
  "model",
  "effort",
  "mode",
  "cwd",
  "prompt",
  "promptFile",
  "timeoutSeconds",
  "sandbox",
  "command",
  "writes",
  "dispatch",
  "securitySection",
];
const DISPATCH_KEYS = ["kind", "effort", "agent", "promptIndex"];
const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const STATES = new Set([
  "queued",
  "running",
  "done",
  "failed",
  "held",
  "needs_decision",
  "interrupted",
  "dropped",
]);
const TERMINAL_STATES = new Set(["done", "failed", "dropped"]);
const HOOK_DRAIN_MS = 2000;
const STATE_KEYS = [
  "contract",
  "version",
  "createdAt",
  "updatedAt",
  "nextSequence",
  "nextBatch",
  "jobs",
  "capacity",
];
const CAPACITY_KEYS = ["max", "interfaces", "reasons"];
const CAPACITY_INTERFACE_KEYS = [
  "limit",
  "successes",
  "cooldownUntil",
  "cooldownMs",
];
const CAPACITY_REASON_KEYS = ["code", "interface", "detail"];
const STATE_JOB_KEYS = [
  "name",
  "task",
  "writes",
  "state",
  "reason",
  "conflicts",
  "after",
  "holds",
  "sequence",
  "batch",
  "attempts",
  "startedAt",
  "pausedAt",
  "finishedAt",
  "result",
  "out",
  "dispatch",
];
const TASK_KEYS = [
  "cli",
  "model",
  "effort",
  "mode",
  "cwd",
  "promptFile",
  "securityFile",
  "timeoutSeconds",
  "sandbox",
  "command",
];
const EFFORT_LEVEL_SET = new Set(EFFORT_LEVELS);
const WORKER_MODULE = new URL("./headless.js", import.meta.url).href;
const CGROUP_MODULE = new URL("./cgroup-freeze.js", import.meta.url).href;
const WORKER_SOURCE = `
import { markAgentPromptIndex, runWorker } from ${JSON.stringify(WORKER_MODULE)};
import { DISCONNECT_UNFREEZE_RETRY_DELAYS_MS, readCgroupMembers, unfreezeTaskCgroup } from ${JSON.stringify(CGROUP_MODULE)};
let input = "";
let control = null;
let activeCgroup = null;
let disconnectRecoveryNeeded = false;
let disconnected = !process.connected;
let controlChain = Promise.resolve();
const controller = new AbortController();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const send = (message) => {
  if (!process.connected || typeof process.send !== "function") return;
  try { process.send(message, () => {}); } catch {}
};
const errorPayload = (error) => ({
  code: typeof error?.code === "string" ? error.code : "CANNOT_PAUSE",
  message: typeof error?.message === "string" ? error.message : "task process cannot be controlled",
  ...(Array.isArray(error?.unresumed) ? { unresumed: error.unresumed } : {}),
  ...(error?.unresumedHandle || error?.unresumedNeedsRecovery ? { needsRecovery: true } : {}),
});
const recoverAfterDisconnect = async () => {
  if (control === null) return;
  let lastError = null;
  try {
    await control.resume();
    disconnectRecoveryNeeded = false;
    return;
  } catch (error) {
    lastError = error;
  }
  if (activeCgroup === null) return;
  disconnectRecoveryNeeded = true;
  for (const delayMs of DISCONNECT_UNFREEZE_RETRY_DELAYS_MS) {
    await sleep(delayMs);
    if (control === null) return;
    try {
      await control.resume();
      disconnectRecoveryNeeded = false;
      return;
    } catch (error) {
      lastError = error;
    }
  }
  let pids = [];
  try {
    pids = Array.isArray(lastError?.unresumed) && lastError.unresumed.length > 0
      ? lastError.unresumed.map((entry) => entry.pid)
      : readCgroupMembers(activeCgroup).map((entry) => entry.pid);
  } catch {}
  try {
    process.stderr.write(
      JSON.stringify({
        warning: "cgroup_disconnect_unfreeze_failed",
        cgroupDir: activeCgroup.dir,
        pids,
        recoveryCommand: \`echo 0 > \${activeCgroup.dir}/cgroup.freeze\`,
        message: typeof lastError?.message === "string" ? lastError.message : "cgroup could not be unfrozen after runner disconnect",
      }) + "\\n",
    );
  } catch {}
};
const stop = () => {
  if (control === null) {
    controller.abort();
    return;
  }
  void control.stop().catch(() => controller.abort());
};
const handleControl = async (message) => {
  if (
    message === null ||
    typeof message !== "object" ||
    message.type !== "control" ||
    typeof message.id !== "string" ||
    !["pause", "resume", "stop"].includes(message.action)
  ) return;
  try {
    if (disconnected && message.action === "pause") {
      const error = new Error("controller disconnected");
      error.code = "CANNOT_PAUSE";
      throw error;
    }
    if (control === null) {
      if (message.action === "stop") {
        controller.abort();
      } else {
        const error = new Error("task process has not started or is ending");
        error.code = "CANNOT_PAUSE";
        throw error;
      }
    } else {
      await control[message.action]();
    }
    send({ type: "control-result", id: message.id, ok: true });
  } catch (error) {
    send({ type: "control-result", id: message.id, ok: false, error: errorPayload(error) });
  }
};
const onMessage = (message) => {
  controlChain = controlChain.then(
    () => handleControl(message),
    () => handleControl(message),
  );
};
const onDisconnect = () => {
  disconnected = true;
  controlChain = controlChain
    .then(() => recoverAfterDisconnect(), () => recoverAfterDisconnect())
    .catch(() => {});
};
process.on("message", onMessage);
process.on("disconnect", onDisconnect);
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
try {
  const payload = JSON.parse(input);
  const task = Object.hasOwn(payload, "agentPromptIndex")
    ? markAgentPromptIndex(payload.task, payload.agentPromptIndex)
    : payload.task;
  const result = await runWorker(task, {
    gitDir: payload.gitDir ?? null,
    cgroupRoot: payload.cgroupRoot ?? null,
    signal: controller.signal,
    onCgroup(handle) {
      activeCgroup = handle ?? null;
      send({ type: "cgroup-created", handle });
    },
    onControl(value) {
      control = value;
      if (value === null) return;
      send({ type: "control-ready" });
      if (disconnected) {
        controlChain = controlChain
          .then(() => recoverAfterDisconnect(), () => recoverAfterDisconnect())
          .catch(() => {});
      }
    },
  });
  process.stdout.write(JSON.stringify({ result }));
} catch (error) {
  process.stdout.write(JSON.stringify({
    error: {
      code: typeof error?.code === "string" ? error.code : "WORKER_ERROR",
      message: typeof error?.message === "string" ? error.message : "worker failed",
    },
  }));
} finally {
  if (disconnectRecoveryNeeded && activeCgroup !== null) {
    try { await unfreezeTaskCgroup(activeCgroup); } catch {}
  }
  process.removeListener("message", onMessage);
  process.removeListener("disconnect", onDisconnect);
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  if (process.connected) process.disconnect();
}
`;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function invalidState(message = "task queue state is invalid") {
  return codedError("INVALID_STATE", message);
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

function denseArray(value, name, { allowEmpty = true } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw invalid(`${name} must be ${allowEmpty ? "an" : "a non-empty"} array`);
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

function denseStrings(value, name) {
  return denseArray(value, name).map((entry) => {
    if (typeof entry !== "string") throw invalid(`${name} must contain strings`);
    return entry;
  });
}

function cloneTask(task) {
  const copy = { ...task };
  if (Object.hasOwn(copy, "command")) copy.command = [...copy.command];
  return copy;
}

export function validateQueueJobs(value, optionsValue) {
  const options = plainDataObject(optionsValue, ["baseDir"], "queue jobs options");
  if (!Object.hasOwn(options, "baseDir")) {
    throw invalid("queue jobs options.baseDir is required");
  }
  const document = plainDataObject(value, ["jobs"], "queue jobs document");
  if (!Object.hasOwn(document, "jobs")) {
    throw invalid("queue jobs document.jobs is required");
  }
  const entries = denseArray(document.jobs, "queue jobs document.jobs", {
    allowEmpty: false,
  });
  const stripped = [];
  const writesByName = new Map();

  for (let index = 0; index < entries.length; index += 1) {
    const entry = plainDataObject(entries[index], QUEUE_JOB_KEYS, `queue job[${index}]`);
    const copy = {};
    for (const key of QUEUE_JOB_KEYS) {
      if (key === "writes" || !Object.hasOwn(entry, key)) continue;
      copy[key] = entry[key];
    }
    stripped.push(copy);
    if (Object.hasOwn(entry, "writes")) {
      writesByName.set(entry.name, denseStrings(entry.writes, `queue job[${index}].writes`));
    }
  }

  const normalized = validateJobs({ jobs: stripped }, { baseDir: options.baseDir });
  const jobs = normalized.jobs.map((job) => {
    const result = { ...job };
    if (Object.hasOwn(result, "command")) result.command = [...result.command];
    if (writesByName.has(job.name)) result.writes = [...writesByName.get(job.name)];
    resolveJobWriteScope(result, `queue job ${job.name}`);
    return result;
  });
  return { jobs };
}

function resolveQueueTaskModels(jobs) {
  return resolveJobsTaskModels(jobs).map((job) => {
    const resolved = { ...job };
    delete resolved.kind;
    delete resolved.project;
    if (Object.hasOwn(resolved, "command")) {
      resolved.command = [...resolved.command];
    }
    if (Object.hasOwn(resolved, "agent")) {
      resolved.dispatch = {
        kind: job.kind,
        effort: job.effort,
        agent: job.agent,
        promptIndex: job.promptIndex,
      };
      delete resolved.agent;
      delete resolved.effort;
      delete resolved.promptIndex;
    }
    return resolved;
  });
}

function validateAgentDispatch(value) {
  const dispatch = plainDataObject(value, DISPATCH_KEYS, "queue dispatch");
  if (
    DISPATCH_KEYS.some((key) => !Object.hasOwn(dispatch, key)) ||
    !TASK_KINDS.includes(dispatch.kind) ||
    !(dispatch.effort === null || EFFORT_LEVEL_SET.has(dispatch.effort)) ||
    typeof dispatch.agent !== "string" ||
    !AGENT_NAME_PATTERN.test(dispatch.agent) ||
    !Number.isSafeInteger(dispatch.promptIndex) ||
    dispatch.promptIndex < -1 ||
    dispatch.promptIndex > 63
  ) {
    throw invalid("queue dispatch is invalid");
  }
  return {
    kind: dispatch.kind,
    effort: dispatch.effort,
    agent: dispatch.agent,
    promptIndex: dispatch.promptIndex,
  };
}

function validAgentPrompt(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !value.includes("\0") &&
    Buffer.byteLength(value, "utf8") <= 100000
  );
}

function validatePreparedQueueJobs(value) {
  const document = plainDataObject(value, ["jobs"], "prepared queue jobs");
  if (!Object.hasOwn(document, "jobs")) {
    throw invalid("prepared queue jobs.jobs is required");
  }
  const entries = denseArray(document.jobs, "prepared queue jobs.jobs", {
    allowEmpty: false,
  });
  const stripped = [];
  const writes = new Map();
  const dispatches = new Map();
  const securitySections = new Map();

  for (let index = 0; index < entries.length; index += 1) {
    const entry = plainDataObject(
      entries[index],
      PREPARED_QUEUE_JOB_KEYS,
      `prepared queue job[${index}]`,
    );
    const copy = {};
    for (const key of PREPARED_QUEUE_JOB_KEYS) {
      if (
        key === "writes" ||
        key === "dispatch" ||
        key === "securitySection" ||
        !Object.hasOwn(entry, key)
      ) {
        continue;
      }
      copy[key] = entry[key];
    }
    stripped.push(copy);
    if (Object.hasOwn(entry, "writes")) {
      writes.set(
        entry.name,
        denseStrings(entry.writes, `prepared queue job[${index}].writes`),
      );
    }
    if (Object.hasOwn(entry, "securitySection")) {
      if (!Object.hasOwn(entry, "promptFile") || !validAgentPrompt(entry.securitySection)) {
        throw invalid("prepared queue security section is invalid");
      }
      securitySections.set(entry.name, entry.securitySection);
    }
    if (Object.hasOwn(entry, "dispatch")) {
      const dispatch = validateAgentDispatch(entry.dispatch);
      if (
        !Object.hasOwn(entry, "command") ||
        !Array.isArray(entry.command) ||
        (dispatch.promptIndex >= 0 &&
          entry.command[dispatch.promptIndex] !== "{prompt}") ||
        (!Object.hasOwn(entry, "prompt") &&
          !Object.hasOwn(entry, "promptFile")) ||
        (Object.hasOwn(entry, "prompt") && !validAgentPrompt(entry.prompt))
      ) {
        throw invalid("prepared agent queue job is invalid");
      }
      dispatches.set(entry.name, dispatch);
    }
  }

  const normalized = validateJobs({ jobs: stripped }, { baseDir: "/" });
  return {
    jobs: normalized.jobs.map((job) => {
      const result = { ...job };
      if (Object.hasOwn(result, "command")) result.command = [...result.command];
      if (writes.has(job.name)) result.writes = [...writes.get(job.name)];
      if (dispatches.has(job.name)) result.dispatch = { ...dispatches.get(job.name) };
      if (securitySections.has(job.name)) result.securitySection = securitySections.get(job.name);
      resolveJobWriteScope(result, `queue job ${job.name}`);
      return result;
    }),
  };
}

function nowMilliseconds(now) {
  const value = now();
  const milliseconds = value instanceof Date ? value.getTime() : value;
  if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds)) {
    throw invalid("queue clock returned an invalid time");
  }
  return milliseconds;
}

function nowIso(now) {
  return new Date(nowMilliseconds(now)).toISOString();
}

function defaultSleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function statePath(dir) {
  return join(dir, "state.json");
}

function runnerPath(dir) {
  return join(dir, "runner.lock");
}

function requestDirectory(dir) {
  return join(dir, "requests");
}

function responseDirectory(dir) {
  return join(dir, "responses");
}

function promptDirectory(dir) {
  return join(dir, "prompts");
}

function outputDirectory(dir) {
  return join(dir, "out");
}

function mutexDirectory(dir) {
  return join(dir, ".mutex");
}

function ensurePrivateDirectory(path) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw invalidState("task queue directory layout is invalid");
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw invalidState("task queue directory layout is invalid");
  }
  chmodSync(path, 0o700);
}

function writeExclusive(path, contents, mode = 0o600) {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      mode,
    );
    writeFileSync(fd, contents);
    closeSync(fd);
    fd = undefined;
    chmodSync(path, mode);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    throw error;
  }
}

function writeJsonAtomic(path, value, mode = 0o600) {
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    writeExclusive(temporary, JSON.stringify(value), mode);
    // 临时文件已按 mode 设好权限，rename 保留权限；rename 后不再 chmod：
    // 读取方可能已取走并删除目标文件（ENOENT 竞争）
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {}
    throw error;
  }
}

function publishExclusive(path, contents, mode = 0o600) {
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    writeExclusive(temporary, contents, mode);
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {}
    throw error;
  }
}

function readJsonFile(path, code, message) {
  let bytes;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("not a regular file");
    bytes = readFileSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") throw codedError(code, message);
    throw codedError(code, message);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw codedError(code, message);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw codedError(code, message);
  }
}

function stateString(value) {
  return typeof value === "string" || value === null;
}

function isoUtc(value) {
  if (typeof value !== "string") return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

function validateStoredTask(value) {
  const task = plainDataObject(value, TASK_KEYS, "stored task");
  if (Object.hasOwn(task, "prompt") || Object.hasOwn(task, "env")) {
    throw invalidState();
  }
  if (typeof task.cwd !== "string" || !isAbsolute(task.cwd)) throw invalidState();
  if (!Number.isSafeInteger(task.timeoutSeconds) || task.timeoutSeconds < 0) {
    throw invalidState();
  }
  if (Object.hasOwn(task, "promptFile") && typeof task.promptFile !== "string") {
    throw invalidState();
  }
  if (Object.hasOwn(task, "securityFile") &&
      (!Object.hasOwn(task, "promptFile") || typeof task.securityFile !== "string" || !isAbsolute(task.securityFile))) {
    throw invalidState();
  }
  if (Object.hasOwn(task, "effort") && !EFFORT_LEVEL_SET.has(task.effort)) {
    throw invalidState();
  }
  if (Object.hasOwn(task, "command")) {
    if (!Array.isArray(task.command) || task.command.length === 0) throw invalidState();
    if (task.command.some((entry) => typeof entry !== "string")) throw invalidState();
    if (Object.hasOwn(task, "effort")) throw invalidState();
  }
  return task;
}

function validateStoredDispatch(value) {
  try {
    return validateAgentDispatch(value);
  } catch {
    throw invalidState();
  }
}

function validateStoredConflict(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalidState();
  }
  if (
    typeof value.job !== "string" ||
    !Array.isArray(value.paths) ||
    value.paths.some((entry) => typeof entry !== "string") ||
    typeof value.declared !== "boolean"
  ) {
    throw invalidState();
  }
}

function requireStoredKeys(value, keys) {
  if (keys.some((key) => !Object.hasOwn(value, key))) throw invalidState();
}

function validateStoredCapacity(value) {
  const capacity = plainDataObject(value, CAPACITY_KEYS, "stored capacity");
  requireStoredKeys(capacity, CAPACITY_KEYS);
  if (
    !Number.isSafeInteger(capacity.max) ||
    capacity.max < 1 ||
    capacity.max > MAX_AUTO_CONCURRENCY
  ) {
    throw invalidState();
  }

  if (
    capacity.interfaces === null ||
    typeof capacity.interfaces !== "object" ||
    Array.isArray(capacity.interfaces)
  ) {
    throw invalidState();
  }
  const prototype = Object.getPrototypeOf(capacity.interfaces);
  if (prototype !== Object.prototype && prototype !== null) throw invalidState();
  for (const key of Reflect.ownKeys(capacity.interfaces)) {
    const descriptor = Object.getOwnPropertyDescriptor(capacity.interfaces, key);
    if (
      typeof key !== "string" ||
      key.trim().length === 0 ||
      key.includes("\0") ||
      !descriptor?.enumerable ||
      !("value" in descriptor)
    ) {
      throw invalidState();
    }
    const entry = plainDataObject(
      descriptor.value,
      CAPACITY_INTERFACE_KEYS,
      "stored capacity interface",
    );
    requireStoredKeys(entry, CAPACITY_INTERFACE_KEYS);
    if (
      !Number.isSafeInteger(entry.limit) ||
      entry.limit < 1 ||
      entry.limit > 16 ||
      !Number.isSafeInteger(entry.successes) ||
      entry.successes < 0 ||
      Object.is(entry.successes, -0) ||
      entry.successes >= entry.limit ||
      (entry.cooldownUntil !== null &&
        (!Number.isSafeInteger(entry.cooldownUntil) ||
          entry.cooldownUntil < 0 ||
          Object.is(entry.cooldownUntil, -0))) ||
      !CAPACITY_COOLDOWNS.has(entry.cooldownMs) ||
      (entry.cooldownUntil === null && entry.cooldownMs !== 60_000)
    ) {
      throw invalidState();
    }
  }

  const reasons = denseArray(capacity.reasons, "stored capacity reasons");
  for (const value of reasons) {
    const reason = plainDataObject(
      value,
      CAPACITY_REASON_KEYS,
      "stored capacity reason",
    );
    requireStoredKeys(reason, CAPACITY_REASON_KEYS);
    const interfaceReason =
      reason.code === "interface" || reason.code === "cooldown";
    if (
      !CAPACITY_REASON_CODES.has(reason.code) ||
      (interfaceReason
        ? !(
            typeof reason.interface === "string" &&
            reason.interface.trim().length > 0 &&
            !reason.interface.includes("\0")
          )
        : reason.interface !== null) ||
      typeof reason.detail !== "string"
    ) {
      throw invalidState();
    }
  }
}

function validateStoredJob(value, names, sequences) {
  const job = plainDataObject(value, STATE_JOB_KEYS, "stored queue job");
  if (!NAME_PATTERN.test(job.name) || names.has(job.name)) throw invalidState();
  names.add(job.name);
  validateStoredTask(job.task);
  if (
    job.writes !== null &&
    (!Array.isArray(job.writes) || job.writes.some((entry) => typeof entry !== "string"))
  ) {
    throw invalidState();
  }
  if (!STATES.has(job.state) || !stateString(job.reason)) throw invalidState();
  if (!Array.isArray(job.conflicts)) throw invalidState();
  job.conflicts.forEach(validateStoredConflict);
  if (
    !Array.isArray(job.after) ||
    job.after.some((entry) => typeof entry !== "string") ||
    !Array.isArray(job.holds) ||
    job.holds.some((entry) => typeof entry !== "string")
  ) {
    throw invalidState();
  }
  if (
    !Number.isSafeInteger(job.sequence) ||
    job.sequence < 1 ||
    sequences.has(job.sequence) ||
    !Number.isSafeInteger(job.batch) ||
    job.batch < 1 ||
    !Number.isSafeInteger(job.attempts) ||
    job.attempts < 0
  ) {
    throw invalidState();
  }
  sequences.add(job.sequence);
  if (!stateString(job.startedAt) || !stateString(job.finishedAt)) throw invalidState();
  if (
    Object.hasOwn(job, "pausedAt") &&
    (job.state !== "running" || !isoUtc(job.pausedAt))
  ) {
    throw invalidState();
  }
  if (job.result !== null && (typeof job.result !== "object" || Array.isArray(job.result))) {
    throw invalidState();
  }
  if (!stateString(job.out)) throw invalidState();
  if (Object.hasOwn(job, "dispatch")) {
    const dispatch = validateStoredDispatch(job.dispatch);
    if (
      !Object.hasOwn(job.task, "command") ||
      Object.hasOwn(job.task, "effort") ||
      !Object.hasOwn(job.task, "promptFile") ||
      (dispatch.promptIndex >= 0 &&
        job.task.command[dispatch.promptIndex] !== "{prompt}")
    ) {
      throw invalidState();
    }
  }
}

function loadState(dir) {
  let value;
  try {
    value = readJsonFile(statePath(dir), "INVALID_STATE", "task queue state is invalid");
    plainDataObject(value, STATE_KEYS, "task queue state");
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw invalidState();
    throw error;
  }
  if (
    value.contract !== CONTRACT ||
    value.version !== VERSION ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedAt !== "string" ||
    !Number.isSafeInteger(value.nextSequence) ||
    value.nextSequence < 1 ||
    !Number.isSafeInteger(value.nextBatch) ||
    value.nextBatch < 1 ||
    !Array.isArray(value.jobs)
  ) {
    throw invalidState();
  }
  if (Object.hasOwn(value, "capacity")) {
    try {
      validateStoredCapacity(value.capacity);
    } catch (error) {
      if (error?.code === "INVALID_ARGUMENT") throw invalidState();
      throw error;
    }
  }
  const names = new Set();
  const sequences = new Set();
  for (const job of value.jobs) {
    try {
      validateStoredJob(job, names, sequences);
    } catch (error) {
      if (error?.code === "INVALID_ARGUMENT") throw invalidState();
      throw error;
    }
  }
  if (
    value.jobs.some(
      (job) =>
        job.sequence >= value.nextSequence ||
        job.after.some((name) => !names.has(name)),
    )
  ) {
    throw invalidState();
  }
  return value;
}

function saveState(dir, state, now) {
  state.updatedAt = nowIso(now);
  writeJsonAtomic(statePath(dir), state, 0o600);
}

function cloneState(state) {
  return structuredClone(state);
}

function replaceState(target, source) {
  for (const key of Reflect.ownKeys(target)) delete target[key];
  Object.assign(target, source);
}

function newState(now) {
  const timestamp = nowIso(now);
  return {
    contract: CONTRACT,
    version: VERSION,
    createdAt: timestamp,
    updatedAt: timestamp,
    nextSequence: 1,
    nextBatch: 1,
    jobs: [],
  };
}

function queueDirectory(value, { allowMissing = false } = {}) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid("queue dir is invalid");
  }
  const absolute = resolve(value);
  try {
    const path = realpathSync(absolute);
    if (!statSync(path).isDirectory()) throw new Error("not a directory");
    return { dir: path, exists: true };
  } catch (error) {
    if (error?.code !== "ENOENT") throw invalid("queue dir is invalid");
    if (!allowMissing) throw codedError("NOT_FOUND", "task queue was not found");
    return { dir: canonicalProspectivePath(absolute), exists: false };
  }
}

function initializeQueue(dir, now) {
  let created = false;
  try {
    mkdirSync(dir, { mode: 0o700 });
    created = true;
    chmodSync(dir, 0o700);
    ensurePrivateDirectory(requestDirectory(dir));
    ensurePrivateDirectory(responseDirectory(dir));
    ensurePrivateDirectory(promptDirectory(dir));
    ensurePrivateDirectory(outputDirectory(dir));
    const state = newState(now);
    saveState(dir, state, now);
    return state;
  } catch (error) {
    if (created) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    throw invalid("task queue could not be created");
  }
}

function ensureQueueLayout(dir) {
  ensurePrivateDirectory(requestDirectory(dir));
  ensurePrivateDirectory(responseDirectory(dir));
  ensurePrivateDirectory(promptDirectory(dir));
  ensurePrivateDirectory(outputDirectory(dir));
}

function processStartToken(pid) {
  if (process.platform !== "linux") return null;
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = text.lastIndexOf(")");
    if (close === -1) return null;
    const fields = text.slice(close + 2).trim().split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function ownRunnerRecord() {
  return {
    contract: RUNNER_CONTRACT,
    version: VERSION,
    pid: process.pid,
    startTime: processStartToken(process.pid),
  };
}

function readRunnerRecord(dir) {
  const path = runnerPath(dir);
  if (!existsSync(path)) return null;
  let value;
  try {
    value = readJsonFile(path, "INVALID_STATE", "task queue runner lock is invalid");
  } catch (error) {
    if (!existsSync(path)) return null;
    if (error?.code === "INVALID_STATE") throw error;
    throw invalidState("task queue runner lock is invalid");
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value.contract !== RUNNER_CONTRACT ||
    value.version !== VERSION ||
    !Number.isSafeInteger(value.pid) ||
    value.pid < 1 ||
    !(typeof value.startTime === "string" || value.startTime === null)
  ) {
    throw invalidState("task queue runner lock is invalid");
  }
  return value;
}

function runnerRecordActive(record) {
  if (record === null || !processExists(record.pid)) return false;
  const current = processStartToken(record.pid);
  if (record.startTime !== null && current !== null) {
    return current === record.startTime;
  }
  return true;
}

function removeStaleRunner(dir, record) {
  if (record !== null && !runnerRecordActive(record)) {
    try {
      unlinkSync(runnerPath(dir));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    return true;
  }
  return false;
}

function claimRunner(dir) {
  const record = ownRunnerRecord();
  try {
    writeExclusive(runnerPath(dir), JSON.stringify(record), 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") throw codedError("BUSY", "task queue already has a runner");
    throw invalidState("task queue runner lock could not be created");
  }
  return record;
}

function releaseRunner(dir, record) {
  let current;
  try {
    current = readRunnerRecord(dir);
  } catch {
    return;
  }
  if (
    current !== null &&
    current.pid === record.pid &&
    current.startTime === record.startTime
  ) {
    try {
      unlinkSync(runnerPath(dir));
    } catch {}
  }
}

async function acquireMutex(dir, timeoutMs = REQUEST_TIMEOUT_MS) {
  const path = mutexDirectory(dir);
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      mkdirSync(path, { mode: 0o700 });
      try {
        writeFileSync(
          join(path, "owner.json"),
          JSON.stringify(ownRunnerRecord()),
          { encoding: "utf8", flag: "wx", mode: 0o600 },
        );
      } catch {
        rmSync(path, { recursive: true, force: true });
        throw invalidState("task queue mutex could not be created");
      }
      return () => {
        try {
          rmSync(path, { recursive: true, force: true });
        } catch {}
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const owner = JSON.parse(readFileSync(join(path, "owner.json"), "utf8"));
        stale = !runnerRecordActive(owner);
      } catch {
        try {
          stale = Date.now() - statSync(path).mtimeMs > 1000;
        } catch {}
      }
      if (stale) {
        try {
          rmSync(path, { recursive: true, force: true });
          continue;
        } catch {}
      }
      if (Date.now() >= deadline) {
        throw codedError("BUSY", "task queue remained busy");
      }
      await defaultSleep(20);
    }
  }
}

async function withMutex(dir, callback) {
  const release = await acquireMutex(dir);
  try {
    return await callback();
  } finally {
    release();
  }
}

function flattenJob(job) {
  const value = { name: job.name, ...job.task };
  if (job.writes !== null) value.writes = [...job.writes];
  return value;
}

function ensureQueueOutsideJobs(dir, jobs) {
  const queuePath = canonicalProspectivePath(dir);
  for (const job of jobs) {
    if (pathContains(job.cwd, queuePath)) {
      throw invalid("queue dir must be outside every job cwd");
    }
    const scope = resolveJobWriteScope(job, `queue job ${job.name}`);
    if (scope.paths.some((path) => pathContains(path, queuePath))) {
      throw invalid("queue dir must be outside every job write scope");
    }
  }
}

function promptPath(dir, name, sequence) {
  return join(promptDirectory(dir), `${name}-${sequence}-${randomUUID()}.txt`);
}

function makeStoredJob(job, state, dir, batch) {
  const sequence = state.nextSequence;
  state.nextSequence += 1;
  const dispatch = Object.hasOwn(job, "dispatch")
    ? { ...job.dispatch }
    : null;
  const task = { ...job };
  delete task.name;
  delete task.writes;
  delete task.kind;
  delete task.project;
  delete task.dispatch;
  // 外部promptFile仍在运行时读取；安全约束快照和内联提示一样私存，不把正文写进队列状态。
  if (Object.hasOwn(task, "securitySection")) {
    task.securityFile = promptPath(dir, job.name, sequence);
    writeExclusive(task.securityFile, task.securitySection, 0o600);
    delete task.securitySection;
  }
  if (Object.hasOwn(task, "command")) task.command = [...task.command];
  if (Object.hasOwn(task, "prompt")) {
    if (task.prompt !== null) {
      const path = promptPath(dir, job.name, sequence);
      writeExclusive(path, task.prompt, 0o600);
      task.promptFile = path;
    }
    delete task.prompt;
  }
  return {
    name: job.name,
    task,
    writes: Object.hasOwn(job, "writes") ? [...job.writes] : null,
    state: "queued",
    reason: null,
    conflicts: [],
    after: [],
    holds: [],
    sequence,
    batch,
    attempts: 0,
    startedAt: null,
    finishedAt: null,
    result: null,
    out: null,
    ...(dispatch === null ? {} : { dispatch }),
  };
}

function holdReason(job) {
  if (job.holds.includes(MANUAL_HOLD)) return "user";
  return job.holds.find((entry) => entry !== MANUAL_HOLD) ?? null;
}

function addAutomaticHold(job, name) {
  if (job.state !== "queued" && job.state !== "held") return false;
  if (!job.holds.includes(name)) job.holds.push(name);
  job.state = "held";
  job.reason = holdReason(job);
  return true;
}

function releaseAutomaticHold(job, name) {
  const before = job.holds.length;
  job.holds = job.holds.filter((entry) => entry !== name);
  if (job.state === "held") {
    if (job.holds.length === 0) {
      job.state = "queued";
      job.reason = null;
    } else {
      job.reason = holdReason(job);
    }
  }
  return before !== job.holds.length;
}

function relevantForConflict(job) {
  return [
    "queued",
    "running",
    "held",
    "needs_decision",
    "interrupted",
  ].includes(job.state);
}

function addJobsToState(state, jobs, dir) {
  ensureQueueOutsideJobs(dir, jobs);
  const existingNames = new Set(state.jobs.map((job) => job.name));
  for (const job of jobs) {
    if (existingNames.has(job.name)) {
      throw invalid("job.name must be unique in the task queue");
    }
    existingNames.add(job.name);
  }

  const existing = [...state.jobs];
  const batch = state.nextBatch;
  state.nextBatch += 1;
  const added = [];
  for (const job of jobs) {
    const stored = makeStoredJob(job, state, dir, batch);
    const sameBatch = added
      .map((entry) => ({ entry, conflicts: findConflicts(flattenJob(stored), [flattenJob(entry)]) }))
      .filter(({ conflicts }) => conflicts.length > 0)
      .map(({ entry }) => entry.name);
    stored.after.push(...sameBatch);

    const candidates = existing.filter(relevantForConflict);
    const conflicts = findConflicts(
      flattenJob(stored),
      candidates.map(flattenJob),
    );
    if (conflicts.length > 0) {
      stored.state = "needs_decision";
      stored.reason = "conflict";
      stored.conflicts = conflicts;
      for (const conflict of conflicts) {
        const affected = state.jobs.find((entry) => entry.name === conflict.job);
        if (affected) addAutomaticHold(affected, stored.name);
      }
    }
    state.jobs.push(stored);
    added.push(stored);
  }
  return added;
}

function requireJob(state, name) {
  const job = state.jobs.find((entry) => entry.name === name);
  if (!job) throw codedError("NOT_FOUND", "task queue job was not found");
  return job;
}

function uniquePush(array, value) {
  if (!array.includes(value)) array.push(value);
}

function removeValue(array, value) {
  return array.filter((entry) => entry !== value);
}

function dependencyReaches(state, startName, targetName) {
  const pending = [startName];
  const seen = new Set();
  while (pending.length > 0) {
    const currentName = pending.pop();
    if (currentName === targetName) return true;
    if (seen.has(currentName)) continue;
    seen.add(currentName);
    const current = requireJob(state, currentName);
    for (const dependency of current.after) pending.push(dependency);
  }
  return false;
}

function addDependency(state, job, dependency) {
  if (dependencyReaches(state, dependency.name, job.name)) {
    throw invalidState("task queue decision would create a dependency cycle");
  }
  uniquePush(job.after, dependency.name);
}

function decideJob(state, name, action, now) {
  const job = requireJob(state, name);
  if (action === "drop" && job.state === "interrupted") {
    job.state = "dropped";
    job.reason = "dropped";
    job.finishedAt ??= nowIso(now);
    return;
  }
  if (job.state !== "needs_decision") {
    throw invalidState("task queue job does not need a decision");
  }
  if (!new Set(["after", "first", "drop"]).has(action)) {
    throw invalid("decision action is invalid");
  }

  const conflicts = job.conflicts.map((conflict) => requireJob(state, conflict.job));
  if (action === "drop") {
    job.state = "dropped";
    job.reason = "dropped";
    job.finishedAt = nowIso(now);
  } else if (action === "after") {
    for (const conflict of conflicts) {
      conflict.after = removeValue(conflict.after, job.name);
    }
    for (const conflict of conflicts) addDependency(state, job, conflict);
    job.state = "queued";
    job.reason = null;
  } else {
    const active = conflicts.filter((entry) =>
      entry.state === "running" || entry.state === "interrupted",
    );
    if (active.length > 0) {
      throw codedError(
        "CANNOT_PAUSE",
        `conflicting jobs are active: ${active.map((entry) => entry.name).sort().join(", ")}`,
      );
    }
    const orderedConflicts = conflicts.filter(
      (conflict) => !TERMINAL_STATES.has(conflict.state),
    );
    for (const conflict of orderedConflicts) {
      job.after = removeValue(job.after, conflict.name);
    }
    for (const conflict of orderedConflicts) addDependency(state, conflict, job);
    job.state = "queued";
    job.reason = null;
  }

  for (const conflict of conflicts) releaseAutomaticHold(conflict, job.name);
}

function assertRunningPauseSupported() {
  if (process.platform !== "linux") {
    throw codedError(
      "CANNOT_PAUSE",
      "running jobs can only be paused on Linux",
    );
  }
}

function holdJob(state, name) {
  const job = requireJob(state, name);
  if (job.state === "running") {
    if (Object.hasOwn(job, "pausedAt")) {
      throw invalidState(`job is already paused: ${name}`);
    }
    assertRunningPauseSupported();
    throw codedError(
      "CANNOT_PAUSE",
      `job process has not started or is ending: ${name}`,
    );
  }
  if (job.state !== "queued") {
    throw invalidState("only queued jobs can be held");
  }
  uniquePush(job.holds, MANUAL_HOLD);
  job.state = "held";
  job.reason = "user";
}

function resumeJob(state, name) {
  const job = requireJob(state, name);
  if (job.state === "running") {
    if (!Object.hasOwn(job, "pausedAt")) {
      throw invalidState(`job is not paused: ${name}`);
    }
    throw codedError(
      "CANNOT_PAUSE",
      `job process has not started or is ending: ${name}`,
    );
  }
  if (job.state !== "held" || !job.holds.includes(MANUAL_HOLD)) {
    throw invalidState("job is not held by the user");
  }
  job.holds = job.holds.filter((entry) => entry !== MANUAL_HOLD);
  if (job.holds.length === 0) {
    job.state = "queued";
    job.reason = null;
  } else {
    job.reason = holdReason(job);
  }
}

function retryJob(state, name) {
  const job = requireJob(state, name);
  if (job.state !== "failed" && job.state !== "interrupted") {
    throw invalidState("only failed or interrupted jobs can be retried");
  }
  job.state = "queued";
  job.reason = null;
  job.conflicts = [];
  job.startedAt = null;
  delete job.pausedAt;
  job.finishedAt = null;
  job.result = null;
  job.out = null;

  const candidates = state.jobs.filter(
    (entry) => entry.name !== job.name && relevantForConflict(entry),
  );
  const conflicts = findConflicts(flattenJob(job), candidates.map(flattenJob));
  if (conflicts.length > 0) {
    job.state = "needs_decision";
    job.reason = "conflict";
    job.conflicts = conflicts;
    for (const conflict of conflicts) {
      const affected = requireJob(state, conflict.job);
      addAutomaticHold(affected, job.name);
    }
  }
}

function recoverRunning(state, now) {
  let changed = false;
  for (const job of state.jobs) {
    if (job.state !== "running") continue;
    job.state = "interrupted";
    delete job.pausedAt;
    job.reason = "runner_lost";
    job.finishedAt = nowIso(now);
    job.result = {
      ok: false,
      reason: "interrupted",
      exitCode: null,
      signal: null,
      durationMs: 0,
      model: null,
      usage: zeroUsage(),
      turns: 0,
    };
    changed = true;
  }
  return changed;
}

function applyOperation(state, operation, payload, dir, now) {
  if (operation === "add") {
    const checked = validatePreparedQueueJobs({ jobs: payload.jobs });
    addJobsToState(state, checked.jobs, dir);
    return;
  }
  if (typeof payload.job !== "string" || !NAME_PATTERN.test(payload.job)) {
    throw invalid("job name is invalid");
  }
  if (operation === "decide") {
    decideJob(state, payload.job, payload.action, now);
    return;
  }
  if (operation === "hold") {
    holdJob(state, payload.job);
    return;
  }
  if (operation === "resume") {
    resumeJob(state, payload.job);
    return;
  }
  if (operation === "retry") {
    retryJob(state, payload.job);
    return;
  }
  throw invalid("queue operation is invalid");
}

function zeroUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function publicJob(job) {
  return {
    name: job.name,
    state: job.state,
    reason: job.reason,
    conflicts: job.conflicts.map((conflict) => ({
      job: conflict.job,
      paths: [...conflict.paths],
      declared: conflict.declared,
    })),
    after: [...job.after],
    startedAt: job.startedAt,
    ...(Object.hasOwn(job, "pausedAt") ? { pausedAt: job.pausedAt } : {}),
    finishedAt: job.finishedAt,
    ok: job.result?.ok ?? null,
    ...(Object.hasOwn(job, "dispatch")
      ? {
          kind: job.dispatch.kind,
          effort: job.dispatch.effort,
          agent: job.dispatch.agent,
        }
      : {}),
    out: job.out,
  };
}

function publicCapacity(capacity) {
  const interfaces = {};
  for (const key of Reflect.ownKeys(capacity.interfaces)) {
    const entry = capacity.interfaces[key];
    Object.defineProperty(interfaces, key, {
      value: {
        limit: entry.limit,
        cooldownUntil: entry.cooldownUntil,
      },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return {
    max: capacity.max,
    interfaces,
    reasons: capacity.reasons.map((reason) => ({ ...reason })),
  };
}

function publicStatus(dir, state, active = null) {
  let runnerActive = active;
  if (runnerActive === null) {
    const record = readRunnerRecord(dir);
    runnerActive = runnerRecordActive(record);
  }
  const status = {
    dir,
    runner: { active: runnerActive },
    jobs: [...state.jobs]
      .sort((left, right) => left.sequence - right.sequence)
      .map(publicJob),
    needsDecision: state.jobs
      .filter((job) => job.state === "needs_decision")
      .sort((left, right) => left.sequence - right.sequence)
      .map((job) => job.name),
  };
  if (Object.hasOwn(state, "capacity")) {
    status.capacity = publicCapacity(state.capacity);
  }
  return status;
}

export function queueStatus(dirValue) {
  const { dir } = queueDirectory(dirValue);
  const state = loadState(dir);
  return publicStatus(dir, state);
}

function requestPath(dir, id) {
  return join(requestDirectory(dir), `${id}.json`);
}

function processingPath(dir, id) {
  return join(requestDirectory(dir), `${id}.processing`);
}

function responsePath(dir, id) {
  return join(responseDirectory(dir), `${id}.json`);
}

function writeRequest(dir, operation, payload) {
  const id = `${Date.now()}-${process.pid}-${randomUUID()}`;
  const request = {
    contract: REQUEST_CONTRACT,
    version: VERSION,
    id,
    operation,
    payload,
  };
  publishExclusive(requestPath(dir, id), JSON.stringify(request), 0o600);
  return id;
}

function readResponse(dir, id) {
  const path = responsePath(dir, id);
  if (!existsSync(path)) return null;
  const value = readJsonFile(path, "INVALID_STATE", "task queue response is invalid");
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value.contract !== RESPONSE_CONTRACT ||
    value.version !== VERSION ||
    value.id !== id ||
    typeof value.ok !== "boolean"
  ) {
    throw invalidState("task queue response is invalid");
  }
  try {
    unlinkSync(path);
  } catch {}
  if (!value.ok) {
    throw codedError(
      typeof value.error?.code === "string" ? value.error.code : "INTERNAL_ERROR",
      typeof value.error?.message === "string" ? value.error.message : "queue operation failed",
    );
  }
  return value.result;
}

async function waitForResponse(dir, id) {
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  while (true) {
    const response = readResponse(dir, id);
    if (response !== null) return response;
    const pending = existsSync(requestPath(dir, id));
    const processing = existsSync(processingPath(dir, id));
    if (Date.now() >= deadline) {
      if (pending) {
        try {
          unlinkSync(requestPath(dir, id));
          throw codedError("BUSY", "task queue runner did not answer");
        } catch (error) {
          if (error?.code === "BUSY") throw error;
          if (error?.code !== "ENOENT") throw error;
          await defaultSleep(20);
          continue;
        }
      }
      if (processing && runnerRecordActive(readRunnerRecord(dir))) {
        await defaultSleep(20);
        continue;
      }
      const finalResponse = readResponse(dir, id);
      if (finalResponse !== null) return finalResponse;
      throw codedError("BUSY", "task queue runner did not answer");
    }
    await defaultSleep(20);
  }
}

async function submitOrApply(dirValue, operation, payload, now = Date.now) {
  const { dir } = queueDirectory(dirValue);
  let requestId = null;
  const direct = await withMutex(dir, async () => {
    const state = loadState(dir);
    ensureQueueLayout(dir);
    const runner = readRunnerRecord(dir);
    if (runnerRecordActive(runner)) {
      requestId = writeRequest(dir, operation, payload);
      return null;
    }
    removeStaleRunner(dir, runner);
    const draft = cloneState(state);
    const recovered = recoverRunning(draft, now);
    try {
      applyOperation(draft, operation, payload, dir, now);
    } catch (error) {
      if (recovered) saveState(dir, draft, now);
      throw error;
    }
    saveState(dir, draft, now);
    return publicStatus(dir, draft, false);
  });
  return requestId === null ? direct : waitForResponse(dir, requestId);
}

export async function addQueueJobs(dir, jobsValue, optionsValue) {
  const checked = validateQueueJobs(jobsValue, optionsValue);
  const located = queueDirectory(dir);
  ensureQueueOutsideJobs(located.dir, checked.jobs);
  const jobs = validatePreparedQueueJobs({
    jobs: resolveQueueTaskModels(checked.jobs),
  }).jobs;
  return submitOrApply(located.dir, "add", { jobs });
}

export async function decideQueueJob(dir, job, action) {
  return submitOrApply(dir, "decide", { job, action });
}

export async function holdQueueJob(dir, job) {
  return submitOrApply(dir, "hold", { job });
}

export async function resumeQueueJob(dir, job) {
  return submitOrApply(dir, "resume", { job });
}

export async function retryQueueJob(dir, job) {
  return submitOrApply(dir, "retry", { job });
}

function validateRequest(value, id) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value.contract !== REQUEST_CONTRACT ||
    value.version !== VERSION ||
    value.id !== id ||
    typeof value.operation !== "string" ||
    value.payload === null ||
    typeof value.payload !== "object" ||
    Array.isArray(value.payload)
  ) {
    throw invalidState("task queue request is invalid");
  }
  return value;
}

function errorPayload(error) {
  return {
    code: typeof error?.code === "string" ? error.code : "INTERNAL_ERROR",
    message:
      typeof error?.message === "string" && error.message.length > 0
        ? error.message
        : "queue operation failed",
  };
}

async function processRequests(dir, state, now, emit, applyLive = null) {
  const files = readdirSync(requestDirectory(dir))
    .filter((name) => name.endsWith(".json"))
    .sort();
  for (const file of files) {
    const id = file.slice(0, -5);
    const pending = requestPath(dir, id);
    const processing = processingPath(dir, id);
    try {
      renameSync(pending, processing);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    let response;
    let notificationError = null;
    try {
      const request = validateRequest(
        readJsonFile(processing, "INVALID_STATE", "task queue request is invalid"),
        id,
      );
      const draft = cloneState(state);
      const transaction =
        applyLive === null
          ? (applyOperation(draft, request.operation, request.payload, dir, now), null)
          : await applyLive(
              draft,
              request.operation,
              request.payload,
              dir,
              now,
            );
      try {
        saveState(dir, draft, now);
      } catch (error) {
        try {
          await transaction?.rollback?.();
        } catch {}
        throw error;
      }
      replaceState(state, draft);
      response = {
        contract: RESPONSE_CONTRACT,
        version: VERSION,
        id,
        ok: true,
        result: publicStatus(dir, state, true),
      };
      try {
        await emit();
      } catch (error) {
        notificationError = error;
      }
    } catch (error) {
      response = {
        contract: RESPONSE_CONTRACT,
        version: VERSION,
        id,
        ok: false,
        error: errorPayload(error),
      };
    }
    writeJsonAtomic(responsePath(dir, id), response, 0o600);
    try {
      unlinkSync(processing);
    } catch {}
    if (notificationError !== null) throw notificationError;
  }
}

function readPrompt(path) {
  try {
    const bytes = readFileSync(path);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function materializeTask(job) {
  const task = cloneTask(job.task);
  if (Object.hasOwn(task, "promptFile")) {
    const prompt = readPrompt(task.promptFile);
    delete task.promptFile;
    if (prompt === null) return { task: null, reason: "prompt_unreadable" };
    task.prompt = prompt;
  }
  if (Object.hasOwn(job, "dispatch") && !validAgentPrompt(task.prompt)) {
    return { task: null, reason: "invalid_task" };
  }
  try {
    if (Object.hasOwn(task, "securityFile")) {
      const section = readPrompt(task.securityFile);
      delete task.securityFile;
      if (!validAgentPrompt(section)) return { task: null, reason: "prompt_unreadable" };
      task.prompt = appendSecuritySection(task.prompt, section);
    }
    const checked = validateTask(task);
    const promptIndex = Object.hasOwn(job, "dispatch")
      ? job.dispatch.promptIndex
      : null;
    return {
      task:
        promptIndex === null
          ? checked
          : markAgentPromptIndex(checked, promptIndex),
      reason: null,
      promptIndex,
    };
  } catch {
    return { task: null, reason: "invalid_task", promptIndex: null };
  }
}

function failedResult(reason, overrides = {}) {
  return {
    ok: false,
    reason,
    text: "",
    stderr: "",
    exitCode: null,
    signal: null,
    durationMs: 0,
    model: null,
    usage: zeroUsage(),
    turns: 0,
    ...overrides,
  };
}

function thrownReason(error) {
  if (typeof error?.code === "string" && error.code.length > 0) {
    return error.code.toLowerCase();
  }
  return "worker_error";
}

function stopChild(child, signal) {
  if (!child || child.pid === undefined) return;
  try {
    child.kill(signal);
  } catch {}
}

async function runWorkerSubprocess(task, options) {
  if (options.signal.aborted) return failedResult("stopped");
  return new Promise((resolvePromise) => {
    let child;
    let stdout = "";
    let stderr = "";
    let stopped = false;
    let settled = false;
    let controlPublished = false;
    let cgroupHandle = null;
    let fallbackCleanup = Promise.resolve();
    let killTimer = null;
    const pendingControls = new Map();

    function controlFailure(message = "task process has not started or is ending") {
      return codedError("CANNOT_PAUSE", message);
    }

    function settleControl(id, callback, value) {
      const pending = pendingControls.get(id);
      if (!pending) return;
      pendingControls.delete(id);
      clearTimeout(pending.timer);
      callback(pending, value);
    }

    function rejectControls(error) {
      for (const [id] of pendingControls) {
        settleControl(id, (pending) => pending.reject(error));
      }
    }

    const controlTimeoutMs = options.cgroupRoot
      ? CGROUP_CONTROL_BUDGET_MS
      : CONTROL_TIMEOUT_MS;

    function requestControl(action) {
      if (settled || !child?.connected || typeof child.send !== "function") {
        return Promise.reject(controlFailure());
      }
      const id = randomUUID();
      return new Promise((resolveControl, reject) => {
        const timer = setTimeout(() => {
          const timeoutError = controlFailure();
          if (action === "pause" && options.cgroupRoot) {
            timeoutError.unresumedNeedsRecovery = true;
          }
          settleControl(id, (pending) => pending.reject(timeoutError));
          const rollbackAction = action === "pause"
            ? "resume"
            : action === "resume"
              ? "pause"
              : null;
          if (rollbackAction !== null && child?.connected) {
            try {
              child.send({
                type: "control",
                id: randomUUID(),
                action: rollbackAction,
              });
            } catch {}
          }
        }, controlTimeoutMs);
        timer.unref?.();
        pendingControls.set(id, { resolve: resolveControl, reject, timer });
        try {
          child.send({ type: "control", id, action }, (error) => {
            if (error) {
              settleControl(id, (pending) => pending.reject(controlFailure()));
            }
          });
        } catch {
          settleControl(id, (pending) => pending.reject(controlFailure()));
        }
      });
    }

    const remoteControl = Object.freeze({
      pause: () => requestControl("pause"),
      resume: () => requestControl("resume"),
      stop: () => requestControl("stop"),
    });

    function finish(result) {
      if (settled) return;
      settled = true;
      if (killTimer !== null) clearTimeout(killTimer);
      options.signal.removeEventListener("abort", abort);
      rejectControls(controlFailure());
      try {
        options.onControl?.(null);
      } catch {}
      resolvePromise(result);
    }

    function abort() {
      if (settled) return;
      stopped = true;
      void requestControl("stop").catch(() => stopChild(child, "SIGTERM"));
      if (killTimer === null) {
        const hardKillMs =
          (Number.isSafeInteger(options.killGraceMs) ? options.killGraceMs : 5000) +
          CGROUP_CONTROL_BUDGET_MS +
          5000;
        killTimer = setTimeout(() => {
          if (cgroupHandle !== null) {
            const handle = cgroupHandle;
            fallbackCleanup = terminateTaskCgroup(handle, {
              killGraceMs: options.killGraceMs ?? 5000,
            })
              .catch(() => {})
              .finally(() => removeTaskCgroup(handle).catch(() => {}));
          }
          stopChild(child, "SIGKILL");
        }, hardKillMs);
        killTimer.unref?.();
      }
    }

    try {
      child = spawn(
        process.execPath,
        ["--input-type=module", "--eval", WORKER_SOURCE],
        {
          cwd: task.cwd,
          env: process.env,
          shell: false,
          detached: true,
          stdio: ["pipe", "pipe", "pipe", "ipc"],
        },
      );
    } catch {
      finish(failedResult(stopped ? "stopped" : "spawn_failed"));
      return;
    }
    options.signal.addEventListener("abort", abort, { once: true });
    child.on("message", (message) => {
      if (message !== null && typeof message === "object" && message.type === "cgroup-created") {
        cgroupHandle = message.handle ?? null;
        return;
      }
      if (
        message !== null &&
        typeof message === "object" &&
        message.type === "control-ready"
      ) {
        if (!controlPublished) {
          controlPublished = true;
          try {
            options.onControl?.(remoteControl);
          } catch {
            abort();
          }
        }
        return;
      }
      if (
        message === null ||
        typeof message !== "object" ||
        message.type !== "control-result" ||
        typeof message.id !== "string" ||
        typeof message.ok !== "boolean"
      ) {
        return;
      }
      if (message.ok) {
        settleControl(message.id, (pending) => pending.resolve());
        return;
      }
      const error = codedError(
        typeof message.error?.code === "string"
          ? message.error.code
          : "CANNOT_PAUSE",
        typeof message.error?.message === "string"
          ? message.error.message
          : "task process cannot be controlled",
      );
      if (Array.isArray(message.error?.unresumed)) {
        error.unresumed = message.error.unresumed;
      }
      if (message.error?.needsRecovery === true) {
        error.unresumedNeedsRecovery = true;
      }
      settleControl(message.id, (pending) => pending.reject(error));
    });
    child.once("disconnect", () => rejectControls(controlFailure()));
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.once("error", () => {
      finish(failedResult(stopped ? "stopped" : "spawn_failed", { stderr }));
    });
    child.once("close", (code, signal) => {
      void fallbackCleanup.finally(() => {
        let value;
        try {
          value = JSON.parse(stdout);
        } catch {
          finish(
            failedResult(stopped ? "stopped" : "worker_error", {
              stderr,
              exitCode: code,
              signal,
            }),
          );
          return;
        }
        if (value?.result && typeof value.result === "object") {
          finish(value.result);
          return;
        }
        finish(
          failedResult(stopped ? "stopped" : thrownReason(value?.error), {
            stderr,
            exitCode: code,
            signal,
          }),
        );
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({
      task,
      gitDir: options.gitDir ?? null,
      cgroupRoot: options.cgroupRoot ?? null,
      killGraceMs: options.killGraceMs ?? 5000,
      ...(options.agentPromptIndex === null
        ? {}
        : { agentPromptIndex: options.agentPromptIndex }),
    }));
    if (options.signal.aborted) abort();
  });
}

async function executeJob(job, controller, deps, onControl, onPrompt, cgroupRoot) {
  const materialized = materializeTask(job);
  if (materialized.task === null) return failedResult(materialized.reason);
  onPrompt(typeof materialized.task.prompt === "string" ? materialized.task.prompt : "");
  let gitDir = null;
  try {
    if (
      !Object.hasOwn(materialized.task, "command") &&
      materialized.task.sandbox === "bwrap"
    ) {
      gitDir = commonGitDir(materialized.task.cwd);
    }
    const worker = deps.runWorker ?? runWorkerSubprocess;
    return await worker(materialized.task, {
      signal: controller.signal,
      gitDir,
      onControl,
      ...(cgroupRoot !== null ? { cgroupRoot } : {}),
      ...(deps.runWorker === null
        ? { agentPromptIndex: materialized.promptIndex }
        : {}),
    });
  } catch (error) {
    return failedResult(thrownReason(error));
  } finally {
    try {
      onControl(null);
    } catch {}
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

function resultMetadata(result, task) {
  return {
    ok: result.ok === true,
    reason: result.reason ?? null,
    exitCode: result.exitCode ?? null,
    signal: result.signal ?? null,
    durationMs:
      typeof result.durationMs === "number" && Number.isFinite(result.durationMs)
        ? Math.max(0, result.durationMs)
        : 0,
    model: typeof result.model === "string" ? result.model : null,
    ...stdoutMetadata(result, Object.hasOwn(task, "command")),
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
    turns: Number.isFinite(result.turns) ? Math.max(0, result.turns) : 0,
  };
}

function writeJobOutput(dir, job, result) {
  const out = join(outputDirectory(dir), `${job.name}-${job.attempts}.txt`);
  writeFileSync(out, typeof result.text === "string" ? result.text : "", {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  chmodSync(out, 0o600);
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (stderr.length > 0) {
    const stderrOut = join(
      outputDirectory(dir),
      `${job.name}-${job.attempts}.stderr.txt`,
    );
    writeFileSync(stderrOut, stderr.slice(-4000), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    chmodSync(stderrOut, 0o600);
  }
  return out;
}

function dependenciesFinished(job, byName) {
  for (const name of job.after) {
    const dependency = byName.get(name);
    if (!dependency) throw invalidState("task queue dependency is invalid");
    if (!TERMINAL_STATES.has(dependency.state)) return false;
  }
  return true;
}

function jobInterface(job) {
  if (Object.hasOwn(job.task, "command")) {
    return `command:${basename(job.task.command[0])}`;
  }
  return `pi:${job.task.model.slice(0, job.task.model.indexOf("/"))}`;
}

function capacityMilliseconds(now) {
  const value = nowMilliseconds(now);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid("queue clock returned an invalid capacity time");
  }
  return value;
}

function unknownMachine() {
  return {
    cpus: null,
    load1: null,
    memoryTotal: null,
    memoryAvailable: null,
    diskAvailable: null,
  };
}

function machineReading(value) {
  try {
    decideSlots({
      machine: value,
      running: [],
      limits: { max: 1 },
      interfaces: {},
      candidates: [],
      now: 0,
    });
    return value;
  } catch {
    return unknownMachine();
  }
}

function sameReasons(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function startExitCode(state) {
  if (state.jobs.some((job) =>
    job.state === "needs_decision" ||
    job.state === "held" ||
    job.state === "interrupted"
  )) {
    return 3;
  }
  if (state.jobs.some((job) => job.state === "failed")) return 2;
  return 0;
}

function validateRunQueueOptions(value) {
  const options = plainDataObject(
    value,
    [
      "dir",
      "jobs",
      "concurrency",
      "maxConcurrency",
      "exitWhenIdle",
      "onState",
      "onJobResult",
      "onPauseWarning",
      "signal",
      "cgroupRoot",
    ],
    "queue run options",
  );
  if (!Object.hasOwn(options, "dir")) throw invalid("queue run options.dir is required");
  const concurrency = options.concurrency ?? 1;
  const automatic = concurrency === "auto";
  if (!automatic && (!Number.isSafeInteger(concurrency) || concurrency < 1)) {
    throw invalid("queue run options.concurrency is invalid");
  }
  let maxConcurrency = null;
  if (automatic) {
    maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    if (
      !Number.isSafeInteger(maxConcurrency) ||
      maxConcurrency < 1 ||
      maxConcurrency > MAX_AUTO_CONCURRENCY
    ) {
      throw invalid("queue run options.maxConcurrency is invalid");
    }
  } else if (Object.hasOwn(options, "maxConcurrency")) {
    throw invalid("queue run options.maxConcurrency requires automatic concurrency");
  }
  const exitWhenIdle = options.exitWhenIdle ?? false;
  if (typeof exitWhenIdle !== "boolean") {
    throw invalid("queue run options.exitWhenIdle is invalid");
  }
  const onState = options.onState ?? null;
  if (onState !== null && typeof onState !== "function") {
    throw invalid("queue run options.onState is invalid");
  }
  const onJobResult = options.onJobResult ?? null;
  if (onJobResult !== null && typeof onJobResult !== "function") {
    throw invalid("queue run options.onJobResult is invalid");
  }
  const onPauseWarning = options.onPauseWarning ?? null;
  if (onPauseWarning !== null && typeof onPauseWarning !== "function") {
    throw invalid("queue run options.onPauseWarning is invalid");
  }
  const signal = options.signal ?? null;
  if (
    signal !== null &&
    (typeof signal !== "object" ||
      typeof signal.aborted !== "boolean" ||
      typeof signal.addEventListener !== "function" ||
      typeof signal.removeEventListener !== "function")
  ) {
    throw invalid("queue run options.signal is invalid");
  }
  const cgroupRoot = options.cgroupRoot ?? null;
  if (cgroupRoot !== null && (typeof cgroupRoot !== "string" || cgroupRoot.trim() === "" || cgroupRoot.includes("\0"))) throw invalid("queue run options.cgroupRoot is invalid");
  let jobs = null;
  if (options.jobs !== undefined && options.jobs !== null) {
    jobs = validateQueueJobs(
      Array.isArray(options.jobs) ? { jobs: options.jobs } : options.jobs,
      { baseDir: "/" },
    ).jobs;
  }
  return {
    dir: options.dir,
    jobs,
    concurrency,
    maxConcurrency,
    exitWhenIdle,
    onState,
    onJobResult,
    onPauseWarning,
    signal,
    cgroupRoot,
  };
}

function validateQueueDeps(value) {
  const deps = plainDataObject(
    value,
    ["runWorker", "readMachine", "now", "sleep"],
    "queue deps",
  );
  for (const key of Reflect.ownKeys(deps)) {
    if (typeof deps[key] !== "function") throw invalid(`queue deps.${key} is invalid`);
  }
  return {
    runWorker: deps.runWorker ?? null,
    readMachine: deps.readMachine ?? readCapacityMachine,
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? defaultSleep,
  };
}

export async function runQueue(optionsValue, depsValue = {}) {
  const checkedOptions = validateRunQueueOptions(optionsValue);
  const deps = validateQueueDeps(depsValue);
  const located = queueDirectory(checkedOptions.dir, { allowMissing: true });
  if (checkedOptions.jobs) {
    ensureQueueOutsideJobs(located.dir, checkedOptions.jobs);
  }
  let resolvedCgroupRoot = null;
  if (checkedOptions.cgroupRoot !== null) {
    let existing = [];
    if (located.exists && existsSync(statePath(located.dir))) {
      try {
        existing = loadState(located.dir).jobs.map((job) => job.task.cwd);
      } catch {}
    }
    const incoming = checkedOptions.jobs?.map((job) => job.cwd) ?? [];
    const cgroupInfo = await assertCgroupRoot(checkedOptions.cgroupRoot, [
      located.dir,
      ...existing,
      ...incoming,
    ]);
    resolvedCgroupRoot = cgroupInfo.rootDir;
  }
  const options = {
    ...checkedOptions,
    cgroupRoot: resolvedCgroupRoot,
    jobs:
      checkedOptions.jobs === null
        ? null
        : validatePreparedQueueJobs({
            jobs: resolveQueueTaskModels(checkedOptions.jobs),
          }).jobs,
  };
  if (options.jobs) ensureQueueOutsideJobs(located.dir, options.jobs);

  let state;
  let runnerRecord;
  await (async () => {
    if (!located.exists) state = initializeQueue(located.dir, deps.now);
    const release = await acquireMutex(located.dir);
    try {
      if (located.exists) state = loadState(located.dir);
      if (options.cgroupRoot !== null) {
        assertCgroupOutsidePaths(options.cgroupRoot, [
          located.dir,
          ...state.jobs.map((job) => job.task.cwd),
          ...(options.jobs?.map((job) => job.cwd) ?? []),
        ]);
      }
      ensureQueueLayout(located.dir);
      const existingRunner = readRunnerRecord(located.dir);
      if (runnerRecordActive(existingRunner)) {
        throw codedError("BUSY", "task queue already has a runner");
      }
      removeStaleRunner(located.dir, existingRunner);
      const draft = cloneState(state);
      let changed = recoverRunning(draft, deps.now);
      if (options.jobs) {
        addJobsToState(draft, options.jobs, located.dir);
        changed = true;
      }
      if (options.concurrency === "auto") {
        draft.capacity = {
          max: options.maxConcurrency,
          interfaces: Object.hasOwn(draft, "capacity")
            ? draft.capacity.interfaces
            : {},
          reasons: [],
        };
        changed = true;
      } else if (Object.hasOwn(draft, "capacity")) {
        delete draft.capacity;
        changed = true;
      }
      if (changed) {
        saveState(located.dir, draft, deps.now);
        state = draft;
      }
      runnerRecord = claimRunner(located.dir);
    } finally {
      release();
    }
  })();

  const dir = located.dir;
  const active = new Map();
  const unresumedJobs = new Set();
  const completions = [];
  let wakeResolve = null;
  let signalCount = 0;
  let stopping = false;
  let stateOutputEnabled = options.onState !== null;
  let failed = false;
  let failure = null;
  let cachedMachine = null;
  let machineReadAt = null;

  function rememberFailure(error) {
    stopping = true;
    if (!failed) {
      failed = true;
      failure = error;
    }
  }

  function wake() {
    const resolveWake = wakeResolve;
    wakeResolve = null;
    resolveWake?.();
  }

  async function emit(activeValue = true) {
    if (!stateOutputEnabled) return;
    try {
      await options.onState(publicStatus(dir, state, activeValue));
    } catch (error) {
      stateOutputEnabled = false;
      rememberFailure(error);
      throw error;
    }
  }

  function requireActiveControl(name) {
    const control = active.get(name)?.control ?? null;
    if (
      control === null ||
      typeof control.pause !== "function" ||
      typeof control.resume !== "function"
    ) {
      throw codedError(
        "CANNOT_PAUSE",
        `job process has not started or is ending: ${name}`,
      );
    }
    return control;
  }

  async function applyLiveOperation(draft, operation, payload, operationDir, now) {
    if (operation === "add" && options.cgroupRoot !== null) {
      const checked = validatePreparedQueueJobs({ jobs: payload.jobs });
      assertCgroupOutsidePaths(options.cgroupRoot, [
        operationDir,
        ...draft.jobs.map((job) => job.task.cwd),
        ...checked.jobs.map((job) => job.cwd),
      ]);
    }
    if (operation !== "hold" && operation !== "resume") {
      applyOperation(draft, operation, payload, operationDir, now);
      return null;
    }
    if (typeof payload.job !== "string" || !NAME_PATTERN.test(payload.job)) {
      applyOperation(draft, operation, payload, operationDir, now);
      return null;
    }
    const job = requireJob(draft, payload.job);
    if (job.state !== "running") {
      applyOperation(draft, operation, payload, operationDir, now);
      return null;
    }

    if (operation === "hold") {
      if (Object.hasOwn(job, "pausedAt")) {
        throw invalidState(`job is already paused: ${job.name}`);
      }
      assertRunningPauseSupported();
      const control = requireActiveControl(job.name);
      try {
        await control.pause();
      } catch (error) {
        if (
          error?.unresumedNeedsRecovery === true ||
          Boolean(error?.unresumedHandle) ||
          (Array.isArray(error?.unresumed) && error.unresumed.length > 0)
        ) {
          unresumedJobs.add(job.name);
        }
        throw error;
      }
      unresumedJobs.delete(job.name);
      job.pausedAt = nowIso(now);
      return { rollback: () => control.resume() };
    }
    const retryingUnresumed = unresumedJobs.has(job.name);
    if (!Object.hasOwn(job, "pausedAt") && !retryingUnresumed) {
      throw invalidState(`job is not paused: ${job.name}`);
    }
    assertRunningPauseSupported();
    const control = requireActiveControl(job.name);
    try {
      await control.resume();
    } catch (error) {
      if (
        error?.unresumedNeedsRecovery === true ||
        Boolean(error?.unresumedHandle) ||
        (Array.isArray(error?.unresumed) && error.unresumed.length > 0)
      ) {
        unresumedJobs.add(job.name);
      }
      throw error;
    }
    unresumedJobs.delete(job.name);
    const hadPausedAt = Object.hasOwn(job, "pausedAt");
    delete job.pausedAt;
    return hadPausedAt ? { rollback: () => control.pause() } : null;
  }

  function stopRunningJobs() {
    for (const record of active.values()) record.controller.abort();
  }

  function handleSignal() {
    signalCount += 1;
    stopping = true;
    if (signalCount === 1) {
      const paused = state.jobs
        .filter((job) => job.state === "running" && Object.hasOwn(job, "pausedAt"))
        .sort((left, right) => left.sequence - right.sequence)
        .map((job) => job.name);
      if (paused.length > 0) {
        try {
          options.onPauseWarning?.(paused);
        } catch {}
      }
    }
    if (signalCount >= 2) stopRunningJobs();
    wake();
  }

  const externalSignal = () => handleSignal();
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  options.signal?.addEventListener("abort", externalSignal, { once: true });
  if (options.signal?.aborted) handleSignal();

  async function readMachineForSchedule() {
    const now = capacityMilliseconds(deps.now);
    if (
      cachedMachine === null ||
      machineReadAt === null ||
      now < machineReadAt ||
      now - machineReadAt >= MACHINE_CACHE_MS
    ) {
      machineReadAt = now;
      try {
        cachedMachine = machineReading(await deps.readMachine({ path: dir }));
      } catch {
        cachedMachine = unknownMachine();
      }
    }
    return { machine: cachedMachine, now };
  }

  const hookPromises = new Set();

  async function finalizeCompletion(completion) {
    const job = requireJob(state, completion.name);
    if (job.out === null) job.out = writeJobOutput(dir, job, completion.result);
    if (job.result === null) {
      const metadata = resultMetadata(completion.result, job.task);
      let finishedAt = null;
      if (Object.hasOwn(state, "capacity")) {
        const finishedAtMilliseconds = capacityMilliseconds(deps.now);
        finishedAt = new Date(finishedAtMilliseconds).toISOString();
        state.capacity.interfaces = recordResult(state.capacity.interfaces, {
          interface: jobInterface(job),
          ok: metadata.ok,
          reason: metadata.ok ? null : metadata.reason ?? "failed",
          finishedAt: finishedAtMilliseconds,
        });
      }
      job.result = metadata;
      delete job.pausedAt;
      job.state = metadata.ok ? "done" : "failed";
      job.reason = metadata.ok ? null : metadata.reason ?? "failed";
      job.finishedAt = finishedAt ?? nowIso(deps.now);
    }
    saveState(dir, state, deps.now);
    await emit();
    if (options.onJobResult !== null) {
      const dispatch = Object.hasOwn(job, "dispatch") ? job.dispatch : null;
      // Never await the hook here: a slow or hung hook must not stall scheduling.
      const record = {
          name: job.name,
          ok: job.result.ok,
          reason: job.result.reason,
          exitCode: job.result.exitCode,
          signal: job.result.signal,
          durationMs: job.result.durationMs,
          model: job.result.model,
          usage: { ...job.result.usage },
          kind: dispatch?.kind ?? null,
          effort: dispatch?.effort ?? job.task.effort ?? null,
          node: null,
          ...(dispatch === null ? {} : { agent: dispatch.agent }),
          mode: job.task.mode ?? null,
          prompt: completion.prompt ?? "",
          out: typeof completion.result.text === "string" ? completion.result.text : "",
      };
      const pending = Promise.resolve()
        .then(() => options.onJobResult(record))
        .catch(() => {});
      hookPromises.add(pending);
      pending.finally(() => hookPromises.delete(pending));
    }
  }

  function launch(job) {
    const controller = new AbortController();
    const record = { controller, promise: null, control: null, prompt: "" };
    active.set(job.name, record);
    record.promise = executeJob(job, controller, deps, (control) => {
      record.control = control;
      wake();
    }, (prompt) => {
      record.prompt = prompt;
    }, options.cgroupRoot)
      .then((result) => {
        completions.push({ name: job.name, result, prompt: record.prompt });
      })
      .catch((error) => {
        completions.push({
          name: job.name,
          result: failedResult(thrownReason(error)),
          prompt: record.prompt,
        });
      })
      .finally(() => wake());
  }

  async function processCompletions() {
    while (completions.length > 0) {
      const completion = completions[0];
      active.delete(completion.name);
      unresumedJobs.delete(completion.name);
      await finalizeCompletion(completion);
      completions.shift();
    }
  }

  async function drainCompletions() {
    while (completions.length > 0) {
      const completion = completions.shift();
      active.delete(completion.name);
      unresumedJobs.delete(completion.name);
      try {
        await finalizeCompletion(completion);
      } catch (error) {
        rememberFailure(error);
      }
    }
  }

  async function scheduleNumeric() {
    const byName = new Map(state.jobs.map((job) => [job.name, job]));
    while (!stopping && active.size < options.concurrency) {
      const job = state.jobs
        .filter((entry) => entry.state === "queued")
        .sort((left, right) => left.sequence - right.sequence)
        .find((entry) => dependenciesFinished(entry, byName));
      if (!job) break;
      job.state = "running";
      job.reason = null;
      job.attempts += 1;
      job.startedAt = nowIso(deps.now);
      job.finishedAt = null;
      job.result = null;
      job.out = null;
      saveState(dir, state, deps.now);
      launch(job);
      await emit();
    }
  }

  async function scheduleAutomatic() {
    if (stopping) return;
    const byName = new Map(state.jobs.map((job) => [job.name, job]));
    const eligible = state.jobs
      .filter((job) => job.state === "queued")
      .sort((left, right) => left.sequence - right.sequence)
      .filter((job) => dependenciesFinished(job, byName));
    const running = state.jobs
      .filter((job) => job.state === "running")
      .map((job) => {
        const startedAt = Date.parse(job.startedAt);
        if (!Number.isSafeInteger(startedAt) || startedAt < 0) {
          throw invalidState("task queue running timestamp is invalid");
        }
        return {
          name: job.name,
          interface: jobInterface(job),
          startedAt,
        };
      });
    const reading = await readMachineForSchedule();
    if (stopping) return;
    const decision = decideSlots({
      machine: reading.machine,
      running,
      limits: { max: state.capacity.max },
      interfaces: state.capacity.interfaces,
      candidates: eligible.map((job) => ({
        name: job.name,
        interface: jobInterface(job),
      })),
      now: reading.now,
    });
    const selected = decision.start.map((name) => {
      const job = byName.get(name);
      if (!job || job.state !== "queued") throw invalidState();
      return job;
    });
    let changed = !sameReasons(state.capacity.reasons, decision.reasons);
    state.capacity.reasons = decision.reasons;
    const startedAt = selected.length > 0
      ? new Date(reading.now).toISOString()
      : null;
    for (const job of selected) {
      job.state = "running";
      job.reason = null;
      job.attempts += 1;
      job.startedAt = startedAt;
      job.finishedAt = null;
      job.result = null;
      job.out = null;
      changed = true;
    }
    if (!changed) return;
    saveState(dir, state, deps.now);
    for (const job of selected) launch(job);
    await emit();
  }

  async function schedule() {
    if (options.concurrency === "auto") {
      await scheduleAutomatic();
    } else {
      await scheduleNumeric();
    }
  }

  async function resumePausedAfterFailure() {
    let changed = false;
    for (const job of state.jobs) {
      if (job.state !== "running" || !Object.hasOwn(job, "pausedAt")) continue;
      const record = active.get(job.name);
      try {
        if (!record?.control || typeof record.control.resume !== "function") {
          throw new Error("pause control is unavailable");
        }
        await record.control.resume();
        delete job.pausedAt;
        changed = true;
      } catch {
        // A runner failure must not terminate running work. A second user
        // signal remains the only path that aborts the worker.
      }
    }
    if (changed) {
      try {
        saveState(dir, state, deps.now);
      } catch {}
    }
  }

  async function drainActiveAfterFailure() {
    while (active.size > 0) {
      try {
        await processRequests(
          dir,
          state,
          deps.now,
          () => emit(),
          applyLiveOperation,
        );
      } catch (error) {
        rememberFailure(error);
      }
      await drainCompletions();
      if (active.size > 0) {
        try {
          await deps.sleep(POLL_MS);
        } catch {}
      }
    }
  }

  try {
    await emit();
    while (true) {
      await processRequests(
        dir,
        state,
        deps.now,
        () => emit(),
        applyLiveOperation,
      );
      await processCompletions();
      await schedule();

      const hasQueued = state.jobs.some((job) => job.state === "queued");
      if (stopping && active.size === 0) break;
      if (options.exitWhenIdle && !hasQueued && active.size === 0) break;

      await new Promise((resolvePromise) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          wakeResolve = null;
          resolvePromise();
        };
        wakeResolve = finish;
        Promise.resolve(deps.sleep(POLL_MS)).then(finish, finish);
      });
    }
  } catch (error) {
    rememberFailure(error);
  } finally {
    try {
      if (failed) await resumePausedAfterFailure();
      if (failed) await drainActiveAfterFailure();
      else if (active.size > 0) {
        await Promise.allSettled([...active.values()].map((entry) => entry.promise));
      }
      await drainCompletions();

      let release = null;
      try {
        release = await acquireMutex(dir);
        try {
          await processRequests(
            dir,
            state,
            deps.now,
            () => emit(),
            applyLiveOperation,
          );
        } catch (error) {
          rememberFailure(error);
        }
      } catch (error) {
        rememberFailure(error);
      } finally {
        releaseRunner(dir, runnerRecord);
        release?.();
      }

      try {
        await emit(false);
      } catch (error) {
        rememberFailure(error);
      }
      // Give result hooks a bounded chance to finish; a hung hook cannot hold the runner.
      if (hookPromises.size > 0) {
        // Referenced on purpose: an unref'd timer lets the loop drain with this await pending.
        let timer = null;
        await Promise.race([
          Promise.allSettled([...hookPromises]),
          new Promise((resolve) => { timer = setTimeout(resolve, HOOK_DRAIN_MS); }),
        ]);
        clearTimeout(timer);
      }
    } finally {
      process.removeListener("SIGINT", handleSignal);
      process.removeListener("SIGTERM", handleSignal);
      options.signal?.removeEventListener("abort", externalSignal);
    }
  }

  if (failed) throw failure;
  return {
    status: publicStatus(dir, state, false),
    exitCode: startExitCode(state),
  };
}
