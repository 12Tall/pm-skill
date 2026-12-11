import { invalidKeysMessage } from "./key-errors.js";
import { existsSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { validateStoredConfig } from "./runtime-config.js";

export const TASK_KINDS = Object.freeze([
  "understand",
  "design",
  "plan",
  "write",
  "test",
  "review",
  "conclude",
  "confirm",
]);
export const EFFORT_LEVELS = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const require = createRequire(import.meta.url);
const PROFILE_KEYS = [
  "revision",
  "state",
  "config",
  "confirmedBy",
  "confirmationEvidence",
];
const STATES = new Set(["pending", "confirmed", "revoked"]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function plainObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  return value;
}

function exactKeys(value, expected, name) {
  const keys = Reflect.ownKeys(value);
  if (
    keys.some((key) => typeof key !== "string") ||
    keys.length !== expected.length ||
    expected.some((key) => !Object.hasOwn(value, key)) ||
    keys.some((key) => !expected.includes(key))
  ) {
    throw invalid(invalidKeysMessage(name, keys, expected));
  }
}

function taskKind(value) {
  if (typeof value !== "string" || !TASK_KINDS.includes(value)) {
    throw invalid("kind is invalid");
  }
  return value;
}

function hostName(value) {
  if (typeof value !== "string") throw invalid("host is invalid");
  const host = value.trim();
  if (host.length === 0 || host.length > 80) throw invalid("host is invalid");
  return host;
}

function model(via, provider, model, effort = "high") {
  return { via, provider, model, effort };
}

export function defaultTaskModels(hostValue) {
  const host = hostName(hostValue);
  const opusVia = host === "claude-code" ? "host" : "advisor";
  return {
    understand: model(opusVia, "anthropic", "claude-opus-5-5"),
    design: model(opusVia, "anthropic", "claude-opus-5-5"),
    plan: model(opusVia, "anthropic", "claude-opus-5-5"),
    write: model("pi", "openai-codex", "gpt-5.6-sol"),
    test: model("pi", "openai-codex", "gpt-5.6-sol"),
    review: model("pi", "openai-codex", "gpt-6-astra"),
    conclude: model("pi", "openai-codex", "gpt-6-astra"),
    confirm: model(opusVia, "anthropic", "claude-opus-5-5"),
  };
}

export function recommendedTaskModels() {
  const strong = () => ({ via: "host", provider: null, model: null, effort: "high" });
  const standard = (name) => model("pi", "openai-codex", name, "medium");
  return {
    understand: strong(),
    design: strong(),
    plan: strong(),
    write: standard("gpt-5.6-sol"),
    test: standard("gpt-5.6-sol"),
    review: standard("gpt-6-astra"),
    conclude: standard("gpt-5.6-sol"),
    confirm: strong(),
  };
}

function checkedProfile(value) {
  const profile = plainObject(value, "profile");
  exactKeys(profile, PROFILE_KEYS, "profile");
  if (!Number.isSafeInteger(profile.revision) || profile.revision <= 0) {
    throw invalid("profile.revision is invalid");
  }
  if (!STATES.has(profile.state)) throw invalid("profile.state is invalid");
  if (
    !(
      profile.confirmedBy === null ||
      (typeof profile.confirmedBy === "string" && profile.confirmedBy.length > 0)
    ) ||
    !(
      profile.confirmationEvidence === null ||
      (typeof profile.confirmationEvidence === "string" &&
        profile.confirmationEvidence.length > 0)
    )
  ) {
    throw invalid("profile confirmation is invalid");
  }
  return profile;
}

export function selectTaskModel(profileValue, kindValue) {
  const kind = taskKind(kindValue);
  if (profileValue === null) {
    throw codedError("RUNTIME_NOT_READY", "runtime configuration is not ready");
  }
  const profile = checkedProfile(profileValue);
  let config;
  try {
    config = validateStoredConfig(profile.config);
  } catch {
    throw invalid("profile.config is invalid");
  }
  if (profile.state !== "confirmed") {
    throw codedError("RUNTIME_NOT_READY", "runtime configuration is not ready");
  }

  if (config.schemaVersion === 1) {
    throw codedError(
      "TASK_MODELS_NOT_CONFIGURED",
      "runtime task models are not configured",
    );
  }
  const selected = config.taskModels[kind];
  if (selected.via === "agent") {
    const commands = {};
    for (const mode of ["read-only", "write"]) {
      if (Object.hasOwn(config.agents[selected.agent].commands, mode)) {
        commands[mode] = [...config.agents[selected.agent].commands[mode]];
      }
    }
    return {
      kind,
      via: selected.via,
      agent: selected.agent,
      commands,
      provider: selected.provider,
      model: selected.model,
      effort: selected.effort,
      revision: profile.revision,
    };
  }
  return {
    kind,
    via: selected.via,
    provider: selected.provider,
    model: selected.model,
    effort: selected.effort,
    revision: profile.revision,
  };
}

function checkedResolveOptions(value) {
  const options = plainObject(value, "options");
  exactKeys(options, ["project", "kind"], "options");
  const kind = taskKind(options.kind);
  if (
    typeof options.project !== "string" ||
    options.project.trim().length === 0 ||
    options.project.includes("\0")
  ) {
    throw invalid("project is invalid");
  }
  let project;
  try {
    project = realpathSync(options.project);
    if (!statSync(project).isDirectory()) throw new Error("not a directory");
  } catch {
    throw invalid("project must be an existing directory");
  }
  return { project, kind };
}

function profileFromRow(row) {
  if (!row) return null;
  if (!Number.isSafeInteger(row.revision) || !STATES.has(row.state)) {
    throw codedError("INVALID_STATE", "stored runtime profile is invalid");
  }
  let config;
  try {
    config = validateStoredConfig(JSON.parse(row.config_json));
  } catch {
    throw codedError("INVALID_STATE", "stored runtime profile is invalid");
  }
  return {
    revision: row.revision,
    state: row.state,
    config,
    confirmedBy: row.state === "confirmed" ? row.confirmed_by : null,
    confirmationEvidence:
      row.state === "confirmed" ? row.confirmation_evidence : null,
  };
}

export function resolveTaskModel(optionsValue) {
  const { project, kind } = checkedResolveOptions(optionsValue);
  const dbPath = join(project, ".pm", "project.sqlite");
  if (!existsSync(dbPath)) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  try {
    if (!statSync(dbPath).isFile()) {
      throw codedError("NOT_INITIALIZED", "project database is not initialized");
    }
  } catch (error) {
    if (error?.code === "NOT_INITIALIZED") throw error;
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }

  const { DatabaseSync } = require("node:sqlite");
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const schemaTable = database
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pm_runtime_schema'",
      )
      .get();
    const table = database
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pm_runtime_profile'",
      )
      .get();
    if (schemaTable) {
      const schema = database
        .prepare("SELECT version FROM pm_runtime_schema WHERE id = 1")
        .get();
      if (!schema || schema.version !== 1) {
        throw codedError(
          schema ? "UNSUPPORTED_SCHEMA_VERSION" : "INVALID_STATE",
          schema
            ? "runtime schema version is not supported"
            : "stored runtime schema is invalid",
        );
      }
    } else if (table) {
      throw codedError("INVALID_STATE", "stored runtime schema is invalid");
    }
    const row = table
      ? database
          .prepare(`
            SELECT revision, state, config_json, confirmed_by, confirmation_evidence
            FROM pm_runtime_profile
            WHERE id = 1
          `)
          .get()
      : null;
    return selectTaskModel(profileFromRow(row), kind);
  } finally {
    database.close();
  }
}
