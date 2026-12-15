import { readNodeDispatch } from "./node-dispatch.js";
import { validateStoredConfig } from "./runtime-config.js";
import { EFFORT_LEVELS, selectTaskModel } from "./task-models.js";

const VALID_VIAS = new Set(["pi", "host", "agent", "advisor"]);
const VALID_EFFORTS = new Set(EFFORT_LEVELS);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function tableExists(db, name) {
  return Boolean(
    db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(name),
  );
}

function runtimeProfile(db) {
  const schemaPresent = tableExists(db, "pm_runtime_schema");
  const profilePresent = tableExists(db, "pm_runtime_profile");
  if (schemaPresent) {
    const schema = db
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
  } else if (profilePresent) {
    throw codedError("INVALID_STATE", "stored runtime schema is invalid");
  }
  if (!profilePresent) return null;

  const row = db
    .prepare(`
      SELECT revision, state, config_json, confirmed_by, confirmation_evidence
      FROM pm_runtime_profile
      WHERE id = 1
    `)
    .get();
  if (!row) return null;
  if (
    !Number.isSafeInteger(row.revision) ||
    row.revision <= 0 ||
    !["pending", "confirmed", "revoked"].includes(row.state)
  ) {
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

function validateOverride(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("override must be an object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid("override must be an object");
  }
  if (value.via !== undefined && !VALID_VIAS.has(value.via)) {
    throw invalid("override.via is invalid");
  }
  if (value.effort !== undefined && !VALID_EFFORTS.has(value.effort)) {
    throw invalid("override.effort is invalid");
  }
  for (const key of ["provider", "model"]) {
    if (
      value[key] !== undefined &&
      value[key] !== null &&
      (typeof value[key] !== "string" || value[key].trim().length === 0)
    ) {
      throw invalid(`override.${key} is invalid`);
    }
  }
  return value;
}

export function previewDispatch(db, nodeId, options = {}) {
  const nodeDispatch = readNodeDispatch(db, nodeId, options);
  const { kind } = nodeDispatch;
  let baselineSelected = nodeDispatch.selected;
  if (!Object.hasOwn(options, "task")) {
    const profile = runtimeProfile(db);
    if (profile !== null) baselineSelected = selectTaskModel(profile, kind);
  }

  let effectiveSelected = baselineSelected;
  let overridden = false;
  const override = options.override ?? null;

  if (override !== null) {
    validateOverride(override);
    overridden = true;
    const via = override.via ?? baselineSelected?.via ?? "pi";
    const provider = override.provider !== undefined ? override.provider : (baselineSelected?.provider ?? null);
    const model = override.model !== undefined ? override.model : (baselineSelected?.model ?? null);
    const effort = override.effort ?? baselineSelected?.effort ?? "medium";
    const agent = override.agent ?? baselineSelected?.agent ?? undefined;
    const commands = override.commands ?? baselineSelected?.commands ?? undefined;

    effectiveSelected = {
      kind,
      via,
      provider,
      model,
      effort,
      ...(agent !== undefined ? { agent } : {}),
      ...(commands !== undefined ? { commands } : {}),
      revision: baselineSelected?.revision ?? nodeDispatch.revision,
    };
  }

  return {
    ...nodeDispatch,
    baselineSelected,
    effectiveSelected,
    overridden,
  };
}
