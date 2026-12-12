import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  backupProject,
  checkBackup,
  restoreProject,
} from "../src/project-backup.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";

const priorStateRoot = process.env.PM_SKILL_STATE_DIR;
const testStateRoot = mkdtempSync(join(tmpdir(), "pm-backup-state-"));
process.env.PM_SKILL_STATE_DIR = testStateRoot;
process.on("exit", () => {
  rmSync(testStateRoot, { recursive: true, force: true });
  if (priorStateRoot === undefined) delete process.env.PM_SKILL_STATE_DIR;
  else process.env.PM_SKILL_STATE_DIR = priorStateRoot;
});

const WINDOWS_RESTORE_LOCK_SKIP = process.platform === "win32" ? "Windows releases the restore lock before archiving (SQLite-open files cannot be deleted); a concurrent writer makes restore roll back instead of blocking" : false;

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const backupCli = fileURLToPath(new URL("../src/backup-cli.js", import.meta.url));

function temporaryDirectory(t, prefix = "pm-backup-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function createProject(t, prefix = "pm-backup-project-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "project");
  mkdirSync(project);
  return { root, project };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function mode(path) {
  return lstatSync(path).mode & 0o777;
}

function stateBackupDirectory(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    const projectId = db
      .prepare("SELECT project_id FROM pm_project_meta WHERE id = 1")
      .get().project_id;
    return join(testStateRoot, "backups", projectId);
  } finally {
    db.close();
  }
}

function runtimeConfig() {
  return {
    schemaVersion: 1,
    host: "pi",
    dispatchMode: "host",
    scheduler: { provider: "openai", model: "scheduler" },
    implementer: { provider: "openai", model: "implementer" },
    tester: { provider: "openai", model: "tester" },
    compaction: { threshold: 0.7, capability: "unknown" },
  };
}

function initializeRichProject(project, name = "Synthetic plan") {
  const initialized = ProjectStore.initialize(project, {
    name,
    objective: "Exercise synthetic backup and restore",
  });
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: 1,
      actor: "backup-test",
      reason: "add synthetic plan data and workload",
      changes: [
        {
          op: "input.add",
          id: "U-SYNTHETIC",
          kind: "user",
          text: "synthetic request",
          source: "test fixture",
        },
        {
          op: "node.add",
          id: "N-SYNTHETIC",
          title: "Synthetic task",
          acceptance: "Synthetic evidence is checked",
        },
        {
          op: "workload.propose",
          id: "W-SYNTHETIC",
          nodeId: "N-SYNTHETIC",
          points: 3,
          rationale: "Synthetic relative size",
        },
        {
          op: "workload.confirm",
          id: "W-SYNTHETIC",
          inputId: "U-SYNTHETIC",
        },
      ],
    });
  } finally {
    store.close();
  }

  const runtime = new RuntimeStore(projectDatabasePath(project));
  try {
    runtime.propose(runtimeConfig());
    runtime.confirm({ revision: 1, actor: "synthetic-user", evidence: "yes" });
  } finally {
    runtime.close();
  }

  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.exec("CREATE TABLE synthetic_extra (value TEXT NOT NULL)");
    db.prepare("INSERT INTO synthetic_extra (value) VALUES (?)").run("base");
  } finally {
    db.close();
  }
  return initialized;
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [backupCli, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
  });
}

function parseLine(text) {
  const value = text.trim();
  assert.notEqual(value, "");
  assert.equal(value.split("\n").length, 1);
  return JSON.parse(value);
}

function assertCliFailure(result, code) {
  assert.notEqual(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function copyForMutation(root, source, name) {
  const path = join(root, name);
  copyFileSync(source, path);
  return path;
}

function groupSnapshot(project, { includeShm = true } = {}) {
  const dbPath = projectDatabasePath(project);
  const result = new Map();
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (!includeShm && suffix === "-shm") continue;
    const path = `${dbPath}${suffix}`;
    if (existsSync(path)) result.set(suffix, hashFile(path));
  }
  return result;
}

function startNodeHelper(script, args) {
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", script, ...args],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const helper = {
    child,
    result: null,
    stderr: () => stderr,
    completion: null,
  };
  helper.completion = new Promise((resolve) => {
    child.once("error", (error) => {
      helper.result = { error, status: null, signal: null };
      resolve(helper.result);
    });
    child.once("exit", (status, signal) => {
      if (helper.result === null) {
        helper.result = { error: null, status, signal };
      }
      resolve(helper.result);
    });
  });
  return helper;
}

async function waitForPath(path, helper, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (!existsSync(path)) {
    if (helper.result !== null) {
      throw new Error(`helper exited before readiness: ${helper.stderr()}`);
    }
    if (Date.now() >= deadline) {
      helper.child.kill("SIGKILL");
      throw new Error(`helper did not create ${path}`);
    }
    await delay(20);
  }
}

function waitForPathSync(path, errorPath, timeout = 5_000) {
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + timeout;
  while (!existsSync(path)) {
    if (existsSync(errorPath)) {
      throw new Error(readFileSync(errorPath, "utf8"));
    }
    if (Date.now() >= deadline) {
      throw new Error(`helper did not create ${path}`);
    }
    Atomics.wait(sleeper, 0, 0, 10);
  }
}

async function finishHelper(helper, releasePath, timeout = 5_000) {
  if (releasePath && !existsSync(releasePath)) writeFileSync(releasePath, "release");
  const timedOut = Symbol("timed-out");
  let result = await Promise.race([
    helper.completion,
    delay(timeout, timedOut, { ref: false }),
  ]);
  if (result === timedOut) {
    helper.child.kill("SIGKILL");
    result = await helper.completion;
  }
  return result;
}

const LOCK_WRITER_SCRIPT = String.raw`
  import { existsSync, writeFileSync } from "node:fs";
  import { setTimeout as delay } from "node:timers/promises";
  import { DatabaseSync } from "node:sqlite";

  const [dbPath, mode, readyPath, releasePath] = process.argv.slice(1);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec(mode === "wal" ? "PRAGMA journal_mode = WAL" : "PRAGMA journal_mode = DELETE");
    if (mode === "wal") {
      db.exec("PRAGMA wal_autocheckpoint = 0");
      db.prepare("INSERT INTO synthetic_extra (value) VALUES (?)").run("busy WAL row");
    }
    db.exec("BEGIN IMMEDIATE");
    writeFileSync(readyPath, "ready");
    while (!existsSync(releasePath)) await delay(20);
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
`;

const COMMIT_AFTER_READY_SCRIPT = String.raw`
  import { existsSync, writeFileSync } from "node:fs";
  import { setTimeout as delay } from "node:timers/promises";
  import { DatabaseSync } from "node:sqlite";

  const [dbPath, change, readyPath, waitText] = process.argv.slice(1);
  const db = new DatabaseSync(dbPath);
  try {
    // Wait out a reader's brief SHARED lock at COMMIT instead of failing at once.
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec("BEGIN IMMEDIATE");
    if (change === "revision") {
      db.exec("UPDATE pm_project_meta SET revision = revision + 1 WHERE id = 1");
    } else {
      db.prepare("UPDATE pm_project_meta SET project_id = ? WHERE id = 1").run("changed-after-probe");
    }
    writeFileSync(readyPath, "ready");
    // A number is a delay; otherwise it is a "go" path: wait for it, then mark the COMMIT attempt.
    if (/^\d+$/u.test(waitText)) {
      await delay(Number(waitText));
    } else {
      while (!existsSync(waitText)) await delay(10);
      writeFileSync(readyPath + ".committing", "");
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
`;

const WRITE_ONCE_SCRIPT = String.raw`
  import { DatabaseSync } from "node:sqlite";

  const [dbPath] = process.argv.slice(1);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 100");
    db.prepare("INSERT INTO synthetic_extra (value) VALUES (?)").run("must be blocked");
    process.stderr.write("write unexpectedly succeeded");
    process.exitCode = 2;
  } catch (error) {
    const busy = error?.errcode === 5 || error?.errcode === 6 ||
      error?.code === "SQLITE_BUSY" || error?.code === "SQLITE_LOCKED" ||
      /(?:database|table) is locked/i.test(String(error?.message ?? ""));
    if (!busy) {
      process.stderr.write(String(error?.stack ?? error));
      process.exitCode = 3;
    }
  } finally {
    db.close();
  }
`;

const NEW_WAL_WRITER_SCRIPT = String.raw`
  import { existsSync, writeFileSync } from "node:fs";
  import { setTimeout as delay } from "node:timers/promises";
  import { DatabaseSync } from "node:sqlite";

  const [dbPath, readyPath, releasePath, errorPath] = process.argv.slice(1);
  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA wal_autocheckpoint = 0");
    db.prepare("INSERT INTO synthetic_extra (value) VALUES (?)").run("new database WAL row");
    writeFileSync(readyPath, "ready");
    while (!existsSync(releasePath)) await delay(20);
  } catch (error) {
    writeFileSync(errorPath, String(error?.stack ?? error));
    process.exitCode = 1;
  } finally {
    db?.close();
  }
`;

test("consistent backup captures WAL, workload, runtime, and unrelated tables without changing project state", (t) => {
  const { project } = createProject(t);
  const initialized = initializeRichProject(project);
  const dbPath = projectDatabasePath(project);
  const beforeStore = new ProjectStore(project);
  const beforeInfo = beforeStore.info();
  const beforeHistory = beforeStore.history();
  beforeStore.close();

  const writer = new DatabaseSync(dbPath);
  let result;
  try {
    assert.equal(String(writer.prepare("PRAGMA journal_mode = WAL").get().journal_mode).toLowerCase(), "wal");
    writer.exec("PRAGMA wal_autocheckpoint = 0");
    writer.prepare("INSERT INTO synthetic_extra (value) VALUES (?)").run("committed in WAL");
    result = backupProject(project);
  } finally {
    writer.close();
  }

  assert.deepEqual(Object.keys(result).sort(), [
    "bytes",
    "gitIgnored",
    "name",
    "out",
    "projectId",
    "revision",
    "sha256",
  ]);
  assert.equal(result.projectId, initialized.id);
  assert.equal(result.name, "Synthetic plan");
  assert.equal(result.revision, 2);
  assert.equal(result.gitIgnored, null);
  assert.match(basename(result.out), /^\d{8}T\d{6}Z-r2(?:-\d+)?\.sqlite$/);
  assert.equal(result.bytes, lstatSync(result.out).size);
  assert.equal(result.sha256, hashFile(result.out));
  assertPosixMode(mode(result.out), 0o600);
  assertPosixMode(mode(dirname(result.out)), 0o700);

  const checked = checkBackup(result.out);
  assert.deepEqual(checked, {
    file: result.out,
    projectId: result.projectId,
    name: result.name,
    revision: result.revision,
    updatedAt: beforeInfo.updatedAt,
    bytes: result.bytes,
    sha256: result.sha256,
  });
  const backupDb = new DatabaseSync(result.out, { readOnly: true });
  try {
    assert.deepEqual(
      backupDb.prepare("SELECT value FROM synthetic_extra ORDER BY rowid").all().map(({ value }) => value),
      ["base", "committed in WAL"],
    );
    assert.equal(
      backupDb.prepare("SELECT version FROM pm_project_workload_schema WHERE id = 1").get().version,
      1,
    );
    assert.equal(
      backupDb.prepare("SELECT state FROM pm_runtime_profile WHERE id = 1").get().state,
      "confirmed",
    );
  } finally {
    backupDb.close();
  }

  const afterStore = new ProjectStore(project);
  assert.deepEqual(afterStore.info(), beforeInfo);
  assert.deepEqual(afterStore.history(), beforeHistory);
  afterStore.close();
  assert.deepEqual(
    readdirSync(dirname(result.out)).filter((name) => name.includes("backup-tmp")),
    [],
  );
});

test("backup never overwrites an explicit output and resolves CLI --out relative to caller cwd", (t) => {
  const { root, project } = createProject(t);
  initializeRichProject(project);
  const existing = join(root, "existing.sqlite");
  writeFileSync(existing, "keep this only copy");
  assert.throws(
    () => backupProject(project, { out: existing }),
    expectCode("OUTPUT_EXISTS"),
  );
  assert.equal(readFileSync(existing, "utf8"), "keep this only copy");

  const caller = join(root, "caller");
  mkdirSync(caller);
  const result = runCli(
    ["backup", "--project", project, "--out", "relative.sqlite"],
    { cwd: caller },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseLine(result.stdout);
  assert.equal(payload.out, join(caller, "relative.sqlite"));
  assertPosixMode(mode(payload.out), 0o600);
  const second = runCli(
    ["backup", "--project", project, "--out", "relative.sqlite"],
    { cwd: caller },
  );
  assertCliFailure(second, "OUTPUT_EXISTS");
  assert.equal(hashFile(payload.out), payload.sha256);
});

test("default backups choose distinct non-overwriting names", (t) => {
  const { project } = createProject(t);
  initializeRichProject(project);
  const first = backupProject(project);
  const second = backupProject(project);
  assert.notEqual(second.out, first.out);
  assert.equal(checkBackup(first.out).sha256, first.sha256);
  assert.equal(checkBackup(second.out).sha256, second.sha256);
});

test("check classifies malformed, active, uninitialized, foreign-key, and future-schema files without modifying them", async (t) => {
  const { root, project } = createProject(t);
  initializeRichProject(project);
  const valid = backupProject(project, { out: join(root, "valid.sqlite") });

  await t.test("non-SQLite and symlink inputs", () => {
    const text = join(root, "not-sqlite.sqlite");
    writeFileSync(text, "not a sqlite database");
    const linked = join(root, "linked.sqlite");
    symlinkSync(valid.out, linked);
    assert.throws(() => checkBackup(text), expectCode("INVALID_BACKUP"));
    assert.throws(() => checkBackup(linked), expectCode("INVALID_ARGUMENT"));
  });

  await t.test("non-empty WAL beside a backup", () => {
    const sidecar = `${valid.out}-wal`;
    const before = hashFile(valid.out);
    writeFileSync(sidecar, "active WAL bytes");
    assert.throws(() => checkBackup(valid.out), expectCode("INVALID_BACKUP"));
    assert.equal(hashFile(valid.out), before);
    assert.equal(readFileSync(sidecar, "utf8"), "active WAL bytes");
    rmSync(sidecar);
  });

  await t.test("uninitialized SQLite", () => {
    const path = join(root, "uninitialized.sqlite");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE application_data (value TEXT)");
    db.close();
    assert.throws(() => checkBackup(path), expectCode("NOT_INITIALIZED"));
  });

  await t.test("foreign-key inconsistency", () => {
    const path = copyForMutation(root, valid.out, "bad-foreign-key.sqlite");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare(`
      INSERT INTO pm_project_node_questions (node_id, question_id, position)
      VALUES ('MISSING-NODE', 'MISSING-QUESTION', 0)
    `).run();
    db.close();
    assert.throws(() => checkBackup(path), expectCode("INVALID_BACKUP"));
  });

  for (const [label, statement] of [
    ["project", "UPDATE pm_project_schema SET version = 2 WHERE id = 1"],
    ["workload", "UPDATE pm_project_workload_schema SET version = 2 WHERE id = 1"],
    ["runtime", "UPDATE pm_runtime_schema SET version = 2 WHERE id = 1"],
  ]) {
    await t.test(`future ${label} schema`, () => {
      const path = copyForMutation(root, valid.out, `future-${label}.sqlite`);
      const db = new DatabaseSync(path);
      db.exec(statement);
      db.close();
      assert.throws(
        () => checkBackup(path),
        expectCode("UNSUPPORTED_SCHEMA_VERSION"),
      );
    });
  }

  assert.equal(hashFile(valid.out), valid.sha256);
  assert.deepEqual(
    readdirSync(root).filter((name) => name.includes("backup-tmp") || name.includes("restore-tmp")),
    [],
  );
});

test("restore creates a new 0600 database, preserves backup bytes, and refuses a second restore", (t) => {
  const source = createProject(t, "pm-backup-restore-source-");
  initializeRichProject(source.project);
  const backup = backupProject(source.project, { out: join(source.root, "backup.sqlite") });
  const backupHash = hashFile(backup.out);

  const target = join(source.root, "restored-project");
  mkdirSync(target);
  const restored = restoreProject(target, backup.out);
  assert.deepEqual(restored, {
    dbPath: projectDatabasePath(target),
    projectId: backup.projectId,
    name: backup.name,
    revision: backup.revision,
    previous: null,
  });
  assertPosixMode(mode(join(target, ".pm")), 0o700);
  assertPosixMode(mode(restored.dbPath), 0o600);
  assert.equal(hashFile(backup.out), backupHash);

  const store = new ProjectStore(target);
  assert.equal(store.info().id, backup.projectId);
  assert.equal(store.info().revision, backup.revision);
  assert.equal(store.workload("N-SYNTHETIC").effectivePoints, 3);
  store.close();
  const db = new DatabaseSync(restored.dbPath, { readOnly: true });
  assert.equal(db.prepare("SELECT value FROM synthetic_extra").get().value, "base");
  assert.equal(db.prepare("SELECT state FROM pm_runtime_profile").get().state, "confirmed");
  db.close();

  const beforeGroup = groupSnapshot(target);
  assert.throws(() => restoreProject(target, backup.out), expectCode("ALREADY_INITIALIZED"));
  assert.deepEqual(groupSnapshot(target), beforeGroup);
  assert.equal(hashFile(backup.out), backupHash);
  assert.deepEqual(
    readdirSync(join(target, ".pm")).filter((name) => name.includes("restore-tmp")),
    [],
  );
});

test("--replace archives the complete old group and restores the selected snapshot without revision changes", (t) => {
  const { root, project } = createProject(t, "pm-backup-replace-");
  initializeRichProject(project);
  const backup = backupProject(project, { out: join(root, "snapshot.sqlite") });
  const backupHash = hashFile(backup.out);

  const store = new ProjectStore(project);
  store.apply({
    expectedRevision: 2,
    actor: "backup-test",
    reason: "make the live project newer than the backup",
    changes: [{ op: "project.update", patch: { name: "Newer live name" } }],
  });
  store.close();
  const dbPath = projectDatabasePath(project);
  for (const suffix of ["-wal", "-shm", "-journal"]) writeFileSync(`${dbPath}${suffix}`, "");
  const oldGroup = groupSnapshot(project, { includeShm: false });
  const hadShm = existsSync(`${dbPath}-shm`);

  const restored = restoreProject(project, backup.out, { replace: true });
  assert.equal(restored.revision, 2);
  assert.deepEqual(restored.previous.revision, 3);
  assert.equal(restored.previous.location, "state");
  assertPosixMode(mode(restored.previous.dir), 0o700);
  assert.equal(hashFile(backup.out), backupHash);
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);
  assert.equal(existsSync(`${dbPath}-journal`), false);

  for (const [suffix, hash] of oldGroup) {
    const archived = join(restored.previous.dir, `${basename(dbPath)}${suffix}`);
    assert.equal(hashFile(archived), hash);
  }
  assert.equal(
    existsSync(join(restored.previous.dir, `${basename(dbPath)}-shm`)),
    hadShm,
  );
  const archivedDb = new DatabaseSync(join(restored.previous.dir, basename(dbPath)), {
    readOnly: true,
  });
  assert.equal(archivedDb.prepare("SELECT name FROM pm_project_meta WHERE id = 1").get().name, "Newer live name");
  archivedDb.close();

  const current = new ProjectStore(project);
  assert.equal(current.info().name, "Synthetic plan");
  assert.equal(current.info().revision, 2);
  current.close();
});

test("replace reports BUSY for external DELETE and WAL writers without leaving restore artifacts", async (t) => {
  for (const journalMode of ["delete", "wal"]) {
    await t.test(journalMode, async () => {
      const { root, project } = createProject(t, `pm-backup-busy-${journalMode}-`);
      initializeRichProject(project);
      const backup = backupProject(project, {
        out: join(root, `${journalMode}-snapshot.sqlite`),
      });
      const readyPath = join(root, `${journalMode}.ready`);
      const releasePath = join(root, `${journalMode}.release`);
      const helper = startNodeHelper(LOCK_WRITER_SCRIPT, [
        projectDatabasePath(project),
        journalMode,
        readyPath,
        releasePath,
      ]);

      try {
        await waitForPath(readyPath, helper);
        const before = groupSnapshot(project, { includeShm: false });
        const backupHash = hashFile(backup.out);
        const started = Date.now();
        const result = runCli(
          [
            "restore",
            "--project",
            project,
            "--file",
            backup.out,
            "--replace",
          ],
          { timeout: 15_000 },
        );
        assertCliFailure(result, "BUSY");
        assert.ok(Date.now() - started >= 4_500);
        assert.deepEqual(
          groupSnapshot(project, { includeShm: false }),
          before,
        );
        assert.equal(hashFile(backup.out), backupHash);
        assert.deepEqual(
          readdirSync(join(project, ".pm")).filter((name) =>
            name.includes("restore-tmp"),
          ),
          [],
        );
        const backupsDir = stateBackupDirectory(project);
        assert.equal(
          existsSync(backupsDir)
            ? readdirSync(backupsDir).some((name) =>
                name.startsWith("before-restore-"),
              )
            : false,
          false,
        );
      } finally {
        const result = await finishHelper(helper, releasePath);
        assert.equal(result.error, null);
        assert.equal(result.signal, null, helper.stderr());
        assert.equal(result.status, 0, helper.stderr());
      }
    });
  }
});

// Restore's BEGIN EXCLUSIVE retries hold a SHARED lock for a moment. A helper whose COMMIT has no
// busy timeout then fails with "database is locked" (seen on Windows CI). Holding SHARED on purpose
// across the helper's COMMIT reproduces that window on every platform.
test("the commit helper waits for a brief SHARED lock instead of failing its COMMIT", async (t) => {
  const { root, project } = createProject(t, "pm-backup-helper-busy-");
  initializeRichProject(project);
  const dbPath = projectDatabasePath(project);
  const readyPath = join(root, "busy.ready");
  const goPath = join(root, "busy.go");
  const helper = startNodeHelper(COMMIT_AFTER_READY_SCRIPT, [dbPath, "revision", readyPath, goPath]);
  let reader = null;
  try {
    await waitForPath(readyPath, helper);
    reader = new DatabaseSync(dbPath, { readOnly: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT revision FROM pm_project_meta WHERE id = 1").get();
    // SHARED is held before the helper may COMMIT, so its COMMIT always meets the lock.
    writeFileSync(goPath, "go");
    await waitForPath(`${readyPath}.committing`, helper);
    // Hold until the helper gives up (no busy timeout) or 1 s passes (it is waiting, as it should).
    await Promise.race([helper.completion, delay(1_000)]);
    assert.equal(helper.result, null, `the helper's COMMIT did not wait: ${helper.stderr()}`);
    reader.exec("COMMIT");
  } finally {
    reader?.close();
    const result = await finishHelper(helper, null);
    assert.equal(result.error, null);
    assert.equal(result.signal, null, helper.stderr());
    assert.equal(result.status, 0, helper.stderr());
  }
});

test("replace reads the previous revision only after obtaining the exclusive lock", async (t) => {
  const { root, project } = createProject(t, "pm-backup-locked-revision-");
  initializeRichProject(project);
  const backup = backupProject(project, { out: join(root, "snapshot.sqlite") });
  const readyPath = join(root, "revision.ready");
  const helper = startNodeHelper(COMMIT_AFTER_READY_SCRIPT, [
    projectDatabasePath(project),
    "revision",
    readyPath,
    "500",
  ]);

  let restored;
  try {
    await waitForPath(readyPath, helper);
    restored = restoreProject(project, backup.out, { replace: true });
  } finally {
    const result = await finishHelper(helper, null);
    assert.equal(result.error, null);
    assert.equal(result.signal, null, helper.stderr());
    assert.equal(result.status, 0, helper.stderr());
  }

  assert.equal(restored.previous.revision, 3);
  const archived = new DatabaseSync(
    join(restored.previous.dir, "project.sqlite"),
    { readOnly: true },
  );
  try {
    assert.equal(
      archived.prepare("SELECT revision FROM pm_project_meta WHERE id = 1").get()
        .revision,
      3,
    );
  } finally {
    archived.close();
  }
});

test("replace compares project identity only after obtaining the exclusive lock", async (t) => {
  const { root, project } = createProject(t, "pm-backup-locked-project-id-");
  initializeRichProject(project);
  const backup = backupProject(project, { out: join(root, "snapshot.sqlite") });
  const backupHash = hashFile(backup.out);
  const readyPath = join(root, "project-id.ready");
  const helper = startNodeHelper(COMMIT_AFTER_READY_SCRIPT, [
    projectDatabasePath(project),
    "projectId",
    readyPath,
    "500",
  ]);

  try {
    await waitForPath(readyPath, helper);
    assert.throws(
      () => restoreProject(project, backup.out, { replace: true }),
      expectCode("PROJECT_MISMATCH"),
    );
  } finally {
    const result = await finishHelper(helper, null);
    assert.equal(result.error, null);
    assert.equal(result.signal, null, helper.stderr());
    assert.equal(result.status, 0, helper.stderr());
  }

  const current = new DatabaseSync(projectDatabasePath(project), {
    readOnly: true,
  });
  try {
    assert.equal(
      current
        .prepare("SELECT project_id FROM pm_project_meta WHERE id = 1")
        .get().project_id,
      "changed-after-probe",
    );
  } finally {
    current.close();
  }
  assert.equal(hashFile(backup.out), backupHash);
  assert.deepEqual(
    readdirSync(join(project, ".pm")).filter((name) =>
      name.includes("restore-tmp"),
    ),
    [],
  );
  const backupsDir = stateBackupDirectory(project);
  assert.equal(
    existsSync(backupsDir)
      ? readdirSync(backupsDir).some((name) =>
          name.startsWith("before-restore-"),
        )
      : false,
    false,
  );
});

test("the writable exclusive lock blocks another process in DELETE and WAL mode", { skip: WINDOWS_RESTORE_LOCK_SKIP }, (t) => {
  const originalLinkSync = fs.linkSync;
  const originalSpawnSync = childProcess.spawnSync;

  for (const journalMode of ["delete", "wal"]) {
    const { root, project } = createProject(t, `pm-backup-lock-${journalMode}-`);
    initializeRichProject(project);
    const backup = backupProject(project, {
      out: join(root, `${journalMode}-snapshot.sqlite`),
    });
    const dbPath = projectDatabasePath(project);
    const modeDb = new DatabaseSync(dbPath);
    try {
      const selected = modeDb
        .prepare(`PRAGMA journal_mode = ${journalMode}`)
        .get().journal_mode;
      assert.equal(String(selected).toLowerCase(), journalMode);
    } finally {
      modeDb.close();
    }

    let attempted = false;
    fs.linkSync = (source, target) => {
      if (
        !attempted &&
        source === dbPath &&
        basename(dirname(target)).startsWith("before-restore-")
      ) {
        attempted = true;
        const writer = originalSpawnSync(
          process.execPath,
          ["--input-type=module", "-e", WRITE_ONCE_SCRIPT, dbPath],
          { encoding: "utf8", timeout: 5_000 },
        );
        assert.equal(writer.signal, null, writer.stderr);
        assert.equal(writer.status, 0, writer.stderr);
      }
      return originalLinkSync(source, target);
    };
    syncBuiltinESMExports();
    try {
      restoreProject(project, backup.out, { replace: true });
    } finally {
      fs.linkSync = originalLinkSync;
      syncBuiltinESMExports();
    }
    assert.equal(attempted, true);
  }
});

test("replace preserves old main and WAL bytes and does not delete a new populated WAL on lock release", async (t) => {
  if (process.platform === "win32") {
    t.skip("requires POSIX unlink and SIGKILL behavior");
    return;
  }

  const { root, project } = createProject(t, "pm-backup-wal-preserve-");
  initializeRichProject(project);
  const backup = backupProject(project, { out: join(root, "snapshot.sqlite") });
  const dbPath = projectDatabasePath(project);
  const crashed = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      String.raw`
        import { DatabaseSync } from "node:sqlite";
        const [dbPath] = process.argv.slice(1);
        const db = new DatabaseSync(dbPath);
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA wal_autocheckpoint = 0");
        db.prepare("INSERT INTO synthetic_extra (value) VALUES (?)").run("old populated WAL row");
        process.kill(process.pid, "SIGKILL");
      `,
      dbPath,
    ],
    { encoding: "utf8", timeout: 5_000 },
  );
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  assert.equal(existsSync(`${dbPath}-wal`), true);
  assert.ok(lstatSync(`${dbPath}-wal`).size > 0);
  const oldGroup = groupSnapshot(project, { includeShm: false });
  const backupHash = hashFile(backup.out);

  const readyPath = join(root, "new-wal.ready");
  const releasePath = join(root, "new-wal.release");
  const errorPath = join(root, "new-wal.error");
  const originalUnlinkSync = fs.unlinkSync;
  let helper = null;
  fs.unlinkSync = (path) => {
    if (
      helper === null &&
      basename(path).startsWith(".restore-tmp-") &&
      existsSync(dbPath)
    ) {
      helper = startNodeHelper(NEW_WAL_WRITER_SCRIPT, [
        dbPath,
        readyPath,
        releasePath,
        errorPath,
      ]);
      waitForPathSync(readyPath, errorPath);
    }
    return originalUnlinkSync(path);
  };
  syncBuiltinESMExports();

  let restored;
  try {
    restored = restoreProject(project, backup.out, { replace: true });
  } finally {
    fs.unlinkSync = originalUnlinkSync;
    syncBuiltinESMExports();
  }

  try {
    assert.notEqual(helper, null);
    for (const [suffix, hash] of oldGroup) {
      assert.equal(
        hashFile(join(restored.previous.dir, `project.sqlite${suffix}`)),
        hash,
      );
    }
    assert.equal(hashFile(backup.out), backupHash);
    assert.equal(existsSync(`${dbPath}-wal`), true);
    assert.ok(lstatSync(`${dbPath}-wal`).size > 0);

    const archivedDb = new DatabaseSync(
      join(restored.previous.dir, "project.sqlite"),
      { readOnly: true },
    );
    try {
      assert.equal(
        archivedDb
          .prepare("SELECT COUNT(*) AS count FROM synthetic_extra WHERE value = ?")
          .get("old populated WAL row").count,
        1,
      );
    } finally {
      archivedDb.close();
    }
    const currentDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(
        currentDb
          .prepare("SELECT COUNT(*) AS count FROM synthetic_extra WHERE value = ?")
          .get("new database WAL row").count,
        1,
      );
    } finally {
      currentDb.close();
    }
  } finally {
    if (helper) {
      const result = await finishHelper(helper, releasePath);
      assert.equal(result.error, null);
      assert.equal(result.signal, null, helper.stderr());
      assert.equal(result.status, 0, helper.stderr());
    }
  }
});

test("replace moves the old group back without overwriting after publication fails", (t) => {
  const { root, project } = createProject(t, "pm-backup-move-back-");
  initializeRichProject(project);
  const backup = backupProject(project, { out: join(root, "snapshot.sqlite") });
  const backupHash = hashFile(backup.out);
  const before = groupSnapshot(project, { includeShm: false });
  const dbPath = projectDatabasePath(project);
  const backupsDir = stateBackupDirectory(project);
  const originalLinkSync = fs.linkSync;
  let observedMovedGroup = false;
  let failed = false;

  fs.linkSync = (source, target) => {
    if (
      !failed &&
      target === dbPath &&
      basename(source).startsWith(".restore-tmp-")
    ) {
      failed = true;
      const archives = readdirSync(backupsDir).filter((name) =>
        name.startsWith("before-restore-"),
      );
      assert.equal(archives.length, 1);
      observedMovedGroup = existsSync(
        join(backupsDir, archives[0], "project.sqlite"),
      );
      assert.equal(existsSync(dbPath), false);
      const error = new Error("synthetic publication failure");
      error.code = "EIO";
      throw error;
    }
    return originalLinkSync(source, target);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => restoreProject(project, backup.out, { replace: true }),
      expectCode("INVALID_ARGUMENT"),
    );
  } finally {
    fs.linkSync = originalLinkSync;
    syncBuiltinESMExports();
  }

  assert.equal(observedMovedGroup, true);
  assert.deepEqual(groupSnapshot(project, { includeShm: false }), before);
  assert.equal(hashFile(backup.out), backupHash);
  assert.deepEqual(
    readdirSync(backupsDir).filter((name) =>
      name.startsWith("before-restore-"),
    ),
    [],
  );
  assert.deepEqual(
    readdirSync(join(project, ".pm")).filter((name) =>
      name.includes("restore-tmp"),
    ),
    [],
  );
});

test("backup and restore fsync temporary databases before publishing them", (t) => {
  const source = createProject(t, "pm-backup-fsync-source-");
  initializeRichProject(source.project);
  const target = join(source.root, "target");
  mkdirSync(target);
  const out = join(source.root, "snapshot.sqlite");
  const targetDb = projectDatabasePath(target);
  const originalFsyncSync = fs.fsyncSync;
  const originalLinkSync = fs.linkSync;
  let syncCount = 0;
  const publicationSyncCounts = [];

  fs.fsyncSync = (descriptor) => {
    syncCount += 1;
    return originalFsyncSync(descriptor);
  };
  fs.linkSync = (sourcePath, targetPath) => {
    if (targetPath === out || targetPath === targetDb) {
      publicationSyncCounts.push(syncCount);
    }
    return originalLinkSync(sourcePath, targetPath);
  };
  syncBuiltinESMExports();
  try {
    const backup = backupProject(source.project, { out });
    restoreProject(target, backup.out);
  } finally {
    fs.fsyncSync = originalFsyncSync;
    fs.linkSync = originalLinkSync;
    syncBuiltinESMExports();
  }

  assert.deepEqual(publicationSyncCounts, [1, 2]);
  assert.equal(syncCount, 2);
});

test("replace rejects a different project without moving or changing either copy", (t) => {
  const first = createProject(t, "pm-backup-mismatch-a-");
  const second = createProject(t, "pm-backup-mismatch-b-");
  initializeRichProject(first.project, "First project");
  initializeRichProject(second.project, "Second project");
  const backup = backupProject(first.project, { out: join(first.root, "first.sqlite") });
  const backupHash = hashFile(backup.out);
  const before = groupSnapshot(second.project);

  assert.throws(
    () => restoreProject(second.project, backup.out, { replace: true }),
    expectCode("PROJECT_MISMATCH"),
  );
  assert.deepEqual(groupSnapshot(second.project), before);
  assert.equal(hashFile(backup.out), backupHash);
  const backups = stateBackupDirectory(second.project);
  assert.equal(
    existsSync(backups)
      ? readdirSync(backups).some((name) => name.startsWith("before-restore-"))
      : false,
    false,
  );
});

test("replace permits an unreadable old database and archives it byte-for-byte", (t) => {
  const source = createProject(t, "pm-backup-corrupt-source-");
  initializeRichProject(source.project);
  const backup = backupProject(source.project, { out: join(source.root, "backup.sqlite") });

  const target = join(source.root, "corrupt-target");
  mkdirSync(join(target, ".pm"), { recursive: true });
  const corrupt = projectDatabasePath(target);
  writeFileSync(corrupt, "corrupt old database bytes");
  writeFileSync(`${corrupt}-wal`, "corrupt WAL bytes");
  writeFileSync(`${corrupt}-shm`, "rebuildable SHM bytes");
  writeFileSync(`${corrupt}-journal`, "corrupt journal bytes");
  const oldGroup = groupSnapshot(target);
  const restored = restoreProject(target, backup.out, { replace: true });
  assert.deepEqual(restored.previous.revision, null);
  for (const [suffix, hash] of oldGroup) {
    const archived = join(restored.previous.dir, `project.sqlite${suffix}`);
    assert.equal(hashFile(archived), hash);
  }
  const archived = join(restored.previous.dir, "project.sqlite");
  assert.equal(readFileSync(archived, "utf8"), "corrupt old database bytes");
  const store = new ProjectStore(target);
  assert.equal(store.info().id, backup.projectId);
  store.close();
});

test("unsafe metadata, backup directory, database, and backup symlinks are rejected without touching targets", (t) => {
  const source = createProject(t, "pm-backup-path-source-");
  initializeRichProject(source.project);
  const backup = backupProject(source.project, { out: join(source.root, "safe.sqlite") });

  const metadataLinkProject = join(source.root, "metadata-link-project");
  const metadataReal = join(source.root, "metadata-real");
  mkdirSync(metadataLinkProject);
  mkdirSync(metadataReal);
  symlinkSync(metadataReal, join(metadataLinkProject, ".pm"), "dir");
  assert.throws(
    () => restoreProject(metadataLinkProject, backup.out),
    expectCode("INVALID_ARGUMENT"),
  );

  const backupLink = join(source.root, "backup-link.sqlite");
  symlinkSync(backup.out, backupLink);
  assert.throws(() => checkBackup(backupLink), expectCode("INVALID_ARGUMENT"));

  const backupsTarget = join(source.root, "backups-target");
  mkdirSync(backupsTarget);
  const stateDirectory = stateBackupDirectory(source.project);
  mkdirSync(dirname(stateDirectory), { recursive: true });
  symlinkSync(backupsTarget, stateDirectory, "dir");
  assert.throws(() => backupProject(source.project), expectCode("INVALID_ARGUMENT"));

  const linkedDbProject = join(source.root, "linked-db-project");
  mkdirSync(join(linkedDbProject, ".pm"), { recursive: true });
  symlinkSync(projectDatabasePath(source.project), projectDatabasePath(linkedDbProject));
  assert.throws(
    () => restoreProject(linkedDbProject, backup.out, { replace: true }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(hashFile(backup.out), backup.sha256);
});

test("CLI help, strict failures, restore flow, and one-line JSON contract", (t) => {
  const root = temporaryDirectory(t, "pm-backup-cli-");
  for (const args of [["--help"], ["help"], ["backup", "--help"], ["check", "--help"], ["restore", "--help"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(parseLine(result.stdout).usage, /backup-cli\.js/);
  }
  for (const args of [
    [],
    ["unknown"],
    ["backup"],
    ["check", "--file"],
    ["restore", "--project", root],
    ["restore", "--project", root, "--file", "x", "--replace", "extra"],
    ["backup", "--project", root, "--project", root],
  ]) {
    assertCliFailure(runCli(args), "INVALID_ARGUMENT");
  }

  const project = join(root, "source");
  const restored = join(root, "restored");
  mkdirSync(project);
  mkdirSync(restored);
  initializeRichProject(project);
  const backedUp = runCli(["backup", "--project", project, "--out", join(root, "cli.sqlite")]);
  assert.equal(backedUp.status, 0, backedUp.stderr);
  const backupPayload = parseLine(backedUp.stdout);
  const checked = runCli(["check", "--file", backupPayload.out]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(parseLine(checked.stdout).sha256, backupPayload.sha256);
  const restore = runCli(["restore", "--project", restored, "--file", backupPayload.out]);
  assert.equal(restore.status, 0, restore.stderr);
  assert.equal(parseLine(restore.stdout).previous, null);
  assertCliFailure(
    runCli(["restore", "--project", restored, "--file", backupPayload.out]),
    "ALREADY_INITIALIZED",
  );
});

test("backup reports Git ignore status with the reviewed Git environment and fsmonitor disabled", (t) => {
  const root = temporaryDirectory(t, "pm-backup-git-");
  const repository = join(root, "repository");
  const project = join(repository, "project");
  mkdirSync(project, { recursive: true });
  const initialized = spawnSync("git", ["init", "-q", repository], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(initialized.status, 0, initialized.stderr);
  initializeRichProject(project);
  writeFileSync(join(repository, ".gitignore"), "project/.pm/\n");

  const originalSpawnSync = childProcess.spawnSync;
  const priorGitDir = process.env.GIT_DIR;
  const priorGitWorkTree = process.env.GIT_WORK_TREE;
  const priorOptionalLocks = process.env.GIT_OPTIONAL_LOCKS;
  const calls = [];
  process.env.GIT_DIR = join(root, "poisoned-git-dir");
  process.env.GIT_WORK_TREE = join(root, "poisoned-work-tree");
  process.env.GIT_OPTIONAL_LOCKS = "poisoned";
  childProcess.spawnSync = (command, args, options) => {
    if (command === "git") calls.push({ args: [...args], options });
    return originalSpawnSync(command, args, options);
  };
  syncBuiltinESMExports();

  try {
    const ignored = backupProject(project, {
      state: { env: { PM_SKILL_STATE_DIR: join(project, ".pm", "state") } },
    });
    assert.equal(ignored.gitIgnored, true);
    const visible = backupProject(project, {
      out: join(repository, "visible.sqlite"),
    });
    assert.equal(visible.gitIgnored, false);

    const outside = createProject(t, "pm-backup-non-git-");
    initializeRichProject(outside.project);
    assert.equal(backupProject(outside.project).gitIgnored, null);
  } finally {
    childProcess.spawnSync = originalSpawnSync;
    syncBuiltinESMExports();
    for (const [name, value] of [
      ["GIT_DIR", priorGitDir],
      ["GIT_WORK_TREE", priorGitWorkTree],
      ["GIT_OPTIONAL_LOCKS", priorOptionalLocks],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  assert.ok(calls.length >= 5);
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 2), ["-c", "core.fsmonitor=false"]);
    assert.equal(call.options.shell, false);
    assert.equal(call.options.env.GIT_DIR, undefined);
    assert.equal(call.options.env.GIT_WORK_TREE, undefined);
    assert.equal(call.options.env.GIT_OPTIONAL_LOCKS, "0");
    assert.equal(call.options.env.GIT_NO_LAZY_FETCH, "1");
  }
});
