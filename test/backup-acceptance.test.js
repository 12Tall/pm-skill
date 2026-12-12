import assert from "node:assert/strict";
import { assertPosixMode, POSIX_MODES } from "./fs-capabilities.js";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const backupCliPath = fileURLToPath(
  new URL("../src/backup-cli.js", import.meta.url),
);
const projectCliPath = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const projectStoreUrl = new URL("../src/project-store.js", import.meta.url).href;
const runtimeExamplePath = fileURLToPath(
  new URL("../config/runtime.example.json", import.meta.url),
);
const priorStateRoot = process.env.PM_SKILL_STATE_DIR;
const testStateRoot = mkdtempSync(join(tmpdir(), "pm-backup-acceptance-state-"));
process.env.PM_SKILL_STATE_DIR = testStateRoot;
process.on("exit", () => {
  rmSync(testStateRoot, { recursive: true, force: true });
  if (priorStateRoot === undefined) delete process.env.PM_SKILL_STATE_DIR;
  else process.env.PM_SKILL_STATE_DIR = priorStateRoot;
});

function temporaryDirectory(t, prefix = "pm-backup-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
  );
  return directory;
}

function emptyProject(t, prefix = "pm-backup-project-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "project");
  mkdirSync(project);
  return { root, project };
}

function batch(expectedRevision, changes, reason = "exercise T-032 backup acceptance") {
  return {
    expectedRevision,
    actor: "independent-backup-tester",
    reason,
    changes,
  };
}

function runtimeCandidate() {
  return JSON.parse(readFileSync(runtimeExamplePath, "utf8"));
}

function populateRichProject(project) {
  ProjectStore.initialize(project, {
    name: "Synthetic backup source",
    objective: "Preserve every logical table through backup and restore",
  });

  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-ORIGIN",
          kind: "user",
          text: "  Keep this exact synthetic user input.  \n",
          source: "synthetic T-032 conversation",
        },
        {
          op: "input.add",
          id: "O-OBSERVED",
          kind: "observation",
          text: "Synthetic command output",
          source: "synthetic T-032 command",
        },
        {
          op: "fact.set",
          key: "fact.confirmed",
          value: "confirmed value",
          certainty: "confirmed",
          inputId: "U-ORIGIN",
        },
        {
          op: "fact.set",
          key: "fact.observed",
          value: "observed value",
          certainty: "observed",
          inputId: "O-OBSERVED",
        },
        {
          op: "fact.set",
          key: "fact.proposed",
          value: "proposed value",
          certainty: "proposed",
          inputId: null,
        },
        {
          op: "question.add",
          id: "Q-DECISION",
          text: "Should the synthetic blocked task start?",
          inputId: "U-ORIGIN",
        },
        {
          op: "node.add",
          id: "PLAN",
          title: "Synthetic plan root",
          description: "Root with two independently weighted leaves",
          category: "acceptance",
        },
        {
          op: "node.add",
          id: "TASK-A",
          parentId: "PLAN",
          title: "Create the backup",
          description: "Exercise project, source, history and workload rows",
          category: "backup",
          acceptance: "A checked standalone SQLite backup exists",
          inputId: "U-ORIGIN",
        },
        {
          op: "node.add",
          id: "TASK-B",
          parentId: "PLAN",
          title: "Restore the backup",
          description: "Exercise questions and later workload revocation",
          category: "restore",
          state: "blocked",
          acceptance: "The restored project can continue through the CLI",
          inputId: "U-ORIGIN",
          questionIds: ["Q-DECISION"],
        },
        {
          op: "workload.propose",
          id: "W-A",
          nodeId: "TASK-A",
          points: 3,
          rationale: "Synthetic accepted estimate",
        },
        { op: "workload.confirm", id: "W-A", inputId: "U-ORIGIN" },
      ]),
    );

    store.apply(
      batch(2, [
        {
          op: "input.add",
          id: "U-ANSWER",
          kind: "user",
          text: "Start the restore task.",
          source: "synthetic T-032 answer",
        },
        {
          op: "question.answer",
          id: "Q-DECISION",
          answerInputId: "U-ANSWER",
          decision: "Start after backup validation",
        },
        {
          op: "workload.propose",
          id: "W-B",
          nodeId: "TASK-B",
          points: 5,
          rationale: "Synthetic estimate that will later be revoked",
        },
        { op: "workload.confirm", id: "W-B", inputId: "U-ANSWER" },
        {
          op: "node.update",
          id: "TASK-B",
          patch: { state: "in_progress" },
        },
      ]),
    );

    store.apply(
      batch(3, [
        {
          op: "input.add",
          id: "U-REVOKE",
          kind: "user",
          text: "Revoke the old restore estimate.",
          source: "synthetic T-032 workload decision",
        },
        {
          op: "workload.revoke",
          id: "W-B",
          inputId: "U-REVOKE",
          reason: "The synthetic scope changed",
        },
        {
          op: "node.update",
          id: "TASK-B",
          patch: { state: "planned" },
        },
        {
          op: "project.update",
          patch: { name: "Synthetic backup source (rich)" },
        },
      ]),
    );
  } finally {
    store.close();
  }

  const runtime = new RuntimeStore(projectDatabasePath(project));
  try {
    const proposed = runtime.propose(runtimeCandidate());
    runtime.confirm({
      revision: proposed.revision,
      actor: "synthetic-user",
      evidence: "Synthetic confirmation retained by backup",
    });
  } finally {
    runtime.close();
  }

  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA application_id = 1347232562;
      PRAGMA user_version = 32;

      CREATE TABLE synthetic_extra (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER REFERENCES synthetic_extra(id),
        label TEXT NOT NULL UNIQUE,
        amount REAL,
        payload BLOB
      );

      CREATE TABLE synthetic_extra_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        extra_id INTEGER NOT NULL REFERENCES synthetic_extra(id),
        action TEXT NOT NULL
      );

      CREATE INDEX synthetic_extra_parent_idx
        ON synthetic_extra(parent_id, label);

      CREATE TRIGGER synthetic_extra_insert_audit
      AFTER INSERT ON synthetic_extra
      BEGIN
        INSERT INTO synthetic_extra_audit(extra_id, action)
        VALUES (NEW.id, 'inserted');
      END;

      CREATE VIEW synthetic_extra_view AS
      SELECT id, label, amount FROM synthetic_extra;
    `);
    const insert = db.prepare(`
      INSERT INTO synthetic_extra(id, parent_id, label, amount, payload)
      VALUES (?, ?, ?, ?, ?)
    `);
    insert.run(1, null, "root-row", 1.25, Buffer.from([0, 1, 2, 255]));
    insert.run(2, 1, "child-row", -0.5, Buffer.from("synthetic blob\0", "utf8"));
    const journal = db.prepare("PRAGMA journal_mode = DELETE").get();
    assert.equal(String(journal.journal_mode).toLowerCase(), "delete");
  } finally {
    db.close();
  }

  assertValidSqlite(projectDatabasePath(project));
  return projectMetadata(projectDatabasePath(project));
}

function richProject(t, prefix = "pm-backup-rich-") {
  const fixture = emptyProject(t, prefix);
  const meta = populateRichProject(fixture.project);
  return {
    ...fixture,
    dbPath: projectDatabasePath(fixture.project),
    meta,
  };
}

function basicProject(t, prefix = "pm-backup-basic-") {
  const fixture = emptyProject(t, prefix);
  ProjectStore.initialize(fixture.project, {
    name: "Synthetic project without optional extensions",
    objective: "Verify workload and runtime schemas are optional",
  });
  const dbPath = projectDatabasePath(fixture.project);
  assertValidSqlite(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const names = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name);
    assert.equal(names.some((name) => name.startsWith("pm_project_workload_")), false);
    assert.equal(names.some((name) => name.startsWith("pm_runtime_")), false);
  } finally {
    db.close();
  }
  return { ...fixture, dbPath, meta: projectMetadata(dbPath) };
}

function runNode(script, args, options = {}) {
  return spawnSync(
    process.execPath,
    [...(options.nodeArgs ?? []), script, ...args],
    {
      cwd: options.cwd ?? repositoryRoot,
      env: { ...process.env, ...(options.env ?? {}) },
      encoding: "utf8",
      timeout: options.timeout ?? 20_000,
    },
  );
}

function runBackupCli(args, options = {}) {
  return runNode(backupCliPath, args, options);
}

function runProjectCli(args, options = {}) {
  return runNode(projectCliPath, args, options);
}

function parseSingleJsonLine(text, label) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "", `${label}: expected one JSON line`);
  assert.equal(trimmed.split("\n").length, 1, `${label}: expected one line`);
  return JSON.parse(trimmed);
}

function exactKeys(value, expected, label) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected response fields`,
  );
}

function assertFailure(result, code, label = code) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, label);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(payload.error.code, code, `${label}: error code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  return payload;
}

function assertSuccess(result, keys, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  const payload = parseSingleJsonLine(result.stdout, label);
  if (keys !== undefined) exactKeys(payload, keys, label);
  return payload;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function fileMode(path) {
  return statSync(path).mode & 0o777;
}

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function firstColumn(row) {
  return row[Object.keys(row)[0]];
}

function normalizeSqliteValue(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { type: "blob", base64: Buffer.from(value).toString("base64") };
  }
  if (typeof value === "bigint") return { type: "bigint", value: String(value) };
  if (typeof value === "number" && Object.is(value, -0)) return { type: "number", value: "-0" };
  return value;
}

function canonicalRow(row) {
  return Object.fromEntries(
    Object.keys(row)
      .sort()
      .map((key) => [key, normalizeSqliteValue(row[key])]),
  );
}

function compareCanonical(a, b) {
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function logicalDatabase(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const schema = db
      .prepare(`
        SELECT type, name, tbl_name, sql
        FROM sqlite_schema
        ORDER BY type, name
      `)
      .all()
      .map(canonicalRow);
    const tableNames = db
      .prepare(`
        SELECT name FROM sqlite_schema
        WHERE type = 'table'
        ORDER BY name
      `)
      .all()
      .map(({ name }) => name);
    const tables = {};
    for (const name of tableNames) {
      tables[name] = db
        .prepare(`SELECT * FROM ${quoteIdentifier(name)}`)
        .all()
        .map(canonicalRow)
        .sort(compareCanonical);
    }
    return {
      schema,
      tables,
      pragmas: {
        applicationId: firstColumn(db.prepare("PRAGMA application_id").get()),
        userVersion: firstColumn(db.prepare("PRAGMA user_version").get()),
        encoding: firstColumn(db.prepare("PRAGMA encoding").get()),
      },
    };
  } finally {
    db.close();
  }
}

function sqliteHealth(path) {
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const integrity = db
      .prepare("PRAGMA integrity_check")
      .all()
      .map(firstColumn);
    const foreignKeys = db.prepare("PRAGMA foreign_key_check").all().map(canonicalRow);
    return { error: null, integrity, foreignKeys };
  } catch (error) {
    return { error, integrity: null, foreignKeys: null };
  } finally {
    try {
      db?.close();
    } catch {
      // Preserve the health result.
    }
  }
}

function assertValidSqlite(path) {
  const health = sqliteHealth(path);
  assert.equal(health.error, null, `${path}: SQLite could not read the fixture`);
  assert.deepEqual(health.integrity, ["ok"], `${path}: integrity_check`);
  assert.deepEqual(health.foreignKeys, [], `${path}: foreign_key_check`);
}

function assertDamagedSqlite(path) {
  const health = sqliteHealth(path);
  assert.ok(
    health.error !== null ||
      !Array.isArray(health.integrity) ||
      health.integrity.length !== 1 ||
      health.integrity[0] !== "ok",
    `${path}: intended damaged fixture is still valid SQLite`,
  );
}

function assertForeignKeyDamage(path) {
  const health = sqliteHealth(path);
  assert.equal(health.error, null, `${path}: foreign-key fixture is unreadable`);
  assert.deepEqual(health.integrity, ["ok"], `${path}: structural integrity`);
  assert.ok(health.foreignKeys.length > 0, `${path}: expected foreign-key damage`);
}

function vacuumInto(source, destination) {
  assert.equal(existsSync(destination), false, `${destination}: destination exists`);
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.prepare("VACUUM INTO ?").run(destination);
  } finally {
    db.close();
  }
  assertValidSqlite(destination);
  return destination;
}

function projectMetadata(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db
      .prepare(`
        SELECT project_id, name, objective, revision, created_at, updated_at
        FROM pm_project_meta WHERE id = 1
      `)
      .get();
    return {
      projectId: row.project_id,
      name: row.name,
      objective: row.objective,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  } finally {
    db.close();
  }
}

function assertBackupPayload(payload, expected) {
  exactKeys(
    payload,
    ["out", "projectId", "name", "revision", "bytes", "sha256", "gitIgnored"],
    "backup response",
  );
  assert.equal(resolve(expected.cwd, payload.out), resolve(expected.out));
  assert.equal(payload.projectId, expected.meta.projectId);
  assert.equal(payload.name, expected.meta.name);
  assert.equal(payload.revision, expected.meta.revision);
  assert.equal(payload.bytes, statSync(expected.out).size);
  assert.equal(payload.sha256, sha256(expected.out));
  assert.equal(payload.gitIgnored, expected.gitIgnored);
  assertPosixMode(fileMode(expected.out), 0o600);
}

function assertCheckPayload(payload, file, meta, cwd = repositoryRoot) {
  exactKeys(
    payload,
    ["file", "projectId", "name", "revision", "updatedAt", "bytes", "sha256"],
    "check response",
  );
  assert.equal(resolve(cwd, payload.file), resolve(file));
  assert.equal(payload.projectId, meta.projectId);
  assert.equal(payload.name, meta.name);
  assert.equal(payload.revision, meta.revision);
  assert.equal(payload.updatedAt, meta.updatedAt);
  assert.equal(payload.bytes, statSync(file).size);
  assert.equal(payload.sha256, sha256(file));
}

function stateBackupDirectory(projectId, root = testStateRoot) {
  return join(root, "backups", projectId);
}

function assertRestorePayload(payload, project, meta, previous) {
  exactKeys(
    payload,
    ["dbPath", "projectId", "name", "revision", "previous"],
    "restore response",
  );
  assert.equal(resolve(payload.dbPath), resolve(project, ".pm", "project.sqlite"));
  assert.equal(payload.projectId, meta.projectId);
  assert.equal(payload.name, meta.name);
  assert.equal(payload.revision, meta.revision);
  if (previous === null) {
    assert.equal(payload.previous, null);
  } else {
    exactKeys(
      payload.previous,
      ["dir", "revision", "location"],
      "restore.previous",
    );
    assert.equal(payload.previous.revision, previous.revision);
    assert.equal(payload.previous.location, "state");
    assert.equal(
      resolve(payload.previous.dir).startsWith(
        resolve(stateBackupDirectory(meta.projectId)),
      ),
      true,
    );
  }
}

function filesystemSnapshot(root) {
  if (!existsSync(root)) return null;
  const result = [];
  function visit(path) {
    const stat = lstatSync(path);
    const name = relative(root, path).split(sep).join("/") || ".";
    const common = { name, mode: stat.mode & 0o777 };
    if (stat.isSymbolicLink()) {
      result.push({ ...common, type: "symlink", target: readlinkSync(path) });
      return;
    }
    if (stat.isDirectory()) {
      result.push({ ...common, type: "directory" });
      for (const child of readdirSync(path).sort()) visit(join(path, child));
      return;
    }
    result.push({
      ...common,
      type: stat.isFile() ? "file" : "other",
      bytes: stat.isFile() ? readFileSync(path).toString("base64") : null,
    });
  }
  visit(root);
  return result;
}

function regularFiles(root) {
  if (!existsSync(root)) return [];
  return filesystemSnapshot(root)
    .filter((entry) => entry.type === "file")
    .map((entry) => entry.name)
    .sort();
}

function assertNoRestoreArtifacts(project) {
  const artifacts = filesystemSnapshot(project)
    .filter(
      (entry) => entry.name.startsWith(".pm/") && entry.type !== "directory",
    )
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(
    artifacts,
    [],
    `${project}: failed restore left a file-like artifact behind`,
  );
}

function utcSecond(date) {
  return date
    .toISOString()
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace(/\.\d{3}Z$/u, "Z");
}

async function leaveCommittedWalSidecars(project, expectedRevision) {
  const script = `
    import { DatabaseSync } from "node:sqlite";
    import { ProjectStore } from ${JSON.stringify(projectStoreUrl)};
    const dbPath = process.env.PM_DB_PATH;
    const mode = new DatabaseSync(dbPath);
    mode.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    mode.close();
    const store = new ProjectStore(process.env.PM_PROJECT);
    const result = store.apply(JSON.parse(process.env.PM_BATCH));
    process.send({ type: "ready", result, info: store.info() });
    // Keep the store reachable: garbage collection would close it and delete the WAL.
    setInterval(() => store, 1000);
  `;
  const change = batch(expectedRevision, [
    {
      op: "input.add",
      id: "O-WAL-ARCHIVE",
      kind: "observation",
      text: "Committed only in the synthetic WAL before replacement",
      source: "synthetic crashed writer",
    },
  ]);
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      PM_PROJECT: project,
      PM_DB_PATH: projectDatabasePath(project),
      PM_BATCH: JSON.stringify(change),
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const ready = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`WAL writer did not become ready: ${stderr}`));
    }, 10_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectReady(error);
    });
    child.on("message", (message) => {
      if (message?.type === "ready") {
        clearTimeout(timer);
        resolveReady(message);
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      rejectReady(
        new Error(`WAL writer exited before ready (${code}/${signal}): ${stderr}`),
      );
    });
  });

  const wal = `${projectDatabasePath(project)}-wal`;
  const shm = `${projectDatabasePath(project)}-shm`;
  assert.ok(statSync(wal).size > 0, "expected committed WAL content");
  assert.ok(statSync(shm).size > 0, "expected an active SHM file");
  const logical = logicalDatabase(projectDatabasePath(project));
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  assert.equal(existsSync(wal), true, "SIGKILL should leave the WAL sidecar");
  assert.equal(existsSync(shm), true, "SIGKILL should leave the SHM sidecar");
  return { info: ready.info, logical };
}

function assertExclusiveBusy(path, label) {
  const contender = new DatabaseSync(path);
  try {
    contender.exec("PRAGMA busy_timeout = 0");
    assert.throws(
      () => contender.exec("BEGIN EXCLUSIVE"),
      (error) => {
        assert.equal(error?.errcode, 5, `${label}: expected SQLITE_BUSY`);
        return true;
      },
      `${label}: a second SQLite writer unexpectedly acquired the lock`,
    );
  } finally {
    try {
      contender.exec("ROLLBACK");
    } catch {
      // BEGIN EXCLUSIVE did not start.
    }
    contender.close();
  }
}

async function startActiveWalWriter(project) {
  const dbPath = projectDatabasePath(project);
  const script = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.env.PM_DB_PATH);
    const mode = db.prepare("PRAGMA journal_mode = WAL").get();
    db.exec("PRAGMA wal_autocheckpoint = 0; PRAGMA foreign_keys = ON");
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE synthetic_extra SET amount = amount + 1 WHERE id = 1").run();
    db.exec("COMMIT");
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE synthetic_extra SET label = ? WHERE id = 2")
      .run("UNCOMMITTED-WAL-WRITER");
    process.send({ type: "ready", journalMode: mode.journal_mode });
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repositoryRoot,
    env: { ...process.env, PM_DB_PATH: dbPath },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const ready = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectReady(new Error(`active WAL writer did not become ready: ${stderr}`));
    }, 10_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectReady(error);
    });
    child.on("message", (message) => {
      if (message?.type === "ready") {
        clearTimeout(timer);
        resolveReady(message);
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      rejectReady(
        new Error(
          `active WAL writer exited before ready (${code}/${signal}): ${stderr}`,
        ),
      );
    });
  });
  return { child, dbPath, journalMode: ready.journalMode };
}

test("backup --help returns JSON without loading SQLite or emitting its warning", () => {
  const result = runBackupCli(["--help"], { nodeArgs: ["--trace-warnings"] });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseSingleJsonLine(result.stdout, "backup help");
  assert.equal(payload !== null && typeof payload === "object", true);
});

test("rollback-journal backup excludes an active writer and preserves every table logically", (t) => {
  const source = richProject(t, "pm-backup-rollback-");
  const committed = logicalDatabase(source.dbPath);
  const outputRoot = temporaryDirectory(t, "pm-backup-rollback-out-");
  mkdirSync(join(outputRoot, "out"));
  const out = join(outputRoot, "out", "rollback backup.sqlite");
  const writer = new DatabaseSync(source.dbPath);
  try {
    writer.exec("PRAGMA journal_mode = DELETE; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE");
    writer
      .prepare("UPDATE synthetic_extra SET label = ? WHERE id = 2")
      .run("UNCOMMITTED-ROLLBACK-WRITER");
    assert.ok(
      statSync(`${source.dbPath}-journal`).size > 0,
      "the fixture must have a real active rollback journal",
    );
    const control = join(outputRoot, "rollback-control.sqlite");
    vacuumInto(source.dbPath, control);
    assert.deepEqual(logicalDatabase(control), committed);
    rmSync(control);

    const result = runBackupCli(
      ["backup", "--project", source.project, "--out", join("out", "rollback backup.sqlite")],
      { cwd: outputRoot },
    );
    const payload = assertSuccess(
      result,
      ["out", "projectId", "name", "revision", "bytes", "sha256", "gitIgnored"],
      "rollback backup",
    );
    assertBackupPayload(payload, {
      cwd: outputRoot,
      out,
      meta: source.meta,
      gitIgnored: null,
    });
    assertValidSqlite(out);
    assert.deepEqual(logicalDatabase(out), committed);
    assert.deepEqual(readdirSync(dirname(out)).sort(), [basename(out)]);
  } finally {
    try {
      writer.exec("ROLLBACK");
    } finally {
      writer.close();
    }
  }
  assert.deepEqual(logicalDatabase(source.dbPath), committed);
});

test("WAL backup includes committed uncheckpointed frames while a concurrent writer stays uncommitted", (t) => {
  const source = richProject(t, "pm-backup-wal-");
  const pin = new DatabaseSync(source.dbPath);
  let concurrent;
  let committed;
  try {
    const mode = pin.prepare("PRAGMA journal_mode = WAL").get();
    assert.equal(String(mode.journal_mode).toLowerCase(), "wal");
    pin.exec("PRAGMA wal_autocheckpoint = 0; BEGIN");
    pin.prepare("SELECT revision FROM pm_project_meta WHERE id = 1").get();

    const writer = new ProjectStore(source.project);
    try {
      writer.apply(
        batch(source.meta.revision, [
          {
            op: "input.add",
            id: "O-WAL-COMMITTED",
            kind: "observation",
            text: "Committed into WAL and deliberately not checkpointed",
            source: "synthetic WAL fixture",
          },
        ]),
      );
    } finally {
      writer.close();
    }
    const committedMeta = projectMetadata(source.dbPath);
    committed = logicalDatabase(source.dbPath);
    assert.ok(statSync(`${source.dbPath}-wal`).size > 0, "expected uncheckpointed WAL frames");

    concurrent = new DatabaseSync(source.dbPath);
    concurrent.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    concurrent
      .prepare(`
        INSERT INTO synthetic_extra(id, parent_id, label, amount, payload)
        VALUES (99, 1, 'UNCOMMITTED-CONCURRENT-WRITER', 99, X'99')
      `)
      .run();

    const output = temporaryDirectory(t, "pm-backup-wal-out-");
    const control = join(output, "wal-control.sqlite");
    vacuumInto(source.dbPath, control);
    assert.deepEqual(logicalDatabase(control), committed);
    rmSync(control);
    const out = join(output, "wal.sqlite");
    const result = runBackupCli([
      "backup",
      "--project",
      source.project,
      "--out",
      out,
    ]);
    const payload = assertSuccess(
      result,
      ["out", "projectId", "name", "revision", "bytes", "sha256", "gitIgnored"],
      "WAL backup",
    );
    assertBackupPayload(payload, {
      cwd: repositoryRoot,
      out,
      meta: committedMeta,
      gitIgnored: null,
    });
    assertValidSqlite(out);
    assert.deepEqual(logicalDatabase(out), committed);
    assert.deepEqual(readdirSync(output), ["wal.sqlite"]);
  } finally {
    try {
      concurrent?.exec("ROLLBACK");
    } catch {
      // Cleanup after an assertion failure.
    }
    try {
      concurrent?.close();
    } catch {
      // Cleanup after an assertion failure.
    }
    try {
      pin.exec("ROLLBACK");
    } finally {
      pin.close();
    }
  }
  assert.deepEqual(logicalDatabase(source.dbPath), committed);
});

test("check and fresh restore preserve backup bytes, all tables, modes, and leave no temporary files", (t) => {
  const source = richProject(t, "pm-backup-check-restore-");
  const output = temporaryDirectory(t, "pm-backup-check-restore-out-");
  const backup = join(output, "checked.sqlite");
  const backedUp = assertSuccess(
    runBackupCli(["backup", "--project", source.project, "--out", backup]),
    ["out", "projectId", "name", "revision", "bytes", "sha256", "gitIgnored"],
    "create checked backup",
  );
  assertBackupPayload(backedUp, {
    cwd: repositoryRoot,
    out: backup,
    meta: source.meta,
    gitIgnored: null,
  });
  const expectedLogical = logicalDatabase(backup);
  const originalBytes = readFileSync(backup);

  const checked = assertSuccess(
    runBackupCli(["check", "--file", backup]),
    ["file", "projectId", "name", "revision", "updatedAt", "bytes", "sha256"],
    "check backup",
  );
  assertCheckPayload(checked, backup, source.meta);
  assert.deepEqual(readFileSync(backup), originalBytes);
  assert.deepEqual(readdirSync(output), ["checked.sqlite"]);

  const destination = emptyProject(t, "pm-backup-fresh-restore-");
  const restored = assertSuccess(
    runBackupCli(["restore", "--project", destination.project, "--file", backup]),
    ["dbPath", "projectId", "name", "revision", "previous"],
    "fresh restore",
  );
  assertRestorePayload(restored, destination.project, source.meta, null);
  const restoredPath = projectDatabasePath(destination.project);
  assertPosixMode(fileMode(restoredPath), 0o600);
  assertValidSqlite(restoredPath);
  assert.deepEqual(logicalDatabase(restoredPath), expectedLogical);
  assert.deepEqual(readFileSync(backup), originalBytes);
  assert.deepEqual(regularFiles(destination.project), [".pm/project.sqlite"]);

  const secondDestination = emptyProject(t, "pm-backup-second-fresh-restore-");
  const restoredAgain = assertSuccess(
    runBackupCli([
      "restore",
      "--project",
      secondDestination.project,
      "--file",
      backup,
    ]),
    ["dbPath", "projectId", "name", "revision", "previous"],
    "repeat fresh restore",
  );
  assertRestorePayload(restoredAgain, secondDestination.project, source.meta, null);
  assert.deepEqual(
    logicalDatabase(projectDatabasePath(secondDestination.project)),
    expectedLogical,
  );
  assert.deepEqual(readFileSync(backup), originalBytes);
  assert.deepEqual(regularFiles(secondDestination.project), [".pm/project.sqlite"]);
});

test("default backup accepts absent optional schemas, creates 0700 backups and a 0600 revisioned file", (t) => {
  const source = basicProject(t, "pm-backup-default-");
  const backups = stateBackupDirectory(source.meta.projectId);
  assert.equal(existsSync(backups), false);
  const payload = assertSuccess(
    runBackupCli(["backup", "--project", source.project]),
    ["out", "projectId", "name", "revision", "bytes", "sha256", "gitIgnored"],
    "default backup",
  );
  const out = resolve(payload.out);
  assert.equal(dirname(out), resolve(backups));
  assert.match(
    basename(out),
    new RegExp(`^\\d{8}T\\d{6}Z-r${source.meta.revision}\\.sqlite$`, "u"),
  );
  assertBackupPayload(payload, {
    cwd: repositoryRoot,
    out,
    meta: source.meta,
    gitIgnored: null,
  });
  assertPosixMode(fileMode(backups), 0o700);
  assert.deepEqual(readdirSync(backups), [basename(out)]);
  assertValidSqlite(out);
  assert.deepEqual(logicalDatabase(out), logicalDatabase(source.dbPath));
});

test("default-name collisions preserve existing bytes and select the first free -3 name", (t) => {
  const source = richProject(t, "pm-backup-collision-");
  const backups = stateBackupDirectory(source.meta.projectId);
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  chmodSync(backups, 0o700);
  const baseGuard = Buffer.from("existing base backup must not change");
  const secondGuard = Buffer.from("existing -2 backup must not change");
  const start = Date.now() - 10_000;
  const expectedNames = new Set();
  for (let offset = 0; offset <= 130; offset += 1) {
    const stamp = utcSecond(new Date(start + offset * 1000));
    const stem = `${stamp}-r${source.meta.revision}`;
    const base = `${stem}.sqlite`;
    const second = `${stem}-2.sqlite`;
    writeFileSync(join(backups, base), baseGuard);
    writeFileSync(join(backups, second), secondGuard);
    expectedNames.add(base);
    expectedNames.add(second);
  }

  const payload = assertSuccess(
    runBackupCli(["backup", "--project", source.project]),
    ["out", "projectId", "name", "revision", "bytes", "sha256", "gitIgnored"],
    "colliding default backup",
  );
  const out = resolve(payload.out);
  assert.equal(dirname(out), resolve(backups));
  const match = /^(\d{8}T\d{6}Z-r\d+)-3\.sqlite$/u.exec(basename(out));
  assert.ok(match, `expected a -3 collision name, received ${basename(out)}`);
  assert.deepEqual(readFileSync(join(backups, `${match[1]}.sqlite`)), baseGuard);
  assert.deepEqual(readFileSync(join(backups, `${match[1]}-2.sqlite`)), secondGuard);
  expectedNames.add(basename(out));
  assert.deepEqual(readdirSync(backups).sort(), [...expectedNames].sort());
  assertBackupPayload(payload, {
    cwd: repositoryRoot,
    out,
    meta: source.meta,
    gitIgnored: null,
  });
});

test("gitIgnored distinguishes visible and ignored default backup paths without network or commits", (t) => {
  const root = temporaryDirectory(t, "pm-backup-git-ignore-");
  const home = join(root, "home");
  const repository = join(root, "repository");
  mkdirSync(home);
  mkdirSync(repository);
  const gitEnvironment = {
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "empty-gitconfig"),
  };
  writeFileSync(gitEnvironment.GIT_CONFIG_GLOBAL, "");
  const initialized = spawnSync("git", ["init", "-q", repository], {
    encoding: "utf8",
    env: { ...process.env, ...gitEnvironment },
  });
  assert.equal(initialized.status, 0, initialized.stderr);

  const project = join(repository, "project");
  mkdirSync(project);
  const meta = populateRichProject(project);
  const projectStateRoot = join(project, ".pm", "state");
  const visible = assertSuccess(
    runBackupCli(["backup", "--project", project], {
      env: { ...gitEnvironment, PM_SKILL_STATE_DIR: projectStateRoot },
    }),
    ["out", "projectId", "name", "revision", "bytes", "sha256", "gitIgnored"],
    "visible Git backup",
  );
  assert.equal(visible.gitIgnored, false);
  assertBackupPayload(visible, {
    cwd: repositoryRoot,
    out: resolve(visible.out),
    meta,
    gitIgnored: false,
  });

  writeFileSync(join(repository, ".gitignore"), "project/.pm/\n");
  const ignored = assertSuccess(
    runBackupCli(["backup", "--project", project], {
      env: { ...gitEnvironment, PM_SKILL_STATE_DIR: projectStateRoot },
    }),
    ["out", "projectId", "name", "revision", "bytes", "sha256", "gitIgnored"],
    "ignored Git backup",
  );
  assert.equal(ignored.gitIgnored, true);
  assertBackupPayload(ignored, {
    cwd: repositoryRoot,
    out: resolve(ignored.out),
    meta,
    gitIgnored: true,
  });
});

test("gitIgnored is not affected by inherited GIT_DIR, GIT_WORK_TREE, or excludes configuration", (t) => {
  const root = temporaryDirectory(t, "pm-backup-git-environment-");
  const home = join(root, "home");
  const repository = join(root, "repository");
  const decoy = join(root, "decoy");
  mkdirSync(home);
  mkdirSync(repository);
  mkdirSync(decoy);
  const cleanEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  Object.assign(cleanEnvironment, {
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "empty-gitconfig"),
  });
  writeFileSync(cleanEnvironment.GIT_CONFIG_GLOBAL, "");
  for (const directory of [repository, decoy]) {
    const initialized = spawnSync("git", ["init", "-q", directory], {
      encoding: "utf8",
      env: cleanEnvironment,
    });
    assert.equal(initialized.status, 0, initialized.stderr);
  }

  const project = join(repository, "project");
  mkdirSync(project);
  const meta = populateRichProject(project);
  const excludes = join(root, "injected-excludes");
  writeFileSync(excludes, "project/.pm/\n");
  const poisonedEnvironment = {
    ...cleanEnvironment,
    GIT_DIR: join(decoy, ".git"),
    GIT_WORK_TREE: decoy,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.excludesFile",
    GIT_CONFIG_VALUE_0: excludes,
  };

  const injected = spawnSync(
    "git",
    [
      "-C",
      repository,
      "check-ignore",
      "--no-index",
      "-q",
      "--",
      "project/.pm/backups/probe.sqlite",
    ],
    {
      encoding: "utf8",
      env: {
        ...cleanEnvironment,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.excludesFile",
        GIT_CONFIG_VALUE_0: excludes,
      },
    },
  );
  assert.equal(injected.status, 0, "injected excludes fixture must ignore the path");
  const redirected = spawnSync(
    "git",
    ["-C", repository, "rev-parse", "--show-toplevel"],
    { encoding: "utf8", env: poisonedEnvironment },
  );
  assert.equal(redirected.status, 0, redirected.stderr);
  // Windows 临时路径可能是 8.3 短名；比较真实长路径
  assert.equal(realpathSync.native(resolve(redirected.stdout.trim())), realpathSync.native(resolve(decoy)));

  const payload = assertSuccess(
    runBackupCli(["backup", "--project", project], {
      env: {
        ...poisonedEnvironment,
        PM_SKILL_STATE_DIR: join(project, ".pm", "state"),
      },
    }),
    ["out", "projectId", "name", "revision", "bytes", "sha256", "gitIgnored"],
    "Git environment-isolated backup",
  );
  assertBackupPayload(payload, {
    cwd: repositoryRoot,
    out: resolve(payload.out),
    meta,
    gitIgnored: false,
  });
});

test("explicit output never overwrites files or symlinks and never creates a missing parent", (t) => {
  const source = richProject(t, "pm-backup-no-overwrite-");
  const output = temporaryDirectory(t, "pm-backup-no-overwrite-out-");
  const ordinary = join(output, "ordinary.sqlite");
  const ordinaryBytes = Buffer.from("user-owned output bytes");
  writeFileSync(ordinary, ordinaryBytes);
  chmodSync(ordinary, 0o640);
  assertFailure(
    runBackupCli(["backup", "--project", source.project, "--out", ordinary]),
    "OUTPUT_EXISTS",
    "existing output",
  );
  assert.deepEqual(readFileSync(ordinary), ordinaryBytes);
  assertPosixMode(fileMode(ordinary), 0o640);

  const referent = join(output, "referent.sqlite");
  const referentBytes = Buffer.from("symlink referent must not change");
  writeFileSync(referent, referentBytes);
  const symbolic = join(output, "symbolic.sqlite");
  symlinkSync(referent, symbolic);
  assertFailure(
    runBackupCli(["backup", "--project", source.project, "--out", symbolic]),
    "OUTPUT_EXISTS",
    "symlink output",
  );
  assert.equal(lstatSync(symbolic).isSymbolicLink(), true);
  assert.deepEqual(readFileSync(referent), referentBytes);

  const missing = join(output, "missing", "backup.sqlite");
  assertFailure(
    runBackupCli(["backup", "--project", source.project, "--out", missing]),
    "INVALID_ARGUMENT",
    "missing output parent",
  );
  assert.equal(existsSync(dirname(missing)), false);
  assert.deepEqual(readdirSync(output).sort(), [
    "ordinary.sqlite",
    "referent.sqlite",
    "symbolic.sqlite",
  ]);
});

test("check and restore reject missing paths, directories, and backup symlinks as INVALID_ARGUMENT", (t) => {
  const source = richProject(t, "pm-backup-input-types-");
  const fixtures = temporaryDirectory(t, "pm-backup-input-types-files-");
  const valid = vacuumInto(source.dbPath, join(fixtures, "valid.sqlite"));
  const directory = join(fixtures, "directory.sqlite");
  mkdirSync(directory);
  const symbolic = join(fixtures, "symbolic.sqlite");
  symlinkSync(valid, symbolic);
  const missing = join(fixtures, "missing.sqlite");
  const referentBytes = readFileSync(valid);

  for (const [label, file] of [
    ["missing", missing],
    ["directory", directory],
    ["symlink", symbolic],
  ]) {
    assertFailure(
      runBackupCli(["check", "--file", file]),
      "INVALID_ARGUMENT",
      `check ${label}`,
    );
    const destination = emptyProject(t, `pm-backup-input-${label}-`);
    assertFailure(
      runBackupCli(["restore", "--project", destination.project, "--file", file]),
      "INVALID_ARGUMENT",
      `restore ${label}`,
    );
    assertNoRestoreArtifacts(destination.project);
  }
  assert.deepEqual(readFileSync(valid), referentBytes);
  assert.equal(lstatSync(symbolic).isSymbolicLink(), true);
  assert.deepEqual(readdirSync(fixtures).sort(), [
    "directory.sqlite",
    "symbolic.sqlite",
    "valid.sqlite",
  ]);
});

test("truncated, corrupted, and non-SQLite files are verified as bad by SQLite and rejected without artifacts", (t) => {
  const source = richProject(t, "pm-backup-malformed-");
  const fixtures = temporaryDirectory(t, "pm-backup-malformed-files-");
  const baseline = vacuumInto(source.dbPath, join(fixtures, "baseline.sqlite"));
  const baselineBytes = readFileSync(baseline);

  const truncated = join(fixtures, "truncated.sqlite");
  writeFileSync(truncated, baselineBytes.subarray(0, baselineBytes.length - 257));
  assertDamagedSqlite(truncated);

  const corrupted = join(fixtures, "corrupted.sqlite");
  const corruptedBytes = Buffer.from(baselineBytes);
  corruptedBytes.fill(0xa5, 100, Math.min(corruptedBytes.length, 4096));
  writeFileSync(corrupted, corruptedBytes);
  assertDamagedSqlite(corrupted);

  const nonSqlite = join(fixtures, "not-sqlite.sqlite");
  writeFileSync(nonSqlite, Buffer.from("this is deliberately not a SQLite database\0"));
  assertDamagedSqlite(nonSqlite);

  for (const [label, file] of [
    ["truncated", truncated],
    ["corrupted", corrupted],
    ["non-SQLite", nonSqlite],
  ]) {
    const before = readFileSync(file);
    const names = readdirSync(fixtures).sort();
    assertFailure(
      runBackupCli(["check", "--file", file]),
      "INVALID_BACKUP",
      `check ${label}`,
    );
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(readdirSync(fixtures).sort(), names);

    const destination = emptyProject(t, `pm-backup-malformed-${label.replace(/[^a-z]/giu, "-")}-`);
    assertFailure(
      runBackupCli(["restore", "--project", destination.project, "--file", file]),
      "INVALID_BACKUP",
      `restore ${label}`,
    );
    assertNoRestoreArtifacts(destination.project);
    assert.deepEqual(readFileSync(file), before);
  }
});

test("valid SQLite without an initialized project is NOT_INITIALIZED for backup, check, and restore", (t) => {
  const root = temporaryDirectory(t, "pm-backup-uninitialized-");
  const file = join(root, "uninitialized.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE unrelated(value TEXT NOT NULL); INSERT INTO unrelated VALUES ('keep')");
  db.close();
  assertValidSqlite(file);
  const original = readFileSync(file);

  assertFailure(
    runBackupCli(["check", "--file", file]),
    "NOT_INITIALIZED",
    "check uninitialized SQLite",
  );
  const destination = emptyProject(t, "pm-backup-uninitialized-restore-");
  assertFailure(
    runBackupCli(["restore", "--project", destination.project, "--file", file]),
    "NOT_INITIALIZED",
    "restore uninitialized SQLite",
  );
  assertNoRestoreArtifacts(destination.project);

  const source = emptyProject(t, "pm-backup-uninitialized-source-");
  mkdirSync(join(source.project, ".pm"));
  copyFileSync(file, projectDatabasePath(source.project));
  const output = join(root, "must-not-appear.sqlite");
  assertFailure(
    runBackupCli(["backup", "--project", source.project, "--out", output]),
    "NOT_INITIALIZED",
    "backup uninitialized SQLite",
  );
  assert.equal(existsSync(output), false);
  assert.deepEqual(readFileSync(file), original);
  assert.deepEqual(readFileSync(projectDatabasePath(source.project)), original);
});

test("future project, workload, and runtime schema versions are rejected by all three commands without mutation", (t) => {
  const source = richProject(t, "pm-backup-future-schema-");
  const root = temporaryDirectory(t, "pm-backup-future-schema-files-");
  const cases = [
    ["project", "pm_project_schema"],
    ["workload", "pm_project_workload_schema"],
    ["runtime", "pm_runtime_schema"],
  ];

  for (const [label, table] of cases) {
    const file = vacuumInto(source.dbPath, join(root, `${label}.sqlite`));
    const db = new DatabaseSync(file);
    db.prepare(`UPDATE ${quoteIdentifier(table)} SET version = 99 WHERE id = 1`).run();
    db.close();
    assertValidSqlite(file);
    const original = readFileSync(file);

    assertFailure(
      runBackupCli(["check", "--file", file]),
      "UNSUPPORTED_SCHEMA_VERSION",
      `check future ${label}`,
    );
    const destination = emptyProject(t, `pm-backup-future-${label}-restore-`);
    assertFailure(
      runBackupCli(["restore", "--project", destination.project, "--file", file]),
      "UNSUPPORTED_SCHEMA_VERSION",
      `restore future ${label}`,
    );
    assertNoRestoreArtifacts(destination.project);

    const project = emptyProject(t, `pm-backup-future-${label}-source-`);
    mkdirSync(join(project.project, ".pm"));
    copyFileSync(file, projectDatabasePath(project.project));
    const out = join(root, `${label}-must-not-appear.sqlite`);
    assertFailure(
      runBackupCli(["backup", "--project", project.project, "--out", out]),
      "UNSUPPORTED_SCHEMA_VERSION",
      `backup future ${label}`,
    );
    assert.equal(existsSync(out), false);
    assert.deepEqual(readFileSync(file), original);
    assert.deepEqual(readFileSync(projectDatabasePath(project.project)), original);
  }
});

test("foreign-key damage remains structurally readable but is INVALID_BACKUP for backup, check, and restore", (t) => {
  const source = richProject(t, "pm-backup-foreign-key-");
  const root = temporaryDirectory(t, "pm-backup-foreign-key-files-");
  const file = vacuumInto(source.dbPath, join(root, "foreign-key-damaged.sqlite"));
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare(
      "UPDATE pm_project_facts SET input_id = 'MISSING-INPUT' WHERE key = 'fact.confirmed'",
    ).run();
  } finally {
    db.close();
  }
  assertForeignKeyDamage(file);
  const original = readFileSync(file);

  assertFailure(
    runBackupCli(["check", "--file", file]),
    "INVALID_BACKUP",
    "check foreign-key damage",
  );
  const destination = emptyProject(t, "pm-backup-foreign-key-restore-");
  assertFailure(
    runBackupCli(["restore", "--project", destination.project, "--file", file]),
    "INVALID_BACKUP",
    "restore foreign-key damage",
  );
  assertNoRestoreArtifacts(destination.project);

  const project = emptyProject(t, "pm-backup-foreign-key-source-");
  mkdirSync(join(project.project, ".pm"));
  copyFileSync(file, projectDatabasePath(project.project));
  const out = join(root, "foreign-key-must-not-appear.sqlite");
  assertFailure(
    runBackupCli(["backup", "--project", project.project, "--out", out]),
    "INVALID_BACKUP",
    "backup foreign-key damage",
  );
  assert.equal(existsSync(out), false);
  assert.deepEqual(readFileSync(file), original);
});

test("nonempty backup -wal and -journal sidecars are rejected and neither check nor restore changes any byte", (t) => {
  const source = richProject(t, "pm-backup-sidecar-input-");
  const fixtures = temporaryDirectory(t, "pm-backup-sidecar-input-files-");
  const cases = [
    ["wal", "-wal"],
    ["journal", "-journal"],
  ];
  for (const [label, suffix] of cases) {
    const file = vacuumInto(source.dbPath, join(fixtures, `${label}.sqlite`));
    const sidecar = `${file}${suffix}`;
    writeFileSync(sidecar, Buffer.from(`nonempty synthetic ${label} sidecar`));
    const before = filesystemSnapshot(fixtures);
    const backupBytes = readFileSync(file);

    assertFailure(
      runBackupCli(["check", "--file", file]),
      "INVALID_BACKUP",
      `check backup with ${label}`,
    );
    const destination = emptyProject(t, `pm-backup-sidecar-${label}-restore-`);
    assertFailure(
      runBackupCli(["restore", "--project", destination.project, "--file", file]),
      "INVALID_BACKUP",
      `restore backup with ${label}`,
    );
    assertNoRestoreArtifacts(destination.project);
    assert.deepEqual(readFileSync(file), backupBytes);
    assert.deepEqual(filesystemSnapshot(fixtures), before);
  }
});

test("restore without --replace treats a main file or any lone sidecar as initialized and never overwrites", (t) => {
  const source = richProject(t, "pm-backup-already-initialized-");
  const root = temporaryDirectory(t, "pm-backup-already-initialized-files-");
  const backup = vacuumInto(source.dbPath, join(root, "valid-backup.sqlite"));
  const backupBytes = readFileSync(backup);
  const cases = [
    ["readable-main", "project.sqlite", backupBytes],
    ["damaged-main", "project.sqlite", Buffer.from("damaged existing database")],
    ["wal-only", "project.sqlite-wal", Buffer.from("leftover WAL only")],
    ["shm-only", "project.sqlite-shm", Buffer.from("leftover SHM only")],
    ["journal-only", "project.sqlite-journal", Buffer.from("leftover journal only")],
  ];

  for (const [label, name, bytes] of cases) {
    const target = emptyProject(t, `pm-backup-existing-${label}-`);
    mkdirSync(join(target.project, ".pm"));
    writeFileSync(join(target.project, ".pm", name), bytes);
    const before = filesystemSnapshot(target.project);
    assertFailure(
      runBackupCli(["restore", "--project", target.project, "--file", backup]),
      "ALREADY_INITIALIZED",
      `restore over ${label}`,
    );
    assert.deepEqual(filesystemSnapshot(target.project), before);
    assert.deepEqual(readFileSync(backup), backupBytes);
  }
});

test("--replace moves a readable same-project WAL group byte-for-byte and restores the older snapshot", { timeout: 30_000 }, async (t) => {
  const source = richProject(t, "pm-backup-replace-readable-source-");
  const root = temporaryDirectory(t, "pm-backup-replace-readable-files-");
  const backup = vacuumInto(source.dbPath, join(root, "same-project.sqlite"));
  const backupBytes = readFileSync(backup);
  const backupLogical = logicalDatabase(backup);

  const target = emptyProject(t, "pm-backup-replace-readable-target-");
  mkdirSync(join(target.project, ".pm"));
  copyFileSync(backup, projectDatabasePath(target.project));
  const crashed = await leaveCommittedWalSidecars(target.project, source.meta.revision);
  assert.equal(crashed.info.revision, source.meta.revision + 1);
  const groupNames = ["project.sqlite", "project.sqlite-wal", "project.sqlite-shm"];
  const oldGroup = new Map(
    groupNames.map((name) => {
      const path = join(target.project, ".pm", name);
      return [
        name,
        {
          bytes: name === "project.sqlite-shm" ? null : readFileSync(path),
          mode: fileMode(path),
        },
      ];
    }),
  );

  const payload = assertSuccess(
    runBackupCli([
      "restore",
      "--project",
      target.project,
      "--file",
      backup,
      "--replace",
    ]),
    ["dbPath", "projectId", "name", "revision", "previous"],
    "replace readable project",
  );
  assertRestorePayload(payload, target.project, source.meta, {
    revision: crashed.info.revision,
  });
  const previousDir = resolve(payload.previous.dir);
  assertPosixMode(fileMode(previousDir), 0o700);
  assert.deepEqual(readdirSync(previousDir).sort(), [...groupNames].sort());
  for (const [name, expected] of oldGroup) {
    const moved = join(previousDir, name);
    assert.equal(statSync(moved).isFile(), true, `${name}: moved file`);
    if (expected.bytes !== null) {
      assert.deepEqual(readFileSync(moved), expected.bytes, `${name}: moved bytes`);
    }
    if (POSIX_MODES) assert.equal(fileMode(moved), expected.mode, `${name}: moved mode`);
  }
  assert.deepEqual(regularFiles(target.project), [".pm/project.sqlite"]);
  assert.deepEqual(logicalDatabase(join(previousDir, "project.sqlite")), crashed.logical);

  const restoredPath = projectDatabasePath(target.project);
  assertPosixMode(fileMode(restoredPath), 0o600);
  assert.deepEqual(logicalDatabase(restoredPath), backupLogical);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    assert.equal(existsSync(`${restoredPath}${suffix}`), false, `new database left ${suffix}`);
  }
  assert.deepEqual(readFileSync(backup), backupBytes);
});

test("--replace accepts an unreadable database, archives every sidecar, reports revision null, and restores 0600", (t) => {
  const source = richProject(t, "pm-backup-replace-damaged-source-");
  const root = temporaryDirectory(t, "pm-backup-replace-damaged-files-");
  const backup = vacuumInto(source.dbPath, join(root, "valid.sqlite"));
  const backupBytes = readFileSync(backup);
  const expectedLogical = logicalDatabase(backup);
  const target = emptyProject(t, "pm-backup-replace-damaged-target-");
  const pm = join(target.project, ".pm");
  mkdirSync(pm);
  const damaged = {
    "project.sqlite": Buffer.from("not a readable database"),
    "project.sqlite-wal": Buffer.from("leftover wal bytes"),
    "project.sqlite-shm": Buffer.from("leftover shm bytes"),
    "project.sqlite-journal": Buffer.from("leftover journal bytes"),
  };
  const oldModes = {
    "project.sqlite": 0o640,
    "project.sqlite-wal": 0o604,
    "project.sqlite-shm": 0o620,
    "project.sqlite-journal": 0o600,
  };
  for (const [name, bytes] of Object.entries(damaged)) {
    const path = join(pm, name);
    writeFileSync(path, bytes);
    chmodSync(path, oldModes[name]);
  }

  const payload = assertSuccess(
    runBackupCli([
      "restore",
      "--project",
      target.project,
      "--file",
      backup,
      "--replace",
    ]),
    ["dbPath", "projectId", "name", "revision", "previous"],
    "replace damaged project",
  );
  assertRestorePayload(payload, target.project, source.meta, { revision: null });
  const previousDir = resolve(payload.previous.dir);
  assertPosixMode(fileMode(dirname(previousDir)), 0o700);
  assertPosixMode(fileMode(previousDir), 0o700);
  assert.deepEqual(readdirSync(previousDir).sort(), Object.keys(damaged).sort());
  for (const [name, bytes] of Object.entries(damaged)) {
    assert.deepEqual(readFileSync(join(previousDir, name)), bytes);
    if (POSIX_MODES) assert.equal(fileMode(join(previousDir, name)), oldModes[name]);
  }

  const restoredPath = projectDatabasePath(target.project);
  assertPosixMode(fileMode(restoredPath), 0o600);
  assertValidSqlite(restoredPath);
  assert.deepEqual(logicalDatabase(restoredPath), expectedLogical);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    assert.equal(existsSync(`${restoredPath}${suffix}`), false);
  }
  assert.deepEqual(readFileSync(backup), backupBytes);
  assert.deepEqual(regularFiles(target.project), [".pm/project.sqlite"]);
});

test("--replace refuses a different readable project and removes its validated temporary copy", (t) => {
  const source = richProject(t, "pm-backup-mismatch-source-");
  const target = richProject(t, "pm-backup-mismatch-target-");
  assert.notEqual(source.meta.projectId, target.meta.projectId);
  const root = temporaryDirectory(t, "pm-backup-mismatch-files-");
  const backup = vacuumInto(source.dbPath, join(root, "source.sqlite"));
  const backupBytes = readFileSync(backup);
  const targetBefore = filesystemSnapshot(target.project);
  const targetLogical = logicalDatabase(target.dbPath);

  assertFailure(
    runBackupCli([
      "restore",
      "--project",
      target.project,
      "--file",
      backup,
      "--replace",
    ]),
    "PROJECT_MISMATCH",
    "replace different project",
  );
  assert.deepEqual(filesystemSnapshot(target.project), targetBefore);
  assert.deepEqual(logicalDatabase(target.dbPath), targetLogical);
  assert.deepEqual(readFileSync(backup), backupBytes);
});

test("active backup and replacement locks return BUSY without outputs, archives, or temporary files", { timeout: 35_000 }, async (t) => {
  const source = richProject(t, "pm-backup-busy-source-");
  const root = temporaryDirectory(t, "pm-backup-busy-files-");
  const out = join(root, "must-not-appear.sqlite");
  const sourceLogical = logicalDatabase(source.dbPath);
  const sourceLock = new DatabaseSync(source.dbPath);
  try {
    sourceLock.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
    assertExclusiveBusy(source.dbPath, "exclusive backup fixture");
    assertFailure(
      runBackupCli(
        ["backup", "--project", source.project, "--out", out],
        { timeout: 10_000 },
      ),
      "BUSY",
      "locked source backup",
    );
    assert.equal(existsSync(out), false);
    assert.deepEqual(readdirSync(root), []);
  } finally {
    sourceLock.exec("ROLLBACK");
    sourceLock.close();
  }
  assert.deepEqual(logicalDatabase(source.dbPath), sourceLogical);

  const backup = vacuumInto(source.dbPath, join(root, "valid.sqlite"));
  const backupBytes = readFileSync(backup);
  const target = emptyProject(t, "pm-backup-busy-target-");
  const targetPm = join(target.project, ".pm");
  mkdirSync(targetPm);
  const targetDbPath = projectDatabasePath(target.project);
  copyFileSync(backup, targetDbPath);
  const targetLock = new DatabaseSync(targetDbPath);
  let targetBefore;
  try {
    const mode = targetLock.prepare("PRAGMA journal_mode = DELETE").get();
    assert.equal(String(mode.journal_mode).toLowerCase(), "delete");
    targetBefore = filesystemSnapshot(target.project);
    targetLock.exec("BEGIN IMMEDIATE");
    assertExclusiveBusy(targetDbPath, "rollback replacement fixture");
    assertFailure(
      runBackupCli(
        [
          "restore",
          "--project",
          target.project,
          "--file",
          backup,
          "--replace",
        ],
        { timeout: 10_000 },
      ),
      "BUSY",
      "locked replacement",
    );
  } finally {
    targetLock.exec("ROLLBACK");
    targetLock.close();
  }
  assert.deepEqual(filesystemSnapshot(target.project), targetBefore);
  assert.deepEqual(readFileSync(backup), backupBytes);

  const walTarget = emptyProject(t, "pm-backup-busy-wal-target-");
  const walPm = join(walTarget.project, ".pm");
  mkdirSync(walPm);
  const walDbPath = projectDatabasePath(walTarget.project);
  copyFileSync(backup, walDbPath);
  const activeWriter = await startActiveWalWriter(walTarget.project);
  try {
    assert.equal(String(activeWriter.journalMode).toLowerCase(), "wal");
    const walPath = `${walDbPath}-wal`;
    const shmPath = `${walDbPath}-shm`;
    assert.ok(statSync(walPath).size > 0, "active writer fixture needs WAL bytes");
    assert.ok(statSync(shmPath).size > 0, "active writer fixture needs SHM bytes");
    assertExclusiveBusy(walDbPath, "cross-process WAL replacement fixture");
    const expectedNames = [
      "project.sqlite",
      "project.sqlite-shm",
      "project.sqlite-wal",
    ];
    assert.deepEqual(readdirSync(walPm).sort(), expectedNames);
    assert.equal(existsSync(join(walPm, "backups")), false);
    const mainBefore = readFileSync(walDbPath);
    const walBefore = readFileSync(walPath);

    assertFailure(
      runBackupCli(
        [
          "restore",
          "--project",
          walTarget.project,
          "--file",
          backup,
          "--replace",
        ],
        { timeout: 10_000 },
      ),
      "BUSY",
      "cross-process WAL replacement",
    );
    assert.deepEqual(readdirSync(walPm).sort(), expectedNames);
    assert.equal(existsSync(join(walPm, "backups")), false);
    assert.deepEqual(readFileSync(walDbPath), mainBefore);
    assert.deepEqual(readFileSync(walPath), walBefore);
    assert.deepEqual(readFileSync(backup), backupBytes);
  } finally {
    if (activeWriter.child.exitCode === null && activeWriter.child.signalCode === null) {
      const exited = once(activeWriter.child, "exit");
      activeWriter.child.kill("SIGKILL");
      await exited;
    }
  }
});

test("metadata and database symbolic links are INVALID_ARGUMENT and their referents stay untouched", (t) => {
  const source = richProject(t, "pm-backup-symlink-source-");
  const root = temporaryDirectory(t, "pm-backup-symlink-files-");
  const backup = vacuumInto(source.dbPath, join(root, "valid.sqlite"));
  const backupBytes = readFileSync(backup);

  const pmLinkTarget = join(root, "external-pm");
  mkdirSync(pmLinkTarget);
  const pmLinked = emptyProject(t, "pm-backup-pm-link-");
  symlinkSync(pmLinkTarget, join(pmLinked.project, ".pm"), "dir");
  assertFailure(
    runBackupCli(["restore", "--project", pmLinked.project, "--file", backup]),
    "INVALID_ARGUMENT",
    "symbolic .pm",
  );
  assert.deepEqual(readdirSync(pmLinkTarget), []);

  const backupsLinked = emptyProject(t, "pm-backup-backups-link-");
  mkdirSync(join(backupsLinked.project, ".pm"));
  copyFileSync(backup, projectDatabasePath(backupsLinked.project));
  const externalBackups = join(root, "external-backups");
  mkdirSync(externalBackups);
  const stateBackups = stateBackupDirectory(source.meta.projectId);
  rmSync(stateBackups, { recursive: true, force: true });
  mkdirSync(dirname(stateBackups), { recursive: true });
  symlinkSync(externalBackups, stateBackups, "dir");
  assertFailure(
    runBackupCli(["backup", "--project", backupsLinked.project]),
    "INVALID_ARGUMENT",
    "symbolic backups directory",
  );
  assertFailure(
    runBackupCli([
      "restore",
      "--project",
      backupsLinked.project,
      "--file",
      backup,
      "--replace",
    ]),
    "INVALID_ARGUMENT",
    "replace through symbolic backups directory",
  );
  assert.deepEqual(readdirSync(externalBackups), []);

  const databaseLinked = emptyProject(t, "pm-backup-database-link-");
  mkdirSync(join(databaseLinked.project, ".pm"));
  const databaseLinkPath = projectDatabasePath(databaseLinked.project);
  symlinkSync(backup, databaseLinkPath);
  assertFailure(
    runBackupCli(["backup", "--project", databaseLinked.project]),
    "INVALID_ARGUMENT",
    "symbolic project database",
  );
  assert.equal(lstatSync(databaseLinkPath).isSymbolicLink(), true);
  assert.deepEqual(readFileSync(backup), backupBytes);
});

test("a full loss drill deletes the database, restores it, and continues through project-cli apply", (t) => {
  const source = richProject(t, "pm-backup-loss-drill-");
  const root = temporaryDirectory(t, "pm-backup-loss-drill-files-");
  const backup = join(root, "loss-drill.sqlite");
  const payload = assertSuccess(
    runBackupCli(["backup", "--project", source.project, "--out", backup]),
    ["out", "projectId", "name", "revision", "bytes", "sha256", "gitIgnored"],
    "loss-drill backup",
  );
  assertBackupPayload(payload, {
    cwd: repositoryRoot,
    out: backup,
    meta: source.meta,
    gitIgnored: null,
  });
  const expectedLogical = logicalDatabase(backup);
  const backupBytes = readFileSync(backup);

  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    rmSync(`${source.dbPath}${suffix}`, { force: true });
  }
  assert.equal(existsSync(source.dbPath), false);

  const restored = assertSuccess(
    runBackupCli(["restore", "--project", source.project, "--file", backup]),
    ["dbPath", "projectId", "name", "revision", "previous"],
    "loss-drill restore",
  );
  assertRestorePayload(restored, source.project, source.meta, null);
  assert.deepEqual(logicalDatabase(source.dbPath), expectedLogical);
  assert.deepEqual(readFileSync(backup), backupBytes);

  const info = assertSuccess(
    runProjectCli(["info", "--project", source.project]),
    ["id", "name", "objective", "revision", "createdAt", "updatedAt", "dbPath"],
    "project CLI after restore",
  );
  assert.equal(info.id, source.meta.projectId);
  assert.equal(info.revision, source.meta.revision);
  const tree = assertSuccess(
    runProjectCli(["tree", "--project", source.project]),
    undefined,
    "tree after restore",
  );
  assert.equal(Array.isArray(tree), true);
  assert.equal(tree[0].id, "PLAN");

  const changeFile = join(root, "continue.json");
  writeFileSync(
    changeFile,
    JSON.stringify(
      batch(source.meta.revision, [
        {
          op: "input.add",
          id: "O-AFTER-RESTORE",
          kind: "observation",
          text: "The synthetic project continued after total database loss",
          source: "T-032 full loss drill",
        },
      ]),
    ),
  );
  const applied = assertSuccess(
    runProjectCli([
      "apply",
      "--project",
      source.project,
      "--file",
      changeFile,
    ]),
    ["revision", "applied"],
    "apply after restore",
  );
  assert.deepEqual(applied, { revision: source.meta.revision + 1, applied: 1 });
  const input = assertSuccess(
    runProjectCli([
      "input",
      "--project",
      source.project,
      "--id",
      "O-AFTER-RESTORE",
    ]),
    ["id", "kind", "text", "source"],
    "read post-restore input",
  );
  assert.equal(input.id, "O-AFTER-RESTORE");
  assert.deepEqual(readFileSync(backup), backupBytes);
  assert.deepEqual(regularFiles(source.project), [".pm/project.sqlite"]);
});
