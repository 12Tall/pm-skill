import { invalidKeysMessage } from "./key-errors.js";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gitEnvironment } from "./repo-snapshot.js";
import { validateStoredConfig } from "./runtime-config.js";
import { ensureWorkloadExtension } from "./workload.js";
import { ensureDependencyExtension } from "./dependency-store.js";
import { ensureOwnerExtension } from "./owner-store.js";
import { ensureKindExtension } from "./kind-store.js";
import { ensureDocumentExtension } from "./document-store.js";
import { ensureIntakeExtension } from "./intake-store.js";
import { ensureLabelExtension } from "./label-store.js";
import { ensureLedgerExtension } from "./ledger.js";
import { ensureConstraintExtension } from "./constraint-store.js";
import { hasErrorPatternExtension } from "./error-pattern-store.js";
import { sameFileIdentity } from "./file-identity.js";
import {
  ensurePrivateDirectoryTree,
  projectBackupDir,
} from "./state-dir.js";

const PROJECT_SCHEMA_VERSION = 1;
const RUNTIME_SCHEMA_VERSION = 1;
const DATABASE_BASENAME = "project.sqlite";
const DATABASE_SUFFIXES = ["", "-wal", "-shm", "-journal"];
const BACKUP_SIDECAR_SUFFIXES = ["-wal", "-journal"];
const OWN_CODES = new Set([
  "ALREADY_INITIALIZED",
  "BUSY",
  "INVALID_ARGUMENT",
  "INVALID_BACKUP",
  "NOT_INITIALIZED",
  "OUTPUT_EXISTS",
  "PROJECT_MISMATCH",
  "UNSUPPORTED_SCHEMA_VERSION",
]);

const PROJECT_TABLE_COLUMNS = new Map([
  ["pm_project_schema", ["id", "version"]],
  [
    "pm_project_meta",
    [
      "id",
      "project_id",
      "name",
      "objective",
      "revision",
      "created_at",
      "updated_at",
    ],
  ],
  [
    "pm_project_inputs",
    ["id", "kind", "text", "source", "created_revision", "created_index"],
  ],
  [
    "pm_project_facts",
    ["key", "value", "certainty", "input_id", "updated_revision"],
  ],
  [
    "pm_project_questions",
    [
      "id",
      "text",
      "input_id",
      "state",
      "answer_input_id",
      "decision",
      "created_revision",
      "created_index",
    ],
  ],
  [
    "pm_project_nodes",
    [
      "id",
      "parent_id",
      "title",
      "description",
      "category",
      "state",
      "acceptance",
      "evidence",
      "input_id",
      "created_revision",
      "created_index",
    ],
  ],
  ["pm_project_node_questions", ["node_id", "question_id", "position"]],
  [
    "pm_project_history",
    ["revision", "actor", "reason", "changes_json", "created_at"],
  ],
]);

const RUNTIME_TABLE_COLUMNS = new Map([
  ["pm_runtime_schema", ["id", "version"]],
  [
    "pm_runtime_profile",
    [
      "id",
      "revision",
      "state",
      "config_json",
      "confirmed_by",
      "confirmation_evidence",
    ],
  ],
  [
    "pm_runtime_history",
    ["id", "action", "revision", "actor", "evidence"],
  ],
]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function invalidBackup(message = "backup is not a usable project database") {
  return codedError("INVALID_BACKUP", message);
}

function exactPath(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(`${name} must be a non-empty string`);
  }
  if (value.includes("\0")) throw invalid(`${name} is invalid`);
  return value;
}

function plainOptions(value, allowed, name) {
  if (value === undefined) return {};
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
    if (typeof key !== "string" || !allowed.includes(key)) {
      throw invalid(invalidKeysMessage(name, keys, [], allowed));
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} has invalid keys`);
    }
    result[key] = descriptor.value;
  }
  return result;
}

function lstatOrNull(path, message = "path could not be inspected") {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw invalid(message);
  }
}

function bigintLstatOrNull(path) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function sameIdentity(left, right) {
  return sameFileIdentity(left, right);
}

function ownedFile(path) {
  const stat = bigintLstatOrNull(path);
  if (stat === null || stat.isSymbolicLink() || !stat.isFile()) {
    throw invalid("temporary database was not created safely");
  }
  return { path, identity: stat };
}

function unlinkOwned(file) {
  if (!file) return false;
  let current;
  try {
    current = bigintLstatOrNull(file.path);
  } catch {
    return false;
  }
  if (current === null || !sameIdentity(current, file.identity)) return false;
  try {
    unlinkSync(file.path);
    return true;
  } catch {
    return false;
  }
}

function requireUnlinkOwned(file, message) {
  if (!unlinkOwned(file)) throw invalid(message);
}

function syncOwnedFile(file, message) {
  let descriptor;
  try {
    const noFollow = Number.isInteger(constants.O_NOFOLLOW)
      ? constants.O_NOFOLLOW
      : 0;
    // Windows 的 FlushFileBuffers 需要写权限；其它平台保持只读打开
    const access = process.platform === "win32" ? constants.O_RDWR : constants.O_RDONLY;
    descriptor = openSync(file.path, access | noFollow);
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || !sameIdentity(opened, file.identity)) {
      throw new Error("temporary database identity changed");
    }
    fsyncSync(descriptor);
  } catch {
    throw invalid(message);
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // fsync completion, if any, remains authoritative.
      }
    }
  }
}

function ownedDirectory(path) {
  const stat = bigintLstatOrNull(path);
  if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw invalid("restore archive directory was not created safely");
  }
  return { path, identity: stat };
}

function removeOwnedEmptyDirectory(directory) {
  if (!directory) return false;
  let current;
  try {
    current = bigintLstatOrNull(directory.path);
  } catch {
    return false;
  }
  if (current === null || !sameIdentity(current, directory.identity)) return false;
  try {
    rmdirSync(directory.path);
    return true;
  } catch {
    return false;
  }
}

function projectLayout(projectDir, { createMetadata = false } = {}) {
  const supplied = exactPath(projectDir, "projectDir");
  let root;
  try {
    root = realpathSync(resolve(supplied));
  } catch {
    throw invalid("projectDir must be an existing directory");
  }
  let rootStat;
  try {
    rootStat = statSync(root);
  } catch {
    throw invalid("projectDir must be an existing directory");
  }
  if (!rootStat.isDirectory()) {
    throw invalid("projectDir must be an existing directory");
  }

  const pmDir = join(root, ".pm");
  let pmStat = lstatOrNull(pmDir, "project metadata path could not be inspected");
  if (pmStat === null && createMetadata) {
    let created = false;
    try {
      mkdirSync(pmDir, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw invalid("project metadata directory could not be created");
      }
    }
    pmStat = lstatOrNull(pmDir, "project metadata path could not be inspected");
    if (created) {
      try {
        chmodSync(pmDir, 0o700);
      } catch {
        throw invalid("project metadata directory permissions could not be set");
      }
    }
  }
  if (
    pmStat !== null &&
    (pmStat.isSymbolicLink() || !pmStat.isDirectory())
  ) {
    throw invalid("project metadata path is unsafe");
  }

  const dbPath = join(pmDir, DATABASE_BASENAME);
  const dbStat = lstatOrNull(dbPath, "project database path could not be inspected");
  if (
    dbStat !== null &&
    (dbStat.isSymbolicLink() || !dbStat.isFile() || dbStat.nlink > 1)
  ) {
    throw invalid("project database path is unsafe");
  }
  return { root, pmDir, dbPath };
}

function ensurePrivateDirectory(path, label) {
  let stat = lstatOrNull(path, `${label} could not be inspected`);
  let created = false;
  if (stat === null) {
    try {
      mkdirSync(path, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw invalid(`${label} could not be created`);
      }
    }
    stat = lstatOrNull(path, `${label} could not be inspected`);
  }
  if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw invalid(`${label} is unsafe`);
  }
  if (created) {
    try {
      chmodSync(path, 0o700);
    } catch {
      throw invalid(`${label} permissions could not be set`);
    }
  }
  return path;
}

function requireExistingParent(path) {
  const parent = dirname(path);
  const stat = lstatOrNull(parent, "output parent could not be inspected");
  if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw invalid("output parent must be an existing non-symbolic directory");
  }
  return parent;
}

function requireAbsentTarget(path) {
  if (lstatOrNull(path, "output path could not be inspected") !== null) {
    throw codedError("OUTPUT_EXISTS", "output already exists");
  }
}

function backupFilePath(file) {
  const path = resolve(process.cwd(), exactPath(file, "file"));
  const stat = lstatOrNull(path, "backup path could not be inspected");
  if (stat === null || stat.isSymbolicLink() || !stat.isFile()) {
    throw invalid("backup must be an existing regular non-symbolic file");
  }
  return path;
}

function assertNoActiveSidecars(path) {
  for (const suffix of BACKUP_SIDECAR_SUFFIXES) {
    const sidecar = `${path}${suffix}`;
    const stat = lstatOrNull(sidecar, "backup sidecar could not be inspected");
    if (stat === null) continue;
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 0) {
      throw invalidBackup("backup has an active database sidecar");
    }
  }
}

function sqliteLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function withPrivateFileUmask(operation) {
  const previous = process.umask();
  process.umask(previous | 0o177);
  try {
    return operation();
  } finally {
    process.umask(previous);
  }
}

function isBusy(error) {
  return (
    error?.errcode === 5 ||
    error?.errcode === 6 ||
    error?.code === "SQLITE_BUSY" ||
    error?.code === "SQLITE_LOCKED" ||
    /\b(?:database|table) is locked\b/i.test(String(error?.message ?? ""))
  );
}

function sqliteIdentifierKey(name) {
  let key = "";
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    key += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : name[index];
  }
  return key;
}

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map(({ name }) => name);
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

function columnNames(db, table) {
  return db
    .prepare(`PRAGMA table_info(${quoteIdentifier(table)})`)
    .all()
    .map(({ name }) => name);
}

function requireExactColumns(db, table, expected) {
  if (!tableExists(db, table)) throw invalidBackup("backup schema is incomplete");
  const actual = columnNames(db, table);
  if (
    actual.length !== expected.length ||
    actual.some((name, index) => name !== expected[index])
  ) {
    throw invalidBackup("backup schema is invalid");
  }
}

function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validateProjectSchema(db) {
  if (!tableExists(db, "pm_project_schema")) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }

  let schemaRows;
  try {
    schemaRows = db.prepare("SELECT id, version FROM pm_project_schema").all();
  } catch {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "project schema version is not supported",
    );
  }
  const schema = schemaRows.find(({ id }) => id === 1);
  if (!schema) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  if (!Number.isSafeInteger(schema.version) || schema.version !== PROJECT_SCHEMA_VERSION) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "project schema version is not supported",
    );
  }
  if (schemaRows.length !== 1) throw invalidBackup("project schema is invalid");

  for (const [table, columns] of PROJECT_TABLE_COLUMNS) {
    requireExactColumns(db, table, columns);
  }
  const rows = db
    .prepare(`
      SELECT id, project_id, name, revision, updated_at
      FROM pm_project_meta
    `)
    .all();
  if (rows.length === 0 || !rows.some(({ id }) => id === 1)) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  if (rows.length !== 1) throw invalidBackup("project metadata is invalid");
  const row = rows[0];
  if (
    row.id !== 1 ||
    typeof row.project_id !== "string" ||
    row.project_id.length === 0 ||
    typeof row.name !== "string" ||
    row.name.trim().length === 0 ||
    !positiveSafeInteger(row.revision) ||
    typeof row.updated_at !== "string" ||
    row.updated_at.length === 0
  ) {
    throw invalidBackup("project metadata is invalid");
  }
  return {
    projectId: row.project_id,
    name: row.name,
    revision: row.revision,
    updatedAt: row.updated_at,
  };
}

function validateWorkloadSchema(db, names) {
  const present = names.some((name) =>
    sqliteIdentifierKey(name).startsWith("pm_project_workload_"),
  );
  if (!present) return;
  try {
    ensureWorkloadExtension(db);
  } catch (error) {
    if (error?.code === "UNSUPPORTED_SCHEMA_VERSION") throw error;
    throw invalidBackup("workload schema is invalid");
  }
}

function validateDependencySchema(db, names) {
  const present = names.some((name) =>
    sqliteIdentifierKey(name).startsWith("pm_project_dependency_"),
  );
  if (!present) return;
  try {
    ensureDependencyExtension(db);
  } catch (error) {
    if (error?.code === "UNSUPPORTED_SCHEMA_VERSION") throw error;
    throw invalidBackup("dependency schema is invalid");
  }
}

function validateOwnerSchema(db, names) {
  const present = names.some((name) =>
    sqliteIdentifierKey(name).startsWith("pm_project_owner"),
  );
  if (!present) return;
  try {
    ensureOwnerExtension(db);
  } catch (error) {
    if (error?.code === "UNSUPPORTED_SCHEMA_VERSION") throw error;
    throw invalidBackup("owner schema is invalid");
  }
}

function validateKindSchema(db, names) {
  const present = names.some((name) =>
    sqliteIdentifierKey(name).startsWith("pm_project_kind"),
  );
  if (!present) return;
  try {
    ensureKindExtension(db);
  } catch (error) {
    if (error?.code === "UNSUPPORTED_SCHEMA_VERSION") throw error;
    throw invalidBackup("kind schema is invalid");
  }
}

function validateDocumentSchema(db, names) {
  const present = names.some((name) =>
    sqliteIdentifierKey(name).startsWith("pm_project_document"),
  );
  if (!present) return;
  try {
    ensureDocumentExtension(db);
  } catch (error) {
    if (error?.code === "UNSUPPORTED_SCHEMA_VERSION") throw error;
    throw invalidBackup("document schema is invalid");
  }
}

function validateIntakeSchema(db, names) {
  const present = names.some((name) =>
    sqliteIdentifierKey(name).startsWith("pm_project_intake"),
  );
  if (!present) return;
  try {
    ensureIntakeExtension(db);
  } catch (error) {
    if (error?.code === "UNSUPPORTED_SCHEMA_VERSION") throw error;
    throw invalidBackup("intake schema is invalid");
  }
}

function validateLabelSchema(db, names) {
  const present = names.some((name) =>
    sqliteIdentifierKey(name).startsWith("pm_project_label_"),
  );
  if (!present) return;
  try {
    ensureLabelExtension(db);
  } catch (error) {
    if (error?.code === "UNSUPPORTED_SCHEMA_VERSION") throw error;
    throw invalidBackup("label schema is invalid");
  }
}

function validateLedgerSchema(db) {
  try {
    ensureLedgerExtension(db);
  } catch (error) {
    if (error?.code === "UNSUPPORTED_SCHEMA_VERSION") throw error;
    throw invalidBackup("ledger schema is invalid");
  }
}

function validateConstraintSchema(db) {
  try {
    ensureConstraintExtension(db);
  } catch (error) {
    if (error?.code === "UNSUPPORTED_SCHEMA_VERSION") throw error;
    throw invalidBackup("constraint schema is invalid");
  }
}

function validateErrorPatternSchema(db) {
  try {
    hasErrorPatternExtension(db);
  } catch (error) {
    if (error?.code === "UNSUPPORTED_SCHEMA_VERSION") throw error;
    throw invalidBackup("error pattern schema is invalid");
  }
}

function validateRuntimeSchema(db, names) {
  const runtimeTables = new Map(
    names
      .map((name) => [sqliteIdentifierKey(name), name])
      .filter(([key]) => key.startsWith("pm_runtime_")),
  );
  if (runtimeTables.size === 0) return;
  if (!runtimeTables.has("pm_runtime_schema")) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "runtime schema version is not supported",
    );
  }

  let schemaRows;
  try {
    schemaRows = db
      .prepare(
        `SELECT id, version FROM ${quoteIdentifier(runtimeTables.get("pm_runtime_schema"))}`,
      )
      .all();
  } catch {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "runtime schema version is not supported",
    );
  }
  const schema = schemaRows.find(({ id }) => id === 1);
  if (
    !schema ||
    !Number.isSafeInteger(schema.version) ||
    schema.version !== RUNTIME_SCHEMA_VERSION
  ) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "runtime schema version is not supported",
    );
  }
  if (schemaRows.length !== 1) throw invalidBackup("runtime schema is invalid");
  if (
    runtimeTables.size !== RUNTIME_TABLE_COLUMNS.size ||
    [...runtimeTables.keys()].some((name) => !RUNTIME_TABLE_COLUMNS.has(name))
  ) {
    throw invalidBackup("runtime schema is invalid");
  }
  for (const [table, columns] of RUNTIME_TABLE_COLUMNS) {
    requireExactColumns(db, runtimeTables.get(table), columns);
  }

  const profiles = db
    .prepare(
      `SELECT * FROM ${quoteIdentifier(runtimeTables.get("pm_runtime_profile"))}`,
    )
    .all();
  if (profiles.length > 1) throw invalidBackup("runtime profile is invalid");
  if (profiles.length === 1) {
    const row = profiles[0];
    if (
      row.id !== 1 ||
      !positiveSafeInteger(row.revision) ||
      !["pending", "confirmed", "revoked"].includes(row.state) ||
      typeof row.config_json !== "string"
    ) {
      throw invalidBackup("runtime profile is invalid");
    }
    try {
      validateStoredConfig(JSON.parse(row.config_json));
    } catch {
      throw invalidBackup("runtime profile is invalid");
    }
    const confirmed = row.state === "confirmed";
    if (
      confirmed !==
      (typeof row.confirmed_by === "string" &&
        row.confirmed_by.length > 0 &&
        typeof row.confirmation_evidence === "string" &&
        row.confirmation_evidence.length > 0)
    ) {
      throw invalidBackup("runtime profile is invalid");
    }
    if (
      !confirmed &&
      (row.confirmed_by !== null || row.confirmation_evidence !== null)
    ) {
      throw invalidBackup("runtime profile is invalid");
    }
  }
}

function fileFingerprint(path) {
  const before = lstatSync(path, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile()) {
    throw invalidBackup("backup is not a regular file");
  }
  if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw invalidBackup("backup is too large to report safely");
  }

  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY);
    while (true) {
      const bytes = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytes === 0) break;
      hash.update(buffer.subarray(0, bytes));
    }
  } catch {
    throw invalidBackup("backup could not be read");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }

  const after = lstatSync(path, { bigint: true });
  if (
    !sameIdentity(before, after) ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs
  ) {
    throw invalidBackup("backup changed while it was being checked");
  }
  return { bytes: Number(after.size), sha256: hash.digest("hex") };
}

function inspectBackup(path) {
  assertNoActiveSidecars(path);
  let db;
  let metadata;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");

    const integrity = db.prepare("PRAGMA integrity_check").all();
    if (
      integrity.length !== 1 ||
      Object.values(integrity[0]).length !== 1 ||
      Object.values(integrity[0])[0] !== "ok"
    ) {
      throw invalidBackup("backup integrity check failed");
    }
    if (db.prepare("PRAGMA foreign_key_check").all().length !== 0) {
      throw invalidBackup("backup foreign key check failed");
    }

    const names = tableNames(db);
    metadata = validateProjectSchema(db);
    validateWorkloadSchema(db, names);
    validateDependencySchema(db, names);
    validateOwnerSchema(db, names);
    validateKindSchema(db, names);
    validateDocumentSchema(db, names);
    validateIntakeSchema(db, names);
    validateLabelSchema(db, names);
    validateLedgerSchema(db);
    validateConstraintSchema(db);
    validateErrorPatternSchema(db);
    validateRuntimeSchema(db, names);
  } catch (error) {
    if (OWN_CODES.has(error?.code)) throw error;
    throw invalidBackup();
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // The validation result, if any, remains authoritative.
      }
    }
  }
  assertNoActiveSidecars(path);
  return { ...metadata, ...fileFingerprint(path) };
}

function randomTemporaryPath(directory, purpose) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const path = join(
      directory,
      `.${purpose}-${process.pid}-${randomBytes(16).toString("hex")}.sqlite`,
    );
    if (lstatOrNull(path, "temporary path could not be inspected") === null) {
      return path;
    }
  }
  throw invalid("a unique temporary database path could not be allocated");
}

function createVacuumCopy(source, directory) {
  let temporary;
  let file = null;
  let db;
  try {
    temporary = randomTemporaryPath(directory, "backup-tmp");
    db = new DatabaseSync(source, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    withPrivateFileUmask(() => {
      db.exec(`VACUUM INTO ${sqliteLiteral(temporary)}`);
    });
    chmodSync(temporary, 0o600);
    file = ownedFile(temporary);
    return file;
  } catch (error) {
    if (file) unlinkOwned(file);
    else if (temporary) {
      try {
        const candidate = ownedFile(temporary);
        unlinkOwned(candidate);
      } catch {
        // Never remove a path that cannot be proven to be this operation's file.
      }
    }
    if (isBusy(error)) throw codedError("BUSY", "project database remained busy");
    if (OWN_CODES.has(error?.code)) throw error;
    throw invalidBackup("project database could not be backed up");
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Preserve the operation result or original failure.
      }
    }
  }
}

function createRestoreCopy(source, directory) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const temporary = randomTemporaryPath(directory, "restore-tmp");
    try {
      withPrivateFileUmask(() => {
        copyFileSync(source, temporary, constants.COPYFILE_EXCL);
      });
      chmodSync(temporary, 0o600);
      return ownedFile(temporary);
    } catch (error) {
      if (error?.code === "EEXIST") continue;
      try {
        const candidate = ownedFile(temporary);
        unlinkOwned(candidate);
      } catch {
        // Never remove a path that cannot be proven to be this operation's file.
      }
      throw invalid("backup could not be copied for restore");
    }
  }
  throw invalid("a unique restore path could not be allocated");
}

function utcStamp(date = new Date()) {
  return date
    .toISOString()
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace(/\.\d{3}Z$/, "Z");
}

function candidateWithSuffix(directory, stem, extension, index) {
  const suffix = index === 1 ? "" : `-${index}`;
  return join(directory, `${stem}${suffix}${extension}`);
}

function sidecarsPermitBackupTarget(path) {
  try {
    assertNoActiveSidecars(path);
    return true;
  } catch (error) {
    if (error?.code === "INVALID_BACKUP") return false;
    throw error;
  }
}

function linkOwnedFile(file, target, existsCode, existsMessage) {
  try {
    linkSync(file.path, target);
  } catch (error) {
    if (error?.code === "EEXIST") throw codedError(existsCode, existsMessage);
    throw invalid("database could not be published without overwriting a file");
  }
  const linked = ownedFile(target);
  if (!sameIdentity(linked.identity, file.identity)) {
    unlinkOwned(linked);
    throw invalid("published database identity could not be verified");
  }
  try {
    requireUnlinkOwned(file, "temporary database could not be removed");
  } catch (error) {
    unlinkOwned(linked);
    throw error;
  }
  return linked;
}

function publishExplicitBackup(file, target) {
  requireExistingParent(target);
  requireAbsentTarget(target);
  if (!sidecarsPermitBackupTarget(target)) {
    throw invalid("output path has an active database sidecar");
  }
  const linked = linkOwnedFile(
    file,
    target,
    "OUTPUT_EXISTS",
    "output already exists",
  );
  try {
    assertNoActiveSidecars(target);
  } catch (error) {
    unlinkOwned(linked);
    throw error;
  }
  return target;
}

function publishDefaultBackup(file, directory, metadata) {
  const stem = `${utcStamp()}-r${metadata.revision}`;
  for (let index = 1; index <= 10_000; index += 1) {
    const target = candidateWithSuffix(directory, stem, ".sqlite", index);
    if (!sidecarsPermitBackupTarget(target)) continue;
    try {
      const linked = linkOwnedFile(
        file,
        target,
        "OUTPUT_EXISTS",
        "output already exists",
      );
      try {
        assertNoActiveSidecars(target);
      } catch (error) {
        unlinkOwned(linked);
        throw error;
      }
      return target;
    } catch (error) {
      if (error?.code === "OUTPUT_EXISTS") continue;
      throw error;
    }
  }
  throw invalid("a unique default backup name could not be allocated");
}

function gitIgnored(path) {
  try {
    const environment = gitEnvironment();
    const parent = dirname(path);
    const rootResult = spawnSync(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-C",
        parent,
        "rev-parse",
        "--show-toplevel",
      ],
      {
        encoding: "utf8",
        env: environment,
        shell: false,
        timeout: 5000,
        windowsHide: true,
      },
    );
    if (
      rootResult.error ||
      rootResult.signal !== null ||
      rootResult.status !== 0
    ) {
      return null;
    }
    const root = rootResult.stdout.trim();
    if (root.length === 0) return null;
    // Windows：临时目录常为 8.3 短名（RUNNER~1），git 返回长名；先展开为长名再比较
    const comparable =
      process.platform === "win32"
        ? join(realpathSync.native(dirname(path)), basename(path))
        : path;
    const relativePath = relative(resolve(root), comparable);
    if (
      relativePath === "" ||
      relativePath === ".." ||
      relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
    ) {
      return null;
    }
    const ignored = spawnSync(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-C",
        root,
        "check-ignore",
        "--no-index",
        "-q",
        "--",
        relativePath,
      ],
      {
        encoding: "utf8",
        env: environment,
        shell: false,
        timeout: 5000,
        windowsHide: true,
      },
    );
    if (ignored.error || ignored.signal !== null) return null;
    if (ignored.status === 0) return true;
    if (ignored.status === 1) return false;
    return null;
  } catch {
    return null;
  }
}

function databaseGroup(layout) {
  const entries = [];
  for (const suffix of DATABASE_SUFFIXES) {
    const path = `${layout.dbPath}${suffix}`;
    let stat;
    try {
      stat = bigintLstatOrNull(path);
    } catch {
      throw invalid("project database group could not be inspected");
    }
    if (stat === null) continue;
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1n) {
      throw invalid("project database group is unsafe");
    }
    entries.push({ path, name: basename(path), suffix, identity: stat });
  }
  return entries;
}

function assertSourceOutsideDatabaseGroup(source, layout, entries) {
  if (DATABASE_SUFFIXES.some((suffix) => source === `${layout.dbPath}${suffix}`)) {
    throw invalid("restore source must be separate from the project database group");
  }
  const sourceStat = bigintLstatOrNull(source);
  for (const entry of entries) {
    if (sourceStat && sameIdentity(sourceStat, entry.identity)) {
      throw invalid("restore source must be separate from the project database group");
    }
  }
}

function unreadableIdentity(release = () => {}) {
  return { readable: false, revision: null, projectId: null, release };
}

function acquireExclusiveLock(entry) {
  let reader = null;
  let writer = null;
  let transaction = false;
  let released = false;

  const release = () => {
    if (released) return;
    released = true;
    if (transaction && writer) {
      try {
        writer.exec("ROLLBACK");
      } catch {
        // Closing the writable connection also releases the transaction.
      }
      transaction = false;
    }
    if (writer) {
      try {
        writer.close();
      } catch {
        // The lock is best-effort released by close/finalization.
      }
      writer = null;
    }
    if (reader) {
      try {
        reader.close();
      } catch {
        // The read-only anchor must be the last connection closed.
      }
      reader = null;
    }
  };

  try {
    reader = new DatabaseSync(entry.path, { readOnly: true });
    reader.exec("PRAGMA busy_timeout = 5000");
    reader.exec("SELECT 1 FROM sqlite_master LIMIT 1");
  } catch (error) {
    if (reader) {
      try {
        reader.close();
      } catch {
        // Preserve the probe result.
      }
      reader = null;
    }
    if (isBusy(error)) {
      throw codedError("BUSY", "existing database remained busy");
    }
    return unreadableIdentity();
  }

  try {
    writer = new DatabaseSync(entry.path);
    writer.exec("PRAGMA busy_timeout = 5000");
    writer.exec("BEGIN EXCLUSIVE");
    transaction = true;
  } catch (error) {
    release();
    if (isBusy(error)) {
      throw codedError("BUSY", "existing database remained busy");
    }
    throw invalid("existing database could not be locked safely");
  }

  let current;
  try {
    current = bigintLstatOrNull(entry.path);
  } catch {
    release();
    throw invalid("existing database identity could not be verified");
  }
  if (current === null || !sameIdentity(current, entry.identity)) {
    release();
    throw invalid("existing database identity changed while it was locked");
  }

  let row;
  try {
    row = writer
      .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
      .get();
  } catch (error) {
    if (isBusy(error)) {
      release();
      throw codedError("BUSY", "existing database remained busy");
    }
    return unreadableIdentity(release);
  }
  if (
    !row ||
    typeof row.project_id !== "string" ||
    row.project_id.length === 0 ||
    !positiveSafeInteger(row.revision)
  ) {
    return unreadableIdentity(release);
  }
  return {
    readable: true,
    revision: row.revision,
    projectId: row.project_id,
    release,
  };
}

function sourceProjectId(path) {
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    const row = db
      .prepare("SELECT project_id FROM pm_project_meta WHERE id = 1")
      .get();
    if (!row || typeof row.project_id !== "string" || row.project_id.length === 0) {
      throw codedError("NOT_INITIALIZED", "project database is not initialized");
    }
    return row.project_id;
  } catch (error) {
    if (isBusy(error)) throw codedError("BUSY", "project database remained busy");
    if (OWN_CODES.has(error?.code)) throw error;
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Preserve the project identity result or original failure.
      }
    }
  }
}

function deviceOf(path, lookup) {
  try {
    const device = lookup(path);
    if (device === undefined || device === null) throw new Error("missing device");
    return device;
  } catch {
    throw invalid("archive device could not be inspected");
  }
}

function restoreArchiveParent(layout, projectId, options) {
  const stateDirectory = ensurePrivateDirectoryTree(
    projectBackupDir(projectId, options.state),
  );
  const lookup = options.deviceLookup ?? ((path) => statSync(path).dev);
  if (typeof lookup !== "function") throw invalid("deviceLookup must be a function");
  if (deviceOf(stateDirectory, lookup) === deviceOf(layout.pmDir, lookup)) {
    return { directory: stateDirectory, location: "state" };
  }
  return {
    directory: ensurePrivateDirectory(
      join(layout.pmDir, "backups"),
      "backup directory",
    ),
    location: "project",
  };
}

function createArchiveDirectory(backupsDir) {
  const stem = `before-restore-${utcStamp()}`;
  for (let index = 1; index <= 10_000; index += 1) {
    const path = candidateWithSuffix(backupsDir, stem, "", index);
    let directory = null;
    try {
      mkdirSync(path, { mode: 0o700 });
      directory = ownedDirectory(path);
      chmodSync(path, 0o700);
      const verified = ownedDirectory(path);
      if (!sameIdentity(directory.identity, verified.identity)) {
        throw invalid("restore archive directory identity changed");
      }
      return verified;
    } catch (error) {
      if (error?.code === "EEXIST") continue;
      removeOwnedEmptyDirectory(directory);
      throw invalid("restore archive directory could not be created");
    }
  }
  throw invalid("a unique restore archive directory could not be allocated");
}

function archiveFailure(error, archiveDir) {
  const code =
    error?.code && OWN_CODES.has(error.code) ? error.code : "INVALID_ARGUMENT";
  return codedError(
    code,
    `${error?.message ?? "restore failed"}; previous database could not be fully moved back; remaining files are in ${archiveDir}`,
  );
}

function moveGroupToArchive(entries, archiveDirectory) {
  const moved = [];
  try {
    for (const entry of entries) {
      const original = { path: entry.path, identity: entry.identity };
      const archived = linkOwnedFile(
        original,
        join(archiveDirectory.path, entry.name),
        "INVALID_ARGUMENT",
        "restore archive path already exists",
      );
      moved.push({ original, archived });
    }
    return moved;
  } catch (error) {
    if (!restoreArchivedGroup(moved)) {
      throw archiveFailure(error, archiveDirectory.path);
    }
    throw error;
  }
}

function restoreArchivedGroup(moved) {
  let complete = true;
  for (let index = moved.length - 1; index >= 0; index -= 1) {
    const entry = moved[index];
    try {
      linkOwnedFile(
        entry.archived,
        entry.original.path,
        "INVALID_ARGUMENT",
        "previous database path already exists",
      );
    } catch {
      complete = false;
    }
  }
  return complete;
}

function publishRestoredDatabase(file, layout) {
  if (databaseGroup(layout).length !== 0) {
    throw codedError("ALREADY_INITIALIZED", "project database already exists");
  }
  return linkOwnedFile(
    file,
    layout.dbPath,
    "ALREADY_INITIALIZED",
    "project database already exists",
  );
}

export function checkBackup(file) {
  const path = backupFilePath(file);
  const checked = inspectBackup(path);
  return {
    file: path,
    projectId: checked.projectId,
    name: checked.name,
    revision: checked.revision,
    updatedAt: checked.updatedAt,
    bytes: checked.bytes,
    sha256: checked.sha256,
  };
}

export function backupProject(projectDir, options = {}) {
  const checkedOptions = plainOptions(options, ["out", "state"], "backup options");
  const layout = projectLayout(projectDir);
  if (lstatOrNull(layout.pmDir) === null || lstatOrNull(layout.dbPath) === null) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }

  let target = null;
  let directory;
  let expectedProjectId = null;
  if (Object.hasOwn(checkedOptions, "out")) {
    target = resolve(process.cwd(), exactPath(checkedOptions.out, "out"));
    directory = requireExistingParent(target);
    requireAbsentTarget(target);
    if (!sidecarsPermitBackupTarget(target)) {
      throw invalid("output path has an active database sidecar");
    }
  } else {
    expectedProjectId = sourceProjectId(layout.dbPath);
    directory = ensurePrivateDirectoryTree(
      projectBackupDir(expectedProjectId, checkedOptions.state),
    );
  }

  const temporary = createVacuumCopy(layout.dbPath, directory);
  let metadata;
  try {
    metadata = inspectBackup(temporary.path);
    if (
      expectedProjectId !== null &&
      metadata.projectId !== expectedProjectId
    ) {
      throw invalid("project identity changed while it was being backed up");
    }
    syncOwnedFile(temporary, "backup temporary database could not be synced");
    const out = target
      ? publishExplicitBackup(temporary, target)
      : publishDefaultBackup(temporary, directory, metadata);
    return {
      out,
      projectId: metadata.projectId,
      name: metadata.name,
      revision: metadata.revision,
      bytes: metadata.bytes,
      sha256: metadata.sha256,
      gitIgnored: gitIgnored(out),
    };
  } catch (error) {
    unlinkOwned(temporary);
    throw error;
  }
}

export function restoreProject(projectDir, file, options = {}) {
  const checkedOptions = plainOptions(
    options,
    ["replace", "state", "deviceLookup"],
    "restore options",
  );
  const replace = Object.hasOwn(checkedOptions, "replace")
    ? checkedOptions.replace
    : false;
  if (typeof replace !== "boolean") throw invalid("replace must be a boolean");

  const source = backupFilePath(file);
  assertNoActiveSidecars(source);
  let layout = projectLayout(projectDir, { createMetadata: true });
  let entries = databaseGroup(layout);
  assertSourceOutsideDatabaseGroup(source, layout, entries);

  const temporary = createRestoreCopy(source, layout.pmDir);
  let moved = [];
  let archiveDirectory = null;
  let oldDatabaseLock = null;
  try {
    const backup = inspectBackup(temporary.path);
    syncOwnedFile(temporary, "restore temporary database could not be synced");
    layout = projectLayout(projectDir, { createMetadata: false });
    entries = databaseGroup(layout);
    assertSourceOutsideDatabaseGroup(source, layout, entries);

    if (entries.length > 0 && !replace) {
      throw codedError(
        "ALREADY_INITIALIZED",
        "project database is already initialized",
      );
    }

    let previous = null;
    if (entries.length > 0) {
      const mainEntry = entries.find(({ suffix }) => suffix === "");
      const identity = mainEntry
        ? acquireExclusiveLock(mainEntry)
        : unreadableIdentity();
      oldDatabaseLock = mainEntry ? identity : null;
      if (identity.readable && identity.projectId !== backup.projectId) {
        throw codedError(
          "PROJECT_MISMATCH",
          "backup belongs to a different project",
        );
      }

      layout = projectLayout(projectDir, { createMetadata: false });
      entries = databaseGroup(layout);
      assertSourceOutsideDatabaseGroup(source, layout, entries);
      if (mainEntry) {
        const lockedMain = entries.find(({ suffix }) => suffix === "");
        if (
          !lockedMain ||
          !sameIdentity(lockedMain.identity, mainEntry.identity)
        ) {
          throw invalid("existing database identity changed while it was locked");
        }
      }
      const archiveParent = restoreArchiveParent(
        layout,
        backup.projectId,
        checkedOptions,
      );
      archiveDirectory = createArchiveDirectory(archiveParent.directory);
      // Windows 上 SQLite 打开的文件无法删除：归档前释放本进程的锁连接。
      // 其它进程若仍打开该库，删除会失败并回滚，由系统保证无其它使用者。
      if (process.platform === "win32") {
        oldDatabaseLock?.release();
        oldDatabaseLock = null;
      }
      moved = moveGroupToArchive(entries, archiveDirectory);
      previous = {
        dir: archiveDirectory.path,
        revision: identity.revision,
        location: archiveParent.location,
      };
    }

    const published = publishRestoredDatabase(temporary, layout);
    oldDatabaseLock?.release();
    oldDatabaseLock = null;
    return {
      dbPath: published.path,
      projectId: backup.projectId,
      name: backup.name,
      revision: backup.revision,
      previous,
    };
  } catch (error) {
    let failure = error;
    if (moved.length > 0) {
      if (restoreArchivedGroup(moved)) {
        moved = [];
        removeOwnedEmptyDirectory(archiveDirectory);
        archiveDirectory = null;
      } else {
        failure = archiveFailure(error, archiveDirectory.path);
      }
    } else if (archiveDirectory) {
      removeOwnedEmptyDirectory(archiveDirectory);
      archiveDirectory = null;
    }
    unlinkOwned(temporary);
    throw failure;
  } finally {
    oldDatabaseLock?.release();
  }
}
