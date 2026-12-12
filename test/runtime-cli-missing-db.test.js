process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const RUNTIME_CLI = join(ROOT, "src", "cli.js");
const PROJECT_CLI = join(ROOT, "src", "project-cli.js");
const BASE = mkdtempSync(join(tmpdir(), "pm-runtime-missing-db-"));
after(() => rmSync(BASE, { recursive: true, force: true }));

let counter = 0;
function freshDir() {
  counter += 1;
  return join(BASE, `case-${counter}`);
}

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: BASE,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const READ_COMMANDS = [
  ["show"],
  ["history"],
  ["check", "--host", "claude-code", "--revision", "1"],
];

for (const command of READ_COMMANDS) {
  test(`runtime ${command[0]} on a missing database returns NOT_INITIALIZED and creates nothing`, () => {
    const project = freshDir();
    const db = join(project, ".pm", "project.sqlite");
    const result = run(RUNTIME_CLI, [command[0], "--db", db, ...command.slice(1)]);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    const lines = result.stderr.trim().split(/\r?\n/);
    assert.equal(lines.length, 1, result.stderr);
    assert.equal(JSON.parse(lines[0]).error.code, "NOT_INITIALIZED");
    assert.equal(existsSync(db), false, "database file must not be created");
    assert.equal(existsSync(project), false, "parent directories must not be created");
  });
}

test("runtime show and history still read an initialized project without a runtime profile", () => {
  const project = freshDir();
  mkdirSync(project);
  const init = run(PROJECT_CLI, [
    "init", "--project", project, "--name", "synthetic", "--objective", "synthetic objective",
  ]);
  assert.equal(init.status, 0, init.stderr);
  const db = JSON.parse(init.stdout).dbPath;

  const shown = run(RUNTIME_CLI, ["show", "--db", db]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout), null);

  const history = run(RUNTIME_CLI, ["history", "--db", db]);
  assert.equal(history.status, 0, history.stderr);
  assert.deepEqual(JSON.parse(history.stdout), []);

  const checked = run(RUNTIME_CLI, ["check", "--db", db, "--host", "claude-code", "--revision", "1"]);
  assert.equal(checked.status, 1);
  assert.equal(JSON.parse(checked.stderr.trim()).error.code, "NOT_CONFIRMED");
});
