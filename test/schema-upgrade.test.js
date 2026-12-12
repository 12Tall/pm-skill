import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { backupProject, restoreProject } from "../src/project-backup.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import {
  PROJECT_MIGRATIONS,
  readSchemaStatus,
  upgradeProject,
} from "../src/schema-upgrade.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/schema-upgrade-cli.js", import.meta.url));
const priorStateRoot = process.env.PM_SKILL_STATE_DIR;
const testStateRoot = mkdtempSync(join(tmpdir(), "pm-schema-upgrade-state-"));
process.env.PM_SKILL_STATE_DIR = testStateRoot;
process.on("exit", () => {
  rmSync(testStateRoot, { recursive: true, force: true });
  if (priorStateRoot === undefined) delete process.env.PM_SKILL_STATE_DIR;
  else process.env.PM_SKILL_STATE_DIR = priorStateRoot;
});

function temporaryProject(t, prefix = "pm-schema-upgrade-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(root, "project");
  mkdirSync(project);
  const initialized = ProjectStore.initialize(project, {
    name: "Synthetic project",
    objective: "before migration",
  });
  const store = new ProjectStore(project);
  store.apply({
    expectedRevision: 1,
    actor: "schema-test",
    reason: "seed data",
    changes: [
      {
        op: "input.add",
        id: "U-SEED",
        kind: "user",
        text: "seed",
        source: "synthetic test",
      },
      {
        op: "node.add",
        id: "N-SEED",
        title: "Seed node",
        acceptance: "seed remains",
      },
    ],
  });
  store.close();
  const db = new DatabaseSync(projectDatabasePath(project));
  db.exec("CREATE TABLE synthetic_items (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
  db.prepare("INSERT INTO synthetic_items (value) VALUES (?)").run("before");
  db.close();
  return { root, project, initialized };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function hash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function stateBackupDirectory(projectId) {
  return join(testStateRoot, "backups", projectId);
}

function projectId(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare("SELECT project_id FROM pm_project_meta WHERE id = 1")
      .get().project_id;
  } finally {
    db.close();
  }
}

function snapshot(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return {
      version: db.prepare("SELECT version FROM pm_project_schema WHERE id = 1").get().version,
      meta: db.prepare("SELECT project_id, name, objective, revision FROM pm_project_meta WHERE id = 1").get(),
      items: db.prepare("SELECT id, value FROM synthetic_items ORDER BY id").all(),
      tables: db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all(),
    };
  } finally {
    db.close();
  }
}

function migrationsToThree() {
  return [
    {
      from: 1,
      to: 2,
      up(db) {
        db.exec("ALTER TABLE synthetic_items ADD COLUMN note TEXT NOT NULL DEFAULT ''");
        db.exec("ALTER TABLE pm_project_meta ADD COLUMN schema_note TEXT");
        db.prepare("UPDATE synthetic_items SET value = ?, note = ? WHERE id = 1").run("version-2", "added");
      },
      verify(db) {
        const row = db.prepare("SELECT value, note FROM synthetic_items WHERE id = 1").get();
        if (row.value !== "version-2" || row.note !== "added") throw new Error("v2 verification failed");
      },
    },
    {
      from: 2,
      to: 3,
      up(db) {
        db.exec(`
          CREATE TABLE synthetic_items_new (
            id INTEGER PRIMARY KEY,
            value TEXT NOT NULL,
            note TEXT NOT NULL,
            rank INTEGER NOT NULL CHECK (rank > 0)
          );
          INSERT INTO synthetic_items_new (id, value, note, rank)
          SELECT id, value || '-rebuilt', note, 1 FROM synthetic_items;
          DROP TABLE synthetic_items;
          ALTER TABLE synthetic_items_new RENAME TO synthetic_items;
        `);
      },
      verify(db) {
        const row = db.prepare("SELECT value, note, rank FROM synthetic_items WHERE id = 1").get();
        if (row.value !== "version-2-rebuilt" || row.note !== "added" || row.rank !== 1) {
          throw new Error("v3 verification failed");
        }
      },
    },
  ];
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
  });
}

function parseLine(text) {
  assert.equal(text.trim().split("\n").length, 1);
  return JSON.parse(text);
}

function assertCliFailure(result, code) {
  assert.notEqual(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.equal(payload.error.code, code);
  return payload.error;
}

async function waitFor(path, child, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (!existsSync(path)) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("child exited before ready");
    if (Date.now() >= deadline) throw new Error("child did not become ready");
    await delay(20);
  }
}

function childCompletion(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (status, signal) => resolve({ status, signal }));
  });
}

test("exports an immutable empty production migration list and validates arguments before paths", (t) => {
  assert.equal(Object.isFrozen(PROJECT_MIGRATIONS), true);
  assert.deepEqual(PROJECT_MIGRATIONS, []);
  assert.throws(() => PROJECT_MIGRATIONS.push({}), TypeError);
  assert.throws(() => readSchemaStatus("missing", { extra: true }), expectCode("INVALID_ARGUMENT"));
  assert.throws(() => upgradeProject("missing", { migrations: null }), expectCode("INVALID_ARGUMENT"));
  assert.throws(
    () => upgradeProject("missing", { migrations: [{ from: 2, to: 3, up() {}, verify() {} }] }),
    expectCode("INVALID_ARGUMENT"),
  );
  const sparse = new Array(1);
  assert.throws(() => upgradeProject("missing", { migrations: sparse }), expectCode("INVALID_ARGUMENT"));

  const { root, project } = temporaryProject(t, "pm-schema-path-");
  const linked = join(root, "linked");
  mkdirSync(linked);
  symlinkSync(join(project, ".pm"), join(linked, ".pm"), "dir");
  assert.throws(() => readSchemaStatus(linked), expectCode("INVALID_ARGUMENT"));
});

test("status and no-op upgrade report current without creating a backup or changing database bytes", (t) => {
  const { project, initialized } = temporaryProject(t);
  const dbPath = projectDatabasePath(project);
  const before = readFileSync(dbPath);
  assert.deepEqual(readSchemaStatus(project), {
    projectId: initialized.id,
    revision: 2,
    currentVersion: 1,
    targetVersion: 1,
    status: "current",
  });
  assert.deepEqual(upgradeProject(project), {
    status: "current",
    from: 1,
    to: 1,
    projectId: initialized.id,
    revision: 2,
    backup: null,
  });
  assert.deepEqual(readFileSync(dbPath), before);
  assert.equal(existsSync(join(project, ".pm", "backups")), false);
});

test("no-op upgrade does not checkpoint committed WAL frames into the main database", (t) => {
  if (process.platform === "win32") return t.skip("requires SIGKILL");
  const { project, initialized } = temporaryProject(t, "pm-schema-noop-wal-");
  const dbPath = projectDatabasePath(project);
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.close();

  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(${JSON.stringify(dbPath)});
    db.exec("PRAGMA wal_autocheckpoint = 0");
    db.exec("UPDATE pm_project_meta SET name = 'committed in WAL'");
    process.kill(process.pid, "SIGKILL");
  `], { stdio: "ignore" });
  assert.equal(child.signal, "SIGKILL");
  assert.ok(statSync(`${dbPath}-wal`).size > 0);
  const before = readFileSync(dbPath);

  assert.deepEqual(upgradeProject(project), {
    status: "current",
    from: 1,
    to: 1,
    projectId: initialized.id,
    revision: 2,
    backup: null,
  });
  assert.deepEqual(readFileSync(dbPath), before);
});

test("upgrade rejects a backup output path reserved for the source database journal", (t) => {
  const { project } = temporaryProject(t, "pm-schema-reserved-output-");
  const dbPath = projectDatabasePath(project);
  const before = snapshot(project);
  const output = `${dbPath}-journal`;

  assert.throws(
    () => upgradeProject(project, {
      out: output,
      migrations: [{ from: 1, to: 2, up() {}, verify() {} }],
    }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(existsSync(output), false);
  assert.deepEqual(snapshot(project), before);
});

test("consecutive synthetic v2 and v3 migrations alter columns, rebuild a table, and preserve project revision", (t) => {
  const { project, initialized } = temporaryProject(t);
  const migrations = migrationsToThree();
  assert.equal(readSchemaStatus(project, { migrations }).status, "upgrade_available");
  const result = upgradeProject(project, { migrations });
  assert.equal(result.status, "upgraded");
  assert.equal(result.from, 1);
  assert.equal(result.to, 3);
  assert.equal(result.projectId, initialized.id);
  assert.equal(result.revision, 2);
  assert.equal(existsSync(result.backup.out), true);

  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT version FROM pm_project_schema WHERE id = 1").get().version, 3);
    assert.deepEqual(
      { ...db.prepare("SELECT value, note, rank FROM synthetic_items WHERE id = 1").get() },
      { value: "version-2-rebuilt", note: "added", rank: 1 },
    );
    assert.equal(db.prepare("SELECT revision FROM pm_project_meta WHERE id = 1").get().revision, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pm_project_history").get().count, 2);
  } finally {
    db.close();
  }
  assert.equal(readSchemaStatus(project, { migrations }).status, "current");
});

test("migration version writes and validation cannot be shadowed by a temporary table", (t) => {
  const { project } = temporaryProject(t, "pm-schema-shadowed-version-");
  const result = upgradeProject(project, {
    migrations: [{
      from: 1,
      to: 2,
      up(db) {
        db.exec(`
          CREATE TEMP TABLE pm_project_schema AS
            SELECT * FROM main.pm_project_schema;
          CREATE TABLE main.synthetic_v2_marker (id INTEGER PRIMARY KEY);
        `);
      },
      verify() {},
    }],
  });

  assert.equal(result.status, "upgraded");
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    assert.equal(
      db.prepare("SELECT version FROM main.pm_project_schema WHERE id = 1").get().version,
      2,
    );
  } finally {
    db.close();
  }
});

test("rejected cross-realm promises are consumed while synchronous migration failure is reported", (t) => {
  const { project } = temporaryProject(t, "pm-schema-cross-realm-promise-");
  // 用 file URL 作为模块说明符：Windows 绝对路径不是合法的 ESM 说明符
  const moduleUrl = new URL("../src/schema-upgrade.js", import.meta.url).href;
  const script = String.raw`
    import { runInNewContext } from "node:vm";
    import { upgradeProject } from ${JSON.stringify(moduleUrl)};
    const unhandled = [];
    process.on("unhandledRejection", (reason) => unhandled.push(reason.message));
    let code;
    try {
      upgradeProject(process.argv[1], { migrations: [{
        from: 1,
        to: 2,
        up() {
          return runInNewContext("Promise.reject(new Error('foreign rejection'))");
        },
        verify() {},
      }] });
    } catch (error) {
      code = error.code;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.stdout.write(JSON.stringify({ code, unhandled }));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, project], {
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), {
    code: "MIGRATION_FAILED",
    unhandled: [],
  });
});

test("up, asynchronous return, verify throw, verify return, and final validation failures roll back fully and retain backup", async (t) => {
  const cases = [
    ["up throw", (db) => { db.exec("UPDATE synthetic_items SET value = 'changed'"); throw new Error("up failed"); }, () => undefined],
    ["up promise", (db) => { db.exec("UPDATE synthetic_items SET value = 'changed'"); return Promise.reject(new Error("async rejected")); }, () => undefined],
    ["verify throw", (db) => db.exec("UPDATE synthetic_items SET value = 'changed'"), () => { throw new Error("verify failed"); }],
    ["verify value", (db) => db.exec("UPDATE synthetic_items SET value = 'changed'"), () => true],
    ["identity", (db) => db.exec("UPDATE pm_project_meta SET project_id = 'changed' WHERE id = 1"), () => undefined],
  ];
  for (const [label, up, verify] of cases) {
    await t.test(label, () => {
      const fixture = temporaryProject(t, `pm-schema-failure-${label.replaceAll(" ", "-")}-`);
      const before = snapshot(fixture.project);
      let caught;
      try {
        upgradeProject(fixture.project, { migrations: [{ from: 1, to: 2, up, verify }] });
      } catch (error) {
        caught = error;
      }
      assert.equal(caught?.code, "MIGRATION_FAILED");
      assert.equal(caught.from, 1);
      assert.equal(caught.to, 2);
      assert.equal(typeof caught.backup, "string");
      assert.equal(existsSync(caught.backup), true);
      assert.ok(Object.hasOwn(caught, "cause"));
      assert.deepEqual(snapshot(fixture.project), before);
    });
  }
});

test("foreign key damage is detected by final validation and rolled back", (t) => {
  const { project } = temporaryProject(t);
  const before = snapshot(project);
  let caught;
  try {
    upgradeProject(project, {
      migrations: [{
        from: 1,
        to: 2,
        up(db) {
          db.exec("CREATE TABLE fk_parent (id INTEGER PRIMARY KEY)");
          db.exec("CREATE TABLE fk_child (parent_id INTEGER REFERENCES fk_parent(id))");
          db.exec("INSERT INTO fk_child (parent_id) VALUES (99)");
        },
        verify() {},
      }],
    });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught?.code, "MIGRATION_FAILED");
  assert.deepEqual(snapshot(project), before);
});

test("a final COMMIT failure is MIGRATION_FAILED and attempts rollback", (t) => {
  const { project } = temporaryProject(t, "pm-schema-commit-failure-");
  const before = snapshot(project);
  const originalExec = DatabaseSync.prototype.exec;
  let failed = false;
  DatabaseSync.prototype.exec = function patchedExec(sql) {
    if (!failed && sql === "COMMIT") {
      failed = true;
      throw new Error("synthetic commit failure");
    }
    return originalExec.call(this, sql);
  };
  let caught;
  try {
    upgradeProject(project, { migrations: migrationsToThree().slice(0, 1) });
  } catch (error) {
    caught = error;
  } finally {
    DatabaseSync.prototype.exec = originalExec;
  }
  assert.equal(failed, true);
  assert.equal(caught?.code, "MIGRATION_FAILED");
  assert.equal(caught.from, 1);
  assert.equal(caught.to, 2);
  assert.equal(existsSync(caught.backup), true);
  assert.deepEqual(snapshot(project), before);
});

test("a migration that commits or rolls back its savepoint transaction is classified as broken and keeps the backup", (t) => {
  for (const statement of ["COMMIT", "ROLLBACK"]) {
    const { project } = temporaryProject(t, `pm-schema-broken-${statement.toLowerCase()}-`);
    let caught;
    try {
      upgradeProject(project, {
        migrations: [{
          from: 1,
          to: 2,
          up(db) {
            if (statement === "COMMIT") db.exec("CREATE TABLE committed_before_break (value TEXT)");
            db.exec(statement);
          },
          verify() {},
        }],
      });
    } catch (error) {
      caught = error;
    }
    assert.equal(caught?.code, "MIGRATION_TRANSACTION_BROKEN");
    assert.equal(caught.from, 1);
    assert.equal(caught.to, 2);
    assert.equal(existsSync(caught.backup), true);
    assert.match(caught.message, /restore/i);
  }
});

test("SIGKILL during up leaves the original database recoverable and the pre-upgrade backup present", async (t) => {
  if (process.platform === "win32") return t.skip("requires SIGKILL");
  const { root, project, initialized } = temporaryProject(t, "pm-schema-kill-");
  const before = snapshot(project);
  const ready = join(root, "ready");
  const script = String.raw`
    import { writeFileSync } from "node:fs";
    import { upgradeProject } from ${JSON.stringify(fileURLToPath(new URL("../src/schema-upgrade.js", import.meta.url)))};
    const [project, ready] = process.argv.slice(1);
    upgradeProject(project, { migrations: [{ from: 1, to: 2, up(db) {
      db.exec("UPDATE synthetic_items SET value = 'uncommitted'; CREATE TABLE killed_change (value TEXT)");
      writeFileSync(ready, "ready");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }, verify() {} }] });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, project, ready], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  await waitFor(ready, child);
  const backups = stateBackupDirectory(initialized.id);
  assert.equal(readdirSync(backups).filter((name) => name.endsWith(".sqlite")).length, 1);
  child.kill("SIGKILL");
  const result = await childCompletion(child);
  assert.equal(result.signal, "SIGKILL");
  assert.deepEqual(snapshot(project), before);
});

test("upgrade succeeds in DELETE and WAL journal modes", (t) => {
  for (const mode of ["DELETE", "WAL"]) {
    const { project } = temporaryProject(t, `pm-schema-${mode.toLowerCase()}-`);
    const db = new DatabaseSync(projectDatabasePath(project));
    db.exec(`PRAGMA journal_mode = ${mode}`);
    db.close();
    const result = upgradeProject(project, { migrations: migrationsToThree().slice(0, 1) });
    assert.equal(result.status, "upgraded");
    assert.equal(snapshot(project).version, 2);
  }
});

test("two upgrading processes serialize: one upgrades and the other observes current", async (t) => {
  const { root, project } = temporaryProject(t, "pm-schema-concurrent-");
  const moduleUrl = new URL("../src/schema-upgrade.js", import.meta.url).href;
  const script = String.raw`
    import { upgradeProject } from ${JSON.stringify(moduleUrl)};
    const [project, pause] = process.argv.slice(1);
    const result = upgradeProject(project, { migrations: [{ from: 1, to: 2, up(db) {
      db.exec("ALTER TABLE synthetic_items ADD COLUMN concurrent_note TEXT");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(pause));
    }, verify() {} }] });
    process.stdout.write(JSON.stringify(result));
  `;
  const first = spawn(process.execPath, ["--input-type=module", "-e", script, project, "500"], { encoding: "utf8" });
  let firstOut = "";
  first.stdout.setEncoding("utf8");
  first.stdout.on("data", (chunk) => { firstOut += chunk; });
  await delay(50);
  const second = spawn(process.execPath, ["--input-type=module", "-e", script, project, "0"], { encoding: "utf8" });
  let secondOut = "";
  second.stdout.setEncoding("utf8");
  second.stdout.on("data", (chunk) => { secondOut += chunk; });
  const [a, b] = await Promise.all([childCompletion(first), childCompletion(second)]);
  assert.equal(a.status, 0);
  assert.equal(b.status, 0);
  const statuses = [JSON.parse(firstOut).status, JSON.parse(secondOut).status].sort();
  assert.deepEqual(statuses, ["current", "upgraded"]);
  assert.equal(snapshot(project).version, 2);
  assert.equal(
    readdirSync(stateBackupDirectory(projectId(project)))
      .filter((name) => name.endsWith(".sqlite")).length,
    1,
  );
});

test("pre-opened v1 stores reject every read family and writes after upgrade without changing v2", (t) => {
  const { project } = temporaryProject(t, "pm-schema-old-writer-");
  const old = new ProjectStore(project);
  upgradeProject(project, { migrations: migrationsToThree().slice(0, 1) });
  const before = snapshot(project);
  const calls = [
    () => old.info(),
    () => old.input("U-SEED"),
    () => old.tree(),
    () => old.nextQuestion(),
    () => old.brief(),
    () => old.workload("N-SEED"),
    () => old.progress(),
    () => old.intake(),
    () => old.owners(),
    () => old.dependencies(),
    () => old.dependencyImpact([]),
    () => old.snapshot(),
    () => old.history(),
    () => old.apply({
      expectedRevision: 2,
      actor: "old",
      reason: "must fail",
      changes: [{ op: "project.update", patch: { objective: "must not write" } }],
    }),
  ];
  try {
    for (const call of calls) assert.throws(call, expectCode("UNSUPPORTED_SCHEMA_VERSION"));
  } finally {
    old.close();
  }
  assert.deepEqual(snapshot(project), before);
  assert.throws(() => new ProjectStore(project), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
});

test("a v1 writer committed first is included, while a waiting pre-opened writer cannot write v2", async (t) => {
  const first = temporaryProject(t, "pm-schema-old-first-");
  const oldFirst = new ProjectStore(first.project);
  oldFirst.apply({
    expectedRevision: 2,
    actor: "old",
    reason: "commit before upgrade",
    changes: [{ op: "project.update", patch: { objective: "old writer committed" } }],
  });
  oldFirst.close();
  const upgraded = upgradeProject(first.project, { migrations: migrationsToThree().slice(0, 1) });
  assert.equal(upgraded.revision, 3);
  assert.equal(snapshot(first.project).meta.objective, "old writer committed");

  const second = temporaryProject(t, "pm-schema-old-waits-");
  const waitingStore = new ProjectStore(second.project);
  const ready = join(second.root, "upgrade-ready");
  const moduleUrl = new URL("../src/schema-upgrade.js", import.meta.url).href;
  const script = String.raw`
    import { writeFileSync } from "node:fs";
    import { upgradeProject } from ${JSON.stringify(moduleUrl)};
    const [project, ready] = process.argv.slice(1);
    upgradeProject(project, { migrations: [{ from: 1, to: 2, up(db) {
      db.exec("ALTER TABLE synthetic_items ADD COLUMN wait_note TEXT");
      writeFileSync(ready, "ready");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
    }, verify() {} }] });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, second.project, ready]);
  await waitFor(ready, child);
  assert.throws(
    () => waitingStore.apply({
      expectedRevision: 2,
      actor: "old",
      reason: "wait then fail",
      changes: [{ op: "project.update", patch: { objective: "must not write" } }],
    }),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  waitingStore.close();
  const result = await childCompletion(child);
  assert.equal(result.status, 0);
  assert.equal(snapshot(second.project).meta.revision, 2);
});

test("the pre-upgrade v1 backup restores into a new directory and remains writable by v1 code", (t) => {
  const { root, project, initialized } = temporaryProject(t, "pm-schema-restore-");
  const result = upgradeProject(project, { migrations: migrationsToThree().slice(0, 1) });
  const restored = join(root, "restored");
  mkdirSync(restored);
  const restore = restoreProject(restored, result.backup.out);
  assert.equal(restore.projectId, initialized.id);
  const store = new ProjectStore(restored);
  const applied = store.apply({
    expectedRevision: 2,
    actor: "restored-v1",
    reason: "continue after restore",
    changes: [{ op: "project.update", patch: { objective: "restored and writable" } }],
  });
  assert.equal(applied.revision, 3);
  store.close();

  const replaced = restoreProject(project, result.backup.out, { replace: true });
  assert.equal(replaced.projectId, initialized.id);
  const replacedStore = new ProjectStore(project);
  assert.equal(replacedStore.info().revision, 2);
  replacedStore.close();
});

test("CLI follows strict one-line JSON, exposes no migration injection, and includes migration error details only", (t) => {
  for (const args of [["--help"], ["help"], ["status", "--help"], ["upgrade", "--help"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(parseLine(result.stdout).usage, /schema-upgrade-cli\.js/);
  }
  for (const args of [[], ["unknown"], ["status"], ["upgrade", "--project"], ["status", "--project", "x", "--out", "x"], ["upgrade", "--project", "x", "--migrations", "x"]]) {
    assertCliFailure(runCli(args), "INVALID_ARGUMENT");
  }

  const { root, project } = temporaryProject(t, "pm-schema-cli-");
  const status = runCli(["status", "--project", project]);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(parseLine(status.stdout).status, "current");
  const out = join(root, "must-not-be-created.sqlite");
  const upgrade = runCli(["upgrade", "--project", project, "--out", out]);
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.equal(parseLine(upgrade.stdout).backup, null);
  assert.equal(existsSync(out), false);
});

test("missing and future databases return exact initialization/version errors without new files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-schema-missing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => readSchemaStatus(root), expectCode("NOT_INITIALIZED"));
  assert.throws(() => upgradeProject(root), expectCode("NOT_INITIALIZED"));
  assert.equal(existsSync(join(root, ".pm")), false);

  const { project } = temporaryProject(t, "pm-schema-future-");
  const db = new DatabaseSync(projectDatabasePath(project));
  db.exec("UPDATE pm_project_schema SET version = 2 WHERE id = 1");
  db.close();
  assert.throws(() => readSchemaStatus(project), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
  assert.throws(() => upgradeProject(project), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
});
