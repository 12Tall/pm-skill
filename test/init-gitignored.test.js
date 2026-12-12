import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCli = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const originalKeys = [
  "id",
  "name",
  "objective",
  "revision",
  "createdAt",
  "updatedAt",
  "dbPath",
];

function temporaryProject(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(root, "project");
  mkdirSync(project);
  return project;
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: 15000,
  });
}

function initialize(project, expectedGitIgnored) {
  const result = run(process.execPath, [
    projectCli,
    "init",
    "--project",
    project,
    "--name",
    "Git ignored test",
    "--objective",
    "Report whether Git ignores the project database",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim().split("\n").length, 1);

  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output), [...originalKeys, "gitIgnored"]);
  assert.match(output.id, /^[0-9a-f-]{20,}$/i);
  assert.equal(output.name, "Git ignored test");
  assert.equal(
    output.objective,
    "Report whether Git ignores the project database",
  );
  assert.equal(output.revision, 1);
  assert.equal(new Date(output.createdAt).toISOString(), output.createdAt);
  assert.equal(new Date(output.updatedAt).toISOString(), output.updatedAt);
  assert.equal(output.dbPath, join(realpathSync(project), ".pm", "project.sqlite"));
  assert.equal(output.gitIgnored, expectedGitIgnored);
}

function initializeGit(project) {
  const result = run("git", ["init", "-q"], { cwd: project });
  assert.equal(result.status, 0, result.stderr);
}

test("init reports true when Git ignores .pm/project.sqlite", (t) => {
  const project = temporaryProject(t, "pm-init-gitignored-true-");
  initializeGit(project);
  writeFileSync(join(project, ".gitignore"), ".pm/\n");
  initialize(project, true);
});

test("init reports false when Git does not ignore .pm/project.sqlite", (t) => {
  const project = temporaryProject(t, "pm-init-gitignored-false-");
  initializeGit(project);
  initialize(project, false);
});

test("init reports null outside a Git work tree", (t) => {
  const probe = run("git", ["-C", tmpdir(), "rev-parse", "--show-toplevel"]);
  if (probe.status === 0) {
    t.skip("os.tmpdir() is inside a Git work tree");
    return;
  }
  const project = temporaryProject(t, "pm-init-gitignored-null-");
  initialize(project, null);
});
