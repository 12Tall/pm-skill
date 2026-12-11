import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "self-evolution is for this repository's Linux CI only");
import * as evolve from "../src/evolve.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";

const { boundDiff, runCycle } = evolve;

function segment(path, body = "+value\n") {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -0,0 +1 @@",
    body,
  ].join("\n");
}

function file(path, added = 1, deleted = 0) {
  return { path, added, deleted };
}

function assertInvalid(input) {
  assert.throws(
    () => boundDiff(input),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
}

test("boundDiff discards preamble and joins included whole-file segments in Git order", () => {
  const first = segment("first.js");
  const second = segment("second.js");
  const result = boundDiff({
    diff: `untrusted preamble\n${first}\n${second}`,
    files: [file("first.js"), file("second.js")],
    budgetBytes: Buffer.byteLength(`${first}\n${second}`),
  });
  assert.deepEqual(result, {
    text: `${first}\n${second}`,
    included: ["first.js", "second.js"],
    omitted: [],
  });
});

test("boundDiff returns all paths as omitted when segment and file counts differ", () => {
  assert.deepEqual(
    boundDiff({
      diff: segment("only.js"),
      files: [file("only.js"), file("missing.js")],
      budgetBytes: 10000,
    }),
    { text: "", included: [], omitted: ["only.js", "missing.js"] },
  );
});

test("boundDiff skips an oversized segment and continues with a later small segment", () => {
  const large = segment("large.js", `+${"x".repeat(200)}\n`);
  const small = segment("small.js");
  const result = boundDiff({
    diff: `${large}\n${small}`,
    files: [file("large.js"), file("small.js")],
    budgetBytes: Buffer.byteLength(small),
  });
  assert.deepEqual(result, {
    text: small,
    included: ["small.js"],
    omitted: ["large.js"],
  });
});

test("boundDiff includes a segment whose UTF-8 byte size exactly equals the budget", () => {
  const diff = segment("exact.js");
  const result = boundDiff({
    diff,
    files: [file("exact.js")],
    budgetBytes: Buffer.byteLength(diff),
  });
  assert.deepEqual(result, {
    text: diff,
    included: ["exact.js"],
    omitted: [],
  });
});

test("boundDiff measures multibyte diff content in UTF-8 bytes rather than characters", () => {
  const diff = segment("unicode.js", "+界\n");
  assert.ok(Buffer.byteLength(diff) > diff.length);
  assert.deepEqual(
    boundDiff({
      diff,
      files: [file("unicode.js")],
      budgetBytes: diff.length,
    }),
    { text: "", included: [], omitted: ["unicode.js"] },
  );
});

test("boundDiff accepts binary numstat metadata", () => {
  const diff = segment("asset.bin", "Binary files differ\n");
  assert.deepEqual(
    boundDiff({
      diff,
      files: [{ path: "asset.bin", added: null, deleted: null }],
      budgetBytes: Buffer.byteLength(diff),
    }),
    { text: diff, included: ["asset.bin"], omitted: [] },
  );
});

test("boundDiff rejects invalid arguments with INVALID_ARGUMENT", () => {
  for (const input of [
    null,
    {},
    { diff: Buffer.from("x"), files: [], budgetBytes: 0 },
    { diff: "", files: {}, budgetBytes: 0 },
    { diff: "", files: [], budgetBytes: -1 },
    { diff: "", files: [], budgetBytes: Number.MAX_SAFE_INTEGER + 1 },
    { diff: "", files: [{ path: 1, added: 0, deleted: 0 }], budgetBytes: 0 },
    { diff: "", files: [{ path: "a", added: -1, deleted: 0 }], budgetBytes: 0 },
    { diff: "", files: [{ path: "a", added: 1.5, deleted: 0 }], budgetBytes: 0 },
    { diff: "", files: [{ path: "a", added: null, deleted: 0 }], budgetBytes: 0 },
  ]) {
    assertInvalid(input);
  }
});

function command(cwd, program, args) {
  const result = spawnSync(program, args, {
    cwd,
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 2 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `${program} ${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function git(cwd, args) {
  return command(cwd, "git", args);
}

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "evolve-diff-budget-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function createProject(t) {
  const parent = temporaryDirectory(t);
  const remote = join(parent, "origin.git");
  const project = join(parent, "project");
  mkdirSync(project);
  command(parent, "git", ["init", "--bare", "--initial-branch=main", remote]);
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.name", "Diff Budget Test"]);
  git(project, ["config", "user.email", "diff-budget@example.invalid"]);
  writeFileSync(join(project, ".gitignore"), ".pm/\n");
  writeFileSync(join(project, "package.json"), `${JSON.stringify({ name: "pm-skill", private: true, type: "module" })}\n`);
  writeFileSync(join(project, "SKILL.md"), "# Synthetic fixture\n");
  mkdirSync(join(project, "src"));
  writeFileSync(join(project, "src", "evolve.js"), "export {};\n");
  writeFileSync(join(project, "src", "old-name.js"), "export const renamed = true;\n");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "base"]);
  git(project, ["remote", "add", "origin", remote]);
  git(project, ["push", "-u", "origin", "main"]);

  ProjectStore.initialize(project, { name: "Fixture", objective: "Test bounded acceptance diff" });
  const plans = new ProjectStore(project);
  try {
    plans.apply({
      expectedRevision: 1,
      actor: "acceptance-test",
      reason: "add synthetic work",
      changes: [{
        op: "node.add",
        id: "N-DIFF",
        title: "Bound acceptance diff",
        state: "planned",
        acceptance: "The bounded acceptance prompt is correct",
      }],
    });
  } finally {
    plans.close();
  }

  const runtime = new RuntimeStore(projectDatabasePath(project));
  try {
    const pending = runtime.propose({
      schemaVersion: 1,
      host: "pi",
      dispatchMode: "external-cli",
      scheduler: { provider: "fake", model: "scheduler" },
      implementer: { provider: "fake", model: "implementer" },
      tester: { provider: "fake", model: "tester" },
      compaction: { threshold: 0.7, capability: "unknown" },
    });
    runtime.confirm({ revision: pending.revision, actor: "user", evidence: "synthetic approval" });
  } finally {
    runtime.close();
  }
  return project;
}

function success(task, text = "done") {
  return {
    ok: true,
    reason: null,
    text,
    stderr: "",
    exitCode: 0,
    signal: null,
    durationMs: 1,
    model: task.model,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
  };
}

test("runCycle acceptance prompt lists all files, reports omitted whole-file diffs, and expands renames", { timeout: 30000 }, async (t) => {
  const project = createProject(t);
  const plan = {
    decision: "implement",
    nodeId: "N-DIFF",
    summary: "exercise bounded diff",
    files: ["src/huge.js", "src/new-name.js", "src/old-name.js"],
    testFile: "test/evolved/diff-budget.test.js",
    acceptance: ["The acceptance prompt is bounded."],
    brief: "Add one large file and rename one small file.",
  };
  let schedulerCalls = 0;
  let acceptancePrompt;
  const runWorker = async (task) => {
    if (task.model === "fake/scheduler") {
      schedulerCalls += 1;
      if (schedulerCalls === 1) return success(task, JSON.stringify(plan));
      acceptancePrompt = task.prompt;
      return success(task, JSON.stringify({ accept: true, nodeComplete: true, reasons: ["accepted"] }));
    }
    if (task.model === "fake/implementer") {
      writeFileSync(join(task.cwd, "src", "huge.js"), `export const huge = ${JSON.stringify("x".repeat(60000))};\n`);
      return success(task);
    }
    if (task.model === "fake/tester") {
      mkdirSync(join(task.cwd, "test", "evolved"), { recursive: true });
      writeFileSync(
        join(task.cwd, "test", "evolved", "diff-budget.test.js"),
        'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("fixture", () => assert.equal(1, 1));\n',
      );
      return success(task);
    }
    throw new Error(`unexpected model ${task.model}`);
  };
  let gateCalls = 0;
  const runGate = async ({ tree, testFile }) => {
    gateCalls += 1;
    if (gateCalls === 2) {
      rmSync(join(tree, "src", "old-name.js"));
      writeFileSync(join(tree, "src", "new-name.js"), "export const renamed = true;\n");
      git(tree, ["add", "-A"]);
    }
    return {
      ok: true,
      regression: { pass: 1, fail: 0, skipped: 0 },
      evolved: testFile ? { pass: 1, fail: 0, skipped: 0 } : null,
      reasons: [],
      outputTail: "",
    };
  };

  const report = await runCycle({ project, push: false }, { runWorker, runGate });
  assert.equal(report.status, "ready", JSON.stringify(report));
  assert.equal(Buffer.byteLength(acceptancePrompt), acceptancePrompt.length);
  assert.ok(Buffer.byteLength(acceptancePrompt) <= 100000);
  const changedFiles = [
    "Changed files (4):",
    '"src/huge.js" +1 -0',
    '"src/new-name.js" +1 -0',
    '"src/old-name.js" +0 -1',
    '"test/evolved/diff-budget.test.js" +3 -0',
  ].join("\n");
  const omittedFiles =
    'Not in the diff below because of its size limit; read these files in the working tree: ["src/huge.js"]';
  const diffHeading = "Diff of whole files (at most 49152 bytes):\n";
  assert.ok(acceptancePrompt.includes(`${changedFiles}\n\n${omittedFiles}\n\n${diffHeading}`));
  assert.equal(acceptancePrompt.includes("Complete diff:"), false);
  const boundedDiff = acceptancePrompt.split("Diff of whole files (at most 49152 bytes):\n")[1];
  assert.ok(boundedDiff.includes("diff --git a/src/new-name.js b/src/new-name.js"));
  assert.ok(boundedDiff.includes("diff --git a/src/old-name.js b/src/old-name.js"));
  assert.equal(boundedDiff.includes("diff --git a/src/huge.js b/src/huge.js"), false);
});
