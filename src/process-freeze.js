import { readdirSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_POLL_MS = 10;
const STOPPED_STATES = new Set(["T", "t"]);
const IGNORED_STATES = new Set(["Z", "X", "x"]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function cannotPause(message) {
  return codedError("CANNOT_PAUSE", message);
}

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

function parseProcessStat(pid, text) {
  const close = text.lastIndexOf(")");
  if (close === -1) return null;
  const fields = text.slice(close + 2).trim().split(/\s+/);
  if (fields.length < 20) return null;
  const ppid = Number(fields[1]);
  const startTime = fields[19];
  if (!validPid(pid) || !Number.isSafeInteger(ppid) || typeof startTime !== "string") {
    return null;
  }
  return {
    pid,
    ppid,
    state: fields[0],
    startTime,
  };
}

function readProcess(pid) {
  if (!validPid(pid)) return null;
  try {
    return parseProcessStat(pid, readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ESRCH") return null;
    throw error;
  }
}

export function readProcessIdentity(pid) {
  const processInfo = readProcess(pid);
  return processInfo === null
    ? null
    : { pid: processInfo.pid, startTime: processInfo.startTime };
}

function sameIdentity(left, right) {
  return (
    left !== null &&
    right !== null &&
    left.pid === right.pid &&
    left.startTime === right.startTime
  );
}

function scanProcesses() {
  const processes = new Map();
  let names;
  try {
    names = readdirSync("/proc");
  } catch {
    throw cannotPause("process information could not be inspected");
  }
  for (const name of names) {
    if (!/^[1-9]\d*$/.test(name)) continue;
    const pid = Number(name);
    if (!validPid(pid)) continue;
    try {
      const processInfo = readProcess(pid);
      if (processInfo !== null) processes.set(pid, processInfo);
    } catch {
      throw cannotPause("process information could not be inspected");
    }
  }
  return processes;
}

function processTree(rootIdentity) {
  const processes = scanProcesses();
  const root = processes.get(rootIdentity.pid) ?? null;
  if (!sameIdentity(root, rootIdentity)) return null;

  const children = new Map();
  for (const processInfo of processes.values()) {
    const entries = children.get(processInfo.ppid) ?? [];
    entries.push(processInfo);
    children.set(processInfo.ppid, entries);
  }
  for (const entries of children.values()) {
    entries.sort((left, right) => left.pid - right.pid);
  }

  const result = [];
  const pending = [{ processInfo: root, depth: 0 }];
  const seen = new Set();
  while (pending.length > 0) {
    const entry = pending.shift();
    const key = `${entry.processInfo.pid}:${entry.processInfo.startTime}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ ...entry.processInfo, depth: entry.depth });
    for (const child of children.get(entry.processInfo.pid) ?? []) {
      pending.push({ processInfo: child, depth: entry.depth + 1 });
    }
  }
  return { processes, entries: result };
}

function stillDescendant(entry, tree, rootIdentity) {
  let current = entry;
  while (true) {
    const live = readProcess(current.pid);
    if (!sameIdentity(live, current)) return false;
    if (current.pid === rootIdentity.pid) {
      return sameIdentity(current, rootIdentity);
    }
    const parent = tree.processes.get(current.ppid) ?? null;
    if (parent === null) return false;
    current = parent;
  }
}

function signalIdentity(entry, signal) {
  const live = readProcess(entry.pid);
  if (!sameIdentity(live, entry)) return false;
  try {
    process.kill(entry.pid, signal);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

function resumeEntries(entries, { ignoreErrors = false } = {}) {
  let firstError = null;
  const ordered = [...entries].sort(
    (left, right) => right.depth - left.depth || left.pid - right.pid,
  );
  for (const entry of ordered) {
    try {
      signalIdentity(entry, "SIGCONT");
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError !== null && !ignoreErrors) {
    throw cannotPause("process tree could not be resumed");
  }
}

function stableKey(entries) {
  return entries
    .map((entry) => `${entry.pid}:${entry.startTime}`)
    .sort()
    .join(",");
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function freezeProcessTree(
  rootIdentity,
  { timeoutMs = DEFAULT_TIMEOUT_MS, pollMs = DEFAULT_POLL_MS } = {},
) {
  if (process.platform !== "linux") {
    throw cannotPause("process freezing is only supported on Linux");
  }
  if (
    rootIdentity === null ||
    typeof rootIdentity !== "object" ||
    !validPid(rootIdentity.pid) ||
    typeof rootIdentity.startTime !== "string" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    !Number.isSafeInteger(pollMs) ||
    pollMs < 1
  ) {
    throw cannotPause("process identity is unavailable");
  }

  const stoppedByUs = new Map();
  const deadline = performance.now() + timeoutMs;
  let priorStoppedKey = null;

  try {
    while (performance.now() < deadline) {
      const tree = processTree(rootIdentity);
      if (tree === null) {
        throw cannotPause("task process is no longer running");
      }
      if (IGNORED_STATES.has(tree.entries[0]?.state)) {
        throw cannotPause("task process is ending");
      }
      const liveEntries = tree.entries.filter(
        (entry) => !IGNORED_STATES.has(entry.state),
      );
      if (liveEntries.length === 0) {
        throw cannotPause("task process is ending");
      }

      for (const entry of liveEntries) {
        if (STOPPED_STATES.has(entry.state)) continue;
        if (!stillDescendant(entry, tree, rootIdentity)) continue;
        if (signalIdentity(entry, "SIGSTOP")) {
          stoppedByUs.set(`${entry.pid}:${entry.startTime}`, { ...entry });
        }
      }

      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {
        throw cannotPause("process tree could not be completely frozen within 3 seconds");
      }
      await sleep(Math.min(pollMs, remainingMs));
      if (performance.now() >= deadline) {
        throw cannotPause("process tree could not be completely frozen within 3 seconds");
      }
      const verification = processTree(rootIdentity);
      if (performance.now() >= deadline) {
        throw cannotPause("process tree could not be completely frozen within 3 seconds");
      }
      if (verification === null) {
        throw cannotPause("task process is no longer running");
      }
      if (IGNORED_STATES.has(verification.entries[0]?.state)) {
        throw cannotPause("task process is ending");
      }
      const current = verification.entries.filter(
        (entry) => !IGNORED_STATES.has(entry.state),
      );
      const allStopped =
        current.length > 0 && current.every((entry) => STOPPED_STATES.has(entry.state));
      if (!allStopped) {
        priorStoppedKey = null;
        continue;
      }
      const key = stableKey(current);
      if (key === priorStoppedKey) {
        return {
          root: { ...rootIdentity },
          processes: current.map((entry) => ({ ...entry })),
          stoppedByUs: [...stoppedByUs.values()].map((entry) => ({ ...entry })),
        };
      }
      priorStoppedKey = key;
    }
    throw cannotPause("process tree could not be completely frozen within 3 seconds");
  } catch (error) {
    resumeEntries(stoppedByUs.values(), { ignoreErrors: true });
    if (error?.code === "CANNOT_PAUSE") throw error;
    throw cannotPause("process tree could not be completely frozen");
  }
}

function validateHandle(handle) {
  if (
    handle === null ||
    typeof handle !== "object" ||
    !Array.isArray(handle.processes) ||
    !Array.isArray(handle.stoppedByUs)
  ) {
    throw cannotPause("frozen process information is unavailable");
  }
}

function completeHandleEntries(handle) {
  const entries = new Map();
  for (const entry of [...handle.processes, ...handle.stoppedByUs]) {
    entries.set(`${entry.pid}:${entry.startTime}`, entry);
  }
  return [...entries.values()];
}

export function resumeProcessTree(handle, { ownedOnly = false } = {}) {
  validateHandle(handle);
  resumeEntries(ownedOnly ? handle.stoppedByUs : completeHandleEntries(handle));
}

export function signalProcessTree(handle, signal) {
  validateHandle(handle);
  const ordered = completeHandleEntries(handle).sort(
    (left, right) => right.depth - left.depth || left.pid - right.pid,
  );
  let firstError = null;
  for (const entry of ordered) {
    try {
      signalIdentity(entry, signal);
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError !== null) throw firstError;
}
