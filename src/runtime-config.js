const ROOT_KEYS = [
  "schemaVersion",
  "host",
  "dispatchMode",
  "scheduler",
  "implementer",
  "tester",
  "compaction",
];
const MODEL_KEYS = ["provider", "model"];
const COMPACTION_KEYS = ["threshold", "capability"];
const DISPATCH_MODES = new Set(["host", "manual", "external-cli"]);
const COMPACTION_CAPABILITIES = new Set([
  "unknown",
  "supported",
  "unsupported",
]);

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

function validateConfigUnchecked(config, allowLegacyThreshold) {
  assertObject(config, "config");
  assertExactKeys(config, ROOT_KEYS, "config");

  if (config.schemaVersion !== 1) {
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
    (!allowLegacyThreshold || threshold !== 0.5)
  ) {
    throw invalid("compaction.threshold must be 0.7");
  }
  if (!COMPACTION_CAPABILITIES.has(config.compaction.capability)) {
    throw invalid("compaction.capability is invalid");
  }

  return {
    schemaVersion: 1,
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
