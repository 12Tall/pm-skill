import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const projectCli = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const runtimeCli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const temporaryDirectories = new Set();

after(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "pm-stdin-input-"));
  temporaryDirectories.add(directory);
  return directory;
}

function run(script, args, input) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    input,
    timeout: 15000,
  });
}

function json(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function errorCode(result) {
  assert.equal(result.status, 1, result.stdout);
  return JSON.parse(result.stderr).error.code;
}

function initialize() {
  const project = temporaryDirectory();
  json(run(projectCli, [
    "init", "--project", project, "--name", "stdin test", "--objective", "test JSON stdin",
  ]));
  return project;
}

function batch() {
  return {
    expectedRevision: 1,
    actor: "stdin-test",
    reason: "exercise stdin input",
    changes: [
      {
        op: "input.add",
        id: "U-STDIN",
        kind: "user",
        text: "Add a stdin task",
        source: "test fixture",
      },
      {
        op: "node.add",
        id: "N-STDIN",
        title: "Task from stdin",
        category: "test",
        state: "planned",
        inputId: "U-STDIN",
        questionIds: [],
      },
    ],
  };
}

test("project apply reads a batch from stdin only for --file -", () => {
  const project = initialize();
  const applied = json(run(
    projectCli,
    ["apply", "--project", project, "--file", "-"],
    JSON.stringify(batch()),
  ));
  assert.equal(applied.revision, 2);
  const tree = json(run(projectCli, ["tree", "--project", project]));
  assert.equal(tree[0].id, "N-STDIN");
});

test("kind preview reads a proposal from stdin", () => {
  const project = initialize();
  json(run(
    projectCli,
    ["apply", "--project", project, "--file", "-"],
    JSON.stringify(batch()),
  ));
  const request = json(run(projectCli, ["kind-prepare", "--project", project]));
  const proposal = {
    contract: "pm.kind-proposal",
    version: 1,
    projectId: request.projectId,
    revision: request.revision,
    rootId: request.rootId,
    digest: request.digest,
    items: request.items.map(({ nodeId }) => ({
      nodeId,
      kind: "write",
      reason: "The task writes the requested change",
      questions: [],
    })),
  };
  const preview = json(run(
    projectCli,
    ["kind-preview", "--project", project, "--file", "-"],
    JSON.stringify(proposal),
  ));
  assert.equal(preview.changes.length, 1);
  assert.equal(preview.changes[0].nodeId, "N-STDIN");
  assert.equal(preview.changes[0].kind, "write");
});

test("runtime propose reads its config from stdin", () => {
  const project = initialize();
  const info = json(run(projectCli, ["info", "--project", project]));
  const defaults = json(run(runtimeCli, [
    "defaults", "--host", "claude-code", "--preset", "recommended",
  ]));
  const proposed = json(run(
    runtimeCli,
    ["propose", "--db", info.dbPath, "--config", "-"],
    JSON.stringify(defaults),
  ));
  assert.equal(proposed.revision, 1);
  const shown = json(run(runtimeCli, ["show", "--db", info.dbPath]));
  assert.equal(shown.revision, 1);
  assert.equal(shown.state, "pending");
});

test("invalid JSON from stdin has the same code as invalid JSON from a file", () => {
  const project = initialize();
  const file = join(project, "invalid.json");
  writeFileSync(file, "{");
  const fromFile = run(projectCli, ["apply", "--project", project, "--file", file]);
  const fromStdin = run(projectCli, ["apply", "--project", project, "--file", "-"], "{");
  assert.equal(errorCode(fromStdin), errorCode(fromFile));
});

test("help keeps existing placeholders and advertises stdin", () => {
  const projectHelp = json(run(projectCli, ["--help"]));
  assert.match(projectHelp.commands.apply, /JSON\|-/);
  assert.match(projectHelp.commands["kind-preview"], /PROPOSAL_JSON\|-/);
  assert.match(projectHelp.commands["kind-confirm"], /PROPOSAL_JSON\|-/);
  const runtimeHelp = json(run(runtimeCli, ["--help"]));
  assert.match(runtimeHelp.commands.propose, /FILE\|-/);
});

// Added by the main agent after P5c review round 1 (medium): only the
// literal argv value "-" selects stdin; " - " keeps naming a file.
test("propose --config with a padded dash reads the file, not stdin", () => {
  const dir = mkdtempSync(join(tmpdir(), "pm-stdin-dash-"));
  temporaryDirectories.add(dir);
  const defaults = spawnSync(process.execPath, [runtimeCli, "defaults", "--host", "claude-code", "--preset", "recommended"], { encoding: "utf8" });
  assert.equal(defaults.status, 0, defaults.stderr);
  writeFileSync(join(dir, "-"), defaults.stdout);
  const result = spawnSync(
    process.execPath,
    [runtimeCli, "propose", "--db", join(dir, "runtime.sqlite"), "--config", " - "],
    { cwd: dir, input: "not json", encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});
