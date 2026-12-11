import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validateConfig, validateStoredConfig } from "./runtime-config.js";

const SCHEMA_VERSION = 1;
const STATES = new Set(["pending", "confirmed", "revoked"]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function nonEmptyString(value, name, maxLength = null) {
  if (typeof value !== "string") {
    throw codedError("INVALID_ARGUMENT", `${name} must be a string`);
  }
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    (maxLength !== null && normalized.length > maxLength)
  ) {
    throw codedError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  return normalized;
}

function exactNonEmptyString(value, name, maxLength = null) {
  if (typeof value !== "string") {
    throw codedError("INVALID_ARGUMENT", `${name} must be a string`);
  }
  if (
    value.trim().length === 0 ||
    (maxLength !== null && value.length > maxLength)
  ) {
    throw codedError("INVALID_ARGUMENT", `${name} is invalid`);
  }
  return value;
}

function positiveRevision(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw codedError("INVALID_ARGUMENT", "revision must be a positive safe integer");
  }
  return value;
}

function argumentObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw codedError("INVALID_ARGUMENT", "method options must be an object");
  }
  return value;
}

function parseProfile(row) {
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

  const confirmed = row.state === "confirmed";
  return {
    revision: row.revision,
    state: row.state,
    config,
    confirmedBy: confirmed ? row.confirmed_by : null,
    confirmationEvidence: confirmed ? row.confirmation_evidence : null,
  };
}

export class RuntimeStore {
  #db;
  #closed = false;
  #readOnly = false;

  constructor(dbPath, options = {}) {
    const normalizedPath = nonEmptyString(dbPath, "dbPath");
    this.#readOnly = options?.readOnly === true;
    if (normalizedPath !== ":memory:" && !this.#readOnly) {
      mkdirSync(dirname(resolve(normalizedPath)), { recursive: true });
    }

    this.#db = this.#readOnly
      ? new DatabaseSync(normalizedPath, { readOnly: true })
      : new DatabaseSync(normalizedPath);
    try {
      this.#db.exec("PRAGMA foreign_keys = ON");
      this.#db.exec("PRAGMA busy_timeout = 5000");
      if (this.#readOnly) this.#validateReadOnlySchema();
      else this.#initializeSchema();
    } catch (error) {
      this.#db.close();
      this.#closed = true;
      throw error;
    }
  }

  #ensureOpen() {
    if (this.#closed) {
      throw codedError("INVALID_STATE", "runtime store is closed");
    }
  }

  #transaction(operation) {
    this.#ensureOpen();
    if (this.#readOnly) {
      throw codedError("INVALID_STATE", "runtime store is read-only");
    }
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // Preserve the original operation error.
      }
      throw error;
    }
  }

  #validateReadOnlySchema() {
    const table = this.#db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pm_runtime_schema'",
      )
      .get();
    if (!table) {
      const profile = this.#db
        .prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pm_runtime_profile'",
        )
        .get();
      if (profile) {
        throw codedError("INVALID_STATE", "stored runtime schema is invalid");
      }
      return;
    }
    const schema = this.#db
      .prepare("SELECT version FROM pm_runtime_schema WHERE id = 1")
      .get();
    if (!schema || schema.version !== SCHEMA_VERSION) {
      throw codedError(
        schema ? "UNSUPPORTED_SCHEMA_VERSION" : "INVALID_STATE",
        schema
          ? "runtime schema version is not supported"
          : "stored runtime schema is invalid",
      );
    }
  }

  #initializeSchema() {
    this.#transaction(() => {
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS pm_runtime_schema (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          version INTEGER NOT NULL
        )
      `);

      const schema = this.#db
        .prepare("SELECT version FROM pm_runtime_schema WHERE id = 1")
        .get();
      if (schema && schema.version !== SCHEMA_VERSION) {
        throw codedError(
          "UNSUPPORTED_SCHEMA_VERSION",
          "runtime schema version is not supported",
        );
      }
      if (!schema) {
        this.#db
          .prepare("INSERT INTO pm_runtime_schema (id, version) VALUES (1, ?)")
          .run(SCHEMA_VERSION);
      }

      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS pm_runtime_profile (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          revision INTEGER NOT NULL CHECK (revision > 0),
          state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'revoked')),
          config_json TEXT NOT NULL,
          confirmed_by TEXT,
          confirmation_evidence TEXT,
          CHECK (
            (state = 'confirmed' AND confirmed_by IS NOT NULL AND confirmation_evidence IS NOT NULL)
            OR
            (state != 'confirmed' AND confirmed_by IS NULL AND confirmation_evidence IS NULL)
          )
        );

        CREATE TABLE IF NOT EXISTS pm_runtime_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          action TEXT NOT NULL CHECK (action IN ('propose', 'confirm', 'revoke')),
          revision INTEGER NOT NULL CHECK (revision > 0),
          actor TEXT,
          evidence TEXT
        );
      `);
    });
  }

  #profileRow() {
    const table = this.#db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pm_runtime_profile'",
      )
      .get();
    if (!table) return null;
    return this.#db
      .prepare(`
        SELECT revision, state, config_json, confirmed_by, confirmation_evidence
        FROM pm_runtime_profile
        WHERE id = 1
      `)
      .get();
  }

  propose(config) {
    const validated = validateConfig(config);
    const configJson = JSON.stringify(validated);

    return this.#transaction(() => {
      const current = this.#profileRow();
      const revision = current ? current.revision + 1 : 1;
      if (!Number.isSafeInteger(revision)) {
        throw codedError("INVALID_STATE", "runtime revision limit reached");
      }

      this.#db
        .prepare(`
          INSERT INTO pm_runtime_profile (
            id, revision, state, config_json, confirmed_by, confirmation_evidence
          ) VALUES (1, ?, 'pending', ?, NULL, NULL)
          ON CONFLICT(id) DO UPDATE SET
            revision = excluded.revision,
            state = excluded.state,
            config_json = excluded.config_json,
            confirmed_by = NULL,
            confirmation_evidence = NULL
        `)
        .run(revision, configJson);
      this.#db
        .prepare(`
          INSERT INTO pm_runtime_history (action, revision, actor, evidence)
          VALUES ('propose', ?, NULL, NULL)
        `)
        .run(revision);

      return {
        revision,
        state: "pending",
        config: validated,
        confirmedBy: null,
        confirmationEvidence: null,
      };
    });
  }

  get() {
    this.#ensureOpen();
    return parseProfile(this.#profileRow());
  }

  confirm(options = {}) {
    const { revision, actor, evidence } = argumentObject(options);
    const checkedRevision = positiveRevision(revision);
    const checkedActor = nonEmptyString(actor, "actor");
    const checkedEvidence = nonEmptyString(evidence, "evidence");

    return this.#transaction(() => {
      const current = this.#profileRow();
      if (!current) {
        throw codedError("NOT_FOUND", "runtime profile was not found");
      }
      if (current.revision !== checkedRevision) {
        throw codedError("STALE_REVISION", "runtime revision does not match");
      }
      if (current.state !== "pending") {
        throw codedError("INVALID_STATE", "runtime profile is not pending");
      }

      this.#db
        .prepare(`
          UPDATE pm_runtime_profile
          SET state = 'confirmed', confirmed_by = ?, confirmation_evidence = ?
          WHERE id = 1
        `)
        .run(checkedActor, checkedEvidence);
      this.#db
        .prepare(`
          INSERT INTO pm_runtime_history (action, revision, actor, evidence)
          VALUES ('confirm', ?, ?, ?)
        `)
        .run(checkedRevision, checkedActor, checkedEvidence);

      return parseProfile(this.#profileRow());
    });
  }

  revoke(options = {}) {
    const { reason } = argumentObject(options);
    const checkedReason = nonEmptyString(reason, "reason");

    return this.#transaction(() => {
      const current = this.#profileRow();
      if (!current) {
        throw codedError("NOT_FOUND", "runtime profile was not found");
      }

      this.#db
        .prepare(`
          UPDATE pm_runtime_profile
          SET state = 'revoked', confirmed_by = NULL, confirmation_evidence = NULL
          WHERE id = 1
        `)
        .run();
      this.#db
        .prepare(`
          INSERT INTO pm_runtime_history (action, revision, actor, evidence)
          VALUES ('revoke', ?, NULL, ?)
        `)
        .run(current.revision, checkedReason);

      return parseProfile(this.#profileRow());
    });
  }

  assertConfirmed(options = {}) {
    const { host, revision } = argumentObject(options);
    const checkedHost = exactNonEmptyString(host, "host", 80);
    const checkedRevision = positiveRevision(revision);
    const profile = this.get();

    if (!profile || profile.state !== "confirmed") {
      throw codedError("NOT_CONFIRMED", "runtime profile is not confirmed");
    }
    if (profile.revision !== checkedRevision) {
      throw codedError("STALE_REVISION", "runtime revision does not match");
    }
    const hosts =
      profile.config.schemaVersion === 3
        ? profile.config.hosts
        : [profile.config.host];
    const anyHost =
      profile.config.schemaVersion === 3 && hosts.includes("*");
    if (!anyHost && !hosts.includes(checkedHost)) {
      throw codedError("HOST_MISMATCH", "runtime host does not match");
    }
    return profile;
  }

  history() {
    this.#ensureOpen();
    const table = this.#db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pm_runtime_history'",
      )
      .get();
    if (!table) return [];
    return this.#db
      .prepare(`
        SELECT id, action, revision, actor, evidence
        FROM pm_runtime_history
        ORDER BY id ASC
      `)
      .all()
      .map((row) => ({
        id: row.id,
        action: row.action,
        revision: row.revision,
        actor: row.actor,
        evidence: row.evidence,
      }));
  }

  close() {
    if (!this.#closed) {
      this.#db.close();
      this.#closed = true;
    }
  }
}
