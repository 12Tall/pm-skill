import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { restoreProject } from "../src/project-backup.js";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";
import { upgradeProject } from "../src/schema-upgrade.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const backupCliPath = fileURLToPath(new URL("../src/backup-cli.js", import.meta.url));
const POSIX = process.platform !== "win32";

function temporaryDirectory(t, prefix = "pm-backup-state-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function projectMetadata(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    const row = db
      .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
      .get();
    return { projectId: row.project_id, revision: row.revision };
  } finally {
    db.close();
  }
}

function createProject(t, prefix = "pm-backup-state-project-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "project");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Backup state acceptance project",
    objective: "Verify backups live outside the managed project",
  });
  return { root, project, dbPath: projectDatabasePath(project), ...projectMetadata(project) };
}

function mutateProject(project, id) {
  const before = projectMetadata(project);
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: before.revision,
      actor: "independent-backup-state-tester",
      reason: "create a newer database to replace",
      changes: [
        {
          op: "input.add",
          id,
          kind: "observation",
          text: `Synthetic change ${id}`,
          source: "T-094 acceptance fixture",
        },
      ],
    });
  } finally {
    store.close();
  }
  return projectMetadata(project);
}

function runBackupCli(args, env = {}) {
  return spawnSync(process.execPath, [backupCliPath, ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 20_000,
  });
}

function parseJsonLine(text, label) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "", `${label}: expected JSON output`);
  assert.equal(trimmed.split("\n").length, 1, `${label}: expected one JSON line`);
  return JSON.parse(trimmed);
}

function success(result, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  return parseJsonLine(result.stdout, label);
}

function failure(result, code, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseJsonLine(result.stderr, label);
  assert.equal(payload.error?.code, code, `${label}: error code`);
  return payload;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function mode(path) {
  return statSync(path).mode & 0o777;
}

function assertMode(path, expected) {
  if (POSIX) assert.equal(mode(path), expected, `${path}: mode`);
}

function stateBackupDir(stateRoot, projectId) {
  return join(stateRoot, "backups", projectId);
}

function explicitBackup(t, fixture, name = "restore-source.sqlite") {
  const file = join(temporaryDirectory(t, "pm-backup-state-source-"), name);
  const payload = success(
    runBackupCli(["backup", "--project", fixture.project, "--out", file]),
    "explicit backup",
  );
  assert.equal(resolve(payload.out), resolve(file));
  return file;
}

function withStateEnvironment(stateRoot, operation) {
  const had = Object.hasOwn(process.env, "PM_SKILL_STATE_DIR");
  const previous = process.env.PM_SKILL_STATE_DIR;
  process.env.PM_SKILL_STATE_DIR = stateRoot;
  try {
    return operation();
  } finally {
    if (had) process.env.PM_SKILL_STATE_DIR = previous;
    else delete process.env.PM_SKILL_STATE_DIR;
  }
}

function oneStepMigration() {
  return [
    {
      from: 1,
      to: 2,
      up(db) {
        db.exec("CREATE TABLE t094_upgrade_marker(id INTEGER PRIMARY KEY)");
      },
      verify(db) {
        const row = db
          .prepare("SELECT name FROM sqlite_schema WHERE name = 't094_upgrade_marker'")
          .get();
        if (row?.name !== "t094_upgrade_marker") throw new Error("marker missing");
      },
    },
  ];
}

test("B1 default backup uses the private per-user state directory", { concurrency: false }, (t) => {
  const fixture = createProject(t, "pm-backup-state-b1-");
  const stateRoot = temporaryDirectory(t, "pm-backup-state-root-b1-");
  const expectedDir = stateBackupDir(stateRoot, fixture.projectId);

  const payload = success(
    runBackupCli(["backup", "--project", fixture.project], {
      PM_SKILL_STATE_DIR: stateRoot,
    }),
    "B1 default backup",
  );
  const output = resolve(payload.out);

  assert.equal(dirname(output), resolve(expectedDir));
  assert.match(basename(output), /^\d{8}T\d{6}Z-r\d+(?:-\d+)?\.sqlite$/u);
  assert.equal(existsSync(output), true);
  assertMode(output, 0o600);
  assertMode(join(stateRoot, "backups"), 0o700);
  assertMode(expectedDir, 0o700);
  assert.equal(existsSync(join(fixture.project, ".pm", "backups")), false);
});

test("B2 two default backups publish distinct files without overwrite", { concurrency: false }, (t) => {
  const fixture = createProject(t, "pm-backup-state-b2-");
  const stateRoot = temporaryDirectory(t, "pm-backup-state-root-b2-");
  const env = { PM_SKILL_STATE_DIR: stateRoot };

  const first = success(
    runBackupCli(["backup", "--project", fixture.project], env),
    "B2 first backup",
  );
  const firstBytes = readFileSync(resolve(first.out));
  const second = success(
    runBackupCli(["backup", "--project", fixture.project], env),
    "B2 second backup",
  );
  const expectedDir = stateBackupDir(stateRoot, fixture.projectId);

  assert.notEqual(resolve(first.out), resolve(second.out));
  assert.equal(dirname(resolve(first.out)), resolve(expectedDir));
  assert.equal(dirname(resolve(second.out)), resolve(expectedDir));
  assert.deepEqual(readFileSync(resolve(first.out)), firstBytes);
  assert.equal(readdirSync(expectedDir).length, 2);
});

test("B3 same-device replace archives the old database in state", { concurrency: false }, (t) => {
  const fixture = createProject(t, "pm-backup-state-b3-");
  const backup = explicitBackup(t, fixture);
  const newer = mutateProject(fixture.project, "O-B3-NEWER");
  const stateRoot = temporaryDirectory(t, "pm-backup-state-root-b3-");

  const payload = success(
    runBackupCli(
      ["restore", "--project", fixture.project, "--file", backup, "--replace"],
      { PM_SKILL_STATE_DIR: stateRoot },
    ),
    "B3 replace",
  );
  const previousDir = resolve(payload.previous.dir);
  const expectedParent = stateBackupDir(stateRoot, fixture.projectId);

  assert.equal(payload.previous.location, "state");
  assert.equal(payload.previous.revision, newer.revision);
  assert.equal(dirname(previousDir), resolve(expectedParent));
  assert.match(basename(previousDir), /^before-restore-/u);
  assert.equal(existsSync(join(previousDir, "project.sqlite")), true);
  assertMode(previousDir, 0o700);
  assert.equal(existsSync(join(fixture.project, ".pm", "backups")), false);
});

test("B4 simulated cross-device replace falls back to the project archive", { concurrency: false }, (t) => {
  const fixture = createProject(t, "pm-backup-state-b4-");
  const backup = explicitBackup(t, fixture);
  const newer = mutateProject(fixture.project, "O-B4-NEWER");
  const stateRoot = temporaryDirectory(t, "pm-backup-state-root-b4-");
  const originalStatSync = fs.statSync;

  fs.statSync = function simulatedDevice(path, ...args) {
    const result = originalStatSync(path, ...args);
    if (resolve(String(path)).startsWith(`${resolve(stateRoot)}${sep}`)) {
      const overridden = Object.create(result);
      Object.defineProperty(overridden, "dev", { value: result.dev + 1 });
      return overridden;
    }
    return result;
  };
  syncBuiltinESMExports();

  let payload;
  try {
    payload = withStateEnvironment(stateRoot, () =>
      restoreProject(fixture.project, backup, { replace: true }),
    );
  } finally {
    fs.statSync = originalStatSync;
    syncBuiltinESMExports();
  }

  const previousDir = resolve(payload.previous.dir);
  assert.equal(payload.previous.location, "project");
  assert.equal(payload.previous.revision, newer.revision);
  assert.equal(dirname(previousDir), resolve(fixture.project, ".pm", "backups"));
  assert.match(basename(previousDir), /^before-restore-/u);
  assert.equal(existsSync(join(previousDir, "project.sqlite")), true);
});

test("B5 schema upgrade default backup uses the state directory", { concurrency: false }, (t) => {
  const fixture = createProject(t, "pm-backup-state-b5-");
  const stateRoot = temporaryDirectory(t, "pm-backup-state-root-b5-");
  const result = withStateEnvironment(stateRoot, () =>
    upgradeProject(fixture.project, { migrations: oneStepMigration() }),
  );

  assert.equal(result.status, "upgraded");
  assert.equal(result.projectId, fixture.projectId);
  assert.notEqual(result.backup, null);
  assert.equal(
    dirname(resolve(result.backup.out)),
    resolve(stateBackupDir(stateRoot, fixture.projectId)),
  );
  assert.equal(existsSync(result.backup.out), true);
  assertMode(result.backup.out, 0o600);
  assert.equal(existsSync(join(fixture.project, ".pm", "backups")), false);
});

test("B6 legacy project backup remains untouched and restorable", { concurrency: false }, (t) => {
  const fixture = createProject(t, "pm-backup-state-b6-");
  const legacyDir = join(fixture.project, ".pm", "backups");
  mkdirSync(legacyDir, { mode: 0o700 });
  if (POSIX) chmodSync(legacyDir, 0o700);
  const legacy = join(legacyDir, "old.sqlite");
  success(
    runBackupCli(["backup", "--project", fixture.project, "--out", legacy]),
    "B6 create legacy backup",
  );
  const legacyHash = sha256(legacy);
  const stateRoot = temporaryDirectory(t, "pm-backup-state-root-b6-");

  success(
    runBackupCli(["backup", "--project", fixture.project], {
      PM_SKILL_STATE_DIR: stateRoot,
    }),
    "B6 new default backup",
  );
  assert.equal(sha256(legacy), legacyHash);

  rmSync(fixture.dbPath);
  const restored = success(
    runBackupCli(["restore", "--project", fixture.project, "--file", legacy], {
      PM_SKILL_STATE_DIR: stateRoot,
    }),
    "B6 restore legacy backup",
  );
  assert.equal(restored.projectId, fixture.projectId);
  assert.equal(sha256(legacy), legacyHash);
  assert.equal(existsSync(fixture.dbPath), true);
});

test("B7 relative override is ignored in favor of HOME fallback", { concurrency: false }, (t) => {
  const fixture = createProject(t, "pm-backup-state-b7-");
  const home = temporaryDirectory(t, "pm-backup-state-home-b7-");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !["HOME", "LOCALAPPDATA", "PM_SKILL_STATE_DIR", "XDG_STATE_HOME"].includes(key),
    ),
  );
  Object.assign(env, {
    HOME: home,
    PM_SKILL_STATE_DIR: "relative-state-dir",
    XDG_STATE_HOME: "",
    ...(process.platform === "win32" ? { LOCALAPPDATA: home } : {}),
  });
  const result = spawnSync(
    process.execPath,
    [backupCliPath, "backup", "--project", fixture.project],
    {
      cwd: repositoryRoot,
      env,
      encoding: "utf8",
      timeout: 20_000,
    },
  );
  const payload = success(result, "B7 fallback backup");
  // Windows: %LOCALAPPDATA%\\pm-skill; elsewhere: $HOME/.local/state/pm-skill.
  const expectedDir = process.platform === "win32"
    ? join(home, "pm-skill", "backups", fixture.projectId)
    : join(home, ".local", "state", "pm-skill", "backups", fixture.projectId);

  assert.equal(dirname(resolve(payload.out)), resolve(expectedDir));
  assert.equal(existsSync(join(repositoryRoot, "relative-state-dir")), false);
  assert.equal(existsSync(join(fixture.project, ".pm", "backups")), false);
});

test("B8 a symlinked state backup directory is rejected without writes", { concurrency: false }, (t) => {
  const fixture = createProject(t, "pm-backup-state-b8-");
  const stateRoot = temporaryDirectory(t, "pm-backup-state-root-b8-");
  const external = temporaryDirectory(t, "pm-backup-state-external-b8-");
  const backupsRoot = join(stateRoot, "backups");
  mkdirSync(backupsRoot, { mode: 0o700 });
  symlinkSync(external, join(backupsRoot, fixture.projectId), "dir");

  const result = runBackupCli(["backup", "--project", fixture.project], {
    PM_SKILL_STATE_DIR: stateRoot,
  });

  assert.equal(lstatSync(join(backupsRoot, fixture.projectId)).isSymbolicLink(), true);
  assert.deepEqual(readdirSync(external), []);
  assert.equal(existsSync(join(fixture.project, ".pm", "backups")), false);
  failure(result, "INVALID_ARGUMENT", "B8 symlinked state directory");
});
