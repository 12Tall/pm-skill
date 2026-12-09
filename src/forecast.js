import { invalidKeysMessage } from "./key-errors.js";
import { ProjectStore } from "./project-store.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FORECAST_DAYS = 3650;
const MAX_REMAINING_POINTS = 100000;
const FLOAT_THRESHOLD_GUARD_ULPS = 64;
const WORKLOAD_POINTS = new Set([1, 2, 3, 5, 8]);
const NODE_STATES = new Set([
  "planned",
  "in_progress",
  "blocked",
  "done",
  "cancelled",
]);
const QUANTILES = [
  { key: "p50", value: 0.5, numerator: 1n, denominator: 2n },
  { key: "p85", value: 0.85, numerator: 17n, denominator: 20n },
  { key: "p95", value: 0.95, numerator: 19n, denominator: 20n },
];

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function invalidState(message) {
  return codedError("INVALID_STATE", message);
}

function closedObject(value, allowed, required, name) {
  const keysMessage = () =>
    invalidKeysMessage(
      name,
      keys,
      required,
      allowed.filter((key) => !required.includes(key)),
    );
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  const result = {};
  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      !allowed.includes(key) ||
      !descriptor?.enumerable ||
      !Object.hasOwn(descriptor, "value")
    ) {
      throw invalid(keysMessage());
    }
    result[key] = descriptor.value;
  }
  if (required.some((key) => !Object.hasOwn(result, key))) {
    throw invalid(keysMessage());
  }
  return result;
}

function denseArray(value, name, minimum, maximum) {
  if (!Array.isArray(value)) throw invalid(`${name} must be an array`);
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
    lengthDescriptor.value < minimum ||
    lengthDescriptor.value > maximum
  ) {
    throw invalid(`${name} has invalid length`);
  }
  const length = lengthDescriptor.value;
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== length + 1 ||
    keys.some((key) => typeof key !== "string")
  ) {
    throw invalid(`${name} must be a dense array`);
  }
  const result = new Array(length);
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw invalid(`${name} must be a dense array`);
    }
    result[index] = descriptor.value;
  }
  return result;
}

function nonNegativeSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function boundedInteger(value, name, minimum, maximum) {
  if (
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw invalid(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function emptyForecast() {
  return { p50: null, p85: null, p95: null };
}

function allAt(day) {
  return { p50: day, p85: day, p95: day };
}

function greatestCommonDivisor(left, right) {
  let a = left;
  let b = right;
  while (b !== 0) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a;
}

function prepareDistribution(dailyPoints, remainingPoints) {
  let divisor = 0;
  for (const value of dailyPoints) {
    if (value > 0) {
      divisor = divisor === 0 ? value : greatestCommonDivisor(divisor, value);
    }
  }
  if (divisor === 0) return null;

  const threshold = Math.ceil(remainingPoints / divisor);
  const counts = new Map();
  for (const value of dailyPoints) {
    const scaled = value === 0 ? 0 : Math.min(threshold, value / divisor);
    counts.set(scaled, (counts.get(scaled) ?? 0) + 1);
  }
  const support = [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort((left, right) => left.value - right.value);
  return { threshold, support, sampleSize: dailyPoints.length };
}

function createExactCompletionVerifier(distribution) {
  const { threshold, support, sampleSize } = distribution;
  const outcomes = support
    .filter((entry) => entry.value < threshold)
    .map((entry) => ({ value: entry.value, count: BigInt(entry.count) }));
  const sampleSizeBigInt = BigInt(sampleSize);
  let verifiedDay = 0;
  let total = 1n;
  let states = new Map([[0, 1n]]);

  return (targetDay) => {
    while (verifiedDay < targetDay) {
      const next = new Map();
      total *= sampleSizeBigInt;
      for (const [sum, sequences] of states) {
        for (const outcome of outcomes) {
          const target = sum + outcome.value;
          if (target >= threshold) continue;
          next.set(
            target,
            (next.get(target) ?? 0n) + sequences * outcome.count,
          );
        }
      }
      states = next;
      verifiedDay += 1;
    }

    let incomplete = 0n;
    for (const sequences of states.values()) incomplete += sequences;
    return { incomplete, total };
  };
}

function crossedExactly(counts, quantile) {
  return (
    counts.incomplete * quantile.denominator <=
    (quantile.denominator - quantile.numerator) * counts.total
  );
}

function assignCrossed(result, completion, day, distribution, exactAtDay) {
  // Floating convolution is only a fast path; threshold-near decisions use
  // integer path counts so exact equality is never rounded to the next day.
  const guard =
    Number.EPSILON *
    FLOAT_THRESHOLD_GUARD_ULPS *
    Math.max(1, day) *
    distribution.sampleSize;
  let exactCounts = null;
  for (const quantile of QUANTILES) {
    if (result[quantile.key] !== null) continue;
    if (Math.abs(completion - quantile.value) <= guard) {
      exactCounts ??= exactAtDay(day);
      if (crossedExactly(exactCounts, quantile)) {
        result[quantile.key] = day;
      }
    } else if (completion >= quantile.value) {
      result[quantile.key] = day;
    }
  }
}

function allAssigned(result) {
  return QUANTILES.every((quantile) => result[quantile.key] !== null);
}

function assignRemaining(result, day) {
  for (const quantile of QUANTILES) {
    if (result[quantile.key] === null) result[quantile.key] = day;
  }
  return result;
}

function kahanSum(values, from, to) {
  let sum = 0;
  let correction = 0;
  for (let index = from; index <= to; index += 1) {
    const adjusted = values[index] - correction;
    const next = sum + adjusted;
    correction = next - sum - adjusted;
    sum = next;
  }
  return sum;
}

function exactForecast(distribution, horizon) {
  const { threshold, support, sampleSize } = distribution;
  const incompleteSupport = support.filter((entry) => entry.value < threshold);
  const result = emptyForecast();
  let current = new Array(threshold).fill(0n);
  let next = new Array(threshold).fill(0n);
  current[0] = 1n;
  let low = 0;
  let high = 0;
  let total = 1n;
  const sampleSizeBigInt = BigInt(sampleSize);

  for (let day = 1; day <= horizon; day += 1) {
    total *= sampleSizeBigInt;
    if (incompleteSupport.length === 0) return assignRemaining(result, day);
    const nextLow = low + incompleteSupport[0].value;
    const nextHigh = Math.min(
      threshold - 1,
      high + incompleteSupport.at(-1).value,
    );
    if (nextLow >= threshold) return assignRemaining(result, day);

    for (let sum = low; sum <= high; sum += 1) {
      const sequences = current[sum];
      if (sequences === 0n) continue;
      for (const outcome of incompleteSupport) {
        const target = sum + outcome.value;
        if (target >= threshold) break;
        next[target] += sequences * BigInt(outcome.count);
      }
    }

    let incomplete = 0n;
    for (let sum = nextLow; sum <= nextHigh; sum += 1) {
      incomplete += next[sum];
    }
    for (const quantile of QUANTILES) {
      if (
        result[quantile.key] === null &&
        incomplete * quantile.denominator <=
          (quantile.denominator - quantile.numerator) * total
      ) {
        result[quantile.key] = day;
      }
    }

    current.fill(0n, low, high + 1);
    [current, next] = [next, current];
    low = nextLow;
    high = nextHigh;
    if (allAssigned(result)) return result;
  }
  return result;
}

function twoPointForecast(distribution, horizon) {
  const { threshold, support, sampleSize } = distribution;
  const [lowOutcome, highOutcome] = support;
  const lowProbability = lowOutcome.count / sampleSize;
  const highProbability = highOutcome.count / sampleSize;
  let current = new Float64Array(horizon + 1);
  let next = new Float64Array(horizon + 1);
  current[0] = 1;
  const result = emptyForecast();
  const exactAtDay = createExactCompletionVerifier(distribution);
  let maximumCompletion = 0;

  for (let day = 1; day <= horizon; day += 1) {
    for (let highCount = 0; highCount < day; highCount += 1) {
      const probability = current[highCount];
      if (probability === 0) continue;
      next[highCount] += probability * lowProbability;
      next[highCount + 1] += probability * highProbability;
    }

    const base = day * lowOutcome.value;
    let completion;
    if (base >= threshold) {
      completion = 1;
    } else {
      const requiredHigh = Math.ceil(
        (threshold - base) / (highOutcome.value - lowOutcome.value),
      );
      completion = requiredHigh > day
        ? 0
        : kahanSum(next, Math.max(0, requiredHigh), day);
    }
    maximumCompletion = Math.max(maximumCompletion, Math.min(1, completion));
    assignCrossed(
      result,
      maximumCompletion,
      day,
      distribution,
      exactAtDay,
    );

    current.fill(0, 0, day);
    [current, next] = [next, current];
    if (allAssigned(result)) return result;
  }
  return result;
}

function outcomeRuns(support, threshold) {
  const entries = support.filter((entry) => entry.value < threshold);
  const runs = [];
  for (const entry of entries) {
    const prior = runs.at(-1);
    if (
      prior &&
      prior.count === entry.count &&
      prior.end + 1 === entry.value
    ) {
      prior.end = entry.value;
    } else {
      runs.push({ start: entry.value, end: entry.value, count: entry.count });
    }
  }
  return { entries, runs };
}

function floatingForecast(distribution, horizon) {
  const { threshold, sampleSize } = distribution;
  const { entries, runs } = outcomeRuns(
    distribution.support,
    distribution.threshold,
  );
  if (entries.length === 0) return allAt(1);

  let current = new Float64Array(threshold);
  let next = new Float64Array(threshold);
  const prefix = new Float64Array(threshold + 1);
  current[0] = 1;
  let low = 0;
  let high = 0;
  const result = emptyForecast();
  const exactAtDay = createExactCompletionVerifier(distribution);
  let maximumCompletion = 0;

  for (let day = 1; day <= horizon; day += 1) {
    const nextLow = low + entries[0].value;
    const nextHigh = Math.min(threshold - 1, high + entries.at(-1).value);
    if (nextLow >= threshold) return assignRemaining(result, day);

    const sourceLength = high - low + 1;
    const targetLength = nextHigh - nextLow + 1;
    const directCost = sourceLength * entries.length;
    const prefixCost = sourceLength + targetLength * runs.length;
    if (prefixCost < directCost) {
      prefix[0] = 0;
      for (let offset = 0; offset < sourceLength; offset += 1) {
        prefix[offset + 1] = prefix[offset] + current[low + offset];
      }
      for (let target = nextLow; target <= nextHigh; target += 1) {
        let probability = 0;
        for (const run of runs) {
          const firstSource = Math.max(low, target - run.end);
          const lastSource = Math.min(high, target - run.start);
          if (firstSource > lastSource) continue;
          probability +=
            (run.count / sampleSize) *
            (prefix[lastSource - low + 1] - prefix[firstSource - low]);
        }
        next[target] = probability;
      }
    } else {
      for (let sum = low; sum <= high; sum += 1) {
        const probability = current[sum];
        if (probability === 0) continue;
        for (const outcome of entries) {
          const target = sum + outcome.value;
          if (target >= threshold) break;
          next[target] += probability * (outcome.count / sampleSize);
        }
      }
    }

    const incomplete = kahanSum(next, nextLow, nextHigh);
    const completion = Math.max(0, Math.min(1, 1 - incomplete));
    maximumCompletion = Math.max(maximumCompletion, completion);
    assignCrossed(
      result,
      maximumCompletion,
      day,
      distribution,
      exactAtDay,
    );

    current.fill(0, low, high + 1);
    [current, next] = [next, current];
    low = nextLow;
    high = nextHigh;
    if (allAssigned(result)) return result;
  }
  return result;
}

function forecastValidated(dailyPoints, remainingPoints) {
  if (remainingPoints === 0) return allAt(0);

  const distribution = prepareDistribution(dailyPoints, remainingPoints);
  if (distribution === null) return emptyForecast();
  if (distribution.support.length === 1) {
    const outcome = distribution.support[0].value;
    if (outcome === 0) return emptyForecast();
    const day = Math.ceil(distribution.threshold / outcome);
    return day <= MAX_FORECAST_DAYS ? allAt(day) : emptyForecast();
  }

  const maximum = distribution.support.at(-1).value;
  if (maximum * MAX_FORECAST_DAYS < distribution.threshold) {
    return emptyForecast();
  }
  const minimum = distribution.support[0].value;
  const horizon = minimum === 0
    ? MAX_FORECAST_DAYS
    : Math.min(
        MAX_FORECAST_DAYS,
        Math.ceil(distribution.threshold / minimum),
      );
  const incompleteOutcomes = distribution.support.filter(
    (entry) => entry.value < distribution.threshold,
  ).length;
  const exactOperations = horizon * distribution.threshold * incompleteOutcomes;
  if (distribution.threshold <= 2048 && exactOperations <= 100000) {
    return exactForecast(distribution, horizon);
  }
  if (distribution.support.length === 2) {
    return twoPointForecast(distribution, horizon);
  }
  return floatingForecast(distribution, horizon);
}

export function forecastRemaining(value) {
  const input = closedObject(
    value,
    ["dailyPoints", "remainingPoints"],
    ["dailyPoints", "remainingPoints"],
    "forecast input",
  );
  const dailyPoints = denseArray(input.dailyPoints, "dailyPoints", 1, 90).map(
    (entry, index) =>
      nonNegativeSafeInteger(entry, `dailyPoints[${index}]`),
  );
  const remainingPoints = boundedInteger(
    input.remainingPoints,
    "remainingPoints",
    0,
    MAX_REMAINING_POINTS,
  );
  return forecastValidated(dailyPoints, remainingPoints);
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

function timestampMilliseconds(value, name, failure = invalid) {
  if (typeof value !== "string") throw failure(`${name} must be a UTC timestamp`);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/.exec(
    value,
  );
  if (!match) throw failure(`${name} must be a UTC timestamp`);
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw failure(`${name} must be a valid UTC timestamp`);
  }
  const date = new Date(milliseconds);
  const [, year, month, day, hour, minute, second] = match;
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() + 1 !== Number(month) ||
    date.getUTCDate() !== Number(day) ||
    date.getUTCHours() !== Number(hour) ||
    date.getUTCMinutes() !== Number(minute) ||
    date.getUTCSeconds() !== Number(second)
  ) {
    throw failure(`${name} must be a valid UTC timestamp`);
  }
  return milliseconds;
}

function utcDay(milliseconds) {
  const date = new Date(milliseconds);
  date.setUTCHours(0, 0, 0, 0);
  return date.getTime();
}

function utcDate(milliseconds) {
  const iso = new Date(milliseconds).toISOString();
  return iso.slice(0, iso.indexOf("T"));
}

function flattenNodes(nodes) {
  const result = [];
  const pending = [...nodes].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    result.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      pending.push(node.children[index]);
    }
  }
  return result;
}

function subtreeNodes(root) {
  return flattenNodes([root]);
}

function historyAtRevision(store, revision) {
  const history = [];
  let after = 0;
  while (after < revision) {
    const page = store.history({ after, limit: 50 });
    if (page.length === 0 || page.some((entry) => entry.revision > revision)) {
      return null;
    }
    history.push(...page);
    after = page.at(-1).revision;
  }
  return history.length === revision ? history : null;
}

function sqliteBusy(error) {
  const primary = Number.isInteger(error?.errcode) ? error.errcode & 0xff : null;
  return (
    primary === 5 ||
    primary === 6 ||
    /database (?:is )?locked|database table is locked/i.test(
      String(error?.message ?? ""),
    )
  );
}

function readStableProject(store, rootId) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const info = store.info();
    const revision = info.revision;
    const snapshot = store.snapshot();
    if (snapshot.project.revision !== revision) continue;
    const flat = flattenNodes(snapshot.nodes);
    const selectedRoot = rootId === null
      ? null
      : flat.find((node) => node.id === rootId) ?? null;
    if (rootId !== null && selectedRoot === null) {
      if (store.info().revision !== revision) continue;
      throw codedError("NOT_FOUND", "root node was not found");
    }
    const history = historyAtRevision(store, revision);
    if (history === null) continue;
    const leaves = flat.filter((node) => node.children.length === 0);
    const workloads = leaves.map((node) => store.workload(node.id));
    if (store.info().revision !== revision) continue;
    if (
      snapshot.project.id !== info.id ||
      history.some((entry, index) => entry.revision !== index + 1)
    ) {
      throw invalidState("project snapshot is inconsistent");
    }
    return { info, snapshot, flat, selectedRoot, history, workloads };
  }
  throw codedError("BUSY", "project changed while the forecast snapshot was read");
}

function analyzeHistory(history, currentNodes) {
  const records = new Map();
  for (let index = 0; index < history.length; index += 1) {
    const entry = history[index];
    const createdAt = timestampMilliseconds(
      entry.createdAt,
      `history[${index}].createdAt`,
      invalidState,
    );
    if (!Array.isArray(entry.changes)) {
      throw invalidState("project history is invalid");
    }
    for (const change of entry.changes) {
      if (change?.op === "node.add") {
        if (typeof change.id !== "string" || records.has(change.id)) {
          throw invalidState("project history is invalid");
        }
        const state = change.state ?? "planned";
        if (!NODE_STATES.has(state)) {
          throw invalidState("project history is invalid");
        }
        records.set(change.id, {
          state,
          lastDoneAt: state === "done" ? createdAt : null,
        });
      } else if (change?.op === "node.update" && change.patch?.state !== undefined) {
        const record = records.get(change.id);
        const state = change.patch.state;
        if (!record || !NODE_STATES.has(state)) {
          throw invalidState("project history is invalid");
        }
        if (record.state !== state) {
          record.state = state;
          if (state === "done") record.lastDoneAt = createdAt;
        }
      }
    }
  }
  for (const node of currentNodes) {
    const record = records.get(node.id);
    if (!record || record.state !== node.state) {
      throw invalidState("project history does not match the current snapshot");
    }
  }
  return records;
}

function workloadMap(inputs) {
  const result = new Map();
  for (const workload of inputs.workloads) {
    if (
      workload === null ||
      typeof workload !== "object" ||
      typeof workload.nodeId !== "string" ||
      result.has(workload.nodeId) ||
      (workload.effectivePoints !== null &&
        !WORKLOAD_POINTS.has(workload.effectivePoints))
    ) {
      throw invalidState("project workloads are invalid");
    }
    result.set(workload.nodeId, workload.effectivePoints);
  }
  for (const node of inputs.flat) {
    if (node.children.length > 0) continue;
    if (!result.has(node.id) || result.get(node.id) !== node.effectivePoints) {
      throw invalidState("project workloads do not match the snapshot");
    }
  }
  return result;
}

function checkedPointAdd(total, value) {
  const next = total + value;
  if (!Number.isSafeInteger(next)) {
    throw invalidState("project point total exceeds the safe integer range");
  }
  return next;
}

function datedForecast(daysByQuantile, generatedDay) {
  const result = {};
  for (const quantile of QUANTILES) {
    const days = daysByQuantile[quantile.key];
    result[quantile.key] = days === null
      ? { days: null, date: null }
      : { days, date: utcDate(generatedDay + days * DAY_MS) };
  }
  return result;
}

export function forecastProject(projectDir, options) {
  const project = exactPath(projectDir, "projectDir");
  const checked = closedObject(
    options,
    ["rootId", "days", "generatedAt"],
    ["generatedAt"],
    "forecast options",
  );
  const rootId = Object.hasOwn(checked, "rootId")
    ? checked.rootId === null
      ? null
      : entityId(checked.rootId, "rootId")
    : null;
  const days = Object.hasOwn(checked, "days")
    ? boundedInteger(checked.days, "days", 7, 90)
    : 14;
  const generatedMilliseconds = timestampMilliseconds(
    checked.generatedAt,
    "generatedAt",
  );
  const generatedAt = new Date(generatedMilliseconds).toISOString();
  const generatedDay = utcDay(generatedMilliseconds);

  let store;
  let inputs;
  try {
    store = new ProjectStore(project);
    inputs = readStableProject(store, rootId);
  } catch (error) {
    if (sqliteBusy(error)) {
      throw codedError("BUSY", "project database remained busy for more than 5 seconds");
    }
    throw error;
  } finally {
    store?.close();
  }

  const history = analyzeHistory(inputs.history, inputs.flat);
  const points = workloadMap(inputs);
  const createdMilliseconds = timestampMilliseconds(
    inputs.info.createdAt,
    "project createdAt",
    invalidState,
  );
  const earliestDay = utcDay(createdMilliseconds) + DAY_MS;
  const requestedFrom = generatedDay - days * DAY_MS;
  const sampleFromDay = Math.max(requestedFrom, earliestDay);
  const sampleToDay = generatedDay - DAY_MS;
  const sampleDays = sampleFromDay <= sampleToDay
    ? Math.round((sampleToDay - sampleFromDay) / DAY_MS) + 1
    : 0;
  const dailyPoints = new Array(sampleDays).fill(0);

  for (const node of inputs.flat) {
    if (node.children.length > 0 || node.state !== "done") continue;
    const point = points.get(node.id);
    if (point === null) continue;
    const doneAt = history.get(node.id).lastDoneAt;
    if (doneAt === null) {
      throw invalidState("completed leaf has no completion history");
    }
    const doneDay = utcDay(doneAt);
    if (doneDay < sampleFromDay || doneDay > sampleToDay) continue;
    const index = Math.round((doneDay - sampleFromDay) / DAY_MS);
    dailyPoints[index] = checkedPointAdd(dailyPoints[index], point);
  }

  let samplePoints = 0;
  let activeDays = 0;
  for (const point of dailyPoints) {
    samplePoints = checkedPointAdd(samplePoints, point);
    if (point > 0) activeDays += 1;
  }

  const selected = rootId === null
    ? inputs.flat
    : subtreeNodes(inputs.selectedRoot);
  let remainingPoints = 0;
  let remainingLeaves = 0;
  let blocked = 0;
  const missing = [];
  for (const node of selected) {
    if (
      node.children.length > 0 ||
      node.state === "done" ||
      node.state === "cancelled"
    ) {
      continue;
    }
    remainingLeaves += 1;
    if (node.state === "blocked") blocked += 1;
    const point = points.get(node.id);
    if (point === null) missing.push(node.id);
    else remainingPoints = checkedPointAdd(remainingPoints, point);
  }
  missing.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

  let status;
  let forecast;
  if (missing.length > 0) {
    status = "missing_weights";
    forecast = null;
  } else if (remainingLeaves === 0) {
    status = "complete";
    forecast = datedForecast(allAt(0), generatedDay);
  } else if (sampleDays < 7 || activeDays < 3) {
    status = "insufficient_history";
    forecast = null;
  } else {
    status = "ready";
    forecast = datedForecast(
      forecastValidated(dailyPoints, remainingPoints),
      generatedDay,
    );
  }

  return {
    projectId: inputs.snapshot.project.id,
    revision: inputs.snapshot.project.revision,
    rootId,
    generatedAt,
    sample: {
      from: sampleDays === 0 ? null : utcDate(sampleFromDay),
      to: sampleDays === 0 ? null : utcDate(sampleToDay),
      days: sampleDays,
      points: samplePoints,
      activeDays,
    },
    remaining: {
      points: remainingPoints,
      leaves: remainingLeaves,
      blocked,
      missing,
    },
    status,
    forecast,
  };
}
