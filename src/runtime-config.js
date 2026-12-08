const TASK_KINDS = Object.freeze([
  "understand",
  "design",
  "plan",
  "write",
  "test",
  "review",
  "conclude",
  "confirm",
]);
const EFFORT_LEVELS = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const ROOT_KEYS_V1 = [
  "schemaVersion",
  "host",
  "dispatchMode",
  "scheduler",
  "implementer",
  "tester",
  "compaction",
];
const ROOT_KEYS_V2 = [...ROOT_KEYS_V1, "taskModels"];
const MODEL_KEYS = ["provider", "model"];
const TASK_MODEL_KEYS = ["via", "provider", "model", "effort"];
const COMPACTION_KEYS = ["threshold", "capability"];
const DISPATCH_MODES = new Set(["host", "manual", "external-cli"]);
const COMPACTION_CAPABILITIES = new Set([
  "unknown",
  "supported",
  "unsupported",
]);
const TASK_MODEL_VIAS = new Set(["pi", "host", "advisor"]);
const EFFORT_LEVEL_SET = new Set(EFFORT_LEVELS);
const ADVISOR_TASK_KINDS = new Set([
  "understand",
  "design",
  "plan",
  "review",
  "conclude",
  "confirm",
]);
const PI_MODEL_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ADVISOR_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-\[\]]{0,99}$/;

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_CONFIG";
  return error;
}

function assertObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be a plain object`);
  }
}

function assertExactKeys(value, expected, name) {
  const keys = Reflect.ownKeys(value);
  if (
    keys.some((key) => typeof key !== "string") ||
    keys.length !== expected.length ||
    expected.some((key) => !Object.hasOwn(value, key)) ||
    keys.some((key) => !expected.includes(key))
  ) {
    throw invalid(`${name} has invalid keys`);
  }
}

function normalizedString(value, name, maxLength) {
  if (typeof value !== "string") {
    throw invalid(`${name} must be a string`);
  }

  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > maxLength) {
    throw invalid(`${name} has invalid length`);
  }
  return normalized;
}

function validateModel(value, name) {
  assertObject(value, name);
  assertExactKeys(value, MODEL_KEYS, name);
  return {
    provider: normalizedString(value.provider, `${name}.provider`, 200),
    model: normalizedString(value.model, `${name}.model`, 200),
  };
}

function validateTaskModels(value) {
  assertObject(value, "taskModels");
  assertExactKeys(value, TASK_KINDS, "taskModels");
  const result = {};

  for (const kind of TASK_KINDS) {
    const name = `taskModels.${kind}`;
    const entry = value[kind];
    assertObject(entry, name);
    assertExactKeys(entry, TASK_MODEL_KEYS, name);
    if (!TASK_MODEL_VIAS.has(entry.via)) {
      throw invalid(`${name}.via is invalid`);
    }
    const provider = normalizedString(entry.provider, `${name}.provider`, 200);
    const model = normalizedString(entry.model, `${name}.model`, 200);
    if (!EFFORT_LEVEL_SET.has(entry.effort)) {
      throw invalid(`${name}.effort is invalid`);
    }
    if (entry.via === "pi" && !PI_MODEL_PATTERN.test(`${provider}/${model}`)) {
      throw invalid(`${name} model is invalid`);
    }
    if (
      entry.via === "advisor" &&
      (provider !== "anthropic" ||
        !ADVISOR_MODEL_PATTERN.test(model) ||
        !ADVISOR_TASK_KINDS.has(kind))
    ) {
      throw invalid(`${name} advisor model is invalid`);
    }
    result[kind] = {
      via: entry.via,
      provider,
      model,
      effort: entry.effort,
    };
  }
  return result;
}

function validateConfigUnchecked(config, allowLegacyThreshold) {
  assertObject(config, "config");
  const schemaVersion = config.schemaVersion;
  assertExactKeys(
    config,
    schemaVersion === 2 ? ROOT_KEYS_V2 : ROOT_KEYS_V1,
    "config",
  );

  if (schemaVersion !== 1 && schemaVersion !== 2) {
    throw invalid("schemaVersion must be 1");
  }

  const host = normalizedString(config.host, "host", 80);
  if (!DISPATCH_MODES.has(config.dispatchMode)) {
    throw invalid("dispatchMode is invalid");
  }

  const scheduler = validateModel(config.scheduler, "scheduler");
  const implementer = validateModel(config.implementer, "implementer");
  const tester = validateModel(config.tester, "tester");

  assertObject(config.compaction, "compaction");
  assertExactKeys(config.compaction, COMPACTION_KEYS, "compaction");
  const threshold = config.compaction.threshold;
  if (
    threshold !== 0.7 &&
    (!allowLegacyThreshold || schemaVersion !== 1 || threshold !== 0.5)
  ) {
    throw invalid("compaction.threshold must be 0.7");
  }
  if (!COMPACTION_CAPABILITIES.has(config.compaction.capability)) {
    throw invalid("compaction.capability is invalid");
  }

  const result = {
    schemaVersion,
    host,
    dispatchMode: config.dispatchMode,
    scheduler,
    implementer,
    tester,
    compaction: {
      threshold,
      capability: config.compaction.capability,
    },
  };
  if (schemaVersion === 2) {
    result.taskModels = validateTaskModels(config.taskModels);
  }
  return result;
}

function validate(config, allowLegacyThreshold) {
  try {
    return validateConfigUnchecked(config, allowLegacyThreshold);
  } catch (error) {
    if (error?.code === "INVALID_CONFIG") throw error;
    throw invalid("config is invalid");
  }
}

export function validateConfig(config) {
  return validate(config, false);
}

export function validateStoredConfig(config) {
  return validate(config, true);
}
