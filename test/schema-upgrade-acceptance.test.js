import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { checkBackup } from "../src/project-backup.js";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const schemaUpgradeUrl = new URL("../src/schema-upgrade.js", import.meta.url);
const schemaUpgradeCliPath = fileURLToPath(
  new URL("../src/schema-upgrade-cli.js", import.meta.url),
);
const backupCliPath = fileURLToPath(new URL("../src/backup-cli.js", import.meta.url));
const priorStateRoot = process.env.PM_SKILL_STATE_DIR;
const testStateRoot = mkdtempSync(join(tmpdir(), "pm-schema-acceptance-state-"));
process.env.PM_SKILL_STATE_DIR = testStateRoot;
process.on("exit", () => {
  rmSync(testStateRoot, { recursive: true, force: true });
  if (priorStateRoot === undefined) delete process.env.PM_SKILL_STATE_DIR;
  else process.env.PM_SKILL_STATE_DIR = priorStateRoot;
});

async function loadUpgrade() {
  return import(schemaUpgradeUrl.href);
}

function temporaryDirectory(t, prefix = "pm-schema-upgrade-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function emptyProject(t, prefix = "pm-schema-upgrade-project-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "project");
  mkdirSync(project);
  return { root, project };
}

function batch(expectedRevision, changes, reason = "schema upgrade acceptance fixture") {
  return {
    expectedRevision,
    actor: "independent-schema-upgrade-tester",
    reason,
    changes,
  };
}

function createProject(t, options = {}) {
  const fixture = emptyProject(t, options.prefix);
  ProjectStore.initialize(fixture.project, {
    name: "Synthetic schema upgrade project",
    objective: "Exercise transactional schema upgrades without a real project",
  });
  const store = new ProjectStore(fixture.project);
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-SEED",
          kind: "user",
          text: "Preserve this exact synthetic input",
          source: "synthetic acceptance fixture",
        },
        {
          op: "node.add",
          id: "PLAN",
          title: "Synthetic migration plan",
          description: "Must survive every upgrade or rollback",
          category: "acceptance",
          acceptance: "The schema upgrade contract is satisfied",
          inputId: "U-SEED",
        },
      ]),
    );
  } finally {
    store.close();
  }

  const dbPath = projectDatabasePath(fixture.project);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE synthetic_parent (
        id INTEGER PRIMARY KEY,
        label TEXT NOT NULL UNIQUE
      );
      CREATE TABLE synthetic_child (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES synthetic_parent(id),
        payload TEXT NOT NULL
      );
      INSERT INTO synthetic_parent(id, label) VALUES (1, 'alpha'), (2, 'beta');
      INSERT INTO synthetic_child(id, parent_id, payload)
      VALUES (10, 1, 'first'), (20, 2, 'second');
    `);
    if (options.journalMode === "wal") {
      const mode = db.prepare("PRAGMA journal_mode = WAL").get();
      assert.equal(String(mode.journal_mode).toLowerCase(), "wal");
      db.exec("PRAGMA wal_autocheckpoint = 0");
      db.prepare("UPDATE synthetic_child SET payload = payload || '-wal'").run();
    } else {
      const mode = db.prepare("PRAGMA journal_mode = DELETE").get();
      assert.equal(String(mode.journal_mode).toLowerCase(), "delete");
    }
  } finally {
    db.close();
  }
  return {
    ...fixture,
    dbPath,
    metadata: projectMetadata(dbPath),
  };
}

function projectMetadata(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const meta = db
      .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
      .get();
    const version = db
      .prepare("SELECT version FROM pm_project_schema WHERE id = 1")
      .get()?.version;
    const history = db.prepare("SELECT COUNT(*) AS count FROM pm_project_history").get().count;
    return { projectId: meta.project_id, revision: meta.revision, version, history };
  } finally {
    db.close();
  }
}

function firstColumn(row) {
  return row[Object.keys(row)[0]];
}

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function normalizeValue(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { blob: Buffer.from(value).toString("base64") };
  }
  if (typeof value === "bigint") return { bigint: String(value) };
  return value;
}

function canonicalRow(row) {
  return Object.fromEntries(
    Object.keys(row)
      .sort()
      .map((key) => [key, normalizeValue(row[key])]),
  );
}

function databaseState(path) {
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
    const tables = {};
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all()) {
      tables[name] = db
        .prepare(`SELECT * FROM ${quoteIdentifier(name)}`)
        .all()
        .map(canonicalRow)
        .sort((left, right) =>
          JSON.stringify(left).localeCompare(JSON.stringify(right)),
        );
    }
    return {
      schema,
      tables,
      applicationId: firstColumn(db.prepare("PRAGMA application_id").get()),
      userVersion: firstColumn(db.prepare("PRAGMA user_version").get()),
    };
  } finally {
    db.close();
  }
}

function assertHealthy(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("PRAGMA integrity_check").all().map(firstColumn), ["ok"]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
}

function exactKeys(value, expected, label = "value") {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected fields`,
  );
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function captureError(operation) {
  try {
    operation();
  } catch (error) {
    return error;
  }
  assert.fail("operation unexpectedly succeeded");
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function stateBackupDirectory(projectId) {
  return join(testStateRoot, "backups", projectId);
}

function parseSingleJsonLine(text, label) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "", `${label}: expected JSON output`);
  assert.equal(trimmed.split("\n").length, 1, `${label}: expected one line`);
  return JSON.parse(trimmed);
}

function runNode(script, args, options = {}) {
  return spawnSync(process.execPath, [...(options.nodeArgs ?? []), script, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
  });
}

function runUpgradeCli(args, options = {}) {
  return runNode(schemaUpgradeCliPath, args, options);
}

function assertCliSuccess(result, keys, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  const payload = parseSingleJsonLine(result.stdout, label);
  if (keys) exactKeys(payload, keys, label);
  return payload;
}

function assertCliFailure(result, code, extraKeys = [], label = code) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, label);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message", ...extraKeys], `${label}.error`);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message.length, 0);
  assert.equal(Object.hasOwn(payload.error, "cause"), false);
  return payload.error;
}

function migrationsToV3() {
  return [
    {
      from: 1,
      to: 2,
      up(db) {
        db.exec(`
          ALTER TABLE synthetic_parent
            ADD COLUMN note TEXT NOT NULL DEFAULT 'v2';
          UPDATE synthetic_parent
            SET label = upper(label), note = 'migrated-' || id;

          CREATE TABLE synthetic_child_v2 (
            id INTEGER PRIMARY KEY,
            parent_id INTEGER NOT NULL REFERENCES synthetic_parent(id),
            payload TEXT NOT NULL,
            migrated INTEGER NOT NULL CHECK (migrated IN (0, 1))
          );
          INSERT INTO synthetic_child_v2(id, parent_id, payload, migrated)
            SELECT id, parent_id, payload || '-v2', 1 FROM synthetic_child;
          DROP TABLE synthetic_child;
          ALTER TABLE synthetic_child_v2 RENAME TO synthetic_child;
        `);
      },
      verify(db) {
        const columns = db.prepare("PRAGMA table_info(synthetic_parent)").all();
        if (!columns.some(({ name }) => name === "note")) throw new Error("v2 note missing");
        const children = db
          .prepare("SELECT payload, migrated FROM synthetic_child ORDER BY id")
          .all();
        if (children.some((row) => row.migrated !== 1 || !row.payload.endsWith("-v2"))) {
          throw new Error("v2 child rebuild failed");
        }
        const version = db
          .prepare("SELECT version FROM pm_project_schema WHERE id = 1")
          .get().version;
        if (version !== 1) throw new Error("version changed before v2 verification");
      },
    },
    {
      from: 2,
      to: 3,
      up(db) {
        db.exec(`
          CREATE TABLE synthetic_v3 (
            id INTEGER PRIMARY KEY,
            parent_count INTEGER NOT NULL
          );
          INSERT INTO synthetic_v3(id, parent_count)
            SELECT 1, COUNT(*) FROM synthetic_parent;
          UPDATE synthetic_parent SET note = note || '-v3';
        `);
      },
      verify(db) {
        const row = db.prepare("SELECT parent_count FROM synthetic_v3 WHERE id = 1").get();
        if (row?.parent_count !== 2) throw new Error("v3 summary is wrong");
        const version = db
          .prepare("SELECT version FROM pm_project_schema WHERE id = 1")
          .get().version;
        if (version !== 2) throw new Error("version changed before v3 verification");
      },
    },
  ];
}

function oneStepMigration(up, verify = () => undefined) {
  return [{ from: 1, to: 2, up, verify }];
}

function assertUpgradedV3(project, before) {
  const metadata = projectMetadata(project.dbPath);
  assert.deepEqual(metadata, {
    projectId: before.projectId,
    revision: before.revision,
    version: 3,
    history: before.history,
  });
  const db = new DatabaseSync(project.dbPath, { readOnly: true });
  try {
    assert.deepEqual(
      db
        .prepare("SELECT id, label, note FROM synthetic_parent ORDER BY id")
        .all()
        .map((row) => ({ ...row })),
      [
        { id: 1, label: "ALPHA", note: "migrated-1-v3" },
        { id: 2, label: "BETA", note: "migrated-2-v3" },
      ],
    );
    assert.deepEqual(
      db
        .prepare("SELECT id, parent_id, payload, migrated FROM synthetic_child ORDER BY id")
        .all()
        .map((row) => ({ ...row })),
      [
        { id: 10, parent_id: 1, payload: project.journalMode === "wal" ? "first-wal-v2" : "first-v2", migrated: 1 },
        { id: 20, parent_id: 2, payload: project.journalMode === "wal" ? "second-wal-v2" : "second-v2", migrated: 1 },
      ],
    );
    assert.equal(db.prepare("SELECT parent_count FROM synthetic_v3 WHERE id = 1").get().parent_count, 2);
  } finally {
    db.close();
  }
  assertHealthy(project.dbPath);
}

function listFiles(root) {
  if (!existsSync(root)) return [];
  const output = [];
  function visit(path) {
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name);
      const stat = lstatSync(child);
      if (stat.isDirectory()) visit(child);
      else output.push(relative(root, child));
    }
  }
  visit(root);
  return output.sort();
}

function assertNoTemporaryArtifacts(project) {
  const suspicious = listFiles(join(project, ".pm")).filter((name) =>
    /(?:backup-tmp|restore-tmp|schema-upgrade|\.tmp)/u.test(name),
  );
  assert.deepEqual(suspicious, []);
  assert.equal(existsSync(`${projectDatabasePath(project)}-journal`), false);
}

function assertBackupResult(backup, project, expectedPath) {
  exactKeys(
    backup,
    ["out", "projectId", "name", "revision", "bytes", "sha256", "gitIgnored"],
    "backup result",
  );
  assert.equal(resolve(backup.out), resolve(expectedPath));
  assert.equal(backup.projectId, project.metadata.projectId);
  assert.equal(backup.revision, project.metadata.revision);
  assert.equal(backup.bytes, statSync(expectedPath).size);
  assert.equal(backup.sha256, sha256(expectedPath));
  const checked = checkBackup(expectedPath);
  assert.equal(checked.projectId, project.metadata.projectId);
  assert.equal(checked.revision, project.metadata.revision);
}

const childResults = new WeakMap();

function captureChild(child) {
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const result = new Promise((resolveResult, rejectResult) => {
    child.once("error", rejectResult);
    child.once("exit", (code, signal) => {
      resolveResult({ code, signal, stdout, stderr });
    });
  });
  childResults.set(child, result);
}

function spawnUpgradeWorker(t, project, marker, delayMs = 0) {
  const script = `
    import { writeFileSync } from "node:fs";
    import { upgradeProject } from ${JSON.stringify(schemaUpgradeUrl.href)};
    const wait = (milliseconds) => Atomics.wait(
      new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds
    );
    const migrations = [{
      from: 1,
      to: 2,
      up(db) {
        writeFileSync(process.env.PM_MARKER, "ready");
        wait(Number(process.env.PM_DELAY));
        db.exec("ALTER TABLE synthetic_parent ADD COLUMN worker_note TEXT NOT NULL DEFAULT 'worker'");
      },
      verify(db) {
        if (!db.prepare("PRAGMA table_info(synthetic_parent)").all().some(({name}) => name === "worker_note")) {
          throw new Error("worker migration verification failed");
        }
      }
    }];
    try {
      const result = upgradeProject(process.env.PM_PROJECT, { migrations });
      process.stdout.write(JSON.stringify({ ok: true, result }) + "\\n");
    } catch (error) {
      process.stdout.write(JSON.stringify({
        ok: false,
        error: {
          code: error?.code,
          message: error?.message,
          from: error?.from,
          to: error?.to,
          backup: error?.backup
        }
      }) + "\\n");
      process.exitCode = 1;
    }
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      PM_PROJECT: project,
      PM_MARKER: marker,
      PM_DELAY: String(delayMs),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  captureChild(child);
  t.after(async () => stopChild(child));
  return child;
}

async function waitForFile(path, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
}

async function collectChild(child, timeout = 15_000) {
  const result = childResults.get(child);
  assert.ok(result, "child output capture was not initialized");
  const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
  try {
    return await result;
  } finally {
    clearTimeout(timer);
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit").catch(() => []);
  child.kill("SIGKILL");
  await exited;
}

const sqliteExperimentalWarning =
  /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n$/u;

function parseWorker(result, label) {
  assert.equal(result.signal, null, `${label}: worker signal ${result.signal}`);
  assert.ok(
    result.stderr === "" || sqliteExperimentalWarning.test(result.stderr),
    `${label}: unexpected stderr: ${result.stderr}`,
  );
  return parseSingleJsonLine(result.stdout, label);
}

test("worker parsing permits only the native Node 22 node:sqlite warning", () => {
  const stdout = `${JSON.stringify({ ok: true })}\n`;
  const sqliteWarning =
    "(node:12345) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n" +
    "(Use `node --trace-warnings ...` to show where the warning was created)\n";

  assert.deepEqual(
    parseWorker({ signal: null, stdout, stderr: sqliteWarning }, "Node 22 worker"),
    { ok: true },
  );
  assert.throws(
    () => parseWorker(
      { signal: null, stdout, stderr: `${sqliteWarning}unexpected stderr\n` },
      "noisy worker",
    ),
    /unexpected stderr/,
  );
});

function assertExclusiveAvailable(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE; ROLLBACK");
  } finally {
    try {
      db.exec("ROLLBACK");
    } catch {
      // No transaction remains after the successful probe.
    }
    db.close();
  }
}

test("exports are exact enough to use and PROJECT_MIGRATIONS is a frozen empty array", async () => {
  const module = await loadUpgrade();
  assert.equal(typeof module.readSchemaStatus, "function");
  assert.equal(typeof module.upgradeProject, "function");
  assert.ok(Array.isArray(module.PROJECT_MIGRATIONS));
  assert.deepEqual(module.PROJECT_MIGRATIONS, []);
  assert.equal(Object.isFrozen(module.PROJECT_MIGRATIONS), true);
});

test("project, options, and migration definitions are validated strictly before filesystem mutation", async (t) => {
  const { readSchemaStatus, upgradeProject } = await loadUpgrade();
  const fixture = emptyProject(t, "pm-schema-upgrade-validation-");
  const invalidOptions = [
    null,
    [],
    { unknown: true },
    Object.create({ migrations: [] }),
    { [Symbol("migrations")]: [] },
  ];
  for (const options of invalidOptions) {
    assert.throws(() => readSchemaStatus(fixture.project, options), expectCode("INVALID_ARGUMENT"));
    assert.throws(() => upgradeProject(fixture.project, options), expectCode("INVALID_ARGUMENT"));
  }
  assert.throws(() => readSchemaStatus("", {}), expectCode("INVALID_ARGUMENT"));
  assert.throws(() => upgradeProject(join(fixture.root, "missing"), {}), expectCode("INVALID_ARGUMENT"));

  const invalidMigrations = [
    null,
    {},
    [null],
    [{ from: 1, to: 2, up() {}, verify() {}, extra: true }],
    [{ from: 0, to: 1, up() {}, verify() {} }],
    [{ from: 1, to: 3, up() {}, verify() {} }],
    [{ from: 1, to: 2, up: 1, verify() {} }],
    [{ from: 1, to: 2, up() {}, verify: 1 }],
    [
      { from: 1, to: 2, up() {}, verify() {} },
      { from: 1, to: 2, up() {}, verify() {} },
    ],
    [{ from: 2, to: 3, up() {}, verify() {} }],
  ];
  const sparse = new Array(1);
  invalidMigrations.push(sparse);
  for (const migrations of invalidMigrations) {
    assert.throws(
      () => readSchemaStatus(fixture.project, { migrations }),
      expectCode("INVALID_ARGUMENT"),
    );
    assert.throws(
      () => upgradeProject(fixture.project, { migrations }),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  assert.equal(existsSync(join(fixture.project, ".pm")), false);
});

test("missing databases and unsafe metadata or database symlinks are rejected without creating files", async (t) => {
  const { readSchemaStatus, upgradeProject } = await loadUpgrade();
  const absent = emptyProject(t, "pm-schema-upgrade-absent-");
  for (const operation of [readSchemaStatus, upgradeProject]) {
    assert.throws(() => operation(absent.project), expectCode("NOT_INITIALIZED"));
  }
  assert.equal(existsSync(join(absent.project, ".pm")), false);

  const target = temporaryDirectory(t, "pm-schema-upgrade-link-target-");
  const pmLinked = emptyProject(t, "pm-schema-upgrade-pm-link-");
  symlinkSync(target, join(pmLinked.project, ".pm"));
  for (const operation of [readSchemaStatus, upgradeProject]) {
    assert.throws(() => operation(pmLinked.project), expectCode("INVALID_ARGUMENT"));
  }

  const source = createProject(t, { prefix: "pm-schema-upgrade-db-link-source-" });
  const dbLinked = emptyProject(t, "pm-schema-upgrade-db-link-");
  mkdirSync(join(dbLinked.project, ".pm"));
  symlinkSync(source.dbPath, projectDatabasePath(dbLinked.project));
  for (const operation of [readSchemaStatus, upgradeProject]) {
    assert.throws(() => operation(dbLinked.project), expectCode("INVALID_ARGUMENT"));
  }
});

test("readSchemaStatus is read-only and reports current, available, and unsupported versions exactly", async (t) => {
  const { readSchemaStatus } = await loadUpgrade();
  const project = createProject(t, { prefix: "pm-schema-upgrade-status-" });
  const bytes = readFileSync(project.dbPath);
  const current = readSchemaStatus(project.project);
  exactKeys(current, ["projectId", "revision", "currentVersion", "targetVersion", "status"]);
  assert.deepEqual(current, {
    projectId: project.metadata.projectId,
    revision: project.metadata.revision,
    currentVersion: 1,
    targetVersion: 1,
    status: "current",
  });
  assert.deepEqual(readFileSync(project.dbPath), bytes);
  assert.equal(existsSync(join(project.project, ".pm", "backups")), false);

  const available = readSchemaStatus(project.project, { migrations: migrationsToV3() });
  assert.equal(available.currentVersion, 1);
  assert.equal(available.targetVersion, 3);
  assert.equal(available.status, "upgrade_available");
  assert.deepEqual(readFileSync(project.dbPath), bytes);

  const db = new DatabaseSync(project.dbPath);
  try {
    for (const version of [0, 4, 1.5, "bad"]) {
      db.prepare("UPDATE pm_project_schema SET version = ? WHERE id = 1").run(version);
      assert.throws(
        () => readSchemaStatus(project.project, { migrations: migrationsToV3() }),
        expectCode("UNSUPPORTED_SCHEMA_VERSION"),
      );
    }
    db.prepare("UPDATE pm_project_schema SET version = 1 WHERE id = 1").run();
  } finally {
    db.close();
  }
});

test("an empty migration set returns current without a backup and leaves the database byte-for-byte unchanged", async (t) => {
  const { upgradeProject } = await loadUpgrade();
  const project = createProject(t, { prefix: "pm-schema-upgrade-current-" });
  const bytes = readFileSync(project.dbPath);
  const output = join(project.root, "must-not-exist.sqlite");
  const result = upgradeProject(project.project, { out: output });
  exactKeys(result, ["status", "from", "to", "projectId", "revision", "backup"]);
  assert.deepEqual(result, {
    status: "current",
    from: 1,
    to: 1,
    projectId: project.metadata.projectId,
    revision: project.metadata.revision,
    backup: null,
  });
  assert.deepEqual(readFileSync(project.dbPath), bytes);
  assert.equal(existsSync(output), false);
  assert.equal(existsSync(join(project.project, ".pm", "backups")), false);
  assertExclusiveAvailable(project.dbPath);
});

test("schema-upgrade CLI help, parsing, status, and current upgrade use single-line JSON", async (t) => {
  await loadUpgrade();
  const help = assertCliSuccess(
    runUpgradeCli(["--help"], { nodeArgs: ["--trace-warnings"] }),
    undefined,
    "schema upgrade help",
  );
  assert.equal(typeof help.usage, "string");
  assert.equal(typeof help.commands, "object");

  for (const args of [
    [],
    ["unknown"],
    ["status"],
    ["status", "--project"],
    ["status", "--project", "x", "--out", "y"],
    ["upgrade", "--project", "x", "--project", "y"],
    ["upgrade", "--project", "x", "extra"],
  ]) {
    assertCliFailure(runUpgradeCli(args), "INVALID_ARGUMENT", [], `invalid ${args.join(" ")}`);
  }

  const project = createProject(t, { prefix: "pm-schema-upgrade-cli-" });
  const before = readFileSync(project.dbPath);
  const status = assertCliSuccess(
    runUpgradeCli(["status", "--project", project.project]),
    ["projectId", "revision", "currentVersion", "targetVersion", "status"],
    "status CLI",
  );
  assert.equal(status.status, "current");
  const upgraded = assertCliSuccess(
    runUpgradeCli(["upgrade", "--project", project.project, "--out", join(project.root, "unused.sqlite")]),
    ["status", "from", "to", "projectId", "revision", "backup"],
    "upgrade CLI",
  );
  assert.equal(upgraded.status, "current");
  assert.equal(upgraded.backup, null);
  assert.deepEqual(readFileSync(project.dbPath), before);
});

for (const journalMode of ["delete", "wal"]) {
  test(`continuous synthetic v1→v2→v3 upgrade succeeds in ${journalMode.toUpperCase()} mode`, async (t) => {
    const { readSchemaStatus, upgradeProject } = await loadUpgrade();
    const project = createProject(t, {
      prefix: `pm-schema-upgrade-success-${journalMode}-`,
      journalMode,
    });
    project.journalMode = journalMode;
    const before = projectMetadata(project.dbPath);
    const beforeState = databaseState(project.dbPath);
    const backupPath = join(project.root, `${journalMode}-before.sqlite`);

    const result = upgradeProject(project.project, {
      migrations: migrationsToV3(),
      out: backupPath,
    });
    exactKeys(result, ["status", "from", "to", "projectId", "revision", "backup"]);
    assert.equal(result.status, "upgraded");
    assert.equal(result.from, 1);
    assert.equal(result.to, 3);
    assert.equal(result.projectId, before.projectId);
    assert.equal(result.revision, before.revision);
    assertBackupResult(result.backup, project, backupPath);
    assert.deepEqual(databaseState(backupPath), beforeState);
    assertUpgradedV3(project, before);
    assert.deepEqual(readSchemaStatus(project.project, { migrations: migrationsToV3() }), {
      projectId: before.projectId,
      revision: before.revision,
      currentVersion: 3,
      targetVersion: 3,
      status: "current",
    });
    assertNoTemporaryArtifacts(project.project);
    assertExclusiveAvailable(project.dbPath);
  });
}

test("up and verify failures at each migration step roll back all prior work and retain a usable v1 backup", async (t) => {
  const { upgradeProject } = await loadUpgrade();
  const cases = [
    ["v2 up", 0, "up"],
    ["v2 verify", 0, "verify"],
    ["v3 up", 1, "up"],
    ["v3 verify", 1, "verify"],
  ];
  for (const [label, stepIndex, phase] of cases) {
    await t.test(label, () => {
      const project = createProject(t, { prefix: `pm-schema-upgrade-failure-${stepIndex}-${phase}-` });
      const before = databaseState(project.dbPath);
      const migrations = migrationsToV3();
      const sentinel = new Error(`${label} sentinel`);
      migrations[stepIndex] = {
        ...migrations[stepIndex],
        [phase](db) {
          if (phase === "up") {
            db.prepare("UPDATE synthetic_parent SET label = label || '-should-rollback'").run();
          }
          throw sentinel;
        },
      };
      const backupPath = join(project.root, `${stepIndex}-${phase}-backup.sqlite`);
      const error = captureError(() =>
        upgradeProject(project.project, { migrations, out: backupPath }),
      );
      assert.equal(error.code, "MIGRATION_FAILED");
      assert.equal(error.from, stepIndex + 1);
      assert.equal(error.to, stepIndex + 2);
      assert.equal(resolve(error.backup), resolve(backupPath));
      assert.equal(error.cause, sentinel);
      assert.deepEqual(databaseState(project.dbPath), before);
      assert.deepEqual(databaseState(backupPath), before);
      checkBackup(backupPath);
      assertNoTemporaryArtifacts(project.project);
      assertExclusiveAvailable(project.dbPath);
    });
  }
});

test("Promise-like migration results and non-undefined verify results are MIGRATION_FAILED and fully rolled back", async (t) => {
  const { upgradeProject } = await loadUpgrade();
  const cases = [
    ["up promise", () => Promise.resolve(), () => undefined],
    ["up thenable", () => ({ then() {} }), () => undefined],
    ["verify promise", () => undefined, () => Promise.resolve()],
    ["verify value", () => undefined, () => false],
  ];
  for (const [label, up, verify] of cases) {
    const project = createProject(t, { prefix: `pm-schema-upgrade-sync-${label.replaceAll(" ", "-")}-` });
    const before = databaseState(project.dbPath);
    const backupPath = join(project.root, `${label.replaceAll(" ", "-")}.sqlite`);
    const error = captureError(() =>
      upgradeProject(project.project, {
        migrations: oneStepMigration(up, verify),
        out: backupPath,
      }),
    );
    assert.equal(error.code, "MIGRATION_FAILED");
    assert.equal(error.from, 1);
    assert.equal(error.to, 2);
    assert.equal(resolve(error.backup), resolve(backupPath));
    assert.ok(error.cause instanceof Error);
    assert.deepEqual(databaseState(project.dbPath), before);
    checkBackup(backupPath);
  }
});

test("final foreign-key and identity validation failures roll back structure, data, version, metadata, and history", async (t) => {
  const { upgradeProject } = await loadUpgrade();
  let foreignKeyDamageWasWritten = false;
  const cases = [
    [
      "foreign key damage",
      oneStepMigration((db) => {
        db.prepare("INSERT INTO synthetic_child(id, parent_id, payload) VALUES (99, 999, 'orphan')").run();
        foreignKeyDamageWasWritten = true;
      }),
      () => assert.equal(foreignKeyDamageWasWritten, true, "foreign keys were not disabled during up"),
    ],
    [
      "project identity and revision mutation",
      oneStepMigration((db) => {
        db.prepare("UPDATE pm_project_meta SET project_id = 'changed', revision = revision + 10 WHERE id = 1").run();
      }),
      () => undefined,
    ],
  ];
  for (const [label, migrations, assertUpCompleted] of cases) {
    const project = createProject(t, { prefix: `pm-schema-upgrade-final-${label.replaceAll(" ", "-")}-` });
    const before = databaseState(project.dbPath);
    const backupPath = join(project.root, `${label.replaceAll(" ", "-")}.sqlite`);
    const error = captureError(() =>
      upgradeProject(project.project, { migrations, out: backupPath }),
    );
    assertUpCompleted();
    assert.equal(error.code, "MIGRATION_FAILED");
    assert.equal(error.from, 1);
    assert.equal(error.to, 2);
    assert.equal(resolve(error.backup), resolve(backupPath));
    assert.ok(error.cause instanceof Error);
    assert.deepEqual(databaseState(project.dbPath), before);
    assertHealthy(project.dbPath);
    checkBackup(backupPath);
  }
});

test("COMMIT failure is MIGRATION_FAILED, rolls back the migration, retains the backup, and closes the connection", async (t) => {
  const { upgradeProject } = await loadUpgrade();
  const project = createProject(t, { prefix: "pm-schema-upgrade-commit-failure-" });
  const before = databaseState(project.dbPath);
  const backupPath = join(project.root, "commit-failure.sqlite");
  const originalExec = DatabaseSync.prototype.exec;
  const sentinel = new Error("synthetic COMMIT failure");
  let injected = false;
  DatabaseSync.prototype.exec = function failFinalCommit(sql) {
    if (!injected && /^\s*COMMIT(?:\s+TRANSACTION)?\s*;?\s*$/iu.test(String(sql))) {
      injected = true;
      throw sentinel;
    }
    return Reflect.apply(originalExec, this, [sql]);
  };
  let error;
  try {
    error = captureError(() =>
      upgradeProject(project.project, {
        migrations: oneStepMigration((db) => {
          db.exec("ALTER TABLE synthetic_parent ADD COLUMN commit_test TEXT DEFAULT 'changed'");
        }),
        out: backupPath,
      }),
    );
  } finally {
    DatabaseSync.prototype.exec = originalExec;
  }
  assert.equal(injected, true, "the final COMMIT was not exercised through DatabaseSync.exec");
  assert.equal(error.code, "MIGRATION_FAILED");
  assert.deepEqual(databaseState(project.dbPath), before);
  checkBackup(backupPath);
  assertExclusiveAvailable(project.dbPath);
});

test("backup failures preserve their original code, roll back the empty transaction, and do not mutate source or output", async (t) => {
  const { upgradeProject } = await loadUpgrade();
  const project = createProject(t, { prefix: "pm-schema-upgrade-backup-failure-" });
  const before = databaseState(project.dbPath);
  const output = join(project.root, "owned-output.sqlite");
  const guard = Buffer.from("do not overwrite this user file");
  writeFileSync(output, guard);
  const error = captureError(() =>
    upgradeProject(project.project, {
      migrations: oneStepMigration(() => undefined),
      out: output,
    }),
  );
  assert.equal(error.code, "OUTPUT_EXISTS");
  assert.equal(Object.hasOwn(error, "backup"), false);
  assert.deepEqual(readFileSync(output), guard);
  assert.deepEqual(databaseState(project.dbPath), before);
  assertExclusiveAvailable(project.dbPath);
});

test("a step that commits or rolls back the enclosing transaction is detected and points to the retained backup", async (t) => {
  const { upgradeProject } = await loadUpgrade();
  for (const statement of ["COMMIT", "ROLLBACK"]) {
    const project = createProject(t, { prefix: `pm-schema-upgrade-broken-${statement.toLowerCase()}-` });
    const backupPath = join(project.root, `${statement.toLowerCase()}.sqlite`);
    const error = captureError(() =>
      upgradeProject(project.project, {
        migrations: oneStepMigration((db) => {
          db.prepare("UPDATE synthetic_parent SET label = label || '-broken'").run();
          db.exec(statement);
        }),
        out: backupPath,
      }),
    );
    assert.equal(error.code, "MIGRATION_TRANSACTION_BROKEN");
    assert.equal(error.from, 1);
    assert.equal(error.to, 2);
    assert.equal(resolve(error.backup), resolve(backupPath));
    assert.match(error.message, /backup|restore|恢复|备份/iu);
    checkBackup(backupPath);
    assertExclusiveAvailable(project.dbPath);
  }
});

test("SIGKILL during up leaves SQLite recoverable at v1 and retains the pre-upgrade backup", { timeout: 20_000 }, async (t) => {
  await loadUpgrade();
  const project = createProject(t, { prefix: "pm-schema-upgrade-sigkill-" });
  const before = databaseState(project.dbPath);
  const marker = join(project.root, "inside-up");
  const child = spawnUpgradeWorker(t, project.project, marker, 60_000);
  try {
    await waitForFile(marker);
    const backupsDir = stateBackupDirectory(project.metadata.projectId);
    assert.equal(existsSync(backupsDir), true);
    const backups = readdirSync(backupsDir).filter((name) => name.endsWith(".sqlite"));
    assert.equal(backups.length, 1);
    child.kill("SIGKILL");
    const result = await collectChild(child);
    assert.equal(result.signal, "SIGKILL");
    assert.deepEqual(databaseState(project.dbPath), before);
    assertHealthy(project.dbPath);
    checkBackup(join(backupsDir, backups[0]));
    assertNoTemporaryArtifacts(project.project);
    assertExclusiveAvailable(project.dbPath);
  } finally {
    await stopChild(child);
  }
});

test("two simultaneous upgrades serialize: one upgrades, the other returns current, and only one backup is made", { timeout: 20_000 }, async (t) => {
  await loadUpgrade();
  const project = createProject(t, { prefix: "pm-schema-upgrade-concurrent-" });
  const marker1 = join(project.root, "worker-1-ready");
  const marker2 = join(project.root, "worker-2-ready");
  const first = spawnUpgradeWorker(t, project.project, marker1, 800);
  let second;
  try {
    await waitForFile(marker1);
    second = spawnUpgradeWorker(t, project.project, marker2, 0);
    const [firstResult, secondResult] = await Promise.all([
      collectChild(first),
      collectChild(second),
    ]);
    const payloads = [parseWorker(firstResult, "first upgrade"), parseWorker(secondResult, "second upgrade")];
    assert.deepEqual(payloads.map((payload) => payload.ok), [true, true]);
    assert.deepEqual(
      payloads.map((payload) => payload.result.status).sort(),
      ["current", "upgraded"],
    );
    const backups = readdirSync(
      stateBackupDirectory(project.metadata.projectId),
    ).filter((name) => name.endsWith(".sqlite"));
    assert.equal(backups.length, 1);
    assert.equal(projectMetadata(project.dbPath).version, 2);
    assertExclusiveAvailable(project.dbPath);
  } finally {
    await stopChild(first);
    await stopChild(second);
  }
});

test("BEGIN IMMEDIATE waits five seconds then reports BUSY without a backup or source mutation", { timeout: 15_000 }, async (t) => {
  const { upgradeProject } = await loadUpgrade();
  const project = createProject(t, { prefix: "pm-schema-upgrade-busy-" });
  const before = databaseState(project.dbPath);
  const marker = join(project.root, "lock-held");
  const script = `
    import { writeFileSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.env.PM_DB);
    db.exec("BEGIN IMMEDIATE");
    writeFileSync(process.env.PM_MARKER, "ready");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, PM_DB: project.dbPath, PM_MARKER: marker },
    stdio: "ignore",
  });
  t.after(async () => stopChild(child));
  try {
    await waitForFile(marker);
    const started = Date.now();
    const error = captureError(() =>
      upgradeProject(project.project, { migrations: oneStepMigration(() => undefined) }),
    );
    const elapsed = Date.now() - started;
    assert.equal(error.code, "BUSY");
    assert.ok(elapsed >= 4_500, `busy timeout returned too early: ${elapsed}ms`);
    assert.ok(elapsed < 9_000, `busy timeout returned too late: ${elapsed}ms`);
    assert.equal(existsSync(join(project.project, ".pm", "backups")), false);
    assert.deepEqual(databaseState(project.dbPath), before);
  } finally {
    await stopChild(child);
  }
  assertExclusiveAvailable(project.dbPath);
});

test("an already-open v1 ProjectStore rejects apply and every read after upgrade without writing", async (t) => {
  const { upgradeProject } = await loadUpgrade();
  const project = createProject(t, { prefix: "pm-schema-upgrade-old-reader-" });
  const oldStore = new ProjectStore(project.project);
  try {
    upgradeProject(project.project, {
      migrations: oneStepMigration((db) => {
        db.exec("ALTER TABLE synthetic_parent ADD COLUMN upgraded TEXT DEFAULT 'yes'");
      }),
      out: join(project.root, "old-reader-backup.sqlite"),
    });
    const beforeCalls = databaseState(project.dbPath);
    const calls = [
      ["info", () => oldStore.info()],
      ["input", () => oldStore.input("U-SEED")],
      ["tree", () => oldStore.tree()],
      ["nextQuestion", () => oldStore.nextQuestion()],
      ["brief", () => oldStore.brief()],
      ["workload", () => oldStore.workload("PLAN")],
      ["progress", () => oldStore.progress()],
      ["intake", () => oldStore.intake()],
      ["owners", () => oldStore.owners()],
      ["dependencies", () => oldStore.dependencies()],
      ["dependencyImpact", () => oldStore.dependencyImpact(["PLAN"])],
      ["snapshot", () => oldStore.snapshot()],
      ["history", () => oldStore.history()],
      [
        "apply",
        () =>
          oldStore.apply(
            batch(project.metadata.revision, [
              { op: "project.update", patch: { name: "must not be written" } },
            ]),
          ),
      ],
    ];
    for (const [label, operation] of calls) {
      assert.throws(operation, expectCode("UNSUPPORTED_SCHEMA_VERSION"), label);
    }
    assert.deepEqual(databaseState(project.dbPath), beforeCalls);
  } finally {
    oldStore.close();
  }
  assert.throws(() => new ProjectStore(project.project), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
});

test("an old writer waiting behind an upgrade cannot write v1 data into v2", { timeout: 20_000 }, async (t) => {
  await loadUpgrade();
  const project = createProject(t, { prefix: "pm-schema-upgrade-waiting-writer-" });
  const oldStore = new ProjectStore(project.project);
  const marker = join(project.root, "upgrade-holds-lock");
  const child = spawnUpgradeWorker(t, project.project, marker, 600);
  try {
    await waitForFile(marker);
    assert.throws(
      () =>
        oldStore.apply(
          batch(project.metadata.revision, [
            {
              op: "input.add",
              id: "U-LATE",
              kind: "user",
              text: "must not enter v2",
              source: "waiting old writer",
            },
          ]),
        ),
      (error) => ["UNSUPPORTED_SCHEMA_VERSION", "BUSY"].includes(error?.code),
    );
    const result = await collectChild(child);
    const payload = parseWorker(result, "waiting writer upgrade");
    assert.equal(payload.ok, true);
    const db = new DatabaseSync(project.dbPath, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT 1 FROM pm_project_inputs WHERE id = 'U-LATE'").get(), undefined);
      assert.equal(db.prepare("SELECT version FROM pm_project_schema WHERE id = 1").get().version, 2);
    } finally {
      db.close();
    }
  } finally {
    oldStore.close();
    await stopChild(child);
  }
});

test("a v1 write committed before upgrade is included while revision and history remain unchanged by migration", async (t) => {
  const { upgradeProject } = await loadUpgrade();
  const project = createProject(t, { prefix: "pm-schema-upgrade-writer-first-" });
  const writer = new ProjectStore(project.project);
  let committed;
  try {
    committed = writer.apply(
      batch(project.metadata.revision, [
        {
          op: "input.add",
          id: "U-BEFORE-UPGRADE",
          kind: "user",
          text: "committed before schema upgrade",
          source: "old writer first",
        },
      ]),
    );
  } finally {
    writer.close();
  }
  const before = projectMetadata(project.dbPath);
  assert.equal(before.revision, committed.revision);
  upgradeProject(project.project, {
    migrations: oneStepMigration((db) => {
      const row = db.prepare("SELECT text FROM pm_project_inputs WHERE id = 'U-BEFORE-UPGRADE'").get();
      if (row?.text !== "committed before schema upgrade") throw new Error("prior write was omitted");
      db.exec("ALTER TABLE synthetic_parent ADD COLUMN prior_write_seen INTEGER NOT NULL DEFAULT 1");
    }),
    out: join(project.root, "writer-first.sqlite"),
  });
  const after = projectMetadata(project.dbPath);
  assert.equal(after.revision, before.revision);
  assert.equal(after.history, before.history);
  assert.equal(after.version, 2);
});

test("the retained v1 backup restores into a new project and remains writable by v1 ProjectStore", async (t) => {
  const { upgradeProject } = await loadUpgrade();
  const source = createProject(t, { prefix: "pm-schema-upgrade-restore-source-" });
  const backup = join(source.root, "pre-upgrade.sqlite");
  const result = upgradeProject(source.project, {
    migrations: oneStepMigration((db) => {
      db.exec("ALTER TABLE synthetic_parent ADD COLUMN v2_only TEXT DEFAULT 'v2'");
    }),
    out: backup,
  });
  assertBackupResult(result.backup, source, backup);

  const destination = emptyProject(t, "pm-schema-upgrade-restore-destination-");
  const restored = assertCliSuccess(
    runNode(backupCliPath, ["restore", "--project", destination.project, "--file", backup]),
    ["dbPath", "projectId", "name", "revision", "previous"],
    "restore pre-upgrade backup",
  );
  assert.equal(restored.projectId, source.metadata.projectId);
  assert.equal(restored.revision, source.metadata.revision);
  assert.equal(restored.previous, null);
  const store = new ProjectStore(destination.project);
  try {
    const applied = store.apply(
      batch(source.metadata.revision, [
        {
          op: "input.add",
          id: "U-AFTER-RESTORE",
          kind: "user",
          text: "v1 writer continues after restore",
          source: "restore acceptance",
        },
      ]),
    );
    assert.equal(applied.revision, source.metadata.revision + 1);
    assert.equal(store.input("U-AFTER-RESTORE").text, "v1 writer continues after restore");
  } finally {
    store.close();
  }
});

test("success and ordinary migration failure release connections and leave no temporary files", async (t) => {
  const { upgradeProject } = await loadUpgrade();
  for (const outcome of ["success", "failure"]) {
    const project = createProject(t, { prefix: `pm-schema-upgrade-cleanup-${outcome}-` });
    const backup = join(project.root, `${outcome}.sqlite`);
    if (outcome === "success") {
      upgradeProject(project.project, {
        migrations: oneStepMigration((db) => {
          db.exec("ALTER TABLE synthetic_parent ADD COLUMN clean TEXT DEFAULT 'yes'");
        }),
        out: backup,
      });
    } else {
      assert.throws(
        () =>
          upgradeProject(project.project, {
            migrations: oneStepMigration(() => {
              throw new Error("cleanup failure");
            }),
            out: backup,
          }),
        expectCode("MIGRATION_FAILED"),
      );
    }
    assertExclusiveAvailable(project.dbPath);
    assertNoTemporaryArtifacts(project.project);
    const moved = `${project.dbPath}.moved`;
    renameSync(project.dbPath, moved);
    renameSync(moved, project.dbPath);
    assertHealthy(project.dbPath);
  }
});
