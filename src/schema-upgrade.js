import { invalidKeysMessage } from "./key-errors.js";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve, join } from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { backupProject, checkBackup } from "./project-backup.js";

export const PROJECT_MIGRATIONS = Object.freeze([]);

function codedError(code, message, details = {}) {
  const error = new Error(message, Object.hasOwn(details, "cause") ? { cause: details.cause } : undefined);
  error.code = code;
  for (const key of ["from", "to", "backup"]) {
    if (Object.hasOwn(details, key)) error[key] = details[key];
  }
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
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

function validateMigrations(value) {
  if (!Array.isArray(value)) throw invalid("migrations must be an array");
  const keys = Reflect.ownKeys(value);
  if (
    keys.some((key) => {
      if (key === "length") return false;
      if (typeof key !== "string" || !/^(?:0|[1-9]\d*)$/.test(key)) return true;
      const index = Number(key);
      return !Number.isSafeInteger(index) || index >= value.length;
    }) ||
    keys.length !== value.length + 1
  ) {
    throw invalid("migrations must be a dense array without extra properties");
  }

  const migrations = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid("migrations must contain ordinary values");
    }
    const step = descriptor.value;
    if (step === null || typeof step !== "object" || Array.isArray(step)) {
      throw invalid("each migration must be an object");
    }
    const prototype = Object.getPrototypeOf(step);
    if (prototype !== Object.prototype && prototype !== null) {
      throw invalid("each migration must be an object");
    }
    const stepKeys = Reflect.ownKeys(step);
    const expected = new Set(["from", "to", "up", "verify"]);
    if (
      stepKeys.length !== expected.size ||
      stepKeys.some((key) => typeof key !== "string" || !expected.has(key))
    ) {
      throw invalid("each migration must have exactly from, to, up, and verify");
    }
    const normalized = {};
    for (const key of expected) {
      const property = Object.getOwnPropertyDescriptor(step, key);
      if (!property?.enumerable || !("value" in property)) {
        throw invalid("migration fields must be ordinary enumerable values");
      }
      normalized[key] = property.value;
    }
    if (!Number.isSafeInteger(normalized.from) || normalized.from < 1) {
      throw invalid("migration from must be a positive safe integer");
    }
    if (
      !Number.isSafeInteger(normalized.to) ||
      normalized.to !== normalized.from + 1
    ) {
      throw invalid("migration to must equal from plus one");
    }
    if (typeof normalized.up !== "function" || typeof normalized.verify !== "function") {
      throw invalid("migration up and verify must be functions");
    }
    if (normalized.from !== index + 1) {
      throw invalid("migrations must start at version 1 and be continuous");
    }
    migrations.push(Object.freeze(normalized));
  }
  return Object.freeze(migrations);
}

function checkedConfiguration(options, allowed) {
  const checked = plainOptions(options, allowed, "options");
  const migrations = validateMigrations(
    Object.hasOwn(checked, "migrations") ? checked.migrations : PROJECT_MIGRATIONS,
  );
  const targetVersion = migrations.length === 0 ? 1 : migrations.at(-1).to;
  return { checked, migrations, targetVersion };
}

function lstatOrNull(path, message) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw invalid(message);
  }
}

function projectLayout(projectDir) {
  if (typeof projectDir !== "string" || projectDir.trim().length === 0 || projectDir.includes("\0")) {
    throw invalid("projectDir must be a non-empty string");
  }
  let root;
  try {
    root = realpathSync(resolve(projectDir));
  } catch {
    throw invalid("projectDir must be an existing directory");
  }
  let rootStat;
  try {
    rootStat = statSync(root);
  } catch {
    throw invalid("projectDir must be an existing directory");
  }
  if (!rootStat.isDirectory()) throw invalid("projectDir must be an existing directory");

  const pmDir = join(root, ".pm");
  const pmStat = lstatOrNull(pmDir, "project metadata path could not be inspected");
  if (pmStat !== null && (pmStat.isSymbolicLink() || !pmStat.isDirectory())) {
    throw invalid("project metadata path is unsafe");
  }
  const dbPath = join(pmDir, "project.sqlite");
  const dbStat = lstatOrNull(dbPath, "project database path could not be inspected");
  if (
    dbStat !== null &&
    (dbStat.isSymbolicLink() || !dbStat.isFile() || dbStat.nlink > 1)
  ) {
    throw invalid("project database path is unsafe");
  }
  return { root, pmDir, dbPath, exists: dbStat !== null };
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

function tableExists(db, name) {
  return Boolean(
    db.prepare("SELECT 1 AS present FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function readLockedState(db, targetVersion) {
  if (!tableExists(db, "pm_project_schema") || !tableExists(db, "pm_project_meta")) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  let schemaRows;
  try {
    schemaRows = db.prepare("SELECT id, version FROM main.pm_project_schema").all();
  } catch {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "project schema version is not supported",
    );
  }
  let metaRows;
  try {
    metaRows = db.prepare("SELECT id, project_id, revision FROM main.pm_project_meta").all();
  } catch {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  const schema = schemaRows.find((row) => row.id === 1);
  const meta = metaRows.find((row) => row.id === 1);
  if (!schema || !meta) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  if (
    schemaRows.length !== 1 ||
    !Number.isSafeInteger(schema.version) ||
    schema.version < 1 ||
    schema.version > targetVersion
  ) {
    throw codedError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "project schema version is not supported",
    );
  }
  if (
    metaRows.length !== 1 ||
    typeof meta.project_id !== "string" ||
    meta.project_id.length === 0 ||
    !Number.isSafeInteger(meta.revision) ||
    meta.revision < 1
  ) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  return {
    projectId: meta.project_id,
    revision: meta.revision,
    currentVersion: schema.version,
  };
}

function closeQuietly(db) {
  if (!db) return;
  try {
    db.close();
  } catch {
    // The operation result remains authoritative.
  }
}

function closeReadAnchor(db) {
  if (!db) return;
  try {
    db.exec("ROLLBACK");
  } catch {
    // Closing the connection still releases any remaining read transaction.
  }
  closeQuietly(db);
}

function assertSafeUpgradeBackupTarget(out, dbPath) {
  const target = resolve(process.cwd(), out);
  if (lstatOrNull(target, "output path could not be inspected") !== null) return;
  let canonicalTarget;
  try {
    canonicalTarget = join(realpathSync(dirname(target)), basename(target));
  } catch {
    return;
  }
  if (["-journal", "-wal", "-shm"].some((suffix) => canonicalTarget === `${dbPath}${suffix}`)) {
    throw invalid("out must not use a source database sidecar path");
  }
}

function rollbackQuietly(db) {
  try {
    db.exec("ROLLBACK");
    return true;
  } catch {
    return false;
  }
}

function isThenable(value) {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") {
    return false;
  }
  return typeof value.then === "function";
}

function consumeThenableRejection(value) {
  try {
    Promise.resolve(value).catch(() => {});
  } catch {
    // The synchronous-return contract still fails below.
  }
}

function savepointName() {
  return `pm_migration_${randomBytes(12).toString("hex")}`;
}

function executeSynchronousPhase(db, operation, label) {
  const savepoint = savepointName();
  db.exec(`SAVEPOINT "${savepoint}"`);
  let value;
  try {
    value = operation();
    if (isThenable(value)) {
      consumeThenableRejection(value);
      throw new Error(`${label} must be synchronous`);
    }
  } catch (cause) {
    try {
      db.exec(`ROLLBACK TO "${savepoint}"; RELEASE "${savepoint}"`);
    } catch {
      throw codedError(
        "MIGRATION_TRANSACTION_BROKEN",
        "migration changed transaction state; restore the preserved backup",
        { cause },
      );
    }
    throw cause;
  }
  try {
    db.exec(`RELEASE "${savepoint}"`);
  } catch (cause) {
    throw codedError(
      "MIGRATION_TRANSACTION_BROKEN",
      "migration changed transaction state; restore the preserved backup",
      { cause },
    );
  }
  return value;
}

function migrationFailure(cause, from, to, backup) {
  if (cause?.code === "MIGRATION_TRANSACTION_BROKEN") {
    cause.from = from;
    cause.to = to;
    cause.backup = backup;
    return cause;
  }
  return codedError("MIGRATION_FAILED", "project schema migration failed", {
    from,
    to,
    backup,
    cause,
  });
}

function assertDatabaseValid(db, expected) {
  const foreignKeys = db.prepare("PRAGMA foreign_key_check").all();
  if (foreignKeys.length !== 0) throw new Error("foreign key check failed");
  const integrity = db.prepare("PRAGMA integrity_check").all();
  if (
    integrity.length !== 1 ||
    Object.values(integrity[0]).length !== 1 ||
    Object.values(integrity[0])[0] !== "ok"
  ) {
    throw new Error("integrity check failed");
  }
  const schemaRows = db.prepare("SELECT id, version FROM main.pm_project_schema").all();
  if (
    schemaRows.length !== 1 ||
    schemaRows[0].id !== 1 ||
    schemaRows[0].version !== expected.targetVersion
  ) {
    throw new Error("project schema version was not updated correctly");
  }
  const metaRows = db.prepare("SELECT id, project_id, revision FROM main.pm_project_meta").all();
  if (
    metaRows.length !== 1 ||
    metaRows[0].id !== 1 ||
    metaRows[0].project_id !== expected.projectId ||
    metaRows[0].revision !== expected.revision
  ) {
    throw new Error("project identity or revision changed during migration");
  }
}

export function readSchemaStatus(projectDir, options = {}) {
  const { targetVersion } = checkedConfiguration(options, ["migrations"]);
  const layout = projectLayout(projectDir);
  if (!layout.exists) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }

  let db;
  try {
    db = new DatabaseSync(layout.dbPath, { readOnly: true });
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    const state = readLockedState(db, targetVersion);
    return {
      projectId: state.projectId,
      revision: state.revision,
      currentVersion: state.currentVersion,
      targetVersion,
      status: state.currentVersion === targetVersion ? "current" : "upgrade_available",
    };
  } catch (error) {
    if (isBusy(error)) throw codedError("BUSY", "project database remained busy");
    throw error;
  } finally {
    closeQuietly(db);
  }
}

export function upgradeProject(projectDir, options = {}) {
  const { checked, migrations, targetVersion } = checkedConfiguration(
    options,
    ["migrations", "out", "state"],
  );
  if (
    Object.hasOwn(checked, "out") &&
    (typeof checked.out !== "string" ||
      checked.out.trim().length === 0 ||
      checked.out.includes("\0"))
  ) {
    throw invalid("out must be a non-empty string");
  }
  const layout = projectLayout(projectDir);
  if (!layout.exists) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }

  let readAnchor;
  let db;
  let transaction = false;
  let backup = null;
  let initial = null;
  try {
    db = new DatabaseSync(layout.dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      db.exec("BEGIN IMMEDIATE");
      transaction = true;
    } catch (error) {
      if (isBusy(error)) throw codedError("BUSY", "project database remained busy");
      throw error;
    }

    readAnchor = new DatabaseSync(layout.dbPath, { readOnly: true });
    readAnchor.exec("PRAGMA query_only = ON");
    readAnchor.exec("PRAGMA busy_timeout = 5000");
    readAnchor.exec("BEGIN");
    readAnchor.prepare("SELECT rootpage FROM sqlite_schema LIMIT 1").get();

    initial = readLockedState(db, targetVersion);
    if (initial.currentVersion === targetVersion) {
      db.exec("ROLLBACK");
      transaction = false;
      return {
        status: "current",
        from: initial.currentVersion,
        to: targetVersion,
        projectId: initial.projectId,
        revision: initial.revision,
        backup: null,
      };
    }

    closeReadAnchor(readAnchor);
    readAnchor = null;
    if (Object.hasOwn(checked, "out")) {
      assertSafeUpgradeBackupTarget(checked.out, layout.dbPath);
    }

    try {
      backup = backupProject(projectDir, {
        ...(Object.hasOwn(checked, "out") ? { out: checked.out } : {}),
        ...(Object.hasOwn(checked, "state") ? { state: checked.state } : {}),
      });
      const checkedBackup = checkBackup(backup.out);
      if (
        checkedBackup.projectId !== initial.projectId ||
        checkedBackup.revision !== initial.revision
      ) {
        throw codedError("INVALID_BACKUP", "backup does not match the locked project state");
      }
    } catch (error) {
      rollbackQuietly(db);
      transaction = false;
      throw error;
    }

    for (const step of migrations) {
      if (step.from < initial.currentVersion) continue;
      try {
        executeSynchronousPhase(db, () => step.up(db), "migration up");
        const verification = executeSynchronousPhase(
          db,
          () => step.verify(db),
          "migration verify",
        );
        if (verification !== undefined) {
          throw new Error("migration verify must return undefined");
        }
        const updated = db
          .prepare("UPDATE main.pm_project_schema SET version = ? WHERE id = 1")
          .run(step.to);
        if (updated.changes !== 1) {
          throw new Error("project schema version row is missing");
        }
      } catch (cause) {
        const failure = migrationFailure(cause, step.from, step.to, backup.out);
        if (failure.code === "MIGRATION_TRANSACTION_BROKEN") {
          transaction = false;
          throw failure;
        }
        if (!rollbackQuietly(db)) {
          transaction = false;
          throw codedError(
            "MIGRATION_TRANSACTION_BROKEN",
            "migration could not be rolled back; restore the preserved backup",
            { from: step.from, to: step.to, backup: backup.out, cause },
          );
        }
        transaction = false;
        throw failure;
      }
    }

    try {
      assertDatabaseValid(db, { ...initial, targetVersion });
    } catch (cause) {
      const failure = migrationFailure(
        cause,
        initial.currentVersion,
        targetVersion,
        backup.out,
      );
      if (!rollbackQuietly(db)) {
        transaction = false;
        throw codedError(
          "MIGRATION_TRANSACTION_BROKEN",
          "migration could not be rolled back; restore the preserved backup",
          {
            from: initial.currentVersion,
            to: targetVersion,
            backup: backup.out,
            cause,
          },
        );
      }
      transaction = false;
      throw failure;
    }

    try {
      db.exec("COMMIT");
      transaction = false;
    } catch (cause) {
      rollbackQuietly(db);
      transaction = false;
      throw codedError("MIGRATION_FAILED", "project schema migration commit failed", {
        from: initial.currentVersion,
        to: targetVersion,
        backup: backup.out,
        cause,
      });
    }

    return {
      status: "upgraded",
      from: initial.currentVersion,
      to: targetVersion,
      projectId: initial.projectId,
      revision: initial.revision,
      backup,
    };
  } catch (error) {
    if (transaction) rollbackQuietly(db);
    if (isBusy(error) && error?.code !== "BUSY") {
      throw codedError("BUSY", "project database remained busy");
    }
    throw error;
  } finally {
    closeQuietly(db);
    closeReadAnchor(readAnchor);
  }
}
