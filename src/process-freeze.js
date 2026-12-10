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
  const processGroupId = Number(fields[2]);
  const sessionId = Number(fields[3]);
  const startTime = fields[19];
  if (
    !validPid(pid) ||
    !Number.isSafeInteger(ppid) ||
    !Number.isSafeInteger(processGroupId) ||
    !Number.isSafeInteger(sessionId) ||
    typeof startTime !== "string" ||
    !/^\d+$/.test(startTime)
  ) {
    return null;
  }
  return {
    pid,
    ppid,
    processGroupId,
    sessionId,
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
    : {
        pid: processInfo.pid,
        startTime: processInfo.startTime,
        sessionId: processInfo.sessionId,
      };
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

function startsAtOrAfter(startTime, earliestStartTime) {
  try {
    return BigInt(startTime) >= BigInt(earliestStartTime);
  } catch {
    return false;
  }
}

function taskProcessScope(rootIdentity) {
  const processes = scanProcesses();
  const root = processes.get(rootIdentity.pid) ?? null;
  if (root !== null && !sameIdentity(root, rootIdentity)) return null;

  const capturedSessionId = validPid(rootIdentity.sessionId)
    ? rootIdentity.sessionId
    : root?.sessionId ?? null;
  if (
    root !== null &&
    capturedSessionId !== null &&
    root.sessionId !== capturedSessionId
  ) {
    return null;
  }

  const entries = new Map();
  if (root !== null) {
    const children = new Map();
    for (const processInfo of processes.values()) {
      const values = children.get(processInfo.ppid) ?? [];
      values.push(processInfo);
      children.set(processInfo.ppid, values);
    }
    for (const values of children.values()) {
      values.sort((left, right) => left.pid - right.pid);
    }

    const pending = [{ processInfo: root, depth: 0 }];
    while (pending.length > 0) {
      const entry = pending.shift();
      const key = `${entry.processInfo.pid}:${entry.processInfo.startTime}`;
      if (entries.has(key)) continue;
      entries.set(key, { ...entry.processInfo, depth: entry.depth });
      for (const child of children.get(entry.processInfo.pid) ?? []) {
        pending.push({ processInfo: child, depth: entry.depth + 1 });
      }
    }
  }

  const ownsSession = capturedSessionId === rootIdentity.pid;
  if (ownsSession) {
    const sessionExtras = new Map();
    for (const processInfo of processes.values()) {
      if (processInfo.sessionId !== capturedSessionId) continue;
      if (!startsAtOrAfter(processInfo.startTime, rootIdentity.startTime)) {
        throw cannotPause("task process session could not be verified");
      }
      const key = `${processInfo.pid}:${processInfo.startTime}`;
      if (!entries.has(key)) {
        sessionExtras.set(processInfo.pid, { ...processInfo });
      }
    }
    if (sessionExtras.size > 0) {
      const byPid = new Map();
      for (const entry of entries.values()) byPid.set(entry.pid, entry);
      for (const [pid, info] of sessionExtras) byPid.set(pid, info);
      const depthOf = (pid, visiting = new Set()) => {
        const existing = byPid.get(pid);
        if (!existing) return -1;
        if (typeof existing.depth === "number") return existing.depth;
        if (visiting.has(pid)) return 0;
        visiting.add(pid);
        const parent =
          existing.ppid !== pid ? byPid.get(existing.ppid) ?? null : null;
        const parentDepth =
          parent !== null && startsAtOrAfter(existing.startTime, parent.startTime)
            ? depthOf(parent.pid, visiting)
            : -1;
        const depth = parentDepth + 1;
        existing.depth = depth;
        return depth;
      };
      for (const processInfo of sessionExtras.values()) {
        const depth = depthOf(processInfo.pid);
        entries.set(`${processInfo.pid}:${processInfo.startTime}`, {
          ...processInfo,
          depth,
        });
      }
    }
  }

  if (entries.size === 0) return null;
  return [...entries.values()].sort(
    (left, right) => left.depth - right.depth || left.pid - right.pid,
  );
}

function processInTaskScope(current, rootIdentity) {
  const capturedSessionId = validPid(rootIdentity.sessionId)
    ? rootIdentity.sessionId
    : null;
  if (
    capturedSessionId === rootIdentity.pid &&
    current.sessionId === capturedSessionId &&
    startsAtOrAfter(current.startTime, rootIdentity.startTime)
  ) {
    return true;
  }

  const seen = new Set();
  while (current !== null && !seen.has(current.pid)) {
    if (current.pid === rootIdentity.pid) {
      return sameIdentity(current, rootIdentity);
    }
    seen.add(current.pid);
    current = readProcess(current.ppid);
  }
  return false;
}

function stillInTaskScope(entry, rootIdentity) {
  const current = readProcess(entry.pid);
  return sameIdentity(current, entry) && processInTaskScope(current, rootIdentity);
}

function signalIdentity(entry, signal, rootIdentity = null) {
  const live = readProcess(entry.pid);
  if (
    !sameIdentity(live, entry) ||
    (rootIdentity !== null && !processInTaskScope(live, rootIdentity))
  ) {
    return false;
  }
  try {
    process.kill(entry.pid, signal);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

function unresumedList(entries) {
  const seen = new Map();
  for (const entry of entries) {
    seen.set(`${entry.pid}:${entry.startTime}`, entry);
  }
  const deduped = [...seen.values()].sort(
    (left, right) => left.pid - right.pid || left.startTime.localeCompare(right.startTime),
  );
  return {
    entries: deduped,
    identities: deduped.map((entry) => ({
      pid: entry.pid,
      startTime: entry.startTime,
    })),
  };
}

function attachUnresumedDiagnostics(error, unresumedEntries, root = null) {
  if (unresumedEntries.length === 0) return error;
  const { entries, identities } = unresumedList(unresumedEntries);
  error.unresumed = identities;
  error.unresumedHandle = {
    root: root === null ? null : { ...root },
    processes: entries.map((entry) => ({ ...entry })),
    stoppedByUs: entries.map((entry) => ({ ...entry })),
  };
  return error;
}

function resumeEntries(entries, { ignoreErrors = false, root = null } = {}) {
  let firstError = null;
  const unresumed = [];
  const ordered = [...entries].sort(
    (left, right) => right.depth - left.depth || left.pid - right.pid,
  );
  for (const entry of ordered) {
    try {
      signalIdentity(entry, "SIGCONT");
    } catch (error) {
      firstError ??= error;
      unresumed.push(entry);
    }
  }
  if (firstError !== null && !ignoreErrors) {
    throw attachUnresumedDiagnostics(
      cannotPause("process tree could not be resumed"),
      unresumed,
      root,
    );
  }
  return unresumed;
}

function mergeEntries(...groups) {
  const entries = new Map();
  for (const group of groups) {
    for (const entry of group) {
      entries.set(`${entry.pid}:${entry.startTime}`, entry);
    }
  }
  return [...entries.values()];
}

function liveTrackedEntries(entries) {
  const result = [];
  for (const entry of entries) {
    const live = readProcess(entry.pid);
    if (!sameIdentity(live, entry) || IGNORED_STATES.has(live.state)) continue;
    result.push({ ...live, depth: entry.depth });
  }
  return result;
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
    !/^\d+$/.test(rootIdentity.startTime) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    !Number.isSafeInteger(pollMs) ||
    pollMs < 1
  ) {
    throw cannotPause("process identity is unavailable");
  }

  const identity = {
    pid: rootIdentity.pid,
    startTime: rootIdentity.startTime,
    ...(validPid(rootIdentity.sessionId)
      ? { sessionId: rootIdentity.sessionId }
      : {}),
  };
  if (!validPid(identity.sessionId)) {
    try {
      const liveRoot = readProcess(identity.pid);
      if (sameIdentity(liveRoot, identity) && validPid(liveRoot.sessionId)) {
        identity.sessionId = liveRoot.sessionId;
      }
    } catch {
      throw cannotPause("process information could not be inspected");
    }
  }
  const stoppedByUs = new Map();
  const deadline = performance.now() + timeoutMs;
  let priorStoppedKey = null;

  try {
    while (performance.now() < deadline) {
      const scope = taskProcessScope(identity);
      if (scope === null) {
        throw cannotPause("task process is no longer running");
      }
      const liveEntries = scope.filter((entry) => !IGNORED_STATES.has(entry.state));
      if (liveEntries.length === 0) {
        throw cannotPause("task process is ending");
      }

      for (const entry of liveEntries) {
        if (STOPPED_STATES.has(entry.state)) continue;
        if (!stillInTaskScope(entry, identity)) continue;
        if (signalIdentity(entry, "SIGSTOP", identity)) {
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

      const verification = taskProcessScope(identity);
      if (performance.now() >= deadline) {
        throw cannotPause("process tree could not be completely frozen within 3 seconds");
      }
      if (verification === null) {
        throw cannotPause("task process is no longer running");
      }
      const current = verification.filter(
        (entry) => !IGNORED_STATES.has(entry.state),
      );
      const tracked = liveTrackedEntries(stoppedByUs.values());
      const complete = mergeEntries(current, tracked);
      const allStopped =
        complete.length > 0 &&
        complete.every((entry) => STOPPED_STATES.has(entry.state));
      if (!allStopped) {
        priorStoppedKey = null;
        continue;
      }
      const key = stableKey(complete);
      if (key === priorStoppedKey) {
        return {
          root: { ...identity },
          processes: complete.map((entry) => ({ ...entry })),
          stoppedByUs: [...stoppedByUs.values()].map((entry) => ({ ...entry })),
        };
      }
      priorStoppedKey = key;
    }
    throw cannotPause("process tree could not be completely frozen within 3 seconds");
  } catch (error) {
    const unresumed = resumeEntries(stoppedByUs.values(), {
      ignoreErrors: true,
      root: identity,
    });
    const thrown = error?.code === "CANNOT_PAUSE"
      ? error
      : cannotPause("process tree could not be completely frozen");
    throw attachUnresumedDiagnostics(thrown, unresumed, identity);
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
  return mergeEntries(handle.processes, handle.stoppedByUs);
}

export function resumeProcessTree(handle, { ownedOnly = false } = {}) {
  validateHandle(handle);
  resumeEntries(ownedOnly ? handle.stoppedByUs : completeHandleEntries(handle), {
    root: handle.root ?? null,
  });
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
