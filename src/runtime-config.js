import { invalidKeysMessage } from "./key-errors.js";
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
const ROOT_KEYS_V3 = [
  "schemaVersion",
  "hosts",
  "compaction",
  "agents",
  "taskModels",
  "evolution",
];
const MODEL_KEYS = ["provider", "model"];
const TASK_MODEL_KEYS = ["via", "provider", "model", "effort"];
const AGENT_TASK_MODEL_KEYS = [
  "via",
  "agent",
  "provider",
  "model",
  "effort",
];
const COMPACTION_KEYS = ["threshold", "capability"];
const EVOLUTION_KEYS = ["scheduler", "implementer", "tester"];
const AGENT_KEYS = ["commands"];
const AGENT_COMMAND_KEYS = ["read-only", "write"];
const DISPATCH_MODES = new Set(["host", "manual", "external-cli"]);
const COMPACTION_CAPABILITIES = new Set([
  "unknown",
  "supported",
  "unsupported",
]);
const TASK_MODEL_VIAS_V2 = new Set(["pi", "host", "advisor"]);
const TASK_MODEL_VIAS_V3 = new Set(["pi", "host", "advisor", "agent"]);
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
const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const AGENT_MODEL_PART_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:\/@\[\]-]{0,199}$/;
const COMMAND_PLACEHOLDERS = ["{prompt}", "{provider}", "{model}", "{effort}"];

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

function assertDataProperty(value, key, name, { enumerable = true } = {}) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (
    !descriptor ||
    !Object.hasOwn(descriptor, "value") ||
    (enumerable && descriptor.enumerable !== true)
  ) {
    throw invalid(`${name} has invalid keys`);
  }
  return descriptor.value;
}

function assertExactKeys(value, expected, name) {
  const keys = Reflect.ownKeys(value);
  if (
    keys.some((key) => typeof key !== "string") ||
    keys.length !== expected.length ||
    expected.some((key) => !Object.hasOwn(value, key)) ||
    keys.some((key) => !expected.includes(key))
  ) {
    throw invalid(invalidKeysMessage(name, keys, expected));
  }
  for (const key of keys) assertDataProperty(value, key, name);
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

function defineData(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function validateModel(value, name) {
  assertObject(value, name);
  assertExactKeys(value, MODEL_KEYS, name);
  return {
    provider: normalizedString(value.provider, `${name}.provider`, 200),
    model: normalizedString(value.model, `${name}.model`, 200),
  };
}

function validateCompaction(value, schemaVersion, allowLegacyThreshold) {
  assertObject(value, "compaction");
  assertExactKeys(value, COMPACTION_KEYS, "compaction");
  const threshold = value.threshold;
  if (
    threshold !== 0.7 &&
    (!allowLegacyThreshold || schemaVersion !== 1 || threshold !== 0.5)
  ) {
    throw invalid("compaction.threshold must be 0.7");
  }
  if (!COMPACTION_CAPABILITIES.has(value.capability)) {
    throw invalid("compaction.capability is invalid");
  }
  return { threshold, capability: value.capability };
}

export const ANY_HOST = "*";

function validateHosts(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) {
    throw invalid("hosts must contain between 1 and 16 entries");
  }
  const length = assertDataProperty(value, "length", "hosts", {
    enumerable: false,
  });
  if (length !== value.length || Reflect.ownKeys(value).length !== length + 1) {
    throw invalid("hosts must be a dense array");
  }

  const result = [];
  const seen = new Set();
  for (let index = 0; index < length; index += 1) {
    const host = normalizedString(
      assertDataProperty(value, String(index), "hosts"),
      `hosts[${index}]`,
      80,
    );
    if (seen.has(host)) throw invalid("hosts must not contain duplicates");
    if (host === ANY_HOST && length !== 1) {
      throw invalid('hosts "*" must be the only entry');
    }
    seen.add(host);
    result.push(host);
  }
  return result;
}

function validateCommand(value, name) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) {
    throw invalid(`${name} must contain between 1 and 64 entries`);
  }
  const length = assertDataProperty(value, "length", name, { enumerable: false });
  if (length !== value.length || Reflect.ownKeys(value).length !== length + 1) {
    throw invalid(`${name} must be a dense array`);
  }

  const result = [];
  let promptPlaceholders = 0;
  for (let index = 0; index < length; index += 1) {
    const element = assertDataProperty(value, String(index), name);
    if (
      typeof element !== "string" ||
      element.length > 4096 ||
      element.includes("\0")
    ) {
      throw invalid(`${name}[${index}] is invalid`);
    }
    if (element.includes("{prompt}")) {
      promptPlaceholders += 1;
      if (element !== "{prompt}" || promptPlaceholders > 1) {
        throw invalid(`${name} has an invalid {prompt} placeholder`);
      }
    }
    result.push(element);
  }
  if (
    result[0].trim().length === 0 ||
    COMMAND_PLACEHOLDERS.some((placeholder) => result[0].includes(placeholder))
  ) {
    throw invalid(`${name}[0] is invalid`);
  }
  return result;
}

function validateAgents(value) {
  assertObject(value, "agents");
  const names = Reflect.ownKeys(value);
  if (names.length > 16 || names.some((name) => typeof name !== "string")) {
    throw invalid("agents has invalid keys");
  }

  const result = {};
  for (const name of names) {
    const agent = assertDataProperty(value, name, "agents");
    if (!AGENT_NAME_PATTERN.test(name)) throw invalid("agent name is invalid");
    assertObject(agent, `agents.${name}`);
    assertExactKeys(agent, AGENT_KEYS, `agents.${name}`);
    const commands = agent.commands;
    assertObject(commands, `agents.${name}.commands`);
    const modes = Reflect.ownKeys(commands);
    if (
      modes.length < 1 ||
      modes.length > 2 ||
      modes.some(
        (mode) =>
          typeof mode !== "string" || !AGENT_COMMAND_KEYS.includes(mode),
      )
    ) {
      throw invalid(
        invalidKeysMessage(`agents.${name}.commands`, modes, [], AGENT_COMMAND_KEYS),
      );
    }
    const checkedCommands = {};
    for (const mode of AGENT_COMMAND_KEYS) {
      if (!Object.hasOwn(commands, mode)) continue;
      const command = assertDataProperty(
        commands,
        mode,
        `agents.${name}.commands`,
      );
      checkedCommands[mode] = validateCommand(
        command,
        `agents.${name}.commands.${mode}`,
      );
    }
    defineData(result, name, { commands: checkedCommands });
  }
  return result;
}

function checkedAgentModelPart(value, name) {
  if (typeof value !== "string" || !AGENT_MODEL_PART_PATTERN.test(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function validateTaskModels(value, schemaVersion, agents = null) {
  assertObject(value, "taskModels");
  assertExactKeys(value, TASK_KINDS, "taskModels");
  const result = {};

  for (const kind of TASK_KINDS) {
    const name = `taskModels.${kind}`;
    const entry = value[kind];
    assertObject(entry, name);
    const via = assertDataProperty(entry, "via", name);
    const allowedVias =
      schemaVersion === 3 ? TASK_MODEL_VIAS_V3 : TASK_MODEL_VIAS_V2;
    if (!allowedVias.has(via)) throw invalid(`${name}.via is invalid`);

    if (via === "agent") {
      assertExactKeys(entry, AGENT_TASK_MODEL_KEYS, name);
      if (
        typeof entry.agent !== "string" ||
        agents === null ||
        !Object.hasOwn(agents, entry.agent)
      ) {
        throw invalid(`${name}.agent is invalid`);
      }
      if (!EFFORT_LEVEL_SET.has(entry.effort)) {
        throw invalid(`${name}.effort is invalid`);
      }
      result[kind] = {
        via,
        agent: entry.agent,
        provider: checkedAgentModelPart(entry.provider, `${name}.provider`),
        model: checkedAgentModelPart(entry.model, `${name}.model`),
        effort: entry.effort,
      };
      continue;
    }

    assertExactKeys(entry, TASK_MODEL_KEYS, name);
    if (
      schemaVersion === 3 &&
      via === "host" &&
      entry.provider === null &&
      entry.model === null &&
      entry.effort === null
    ) {
      result[kind] = { via, provider: null, model: null, effort: null };
      continue;
    }

    if (
      schemaVersion === 3 &&
      via === "host" &&
      entry.provider === null &&
      entry.model === null &&
      EFFORT_LEVEL_SET.has(entry.effort)
    ) {
      result[kind] = { via, provider: null, model: null, effort: entry.effort };
      continue;
    }

    if (
      schemaVersion === 3 &&
      via === "host" &&
      [entry.provider, entry.model, entry.effort].some((part) => part === null)
    ) {
      throw invalid(`${name} host model is invalid`);
    }
    const provider = normalizedString(entry.provider, `${name}.provider`, 200);
    const model = normalizedString(entry.model, `${name}.model`, 200);
    if (!EFFORT_LEVEL_SET.has(entry.effort)) {
      throw invalid(`${name}.effort is invalid`);
    }
    if (via === "pi" && !PI_MODEL_PATTERN.test(`${provider}/${model}`)) {
      throw invalid(`${name} model is invalid`);
    }
    if (
      via === "advisor" &&
      (provider !== "anthropic" ||
        !ADVISOR_MODEL_PATTERN.test(model) ||
        !ADVISOR_TASK_KINDS.has(kind))
    ) {
      throw invalid(`${name} advisor model is invalid`);
    }
    result[kind] = { via, provider, model, effort: entry.effort };
  }
  return result;
}

function validateEvolution(value) {
  if (value === null) return null;
  assertObject(value, "evolution");
  assertExactKeys(value, EVOLUTION_KEYS, "evolution");
  return {
    scheduler: validateModel(value.scheduler, "evolution.scheduler"),
    implementer: validateModel(value.implementer, "evolution.implementer"),
    tester: validateModel(value.tester, "evolution.tester"),
  };
}

function validateConfigUnchecked(config, allowLegacyThreshold) {
  assertObject(config, "config");
  const schemaVersion = assertDataProperty(config, "schemaVersion", "config");
  const rootKeys =
    schemaVersion === 2
      ? ROOT_KEYS_V2
      : schemaVersion === 3
        ? ROOT_KEYS_V3
        : ROOT_KEYS_V1;
  assertExactKeys(config, rootKeys, "config");

  if (![1, 2, 3].includes(schemaVersion)) {
    throw invalid("schemaVersion is invalid");
  }

  if (schemaVersion === 3) {
    const hosts = validateHosts(config.hosts);
    const compaction = validateCompaction(
      config.compaction,
      schemaVersion,
      allowLegacyThreshold,
    );
    const agents = validateAgents(config.agents);
    const taskModels = validateTaskModels(
      config.taskModels,
      schemaVersion,
      agents,
    );
    const evolution = validateEvolution(config.evolution);
    return {
      schemaVersion,
      hosts,
      compaction,
      agents,
      taskModels,
      evolution,
    };
  }

  const host = normalizedString(config.host, "host", 80);
  if (!DISPATCH_MODES.has(config.dispatchMode)) {
    throw invalid("dispatchMode is invalid");
  }

  const scheduler = validateModel(config.scheduler, "scheduler");
  const implementer = validateModel(config.implementer, "implementer");
  const tester = validateModel(config.tester, "tester");
  const compaction = validateCompaction(
    config.compaction,
    schemaVersion,
    allowLegacyThreshold,
  );

  const result = {
    schemaVersion,
    host,
    dispatchMode: config.dispatchMode,
    scheduler,
    implementer,
    tester,
    compaction,
  };
  if (schemaVersion === 2) {
    result.taskModels = validateTaskModels(config.taskModels, schemaVersion);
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
