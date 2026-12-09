import { invalidKeysMessage } from "./key-errors.js";
import { readFileSync, statfsSync } from "node:fs";
import {
  availableParallelism,
  freemem,
  loadavg,
  platform,
  totalmem,
} from "node:os";
import { dirname, join, resolve } from "node:path";

const GIB = 1024 ** 3;
const DEFAULT_LIMITS = Object.freeze({
  max: 8,
  memoryPerTask: GIB,
  memoryReserve: 2 * GIB,
  diskReserve: 2 * GIB,
  loadPerCpu: 0.75,
});
const MACHINE_KEYS = [
  "cpus",
  "load1",
  "memoryTotal",
  "memoryAvailable",
  "diskAvailable",
];
const LIMIT_KEYS = [
  "max",
  "memoryPerTask",
  "memoryReserve",
  "diskReserve",
  "loadPerCpu",
];
const RUNNING_KEYS = ["name", "interface", "startedAt"];
const CANDIDATE_KEYS = ["name", "interface"];
const INTERFACE_STATE_KEYS = [
  "limit",
  "successes",
  "cooldownUntil",
  "cooldownMs",
];
const RESULT_KEYS = ["interface", "ok", "reason", "finishedAt"];
const DECIDE_KEYS = [
  "machine",
  "running",
  "limits",
  "interfaces",
  "candidates",
  "now",
];
const INITIAL_INTERFACE_LIMIT = 2;
const MAX_INTERFACE_LIMIT = 16;
const INITIAL_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 15 * 60_000;
const RECENT_START_MS = 30_000;
const UNKNOWN_MACHINE_TOTAL = 2;
const CGROUP_ROOT = "/sys/fs/cgroup";

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function guarded(operation) {
  try {
    return operation();
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw error;
    throw invalid("capacity argument is invalid");
  }
}

function defineData(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function closedObject(value, allowed, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }

  const copy = {};
  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      !allowed.includes(key) ||
      !descriptor?.enumerable ||
      !Object.hasOwn(descriptor, "value")
    ) {
      throw invalid(invalidKeysMessage(name, keys, [], allowed));
    }
    defineData(copy, key, descriptor.value);
  }
  return copy;
}

function requireKeys(value, keys, name) {
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) {
      throw invalid(`${name}.${key} is required`);
    }
  }
}

function denseArray(value, name) {
  if (!Array.isArray(value)) {
    throw invalid(`${name} must be an array`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Array.prototype && prototype !== null) {
    throw invalid(`${name} must be an array`);
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    !lengthDescriptor ||
    !Object.hasOwn(lengthDescriptor, "value") ||
    lengthDescriptor.enumerable ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  ) {
    throw invalid(`${name} must be a dense array`);
  }
  const length = lengthDescriptor.value;
  const ownKeys = Reflect.ownKeys(value);
  if (
    ownKeys.length !== length + 1 ||
    ownKeys.some((key) => typeof key !== "string")
  ) {
    throw invalid(`${name} must be a dense array`);
  }

  const result = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw invalid(`${name} must be a dense array`);
    }
    result.push(descriptor.value);
  }
  return result;
}

function nonEmptyString(value, name) {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.includes("\0")
  ) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function milliseconds(value, name) {
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function nonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function finitePositive(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function nullableBytes(value, name) {
  if (value === null) return null;
  return nonNegativeInteger(value, name);
}

function validateMachine(value) {
  const machine = closedObject(value, MACHINE_KEYS, "machine");
  requireKeys(machine, MACHINE_KEYS, "machine");
  if (
    machine.cpus !== null &&
    (typeof machine.cpus !== "number" ||
      !Number.isFinite(machine.cpus) ||
      machine.cpus <= 0)
  ) {
    throw invalid("machine.cpus is invalid");
  }
  if (
    machine.load1 !== null &&
    (typeof machine.load1 !== "number" ||
      !Number.isFinite(machine.load1) ||
      machine.load1 < 0 ||
      Object.is(machine.load1, -0))
  ) {
    throw invalid("machine.load1 is invalid");
  }
  return {
    cpus: machine.cpus,
    load1: machine.load1,
    memoryTotal: nullableBytes(machine.memoryTotal, "machine.memoryTotal"),
    memoryAvailable: nullableBytes(
      machine.memoryAvailable,
      "machine.memoryAvailable",
    ),
    diskAvailable: nullableBytes(machine.diskAvailable, "machine.diskAvailable"),
  };
}

function validateLimits(value) {
  const limits = value === undefined
    ? {}
    : closedObject(value, LIMIT_KEYS, "limits");
  const result = {
    max: Object.hasOwn(limits, "max") ? limits.max : DEFAULT_LIMITS.max,
    memoryPerTask: Object.hasOwn(limits, "memoryPerTask")
      ? limits.memoryPerTask
      : DEFAULT_LIMITS.memoryPerTask,
    memoryReserve: Object.hasOwn(limits, "memoryReserve")
      ? limits.memoryReserve
      : DEFAULT_LIMITS.memoryReserve,
    diskReserve: Object.hasOwn(limits, "diskReserve")
      ? limits.diskReserve
      : DEFAULT_LIMITS.diskReserve,
    loadPerCpu: Object.hasOwn(limits, "loadPerCpu")
      ? limits.loadPerCpu
      : DEFAULT_LIMITS.loadPerCpu,
  };
  positiveInteger(result.max, "limits.max");
  positiveInteger(result.memoryPerTask, "limits.memoryPerTask");
  nonNegativeInteger(result.memoryReserve, "limits.memoryReserve");
  nonNegativeInteger(result.diskReserve, "limits.diskReserve");
  finitePositive(result.loadPerCpu, "limits.loadPerCpu");
  return result;
}

function validateRunning(value) {
  const names = new Set();
  return denseArray(value, "running").map((entry, index) => {
    const task = closedObject(entry, RUNNING_KEYS, `running[${index}]`);
    requireKeys(task, RUNNING_KEYS, `running[${index}]`);
    const name = nonEmptyString(task.name, `running[${index}].name`);
    if (names.has(name)) throw invalid("running names must be unique");
    names.add(name);
    return {
      name,
      interface: nonEmptyString(
        task.interface,
        `running[${index}].interface`,
      ),
      startedAt: milliseconds(task.startedAt, `running[${index}].startedAt`),
    };
  });
}

function validateCandidates(value, runningNames) {
  const names = new Set();
  return denseArray(value, "candidates").map((entry, index) => {
    const task = closedObject(entry, CANDIDATE_KEYS, `candidates[${index}]`);
    requireKeys(task, CANDIDATE_KEYS, `candidates[${index}]`);
    const name = nonEmptyString(task.name, `candidates[${index}].name`);
    if (names.has(name) || runningNames.has(name)) {
      throw invalid("candidate names must be unique and not running");
    }
    names.add(name);
    return {
      name,
      interface: nonEmptyString(
        task.interface,
        `candidates[${index}].interface`,
      ),
    };
  });
}

function allowedCooldown(value) {
  return [60_000, 120_000, 240_000, 480_000, 900_000].includes(value);
}

function validateInterfaceState(value, name) {
  const state = closedObject(value, INTERFACE_STATE_KEYS, name);
  requireKeys(state, INTERFACE_STATE_KEYS, name);
  const limit = positiveInteger(state.limit, `${name}.limit`);
  if (limit > MAX_INTERFACE_LIMIT) throw invalid(`${name}.limit is invalid`);
  const successes = nonNegativeInteger(state.successes, `${name}.successes`);
  if (successes >= limit) throw invalid(`${name}.successes is invalid`);
  const cooldownUntil = state.cooldownUntil === null
    ? null
    : milliseconds(state.cooldownUntil, `${name}.cooldownUntil`);
  const cooldownMs = positiveInteger(state.cooldownMs, `${name}.cooldownMs`);
  if (!allowedCooldown(cooldownMs)) {
    throw invalid(`${name}.cooldownMs is invalid`);
  }
  if (cooldownUntil === null && cooldownMs !== INITIAL_COOLDOWN_MS) {
    throw invalid(`${name}.cooldownMs is invalid`);
  }
  return { limit, successes, cooldownUntil, cooldownMs };
}

function validateInterfaces(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("interfaces must be an object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid("interfaces must be an object");
  }

  const result = {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      !descriptor?.enumerable ||
      !Object.hasOwn(descriptor, "value")
    ) {
      throw invalid("interfaces has invalid keys");
    }
    nonEmptyString(key, "interfaces key");
    defineData(
      result,
      key,
      validateInterfaceState(descriptor.value, "interface state"),
    );
  }
  return result;
}

function initialInterfaceState() {
  return {
    limit: INITIAL_INTERFACE_LIMIT,
    successes: 0,
    cooldownUntil: null,
    cooldownMs: INITIAL_COOLDOWN_MS,
  };
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function boundedInteger(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function readMemAvailable() {
  const text = readText("/proc/meminfo");
  if (text === null) return null;
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(text);
  if (match === null) return null;
  const kibibytes = Number(match[1]);
  return boundedInteger(kibibytes * 1024);
}

function cgroupDirectory() {
  if (readText(join(CGROUP_ROOT, "cgroup.controllers")) === null) return null;
  const membership = readText("/proc/self/cgroup");
  if (membership === null) return null;
  const line = membership.split("\n").find((entry) => entry.startsWith("0::"));
  if (line === undefined) return null;
  const relative = line.slice(3).replace(/^\/+/, "");
  const directory = resolve(CGROUP_ROOT, relative);
  if (directory !== CGROUP_ROOT && !directory.startsWith(`${CGROUP_ROOT}/`)) {
    return null;
  }
  if (
    readText(join(directory, "cpu.max")) === null &&
    readText(join(directory, "memory.max")) === null
  ) {
    return CGROUP_ROOT;
  }
  return directory;
}

function cgroupDirectories() {
  const current = cgroupDirectory();
  if (current === null) return [];
  const result = [];
  let directory = current;
  while (directory === CGROUP_ROOT || directory.startsWith(`${CGROUP_ROOT}/`)) {
    result.push(directory);
    if (directory === CGROUP_ROOT) break;
    directory = dirname(directory);
  }
  return result;
}

function parseCpuLimit(text) {
  if (text === null) return null;
  const [quotaText, periodText, ...rest] = text.trim().split(/\s+/);
  if (rest.length > 0 || quotaText === "max") return null;
  if (!/^\d+$/.test(quotaText ?? "") || !/^\d+$/.test(periodText ?? "")) {
    return null;
  }
  const quota = Number(quotaText);
  const period = Number(periodText);
  if (!Number.isFinite(quota) || !Number.isFinite(period) || quota <= 0 || period <= 0) {
    return null;
  }
  const limit = quota / period;
  return Number.isFinite(limit) && limit > 0 ? limit : null;
}

function parseMemoryValue(text) {
  if (text === null) return null;
  const value = text.trim();
  if (value === "max" || !/^\d+$/.test(value)) return null;
  try {
    const bytes = BigInt(value);
    if (bytes > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
    return Number(bytes);
  } catch {
    return null;
  }
}

function readCgroupLimits() {
  let cpu = null;
  let memoryAvailable = null;
  for (const directory of cgroupDirectories()) {
    const cpuLimit = parseCpuLimit(readText(join(directory, "cpu.max")));
    if (cpuLimit !== null) cpu = cpu === null ? cpuLimit : Math.min(cpu, cpuLimit);

    const maximum = parseMemoryValue(readText(join(directory, "memory.max")));
    if (maximum === null) continue;
    const current = parseMemoryValue(readText(join(directory, "memory.current")));
    if (current !== null) {
      const available = Math.max(0, maximum - current);
      memoryAvailable = memoryAvailable === null
        ? available
        : Math.min(memoryAvailable, available);
    }
  }
  return { cpu, memoryAvailable };
}

function safeMetric(operation, predicate) {
  try {
    const value = operation();
    return predicate(value) ? value : null;
  } catch {
    return null;
  }
}

export function readMachine(value) {
  return guarded(() => {
    const options = closedObject(value, ["path"], "readMachine options");
    requireKeys(options, ["path"], "readMachine options");
    const path = nonEmptyString(options.path, "readMachine options.path");

    let cpus = safeMetric(
      () => availableParallelism(),
      (entry) => Number.isSafeInteger(entry) && entry > 0,
    );
    const load1 = platform() === "win32"
      ? null
      : safeMetric(
          () => loadavg()[0],
          (entry) => typeof entry === "number" && Number.isFinite(entry) && entry >= 0,
        );
    const memoryTotal = safeMetric(
      () => boundedInteger(totalmem()),
      (entry) => entry !== null,
    );
    let memoryAvailable = platform() === "linux"
      ? readMemAvailable()
      : safeMetric(
          () => boundedInteger(freemem()),
          (entry) => entry !== null,
        );
    const diskAvailable = safeMetric(
      () => {
        const stats = statfsSync(path);
        return boundedInteger(stats.bavail * stats.bsize);
      },
      (entry) => entry !== null,
    );

    if (platform() === "linux") {
      const cgroup = readCgroupLimits();
      if (cpus !== null && cgroup.cpu !== null) cpus = Math.min(cpus, cgroup.cpu);
      if (memoryAvailable !== null && cgroup.memoryAvailable !== null) {
        memoryAvailable = Math.min(memoryAvailable, cgroup.memoryAvailable);
      }
    }

    return { cpus, load1, memoryTotal, memoryAvailable, diskAvailable };
  });
}

function normalizedSlots(value) {
  if (value === Number.POSITIVE_INFINITY) return Number.MAX_SAFE_INTEGER;
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value)));
}

function addReason(reasons, seen, code, interfaceName, detail) {
  const key = `${code}\0${interfaceName ?? ""}`;
  if (seen.has(key)) return;
  seen.add(key);
  reasons.push({ code, interface: interfaceName, detail });
}

export function decideSlots(value) {
  return guarded(() => {
    const input = closedObject(value, DECIDE_KEYS, "decideSlots input");
    requireKeys(
      input,
      ["machine", "running", "interfaces", "candidates", "now"],
      "decideSlots input",
    );
    const machine = validateMachine(input.machine);
    const limits = validateLimits(input.limits);
    const running = validateRunning(input.running);
    const runningNames = new Set(running.map((task) => task.name));
    const candidates = validateCandidates(input.candidates, runningNames);
    const interfaces = validateInterfaces(input.interfaces);
    const now = milliseconds(input.now, "decideSlots input.now");

    const recent = running.filter(
      (task) => now - task.startedAt < RECENT_START_MS,
    ).length;
    const factors = [];
    const maxSlots = normalizedSlots(limits.max - running.length);
    factors.push({
      code: "max",
      slots: maxSlots,
      detail: `max ${limits.max} with ${running.length} running`,
    });

    if (machine.cpus !== null && machine.load1 !== null) {
      const cpuSlots = normalizedSlots(
        Math.floor(machine.cpus * limits.loadPerCpu - machine.load1) - recent,
      );
      factors.push({
        code: "cpu",
        slots: cpuSlots,
        detail: `${machine.cpus} CPUs, load ${machine.load1}, ${recent} recent`,
      });
    }

    if (machine.memoryAvailable !== null) {
      const memorySlots = normalizedSlots(
        Math.floor(
          (machine.memoryAvailable -
            limits.memoryReserve -
            recent * limits.memoryPerTask) /
            limits.memoryPerTask,
        ),
      );
      factors.push({
        code: "memory",
        slots: memorySlots,
        detail: `${machine.memoryAvailable} available, ${recent} recent`,
      });
    }

    const diskBlocked =
      machine.diskAvailable !== null &&
      machine.diskAvailable < limits.diskReserve;
    if (diskBlocked) {
      factors.push({
        code: "disk",
        slots: 0,
        detail: `${machine.diskAvailable} available below ${limits.diskReserve} reserve`,
      });
    }

    const unknownMetrics = MACHINE_KEYS.filter((key) => machine[key] === null);
    if (unknownMetrics.length > 0) {
      factors.push({
        code: "unknown",
        slots: normalizedSlots(UNKNOWN_MACHINE_TOTAL - running.length),
        detail: `unknown ${unknownMetrics.join(",")}; total capped at ${UNKNOWN_MACHINE_TOTAL}`,
      });
    }

    const rawMachineSlots = Math.min(...factors.map((factor) => factor.slots));
    let machineSlots = rawMachineSlots;
    if (running.length === 0 && machineSlots < 1 && !diskBlocked) {
      machineSlots = 1;
    }

    const reasons = [];
    const seenReasons = new Set();
    for (const factor of factors) {
      if (factor.slots === rawMachineSlots) {
        addReason(reasons, seenReasons, factor.code, null, factor.detail);
      }
    }

    const runningByInterface = new Map();
    for (const task of running) {
      runningByInterface.set(
        task.interface,
        (runningByInterface.get(task.interface) ?? 0) + 1,
      );
    }
    const selectedByInterface = new Map();
    const start = [];
    for (const candidate of candidates) {
      if (start.length >= machineSlots) break;
      const state = Object.hasOwn(interfaces, candidate.interface)
        ? interfaces[candidate.interface]
        : initialInterfaceState();
      if (state.cooldownUntil !== null && state.cooldownUntil > now) {
        addReason(
          reasons,
          seenReasons,
          "cooldown",
          candidate.interface,
          `cooldown until ${state.cooldownUntil}`,
        );
        continue;
      }

      const inUse =
        (runningByInterface.get(candidate.interface) ?? 0) +
        (selectedByInterface.get(candidate.interface) ?? 0);
      if (inUse >= state.limit) {
        addReason(
          reasons,
          seenReasons,
          "interface",
          candidate.interface,
          `limit ${state.limit} with ${inUse} in use`,
        );
        continue;
      }

      start.push(candidate.name);
      selectedByInterface.set(
        candidate.interface,
        (selectedByInterface.get(candidate.interface) ?? 0) + 1,
      );
    }

    return { start, slots: start.length, reasons };
  });
}

export function recordResult(interfacesValue, resultValue) {
  return guarded(() => {
    const interfaces = validateInterfaces(interfacesValue);
    const result = closedObject(resultValue, RESULT_KEYS, "result");
    requireKeys(result, RESULT_KEYS, "result");
    const interfaceName = nonEmptyString(result.interface, "result.interface");
    if (typeof result.ok !== "boolean") throw invalid("result.ok is invalid");
    if (result.ok) {
      if (result.reason !== null) throw invalid("result.reason is invalid");
    } else {
      nonEmptyString(result.reason, "result.reason");
    }
    const finishedAt = milliseconds(result.finishedAt, "result.finishedAt");

    if (!result.ok && result.reason !== "model_error") return interfaces;

    const current = Object.hasOwn(interfaces, interfaceName)
      ? interfaces[interfaceName]
      : initialInterfaceState();
    let next;
    if (result.ok) {
      const successes = current.successes + 1;
      next = successes >= current.limit
        ? {
            limit: Math.min(MAX_INTERFACE_LIMIT, current.limit + 1),
            successes: 0,
            cooldownUntil: null,
            cooldownMs: INITIAL_COOLDOWN_MS,
          }
        : {
            limit: current.limit,
            successes,
            cooldownUntil: null,
            cooldownMs: INITIAL_COOLDOWN_MS,
          };
    } else {
      const cooldownMs = current.cooldownUntil === null
        ? INITIAL_COOLDOWN_MS
        : Math.min(MAX_COOLDOWN_MS, current.cooldownMs * 2);
      const cooldownUntil = finishedAt + cooldownMs;
      if (!Number.isSafeInteger(cooldownUntil)) {
        throw invalid("result.finishedAt is invalid");
      }
      next = {
        limit: Math.max(1, Math.floor(current.limit / 2)),
        successes: 0,
        cooldownUntil,
        cooldownMs,
      };
    }

    defineData(interfaces, interfaceName, next);
    return interfaces;
  });
}
