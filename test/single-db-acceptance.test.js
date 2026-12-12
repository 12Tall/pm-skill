import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const projectCli = join(root, "src", "project-cli.js");
const runtimeCli = join(root, "src", "cli.js");
const htmlCli = join(root, "src", "html-cli.js");
const mcpServer = join(root, "src", "mcp-server.js");

function temporaryDirectory(t, prefix = "pm-single-db-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function run(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    input: options.input,
    timeout: options.timeout ?? 20000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function jsonOutput(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function errorCode(result) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  return JSON.parse(result.stderr).error.code;
}

function createProject(t, prefix = "pm-single-db-project-") {
  const directory = temporaryDirectory(t, prefix);
  const project = join(directory, "project");
  mkdirSync(project);
  jsonOutput(run(projectCli, [
    "init", "--project", project, "--name", "Single DB acceptance",
    "--objective", "Exercise stdin and fixed HTML outputs",
  ]));
  return { directory, project, db: join(project, ".pm", "project.sqlite") };
}

function createGitProject(t, prefix = "pm-single-db-git-") {
  const project = temporaryDirectory(t, prefix);
  writeFileSync(join(project, ".gitignore"), ".pm/\n");
  const git = spawnSync("git", ["init", "-q"], { cwd: project, encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  jsonOutput(run(projectCli, [
    "init", "--project", project, "--name", "Single DB acceptance",
    "--objective", "Exercise stdin and fixed HTML outputs",
  ]));
  return { project, db: join(project, ".pm", "project.sqlite") };
}

function batch() {
  return {
    expectedRevision: 1,
    actor: "single-db-acceptance-tester",
    reason: "exercise T-095 stdin acceptance",
    changes: [
      {
        op: "input.add",
        id: "U-STDIN",
        kind: "user",
        text: "Create the stdin-backed task",
        source: "T-095 acceptance fixture",
      },
      {
        op: "node.add",
        id: "N-STDIN",
        title: "Stdin-backed task",
        inputId: "U-STDIN",
      },
    ],
  };
}

function applyFromStdin(project) {
  return run(projectCli, ["apply", "--project", project, "--file", "-"], {
    input: JSON.stringify(batch()),
  });
}

function addNodeFromFile(directory, project) {
  const file = join(directory, "batch.json");
  writeFileSync(file, JSON.stringify(batch()));
  return jsonOutput(run(projectCli, ["apply", "--project", project, "--file", file]));
}

function exportHtml(project) {
  jsonOutput(run(htmlCli, ["export", "--project", project]));
  jsonOutput(run(htmlCli, ["export", "--project", project]));
  jsonOutput(run(htmlCli, ["gantt", "--project", project, "--continuous"]));
}

function projectEntries(project) {
  const entries = [];
  function walk(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else entries.push(relative(project, path).split(sep).join("/"));
    }
  }
  walk(project);
  return entries.sort();
}

async function mcpBrief(t, project) {
  const child = spawn(process.execPath, [mcpServer], {
    cwd: root,
    env: { ...process.env, PM_SKILL_USAGE_LOG: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let buffer = "";
  let stderr = "";
  const responses = [];
  const waiters = [];
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line === "") continue;
      const value = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else responses.push(value);
    }
  });
  const next = () => responses.length > 0
    ? Promise.resolve(responses.shift())
    : new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP timeout: ${stderr}`)), 10000);
      waiters.push((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  const send = async (value) => {
    child.stdin.write(`${JSON.stringify(value)}\n`);
    return next();
  };

  const initialized = await send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  });
  assert.equal(initialized.id, 1);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const response = await send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "pm_brief", arguments: { project } },
  });
  assert.equal(response.id, 2);
  assert.equal(response.result.isError, false);
  assert.equal(response.result.structuredContent.project.revision >= 1, true);
  child.stdin.end();
  return response.result.structuredContent;
}

async function proposeFromDefaults(db) {
  const defaults = run(runtimeCli, [
    "defaults", "--host", "claude-code", "--preset", "recommended",
  ]);
  assert.equal(defaults.status, 0, defaults.stderr);
  const proposed = jsonOutput(run(runtimeCli, ["propose", "--db", db, "--config", "-"], {
    input: defaults.stdout,
  }));
  const shown = jsonOutput(run(runtimeCli, ["show", "--db", db]));
  assert.equal(shown.revision, proposed.revision);
  assert.equal(shown.state, "pending");
  return proposed;
}

test("S1 apply --file - increments revision and tree contains the node", (t) => {
  const { project } = createGitProject(t);
  const applied = jsonOutput(applyFromStdin(project));
  assert.deepEqual(applied, { revision: 2, applied: 2 });
  const tree = jsonOutput(run(projectCli, ["tree", "--project", project]));
  assert.equal(tree[0].id, "N-STDIN");
});

test("S2 file and stdin batches produce identical tree output", (t) => {
  const fileProject = createProject(t, "pm-single-db-file-");
  const stdinProject = createProject(t, "pm-single-db-stdin-");
  addNodeFromFile(fileProject.directory, fileProject.project);
  jsonOutput(applyFromStdin(stdinProject.project));
  const fromFile = run(projectCli, ["tree", "--project", fileProject.project]);
  const fromStdin = run(projectCli, ["tree", "--project", stdinProject.project]);
  assert.equal(fromFile.status, 0, fromFile.stderr);
  assert.equal(fromStdin.status, 0, fromStdin.stderr);
  assert.equal(fromStdin.stdout, fromFile.stdout);
});

test("S3 invalid JSON on stdin has the file variant error code", (t) => {
  const { directory, project } = createProject(t);
  const invalid = "{\"broken\":";
  const file = join(directory, "invalid.json");
  writeFileSync(file, invalid);
  const fileResult = run(projectCli, ["apply", "--project", project, "--file", file]);
  const stdinResult = run(projectCli, ["apply", "--project", project, "--file", "-"], {
    input: invalid,
  });
  assert.equal(errorCode(stdinResult), errorCode(fileResult));
});

test("S4 invalid kind proposal on stdin has the file variant error code", (t) => {
  const { directory, project } = createProject(t);
  const invalid = JSON.stringify({});
  const file = join(directory, "invalid-proposal.json");
  writeFileSync(file, invalid);
  const fileResult = run(projectCli, ["kind-preview", "--project", project, "--file", file]);
  const stdinResult = run(projectCli, ["kind-preview", "--project", project, "--file", "-"], {
    input: invalid,
  });
  assert.equal(errorCode(stdinResult), errorCode(fileResult));
});

test("S5 runtime defaults can be proposed through stdin and shown pending", async (t) => {
  const { db } = createProject(t);
  const proposed = await proposeFromDefaults(db);
  assert.equal(proposed.state, "pending");
});

test("S6 default HTML outputs are one overwritten file per kind", (t) => {
  const { directory, project } = createProject(t);
  addNodeFromFile(directory, project);
  exportHtml(project);
  assert.deepEqual(readdirSync(join(project, ".pm")).sort(), [
    "gantt.html",
    "plan.html",
    "project.sqlite",
  ]);
});

test("S7 the combined project contains only the ignored database and fixed HTML outputs", async (t) => {
  const { project, db } = createGitProject(t);
  jsonOutput(applyFromStdin(project));
  await proposeFromDefaults(db);
  exportHtml(project);
  await mcpBrief(t, project);
  assert.deepEqual(projectEntries(project), [
    ".gitignore",
    ".pm/gantt.html",
    ".pm/plan.html",
    ".pm/project.sqlite",
  ]);
});

test("S8 MCP pm_brief over stdio still works", async (t) => {
  const { project } = createProject(t);
  const brief = await mcpBrief(t, project);
  assert.equal(brief.project.revision, 1);
});
