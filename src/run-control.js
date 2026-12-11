import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { missingOptionMessage } from "./cli-errors.js";
import { agentPromptIndexOf, validateTask } from "./headless.js";
import { invalidKeysMessage } from "./key-errors.js";
import { canonicalProspectivePath, pathContains } from "./task-conflict.js";
import {
  assertCgroupRoot,
  CGROUP_CONTROL_BUDGET_MS,
  removeTaskCgroup,
  terminateTaskCgroup,
} from "./cgroup-freeze.js";

const CONTRACT = "pm.run-control";
const RUNNER_CONTRACT = "pm.run-control-runner";
const REQUEST_CONTRACT = "pm.run-control-request";
const RESPONSE_CONTRACT = "pm.run-control-response";
const RESULT_CONTRACT = "pm.run-control-result";
const VERSION = 1;

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RUN_ID_PATTERN = /^[0-9a-f]{32}$/;
const REQUEST_FILE_PATTERN = /^[A-Za-z0-9._-]+\.(?:json|processing)$/;
const RESPONSE_FILE_PATTERN = /^[A-Za-z0-9._-]+\.json$/;
const TEMP_FILE_PATTERN = /^\.(?:control\.json|lock|[A-Za-z0-9._-]+\.json)\.(\d+)\.[0-9a-f-]+\.tmp$/;
const LOCK_RECLAIM_FILE = ".lock.0.00000000-0000-0000-0000-000000000000.tmp";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_REQUEST_TIMEOUT_MS = 60_000;
const CONTROL_TIMEOUT_MS = 6_000;
const POLL_MS = 20;

const WORKER_OPTION_KEYS = [
  "launch",
  "logFile",
  "killGraceMs",
  "gitDir",
  "signal",
  "onControl",
];
const CONTROL_OPTION_KEYS = ["controlDir", "cgroupRoot", "onPauseWarning", "now"];
const CONTROLLER_OPTION_KEYS = [
  "controlDir",
  "mode",
  "jobNames",
  "onPauseWarning",
  "now",
];
const CLIENT_OPTION_KEYS = ["job", "timeoutMs"];

const SNAPSHOT_KEYS = [
  "contract",
  "version",
  "runId",
  "controlVersion",
  "mode",
  "state",
  "runner",
  "startedAt",
  "updatedAt",
  "finishedAt",
  "round",
  "warnings",
  "jobs",
];
const SNAPSHOT_JOB_KEYS = [
  "name",
  "round",
  "state",
  "pausedAt",
  "ok",
  "reason",
  "controlVersion",
];
const RUNNER_KEYS = ["pid", "startTime"];
const RUNNER_LOCK_KEYS = ["contract", "version", "pid", "startTime", "runId"];
const REQUEST_KEYS = ["contract", "version", "id", "runId", "action", "job"];
const JOB_TERMINAL_STATES = new Set(["done", "failed", "stopped"]);
const JOB_STATES = new Set(["waiting", "held", "running", "done", "failed", "stopped"]);
const ZOMBIE_STATES = new Set(["Z", "X", "x"]);

const HEADLESS_MODULE_URL = new URL("./headless.js", import.meta.url).href;
const CGROUP_MODULE_URL = new URL("./cgroup-freeze.js", import.meta.url).href;
const HOSTED_WORKER_SOURCE = `
import { markAgentPromptIndex, runWorker } from ${JSON.stringify(HEADLESS_MODULE_URL)};
import { DISCONNECT_UNFREEZE_RETRY_DELAYS_MS, readCgroupMembers, unfreezeTaskCgroup } from ${JSON.stringify(CGROUP_MODULE_URL)};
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
    logFile: payload.logFile ?? null,
    killGraceMs: payload.killGraceMs,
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
  process.stdout.write(JSON.stringify({ error: errorPayload(error) }));
} finally {
  if (disconnectRecoveryNeeded && activeCgroup !== null) {
    try { await unfreezeTaskCgroup(activeCgroup); } catch {}
  }
  process.removeListener("message", onMessage);
  process.removeListener("disconnect", onDisconnect);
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

function invalidState(message = "run control state is invalid") {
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

function denseStringArray(value, name) {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid(`${name} must be a non-empty array`);
  }
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (
      !descriptor?.enumerable ||
      !("value" in descriptor) ||
      typeof descriptor.value !== "string"
    ) {
      throw invalid(`${name} must contain strings`);
    }
    result.push(descriptor.value);
  }
  if (Reflect.ownKeys(value).length !== value.length + 1) {
    throw invalid(`${name} must be a dense array`);
  }
  return result;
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

function validateControlDirSyntax(value) {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw invalid("control-dir is invalid");
  }
  return resolve(value);
}

function clockIso(now) {
  const value = now();
  const ms = value instanceof Date ? value.getTime() : value;
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    throw invalid("run control clock returned an invalid time");
  }
  return new Date(ms).toISOString();
}

function sleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function isIsoUtc(value) {
  if (typeof value !== "string") return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function readLinuxProcStat(pid) {
  if (process.platform !== "linux") return null;
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = text.lastIndexOf(")");
    if (close === -1) return null;
    const fields = text.slice(close + 2).trim().split(/\s+/);
    if (fields.length < 20) return null;
    const startTime = fields[19];
    if (typeof startTime !== "string" || !/^\d+$/.test(startTime)) return null;
    return { state: fields[0], startTime };
  } catch {
    return null;
  }
}

function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function runnerRecordActive(record) {
  if (record === null || typeof record !== "object") return false;
  if (!Number.isSafeInteger(record.pid) || record.pid < 1) return false;
  if (!processExists(record.pid)) return false;
  if (process.platform === "linux") {
    const stat = readLinuxProcStat(record.pid);
    if (stat === null) return false;
    if (ZOMBIE_STATES.has(stat.state)) return false;
    if (record.startTime !== null && stat.startTime !== record.startTime) {
      return false;
    }
  }
  return true;
}

function ownRunnerIdentity() {
  return {
    pid: process.pid,
    startTime:
      process.platform === "linux"
        ? (readLinuxProcStat(process.pid)?.startTime ?? null)
        : null,
  };
}

function writeExclusive(path, contents, mode = 0o600, { sync = false } = {}) {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      mode,
    );
    writeFileSync(fd, contents);
    if (sync) fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(path, mode);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    throw error;
  }
}

function writeJsonAtomic(path, value, mode = 0o600) {
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    writeExclusive(temporary, JSON.stringify(value), mode, { sync: true });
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

function readJsonRegularFile(path, code, message) {
  let bytes;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      throw invalid("control directory must not contain symlinks");
    }
    if (!stat.isFile()) {
      throw codedError(code, message);
    }
    bytes = readFileSync(path);
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw error;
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

function controlJsonPath(dir) {
  return join(dir, "control.json");
}

function lockFilePath(dir) {
  return join(dir, "lock");
}

function requestsDirPath(dir) {
  return join(dir, "requests");
}

function responsesDirPath(dir) {
  return join(dir, "responses");
}

function requestFilePath(dir, id) {
  return join(requestsDirPath(dir), `${id}.json`);
}

function processingFilePath(dir, id) {
  return join(requestsDirPath(dir), `${id}.processing`);
}

function responseFilePath(dir, id) {
  return join(responsesDirPath(dir), `${id}.json`);
}

function inspectChildEntries(dirPath, allowedPattern, { allowTemp = false } = {}) {
  let names;
  try {
    names = readdirSync(dirPath);
  } catch {
    throw invalid("control directory could not be inspected");
  }
  for (const name of names) {
    const entryPath = join(dirPath, name);
    let stat;
    try {
      stat = lstatSync(entryPath);
    } catch (error) {
      if (error?.code === "ENOENT" && allowTemp) continue;
      throw invalid("control directory could not be inspected");
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw invalid("control directory contains an invalid entry");
    }
    if (allowTemp && TEMP_FILE_PATTERN.test(name)) continue;
    if (!allowedPattern.test(name)) {
      throw invalid("control directory contains a foreign file");
    }
  }
}

function inspectControlDirEntries(canonicalDir, { allowTemp = false } = {}) {
  let names;
  try {
    names = readdirSync(canonicalDir);
  } catch {
    throw invalid("control directory could not be inspected");
  }
  for (const name of names) {
    const entryPath = join(canonicalDir, name);
    let stat;
    try {
      stat = lstatSync(entryPath);
    } catch (error) {
      if (error?.code === "ENOENT" && allowTemp) continue;
      throw invalid("control directory could not be inspected");
    }
    if (stat.isSymbolicLink()) {
      throw invalid("control directory must not contain symlinks");
    }
    if (allowTemp && TEMP_FILE_PATTERN.test(name) && stat.isFile()) {
      continue;
    }
    if (name === "control.json" || name === "lock") {
      if (!stat.isFile()) {
        throw invalid("control directory contains an invalid file");
      }
      continue;
    }
    if (name === "requests") {
      if (!stat.isDirectory()) {
        throw invalid("control requests entry must be a directory");
      }
      inspectChildEntries(entryPath, REQUEST_FILE_PATTERN, { allowTemp });
      continue;
    }
    if (name === "responses") {
      if (!stat.isDirectory()) {
        throw invalid("control responses entry must be a directory");
      }
      inspectChildEntries(entryPath, RESPONSE_FILE_PATTERN, { allowTemp });
      continue;
    }
    throw invalid("control directory contains a foreign entry");
  }
}

function validateRunnerObject(runner) {
  try {
    plainDataObject(runner, RUNNER_KEYS, "control runner");
  } catch {
    throw invalidState();
  }
  if (
    !Object.hasOwn(runner, "pid") ||
    !Object.hasOwn(runner, "startTime") ||
    !Number.isSafeInteger(runner.pid) ||
    runner.pid < 1 ||
    !(
      runner.startTime === null ||
      (typeof runner.startTime === "string" && /^\d+$/.test(runner.startTime))
    )
  ) {
    throw invalidState();
  }
}

function validateSnapshotJob(job, mode, expectedRound, maxVersion, seenNames) {
  if (job === null || typeof job !== "object" || Array.isArray(job)) {
    throw invalidState();
  }
  const prototype = Object.getPrototypeOf(job);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalidState();
  }
  const keys = Reflect.ownKeys(job);
  for (const key of keys) {
    if (typeof key !== "string" || !SNAPSHOT_JOB_KEYS.includes(key)) {
      throw invalidState();
    }
  }
  for (const required of ["name", "round", "state", "ok", "reason", "controlVersion"]) {
    if (!Object.hasOwn(job, required)) throw invalidState();
  }
  if (typeof job.name !== "string" || !NAME_PATTERN.test(job.name)) {
    throw invalidState();
  }
  if (mode === "run" && job.name !== "run") throw invalidState();
  if (seenNames.has(job.name)) throw invalidState();
  seenNames.add(job.name);

  if (job.round !== expectedRound) throw invalidState();
  if (!JOB_STATES.has(job.state)) throw invalidState();
  if (
    !Number.isSafeInteger(job.controlVersion) ||
    job.controlVersion < 1 ||
    job.controlVersion > maxVersion
  ) {
    throw invalidState();
  }

  if (Object.hasOwn(job, "pausedAt")) {
    if (job.state !== "running" || !isIsoUtc(job.pausedAt)) {
      throw invalidState();
    }
  }

  if (job.state === "waiting" || job.state === "held" || job.state === "running") {
    if (job.ok !== null || job.reason !== null) throw invalidState();
  } else if (job.state === "done") {
    if (job.ok !== true || job.reason !== null) throw invalidState();
  } else if (job.state === "failed") {
    if (job.ok !== false || typeof job.reason !== "string") throw invalidState();
  } else if (job.state === "stopped") {
    if (job.ok !== false || job.reason !== "stopped") throw invalidState();
  }
}

function validateControlSnapshot(value) {
  try {
    plainDataObject(value, SNAPSHOT_KEYS, "control snapshot");
  } catch {
    throw invalidState();
  }
  for (const key of SNAPSHOT_KEYS) {
    if (!Object.hasOwn(value, key)) throw invalidState();
  }
  if (value.contract !== CONTRACT || value.version !== VERSION) {
    throw invalidState();
  }
  if (typeof value.runId !== "string" || !RUN_ID_PATTERN.test(value.runId)) {
    throw invalidState();
  }
  if (!Number.isSafeInteger(value.controlVersion) || value.controlVersion < 1) {
    throw invalidState();
  }
  if (value.mode !== "run" && value.mode !== "jobs") throw invalidState();
  if (value.state !== "running" && value.state !== "finished") throw invalidState();
  validateRunnerObject(value.runner);
  if (!isIsoUtc(value.startedAt) || !isIsoUtc(value.updatedAt)) {
    throw invalidState();
  }
  if (value.state === "running") {
    if (value.finishedAt !== null) throw invalidState();
  } else if (!isIsoUtc(value.finishedAt)) {
    throw invalidState();
  }
  if (!Number.isSafeInteger(value.round) || value.round < 1) throw invalidState();
  if (value.mode === "run" && value.round !== 1) throw invalidState();
  if (
    !Array.isArray(value.warnings) ||
    value.warnings.some((entry) => typeof entry !== "string")
  ) {
    throw invalidState();
  }
  if (!Array.isArray(value.jobs) || value.jobs.length === 0) {
    throw invalidState();
  }
  if (value.mode === "run" && value.jobs.length !== 1) {
    throw invalidState();
  }
  const seenNames = new Set();
  for (const job of value.jobs) {
    validateSnapshotJob(
      job,
      value.mode,
      value.round,
      value.controlVersion,
      seenNames,
    );
  }
  return value;
}

function validateLockRecord(value) {
  try {
    plainDataObject(value, RUNNER_LOCK_KEYS, "control lock");
  } catch {
    throw invalidState("run control lock is invalid");
  }
  for (const key of RUNNER_LOCK_KEYS) {
    if (!Object.hasOwn(value, key)) {
      throw invalidState("run control lock is invalid");
    }
  }
  if (
    value.contract !== RUNNER_CONTRACT ||
    value.version !== VERSION ||
    !Number.isSafeInteger(value.pid) ||
    value.pid < 1 ||
    !(
      value.startTime === null ||
      (typeof value.startTime === "string" && /^\d+$/.test(value.startTime))
    ) ||
    typeof value.runId !== "string" ||
    !RUN_ID_PATTERN.test(value.runId)
  ) {
    throw invalidState("run control lock is invalid");
  }
  return value;
}

function readLockFileAt(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw invalid("run control lock could not be inspected");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw invalid("run control lock must be a regular file");
  }
  const value = readJsonRegularFile(
    path,
    "INVALID_STATE",
    "run control lock is invalid",
  );
  return validateLockRecord(value);
}

function readLockRecord(dir) {
  return readLockFileAt(lockFilePath(dir));
}

function acquireExclusiveLock(canonicalDir, lockRecord) {
  const lockPath = lockFilePath(canonicalDir);
  const reclaimPath = join(canonicalDir, LOCK_RECLAIM_FILE);
  const tempLock = join(
    canonicalDir,
    `.lock.${process.pid}.${randomUUID()}.tmp`,
  );
  writeExclusive(tempLock, JSON.stringify(lockRecord), 0o600, { sync: true });
  try {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        linkSync(tempLock, lockPath);
        return;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      const existing = readLockFileAt(lockPath);
      if (existing === null) continue;
      if (runnerRecordActive(existing)) {
        throw codedError("BUSY", "control directory already has an active runner");
      }
      let reclaimAcquired = false;
      try {
        linkSync(tempLock, reclaimPath);
        reclaimAcquired = true;
      } catch (reclaimErr) {
        if (reclaimErr?.code !== "EEXIST") throw reclaimErr;
        const reclaimHolder = readLockFileAt(reclaimPath);
        if (reclaimHolder === null) continue;
        if (runnerRecordActive(reclaimHolder)) {
          throw codedError("BUSY", "control directory already has an active runner");
        }
        try {
          unlinkSync(reclaimPath);
        } catch (unlinkErr) {
          if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
        }
        continue;
      }
      try {
        const rechecked = readLockFileAt(lockPath);
        if (rechecked !== null) {
          if (runnerRecordActive(rechecked)) {
            throw codedError("BUSY", "control directory already has an active runner");
          }
          try {
            unlinkSync(lockPath);
          } catch (unlinkErr) {
            if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
          }
        }
        try {
          linkSync(tempLock, lockPath);
          return;
        } catch (linkErr) {
          if (linkErr?.code !== "EEXIST") throw linkErr;
          const winner = readLockFileAt(lockPath);
          if (winner !== null && runnerRecordActive(winner)) {
            throw codedError("BUSY", "control directory already has an active runner");
          }
        }
      } finally {
        if (reclaimAcquired) {
          try {
            unlinkSync(reclaimPath);
          } catch {}
        }
      }
    }
    throw codedError("BUSY", "control directory already has an active runner");
  } finally {
    try {
      unlinkSync(tempLock);
    } catch {}
  }
}

function clearStaleTempFiles(canonicalDir) {
  let names;
  try {
    names = readdirSync(canonicalDir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = TEMP_FILE_PATTERN.exec(name);
    if (match === null) continue;
    const entry = join(canonicalDir, name);
    try {
      const stat = lstatSync(entry);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (name === LOCK_RECLAIM_FILE) {
        let holder = null;
        try {
          holder = readLockFileAt(entry);
        } catch {}
        if (holder !== null && runnerRecordActive(holder)) continue;
      } else {
        const ownerPid = Number(match[1]);
        if (
          Number.isSafeInteger(ownerPid) &&
          ownerPid > 0 &&
          ownerPid !== process.pid &&
          processExists(ownerPid)
        ) {
          continue;
        }
      }
      unlinkSync(entry);
    } catch {}
  }
}

function assertNoSymlinksInControlDir(canonicalDir) {
  let names;
  try {
    names = readdirSync(canonicalDir);
  } catch {
    throw invalid("control directory could not be inspected");
  }
  for (const name of names) {
    const entryPath = join(canonicalDir, name);
    let stat;
    try {
      stat = lstatSync(entryPath);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw invalid("control directory could not be inspected");
    }
    if (stat.isSymbolicLink()) {
      throw invalid("control directory must not contain symlinks");
    }
    if ((name === "requests" || name === "responses") && stat.isDirectory()) {
      let childNames;
      try {
        childNames = readdirSync(entryPath);
      } catch {
        throw invalid("control directory could not be inspected");
      }
      for (const childName of childNames) {
        let childStat;
        try {
          childStat = lstatSync(join(entryPath, childName));
        } catch (error) {
          if (error?.code === "ENOENT") continue;
          throw invalid("control directory could not be inspected");
        }
        if (childStat.isSymbolicLink()) {
          throw invalid("control directory must not contain symlinks");
        }
      }
    }
  }
}

export function assertControlDirPaths(controlDir, forbiddenPaths = []) {
  const abs = validateControlDirSyntax(controlDir);
  if (!Array.isArray(forbiddenPaths)) {
    throw invalid("forbiddenPaths must be an array");
  }
  let parentReal;
  try {
    parentReal = realpathSync(dirname(abs));
  } catch {
    throw invalid("control-dir parent must be an existing directory");
  }
  const canonicalDir = join(parentReal, basename(abs));
  let stat = null;
  try {
    stat = lstatSync(canonicalDir);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw invalid("control-dir could not be inspected");
    }
  }
  if (stat !== null) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw invalid("control-dir must be a non-symlink directory");
    }
    inspectControlDirEntries(canonicalDir, { allowTemp: true });
  }

  for (const forbidden of forbiddenPaths) {
    if (typeof forbidden !== "string" || forbidden.length === 0) continue;
    const canonicalForbidden = canonicalProspectivePath(resolve(forbidden));
    if (
      pathContains(canonicalDir, canonicalForbidden) ||
      pathContains(canonicalForbidden, canonicalDir)
    ) {
      throw invalid("control-dir must not overlap task cwd or output paths");
    }
  }
  return canonicalDir;
}

function inspectControlDirForRead(dirValue) {
  const abs = validateControlDirSyntax(dirValue);
  let parentReal;
  try {
    parentReal = realpathSync(dirname(abs));
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      throw codedError("NOT_FOUND", "control directory was not found");
    }
    throw invalid("control directory could not be inspected");
  }
  const canonicalDir = join(parentReal, basename(abs));
  let stat;
  try {
    stat = lstatSync(canonicalDir);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw codedError("NOT_FOUND", "control directory was not found");
    }
    throw invalid("control directory could not be inspected");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw invalid("control directory must be a non-symlink directory");
  }
  assertNoSymlinksInControlDir(canonicalDir);

  const jsonPath = controlJsonPath(canonicalDir);
  let jsonStat;
  try {
    jsonStat = lstatSync(jsonPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw codedError("NOT_FOUND", "control snapshot was not found");
    }
    throw invalid("control snapshot could not be inspected");
  }
  if (jsonStat.isSymbolicLink() || !jsonStat.isFile()) {
    throw invalid("control snapshot must be a regular non-symlink file");
  }
  const snapshot = validateControlSnapshot(
    readJsonRegularFile(jsonPath, "INVALID_STATE", "control snapshot is invalid"),
  );
  return { dir: canonicalDir, snapshot };
}

function buildStatusView(snapshot) {
  const view = structuredClone(snapshot);
  if (view.state === "running" && !runnerRecordActive(view.runner)) {
    view.state = "interrupted";
    view.jobs = view.jobs.map((job) => {
      if (job.state !== "running") return job;
      return {
        name: job.name,
        round: job.round,
        state: "interrupted",
        ok: false,
        reason: "interrupted",
        controlVersion: job.controlVersion,
      };
    });
  }
  return view;
}

export function controlStatus(dirValue) {
  const { snapshot } = inspectControlDirForRead(dirValue);
  return buildStatusView(snapshot);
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
    throw invalid("control directory layout is invalid");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw invalid("control directory layout must not contain symlinks");
  }
  chmodSync(path, 0o700);
}

function clearDirectoryFiles(path) {
  for (const name of readdirSync(path)) {
    const entry = join(path, name);
    const stat = lstatSync(entry);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw invalid("control directory contains invalid entries");
    }
    unlinkSync(entry);
  }
}

function buildResultEnvelope(action, snapshot, job) {
  return {
    contract: RESULT_CONTRACT,
    version: VERSION,
    action,
    runId: snapshot.runId,
    controlVersion: snapshot.controlVersion,
    job: structuredClone(job),
    warnings: [...snapshot.warnings],
  };
}

function readResponse(dir, id) {
  const path = responseFilePath(dir, id);
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw invalid("control response could not be inspected");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw invalid("control response must be a regular non-symlink file");
  }
  const value = readJsonRegularFile(
    path,
    "INVALID_STATE",
    "control response is invalid",
  );
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value.contract !== RESPONSE_CONTRACT ||
    value.version !== VERSION ||
    value.id !== id ||
    typeof value.ok !== "boolean"
  ) {
    throw invalidState("control response is invalid");
  }
  try {
    unlinkSync(path);
  } catch {}
  if (!value.ok) {
    throw codedError(
      typeof value.error?.code === "string" ? value.error.code : "INTERNAL_ERROR",
      typeof value.error?.message === "string"
        ? value.error.message
        : "control operation failed",
    );
  }
  return value.result;
}

function safeReadLiveSnapshot(dir) {
  try {
    return validateControlSnapshot(
      readJsonRegularFile(
        controlJsonPath(dir),
        "INVALID_STATE",
        "control snapshot is invalid",
      ),
    );
  } catch {
    return null;
  }
}

async function submitControlAction(dirValue, action, optionsValue = {}) {
  // Step 1: validate options object & timeoutMs BEFORE dir lookup
  const options = plainDataObject(
    optionsValue,
    CLIENT_OPTION_KEYS,
    "control options",
  );
  const timeoutMs = Object.hasOwn(options, "timeoutMs")
    ? options.timeoutMs
    : DEFAULT_REQUEST_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_REQUEST_TIMEOUT_MS
  ) {
    throw invalid("control options.timeoutMs is invalid");
  }

  // Step 2: validate dir, symlinks, existence, control.json schema
  const { dir, snapshot } = inspectControlDirForRead(dirValue);

  // Step 3: validate job option & existence in snapshot.jobs[]
  let targetJob;
  if (Object.hasOwn(options, "job")) {
    if (typeof options.job !== "string" || !NAME_PATTERN.test(options.job)) {
      throw invalid("control job name is invalid");
    }
    targetJob = options.job;
  } else if (snapshot.mode === "jobs") {
    throw invalid(missingOptionMessage(["job"]));
  } else {
    targetJob = "run";
  }

  if (!snapshot.jobs.some((entry) => entry.name === targetJob)) {
    throw codedError("NOT_FOUND", `job ${targetJob} was not found`);
  }

  // Step 4: check runner liveness
  if (snapshot.state !== "running" || !runnerRecordActive(snapshot.runner)) {
    throw invalidState("run controller is not active");
  }

  // Step 5: write atomic request and poll for response
  const id = `${Date.now()}-${process.pid}-${randomUUID()}`;
  const reqPath = requestFilePath(dir, id);
  const procPath = processingFilePath(dir, id);
  ensurePrivateDirectory(requestsDirPath(dir));
  writeJsonAtomic(
    reqPath,
    {
      contract: REQUEST_CONTRACT,
      version: VERSION,
      id,
      runId: snapshot.runId,
      action,
      job: targetJob,
    },
    0o600,
  );

  const deadline = Date.now() + timeoutMs;
  while (true) {
    const immediate = readResponse(dir, id);
    if (immediate !== null) return immediate;

    const current = safeReadLiveSnapshot(dir);
    if (current !== null) {
      if (current.runId !== snapshot.runId) {
        const raced = readResponse(dir, id);
        if (raced !== null) return raced;
        try {
          unlinkSync(reqPath);
        } catch {}
        throw codedError("STALE_CONTROL", "run controller restarted with a new runId");
      }
      if (current.state !== "running" || !runnerRecordActive(current.runner)) {
        const raced = readResponse(dir, id);
        if (raced !== null) return raced;
        try {
          unlinkSync(reqPath);
        } catch {}
        throw invalidState("run controller is no longer running");
      }
    } else if (!runnerRecordActive(snapshot.runner)) {
      const raced = readResponse(dir, id);
      if (raced !== null) return raced;
      try {
        unlinkSync(reqPath);
      } catch {}
      throw invalidState("run controller is no longer running");
    }

    if (Date.now() >= deadline) {
      try {
        unlinkSync(reqPath);
        throw codedError("BUSY", "run controller did not answer in time");
      } catch (error) {
        if (error?.code === "BUSY") throw error;
        if (error?.code !== "ENOENT") throw error;
      }
      const afterUnlink = readResponse(dir, id);
      if (afterUnlink !== null) return afterUnlink;
      let stillProcessing = false;
      try {
        lstatSync(procPath);
        stillProcessing = true;
      } catch {}
      if (stillProcessing && runnerRecordActive(snapshot.runner)) {
        await sleep(POLL_MS);
        const finalResp = readResponse(dir, id);
        if (finalResp !== null) return finalResp;
      }
      throw codedError("BUSY", "run controller did not answer in time");
    }

    await sleep(POLL_MS);
  }
}

export async function holdControlledJob(dir, options = {}) {
  return submitControlAction(dir, "hold", options);
}

export async function resumeControlledJob(dir, options = {}) {
  return submitControlAction(dir, "resume", options);
}

export function createRunController(optionsValue) {
  const options = plainDataObject(
    optionsValue,
    CONTROLLER_OPTION_KEYS,
    "run controller options",
  );
  if (!Object.hasOwn(options, "controlDir")) {
    throw invalid("run controller controlDir is required");
  }
  const canonicalDir = assertControlDirPaths(options.controlDir, []);
  if (options.mode !== "run" && options.mode !== "jobs") {
    throw invalid("run controller mode is invalid");
  }
  const jobNames = denseStringArray(options.jobNames, "run controller jobNames");
  const seenNames = new Set();
  for (const name of jobNames) {
    if (!NAME_PATTERN.test(name)) {
      throw invalid("run controller job name is invalid");
    }
    if (seenNames.has(name)) {
      throw invalid("run controller job names must be unique");
    }
    seenNames.add(name);
  }
  if (options.mode === "run" && (jobNames.length !== 1 || jobNames[0] !== "run")) {
    throw invalid("run controller run mode requires single job named run");
  }
  const onPauseWarning = options.onPauseWarning ?? null;
  if (onPauseWarning !== null && typeof onPauseWarning !== "function") {
    throw invalid("run controller onPauseWarning must be a function");
  }
  const now = options.now ?? Date.now;
  if (typeof now !== "function") {
    throw invalid("run controller now must be a function");
  }

  function validateExistingState() {
    const existingLock = readLockRecord(canonicalDir);
    if (existingLock !== null && runnerRecordActive(existingLock)) {
      throw codedError("BUSY", "control directory already has an active runner");
    }
    const existingSnapshotPath = controlJsonPath(canonicalDir);
    let existingSnapStat = null;
    try {
      existingSnapStat = lstatSync(existingSnapshotPath);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw invalid("control snapshot could not be inspected");
      }
    }
    if (existingSnapStat !== null) {
      validateControlSnapshot(
        readJsonRegularFile(
          existingSnapshotPath,
          "INVALID_STATE",
          "control snapshot is invalid",
        ),
      );
    }
  }

  let dirExisted = true;
  try {
    lstatSync(canonicalDir);
  } catch (error) {
    if (error?.code === "ENOENT") dirExisted = false;
    else throw invalid("control directory could not be inspected");
  }

  if (dirExisted) {
    validateExistingState();
  }

  const runId = randomBytes(16).toString("hex");
  const runner = ownRunnerIdentity();
  const lockRecord = {
    contract: RUNNER_CONTRACT,
    version: VERSION,
    pid: runner.pid,
    startTime: runner.startTime,
    runId,
  };

  let createdDir = false;
  let lockAcquired = false;
  try {
    if (!dirExisted) {
      try {
        mkdirSync(canonicalDir, { mode: 0o700 });
        createdDir = true;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        let racedStat;
        try {
          racedStat = lstatSync(canonicalDir);
        } catch {
          throw invalid("control directory could not be inspected");
        }
        if (racedStat.isSymbolicLink() || !racedStat.isDirectory()) {
          throw invalid("control-dir must be a non-symlink directory");
        }
        inspectControlDirEntries(canonicalDir, { allowTemp: true });
        dirExisted = true;
        validateExistingState();
      }
    }
    chmodSync(canonicalDir, 0o700);
    acquireExclusiveLock(canonicalDir, lockRecord);
    lockAcquired = true;

    if (dirExisted) {
      const existingSnapshotPath = controlJsonPath(canonicalDir);
      let existingSnapStat = null;
      try {
        existingSnapStat = lstatSync(existingSnapshotPath);
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw invalid("control snapshot could not be inspected");
        }
      }
      if (existingSnapStat !== null) {
        validateControlSnapshot(
          readJsonRegularFile(
            existingSnapshotPath,
            "INVALID_STATE",
            "control snapshot is invalid",
          ),
        );
      }
    }

    clearStaleTempFiles(canonicalDir);
    ensurePrivateDirectory(requestsDirPath(canonicalDir));
    ensurePrivateDirectory(responsesDirPath(canonicalDir));
    clearDirectoryFiles(requestsDirPath(canonicalDir));
    clearDirectoryFiles(responsesDirPath(canonicalDir));

    const initialIso = clockIso(now);
    const initialSnapshot = {
      contract: CONTRACT,
      version: VERSION,
      runId,
      controlVersion: 1,
      mode: options.mode,
      state: "running",
      runner,
      startedAt: initialIso,
      updatedAt: initialIso,
      finishedAt: null,
      round: 1,
      warnings: [],
      jobs: jobNames.map((name) => ({
        name,
        round: 1,
        state: options.mode === "run" ? "running" : "waiting",
        ok: null,
        reason: null,
        controlVersion: 1,
      })),
    };
    writeJsonAtomic(controlJsonPath(canonicalDir), initialSnapshot, 0o600);

    let snapshot = initialSnapshot;
    const controls = new Map(jobNames.map((name) => [name, null]));
    const unresumedJobs = new Set();
    const desyncJobs = new Set();
    const warningEntries = [];
    const wakeListeners = new Set();
    let actionChain = Promise.resolve();
    let finalized = false;
    let pollTimer = null;

    function emitWarning(message) {
      if (onPauseWarning !== null) {
        onPauseWarning(message);
      } else {
        process.stderr.write(`${message}\n`);
      }
    }

    function queueAction(operation) {
      const next = actionChain.then(operation, operation);
      actionChain = next.catch(() => {});
      return next;
    }

    function notifyWake() {
      for (const listener of wakeListeners) {
        try {
          listener();
        } catch {}
      }
    }

    function syncWarnings(draft, entries) {
      draft.warnings = entries.map((entry) => entry.message);
    }

    function cloneWithWarnings(entries) {
      const draft = structuredClone(snapshot);
      syncWarnings(draft, entries);
      return draft;
    }

    function persistDraft(draft, nextWarningEntries = warningEntries) {
      syncWarnings(draft, nextWarningEntries);
      draft.updatedAt = clockIso(now);
      writeJsonAtomic(controlJsonPath(canonicalDir), draft, 0o600);
      snapshot = draft;
      warningEntries.length = 0;
      warningEntries.push(...nextWarningEntries);
    }

    function bestEffortPersistWarning(jobName, message, { keepPausedAt = null } = {}) {
      const nextEntries = [...warningEntries, { jobName, message }];
      const draft = cloneWithWarnings(nextEntries);
      draft.controlVersion += 1;
      draft.updatedAt = clockIso(now);
      const target = draft.jobs.find((entry) => entry.name === jobName);
      if (target) {
        if (keepPausedAt === false) delete target.pausedAt;
        else if (typeof keepPausedAt === "string") target.pausedAt = keepPausedAt;
        target.controlVersion = draft.controlVersion;
      }
      warningEntries.length = 0;
      warningEntries.push(...nextEntries);
      snapshot = draft;
      try {
        writeJsonAtomic(controlJsonPath(canonicalDir), draft, 0o600);
      } catch {
        emitWarning(message);
      }
    }

    function needsUnresumedRecovery(error) {
      return (
        error?.unresumedNeedsRecovery === true ||
        Boolean(error?.unresumedHandle) ||
        (Array.isArray(error?.unresumed) && error.unresumed.length > 0)
      );
    }

    function formatUnresumedWarning(jobName, prefix, error) {
      if (Array.isArray(error?.unresumed) && error.unresumed.length > 0) {
        const list = error.unresumed
          .map((entry) => `pid=${entry.pid} startTime=${entry.startTime}`)
          .join(", ");
        return `job ${jobName} ${prefix}: ${list}`;
      }
      return `job ${jobName} ${prefix}: ${error?.message ?? "unknown error"}`;
    }

    async function applyHold(jobName) {
      const currentJob = snapshot.jobs.find((entry) => entry.name === jobName);
      if (!currentJob) {
        throw codedError("NOT_FOUND", `job ${jobName} was not found`);
      }

      if (snapshot.mode === "jobs" && currentJob.state === "waiting") {
        const draft = structuredClone(snapshot);
        draft.controlVersion += 1;
        const job = draft.jobs.find((entry) => entry.name === jobName);
        job.state = "held";
        job.controlVersion = draft.controlVersion;
        persistDraft(draft);
        notifyWake();
        return buildResultEnvelope("hold", snapshot, job);
      }

      if (currentJob.state === "running" && !Object.hasOwn(currentJob, "pausedAt")) {
        const ctrl = controls.get(jobName) ?? null;
        if (ctrl === null) {
          throw codedError("CANNOT_PAUSE", "task process has not started or is ending");
        }
        try {
          await ctrl.pause();
        } catch (error) {
          if (needsUnresumedRecovery(error)) {
            unresumedJobs.add(jobName);
            const message = formatUnresumedWarning(
              jobName,
              "pause failed and rollback could not resume process(es)",
              error,
            );
            bestEffortPersistWarning(jobName, message, { keepPausedAt: false });
          }
          throw codedError(
            "CANNOT_PAUSE",
            typeof error?.message === "string"
              ? error.message
              : "task process cannot be paused",
          );
        }

        const draft = structuredClone(snapshot);
        draft.controlVersion += 1;
        const job = draft.jobs.find((entry) => entry.name === jobName);
        job.pausedAt = clockIso(now);
        job.controlVersion = draft.controlVersion;

        try {
          persistDraft(draft);
          return buildResultEnvelope("hold", snapshot, job);
        } catch {
          try {
            await ctrl.resume();
            throw codedError(
              "CANNOT_PAUSE",
              "control snapshot write failed; pause rolled back",
            );
          } catch (rollbackError) {
            if (
              rollbackError?.message ===
              "control snapshot write failed; pause rolled back"
            ) {
              throw rollbackError;
            }
            unresumedJobs.add(jobName);
            const message = formatUnresumedWarning(
              jobName,
              "snapshot write failed and rollback could not resume process(es)",
              rollbackError,
            );
            bestEffortPersistWarning(jobName, message, { keepPausedAt: false });
            throw codedError(
              "CANNOT_PAUSE",
              "control snapshot write failed and pause rollback failed",
            );
          }
        }
      }

      throw invalidState(`job ${jobName} cannot be held in state ${currentJob.state}`);
    }

    async function applyResume(jobName) {
      const currentJob = snapshot.jobs.find((entry) => entry.name === jobName);
      if (!currentJob) {
        throw codedError("NOT_FOUND", `job ${jobName} was not found`);
      }

      if (snapshot.mode === "jobs" && currentJob.state === "held") {
        const draft = structuredClone(snapshot);
        draft.controlVersion += 1;
        const job = draft.jobs.find((entry) => entry.name === jobName);
        job.state = "waiting";
        job.controlVersion = draft.controlVersion;
        persistDraft(draft);
        notifyWake();
        return buildResultEnvelope("resume", snapshot, job);
      }

      if (currentJob.state === "running" && Object.hasOwn(currentJob, "pausedAt")) {
        const ctrl = controls.get(jobName) ?? null;
        if (!desyncJobs.has(jobName)) {
          if (ctrl === null) {
            throw codedError("CANNOT_PAUSE", "task process has not started or is ending");
          }
          try {
            await ctrl.resume();
          } catch (error) {
            const message = formatUnresumedWarning(
              jobName,
              "resume failed to resume process(es)",
              error,
            );
            bestEffortPersistWarning(jobName, message, {
              keepPausedAt: currentJob.pausedAt,
            });
            throw codedError(
              "CANNOT_PAUSE",
              typeof error?.message === "string"
                ? error.message
                : "task process cannot be resumed",
            );
          }
        } else if (ctrl !== null) {
          try {
            await ctrl.resume();
          } catch {}
        }

        const nextWarnings = warningEntries.filter(
          (entry) => entry.jobName !== jobName,
        );
        const draft = cloneWithWarnings(nextWarnings);
        draft.controlVersion += 1;
        const job = draft.jobs.find((entry) => entry.name === jobName);
        delete job.pausedAt;
        job.controlVersion = draft.controlVersion;

        try {
          persistDraft(draft, nextWarnings);
          desyncJobs.delete(jobName);
          unresumedJobs.delete(jobName);
          return buildResultEnvelope("resume", snapshot, job);
        } catch {
          try {
            if (ctrl === null) {
              throw codedError("CANNOT_PAUSE", "task process has not started or is ending");
            }
            await ctrl.pause();
            desyncJobs.delete(jobName);
            throw codedError(
              "CANNOT_PAUSE",
              "control snapshot write failed; resume rolled back",
            );
          } catch (rollbackError) {
            if (
              rollbackError?.message ===
              "control snapshot write failed; resume rolled back"
            ) {
              throw rollbackError;
            }
            if (needsUnresumedRecovery(rollbackError)) {
              desyncJobs.delete(jobName);
              unresumedJobs.add(jobName);
              const message = formatUnresumedWarning(
                jobName,
                "rollback pause failed to clean process(es)",
                rollbackError,
              );
              bestEffortPersistWarning(jobName, message, {
                keepPausedAt: currentJob.pausedAt,
              });
            } else {
              desyncJobs.add(jobName);
              const message = `job ${jobName} resumed after snapshot write failure; rollback pause failed leaving stale pausedAt on disk`;
              bestEffortPersistWarning(jobName, message, {
                keepPausedAt: currentJob.pausedAt,
              });
            }
            throw codedError(
              "CANNOT_PAUSE",
              "control snapshot write failed and resume rollback failed",
            );
          }
        }
      }

      if (
        currentJob.state === "running" &&
        !Object.hasOwn(currentJob, "pausedAt") &&
        unresumedJobs.has(jobName)
      ) {
        const ctrl = controls.get(jobName) ?? null;
        if (ctrl === null) {
          throw codedError("CANNOT_PAUSE", "task process has not started or is ending");
        }
        try {
          await ctrl.resume();
        } catch (error) {
          const message = formatUnresumedWarning(
            jobName,
            "retry resume failed to resume process(es)",
            error,
          );
          bestEffortPersistWarning(jobName, message, { keepPausedAt: false });
          throw codedError(
            "CANNOT_PAUSE",
            typeof error?.message === "string"
              ? error.message
              : "task process cannot be resumed",
          );
        }

        const nextWarnings = warningEntries.filter(
          (entry) => entry.jobName !== jobName,
        );
        const draft = cloneWithWarnings(nextWarnings);
        draft.controlVersion += 1;
        const job = draft.jobs.find((entry) => entry.name === jobName);
        delete job.pausedAt;
        job.controlVersion = draft.controlVersion;
        try {
          persistDraft(draft, nextWarnings);
          unresumedJobs.delete(jobName);
          return buildResultEnvelope("resume", snapshot, job);
        } catch {
          const message = `job ${jobName} retried resume succeeded but control snapshot write failed`;
          bestEffortPersistWarning(jobName, message, { keepPausedAt: false });
          throw codedError(
            "CANNOT_PAUSE",
            "control snapshot write failed after retry resume",
          );
        }
      }

      throw invalidState(`job ${jobName} cannot be resumed in state ${currentJob.state}`);
    }

    function validateIncomingRequest(value, id) {
      try {
        plainDataObject(value, REQUEST_KEYS, "control request");
      } catch {
        throw invalidState("control request is invalid");
      }
      for (const key of REQUEST_KEYS) {
        if (!Object.hasOwn(value, key)) {
          throw invalidState("control request is invalid");
        }
      }
      if (
        value.contract !== REQUEST_CONTRACT ||
        value.version !== VERSION ||
        value.id !== id ||
        typeof value.runId !== "string" ||
        !RUN_ID_PATTERN.test(value.runId) ||
        (value.action !== "hold" && value.action !== "resume") ||
        typeof value.job !== "string" ||
        !NAME_PATTERN.test(value.job)
      ) {
        throw invalidState("control request is invalid");
      }
      return value;
    }

    function listPendingRequestIds() {
      const reqDir = requestsDirPath(canonicalDir);
      let files;
      try {
        files = readdirSync(reqDir).filter((name) => name.endsWith(".json"));
      } catch {
        return [];
      }
      return files
        .map((file) => {
          let mtimeMs = 0;
          try {
            mtimeMs = lstatSync(join(reqDir, file)).mtimeMs;
          } catch {}
          return { file, mtimeMs };
        })
        .sort((left, right) => left.mtimeMs - right.mtimeMs || left.file.localeCompare(right.file))
        .map((entry) => entry.file.slice(0, -5));
    }

    async function processOneRequest(id) {
      const pending = requestFilePath(canonicalDir, id);
      const processing = processingFilePath(canonicalDir, id);
      try {
        renameSync(pending, processing);
      } catch (error) {
        if (error?.code === "ENOENT") return;
        throw error;
      }
      let response;
      try {
        const request = validateIncomingRequest(
          readJsonRegularFile(
            processing,
            "INVALID_STATE",
            "control request is invalid",
          ),
          id,
        );
        if (request.runId !== runId) {
          throw codedError(
            "STALE_CONTROL",
            "control request runId does not match active runner",
          );
        }
        if (finalized || snapshot.state !== "running") {
          throw invalidState("run controller has already finished");
        }
        const result =
          request.action === "hold"
            ? await applyHold(request.job)
            : await applyResume(request.job);
        response = {
          contract: RESPONSE_CONTRACT,
          version: VERSION,
          id,
          ok: true,
          result,
        };
      } catch (error) {
        response = {
          contract: RESPONSE_CONTRACT,
          version: VERSION,
          id,
          ok: false,
          error: {
            code: typeof error?.code === "string" ? error.code : "INTERNAL_ERROR",
            message:
              typeof error?.message === "string" && error.message.length > 0
                ? error.message
                : "control operation failed",
          },
        };
      }
      writeJsonAtomic(responseFilePath(canonicalDir, id), response, 0o600);
      try {
        unlinkSync(processing);
      } catch {}
    }

    async function drainRequests() {
      const ids = listPendingRequestIds();
      for (const id of ids) {
        await processOneRequest(id);
      }
    }

    let pollingActive = false;
    pollTimer = setInterval(() => {
      if (finalized || pollingActive) return;
      pollingActive = true;
      void queueAction(drainRequests).finally(() => {
        pollingActive = false;
      });
    }, 25);

    return {
      dir: canonicalDir,
      runId,
      snapshot: () => structuredClone(snapshot),
      pausedJobNames: () =>
        snapshot.jobs
          .filter((entry) => entry.state === "running" && Object.hasOwn(entry, "pausedAt"))
          .map((entry) => entry.name),
      jobStates: () =>
        new Map(snapshot.jobs.map((entry) => [entry.name, entry.state])),
      setControl(jobName, control) {
        controls.set(jobName, control);
      },
      onWake(listener) {
        wakeListeners.add(listener);
        return () => wakeListeners.delete(listener);
      },
      async processRequests() {
        if (finalized) return;
        await queueAction(drainRequests);
      },
      async markJobRunning(jobName) {
        return await queueAction(async () => {
          if (finalized) return false;
          const draft = structuredClone(snapshot);
          const job = draft.jobs.find((entry) => entry.name === jobName);
          if (!job || job.state !== "waiting") return false;
          draft.controlVersion += 1;
          job.state = "running";
          job.ok = null;
          job.reason = null;
          delete job.pausedAt;
          job.controlVersion = draft.controlVersion;
          persistDraft(draft);
          return true;
        });
      },
      async markJobFinished(jobName, result) {
        await queueAction(async () => {
          if (finalized) return;
          const draft = structuredClone(snapshot);
          const job = draft.jobs.find((entry) => entry.name === jobName);
          if (!job) return;
          draft.controlVersion += 1;
          delete job.pausedAt;
          unresumedJobs.delete(jobName);
          desyncJobs.delete(jobName);
          if (result?.ok === true) {
            job.state = "done";
            job.ok = true;
            job.reason = null;
          } else if (result?.reason === "stopped") {
            job.state = "stopped";
            job.ok = false;
            job.reason = "stopped";
          } else {
            job.state = "failed";
            job.ok = false;
            job.reason =
              typeof result?.reason === "string" && result.reason.length > 0
                ? result.reason
                : "worker_error";
          }
          job.controlVersion = draft.controlVersion;
          persistDraft(draft);
        });
      },
      async markJobsStopped(names) {
        if (!Array.isArray(names) || names.length === 0) return;
        await queueAction(async () => {
          if (finalized) return;
          const targetSet = new Set(names);
          const draft = structuredClone(snapshot);
          let changed = false;
          for (const job of draft.jobs) {
            if (!targetSet.has(job.name)) continue;
            if (JOB_TERMINAL_STATES.has(job.state)) continue;
            if (!changed) {
              draft.controlVersion += 1;
              changed = true;
            }
            job.state = "stopped";
            job.ok = false;
            job.reason = "stopped";
            delete job.pausedAt;
            job.controlVersion = draft.controlVersion;
          }
          if (changed) persistDraft(draft);
        });
      },
      async beginRound(round) {
        await queueAction(async () => {
          if (finalized) return;
          const draft = structuredClone(snapshot);
          draft.controlVersion += 1;
          draft.round = round;
          for (const job of draft.jobs) {
            job.round = round;
            job.state = "waiting";
            delete job.pausedAt;
            job.ok = null;
            job.reason = null;
            job.controlVersion = draft.controlVersion;
          }
          unresumedJobs.clear();
          desyncJobs.clear();
          persistDraft(draft);
        });
      },
      async finalize() {
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        await queueAction(async () => {
          if (finalized) return;
          finalized = true;
          const draft = structuredClone(snapshot);
          draft.controlVersion += 1;
          draft.state = "finished";
          draft.finishedAt = clockIso(now);
          for (const job of draft.jobs) {
            delete job.pausedAt;
          }
          try {
            persistDraft(draft);
          } catch {
            snapshot = draft;
          }
          try {
            await drainRequests();
          } catch {}
          try {
            const currentLock = readLockRecord(canonicalDir);
            if (currentLock?.runId === runId) {
              unlinkSync(lockFilePath(canonicalDir));
            }
          } catch {}
        });
      },
    };
  } catch (error) {
    if (createdDir && lockAcquired) {
      try {
        rmSync(canonicalDir, { recursive: true, force: true });
      } catch {}
    } else if (lockAcquired) {
      try {
        const currentLock = readLockRecord(canonicalDir);
        if (currentLock?.runId === runId) {
          unlinkSync(lockFilePath(canonicalDir));
        }
      } catch {}
    }
    throw error;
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
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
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

function stopChildProcess(child, signal) {
  if (!child || child.pid === undefined) return;
  try {
    child.kill(signal);
  } catch {}
}

export async function runHostedWorker(task, options = {}) {
  if (options.signal?.aborted) return failedResult("stopped");
  return new Promise((resolvePromise, rejectPromise) => {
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
      return new Promise((resolveControl, rejectControl) => {
        const timer = setTimeout(() => {
          const timeoutError = controlFailure();
          if (action === "pause" && options.cgroupRoot) {
            timeoutError.unresumedNeedsRecovery = true;
          }
          settleControl(id, (pending) => pending.reject(timeoutError));
          const rollbackAction =
            action === "pause" ? "resume" : action === "resume" ? "pause" : null;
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
        pendingControls.set(id, {
          resolve: resolveControl,
          reject: rejectControl,
          timer,
        });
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

    function cleanup() {
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      options.signal?.removeEventListener("abort", abort);
      rejectControls(controlFailure());
      try {
        options.onControl?.(null);
      } catch {}
    }

    function finishResult(result) {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(result);
    }

    function finishError(error) {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(error);
    }

    function abort() {
      if (settled) return;
      stopped = true;
      void requestControl("stop").catch(() => stopChildProcess(child, "SIGTERM"));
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
          stopChildProcess(child, "SIGKILL");
        }, hardKillMs);
        killTimer.unref?.();
      }
    }

    try {
      child = spawn(
        process.execPath,
        ["--input-type=module", "--eval", HOSTED_WORKER_SOURCE],
        {
          cwd: task.cwd,
          env: process.env,
          shell: false,
          detached: true,
          stdio: ["pipe", "pipe", "pipe", "ipc"],
        },
      );
    } catch {
      finishResult(failedResult(stopped ? "stopped" : "spawn_failed"));
      return;
    }

    options.signal?.addEventListener("abort", abort, { once: true });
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
      finishResult(failedResult(stopped ? "stopped" : "spawn_failed", { stderr }));
    });
    child.once("close", (code, signal) => {
      void fallbackCleanup.finally(() => {
        let value;
        try {
          value = JSON.parse(stdout);
        } catch {
          finishResult(
            failedResult(stopped ? "stopped" : "worker_error", {
              stderr,
              exitCode: code,
              signal,
            }),
          );
          return;
        }
        if (value?.result && typeof value.result === "object") {
          finishResult(value.result);
          return;
        }
        if (value?.error && typeof value.error === "object") {
          const error = codedError(
            typeof value.error.code === "string"
              ? value.error.code
              : "WORKER_ERROR",
            typeof value.error.message === "string"
              ? value.error.message
              : "worker failed",
          );
          if (Array.isArray(value.error.unresumed)) {
            error.unresumed = value.error.unresumed;
          }
          finishError(error);
          return;
        }
        finishResult(
          failedResult(stopped ? "stopped" : "worker_error", {
            stderr,
            exitCode: code,
            signal,
          }),
        );
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(
      JSON.stringify({
        task,
        gitDir: options.gitDir ?? null,
        logFile: options.logFile ?? null,
        killGraceMs: options.killGraceMs ?? 5000,
        cgroupRoot: options.cgroupRoot ?? null,
        ...(options.agentPromptIndex === undefined
          ? {}
          : { agentPromptIndex: options.agentPromptIndex }),
      }),
    );
    if (options.signal?.aborted) abort();
  });
}

function validateControlledWorkerOptions(value) {
  const options = plainDataObject(value, WORKER_OPTION_KEYS, "worker options");
  if (Object.hasOwn(options, "launch")) {
    throw invalid("worker launch is not supported in controlled mode");
  }
  const logFile = Object.hasOwn(options, "logFile") ? options.logFile : null;
  if (logFile !== null && (typeof logFile !== "string" || !isAbsolute(logFile))) {
    throw invalid("worker logFile must be an absolute path");
  }
  const killGraceMs = Object.hasOwn(options, "killGraceMs")
    ? options.killGraceMs
    : 5000;
  if (!Number.isSafeInteger(killGraceMs) || killGraceMs < 0 || killGraceMs > 60000) {
    throw invalid("worker killGraceMs is invalid");
  }
  const gitDir = Object.hasOwn(options, "gitDir") ? options.gitDir : null;
  if (gitDir !== null && (typeof gitDir !== "string" || !isAbsolute(gitDir))) {
    throw invalid("worker gitDir must be an absolute path");
  }
  const signal = Object.hasOwn(options, "signal") ? options.signal : null;
  if (signal !== null && !isAbortSignal(signal)) {
    throw invalid("worker signal is invalid");
  }
  const onControl = Object.hasOwn(options, "onControl") ? options.onControl : null;
  if (onControl !== null && typeof onControl !== "function") {
    throw invalid("worker onControl is invalid");
  }
  return { logFile, killGraceMs, gitDir, signal, onControl };
}

export async function runControlledWorker(
  taskValue,
  workerOptionsValue = {},
  controlOptionsValue,
) {
  const agentPromptIndex = agentPromptIndexOf(taskValue);
  const task = validateTask(taskValue);
  const workerOptions = validateControlledWorkerOptions(workerOptionsValue);
  const controlOptions = plainDataObject(
    controlOptionsValue,
    CONTROL_OPTION_KEYS,
    "control options",
  );
  if (!Object.hasOwn(controlOptions, "controlDir")) {
    throw invalid("control options.controlDir is required");
  }
  let resolvedCgroupRoot = null;
  if ((controlOptions.cgroupRoot ?? null) !== null) {
    const cgroupInfo = await assertCgroupRoot(controlOptions.cgroupRoot, [
      task.cwd,
      controlOptions.controlDir,
    ]);
    resolvedCgroupRoot = cgroupInfo.rootDir;
  }
  assertControlDirPaths(controlOptions.controlDir, [task.cwd]);

  const onPauseWarning = controlOptions.onPauseWarning ?? null;
  if (onPauseWarning !== null && typeof onPauseWarning !== "function") {
    throw invalid("control options.onPauseWarning must be a function");
  }

  const controller = createRunController({
    controlDir: controlOptions.controlDir,
    mode: "run",
    jobNames: ["run"],
    ...(onPauseWarning !== null ? { onPauseWarning } : {}),
    ...(Object.hasOwn(controlOptions, "now") ? { now: controlOptions.now } : {}),
  });

  const workerAbort = new AbortController();
  let signalCount = 0;
  let pauseWarned = false;

  function emitPauseNotice() {
    if (pauseWarned) return;
    pauseWarned = true;
    const message =
      "Paused jobs: run; run control resume or press Ctrl-C again to stop.";
    if (onPauseWarning !== null) {
      onPauseWarning(message);
    } else {
      process.stderr.write(`${message}\n`);
    }
  }

  const onHostSignal = () => {
    signalCount += 1;
    if (signalCount === 1 && controller.pausedJobNames().length > 0) {
      emitPauseNotice();
      return;
    }
    workerAbort.abort();
  };
  const onExternalSignal = () => workerAbort.abort();

  process.on("SIGINT", onHostSignal);
  process.on("SIGTERM", onHostSignal);
  workerOptions.signal?.addEventListener("abort", onExternalSignal, { once: true });
  if (workerOptions.signal?.aborted) workerAbort.abort();

  try {
    const result = await runHostedWorker(task, {
      gitDir: workerOptions.gitDir,
      logFile: workerOptions.logFile,
      killGraceMs: workerOptions.killGraceMs,
      ...(resolvedCgroupRoot !== null ? { cgroupRoot: resolvedCgroupRoot } : {}),
      signal: workerAbort.signal,
      ...(agentPromptIndex === undefined ? {} : { agentPromptIndex }),
      onControl(ctrl) {
        controller.setControl("run", ctrl);
        workerOptions.onControl?.(ctrl);
      },
    });
    await controller.markJobFinished("run", result);
    return result;
  } catch (error) {
    await controller.markJobFinished("run", {
      ok: false,
      reason: thrownReason(error),
    });
    throw error;
  } finally {
    process.removeListener("SIGINT", onHostSignal);
    process.removeListener("SIGTERM", onHostSignal);
    workerOptions.signal?.removeEventListener("abort", onExternalSignal);
    await controller.finalize();
  }
}
