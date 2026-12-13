import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ProjectStore } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));

function runCli(args, input = undefined) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    input,
    timeout: 20_000,
  });
}

function parseSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.endsWith("\n"), true);
  return JSON.parse(result.stdout);
}

function parseFailure(result, code) {
  assert.notEqual(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, code);
  return payload.error;
}

function projectFixture(t, prefix = "pm-next-task-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  parseSuccess(
    runCli([
      "init",
      "--project",
      project,
      "--name",
      "Synthetic next task project",
      "--objective",
      "Exercise the next-task contract",
    ]),
  );
  let revision = 1;
  return {
    root,
    project,
    apply(changes) {
      const payload = {
        expectedRevision: revision,
        actor: "next-task-test",
        reason: "exercise next-task behavior",
        changes,
      };
      const result = parseSuccess(
        runCli(["apply", "--project", project, "--file", "-"], JSON.stringify(payload)),
      );
      revision = result.revision;
      return result;
    },
  };
}

function input(id, kind = "user") {
  return {
    op: "input.add",
    id,
    kind,
    text: `Synthetic source ${id}`,
    source: "synthetic next-task test",
  };
}

function node(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Task ${id}`,
    ...overrides,
  };
}

function nextTask(project, rootId = null) {
  const args = ["next-task", "--project", project];
  if (rootId !== null) args.push("--root", rootId);
  return parseSuccess(runCli(args));
}

test("next-task uses state priority and id preorder while selecting only pending leaves", (t) => {
  const fixture = projectFixture(t);
  fixture.apply([
    node("Z-ROOT"),
    node("Z-PLANNED", { parentId: "Z-ROOT" }),
    node("Z-INPROGRESS", {
      parentId: "Z-ROOT",
      state: "in_progress",
      acceptance: "Synthetic acceptance",
    }),
    node("A-ROOT"),
    node("B-PLANNED", { parentId: "A-ROOT" }),
    node("A-BLOCKED", { parentId: "A-ROOT", state: "blocked" }),
    node("A-DONE", {
      parentId: "A-ROOT",
      state: "done",
      acceptance: "Synthetic acceptance",
      evidence: "Synthetic evidence",
    }),
    node("A-CANCELLED", { parentId: "A-ROOT", state: "cancelled" }),
    node("A-GROUP", { parentId: "A-ROOT" }),
    node("A-GROUP-CHILD", { parentId: "A-GROUP", state: "blocked" }),
  ]);

  const result = nextTask(fixture.project);
  assert.deepEqual(result.task, {
    id: "Z-INPROGRESS",
    title: "Task Z-INPROGRESS",
    state: "in_progress",
    parentId: "Z-ROOT",
  });
  assert.deepEqual(result.counts, { pending: 3, ready: 3, skipped: 0 });
  assert.deepEqual(result.skipped, []);

  fixture.apply([
    {
      op: "node.update",
      id: "Z-INPROGRESS",
      patch: { state: "done", acceptance: "Done", evidence: "Checked" },
    },
  ]);
  assert.equal(nextTask(fixture.project).task.id, "B-PLANNED");
});

test("next-task skips open questions on a leaf or ancestor and answered questions become ready", (t) => {
  const fixture = projectFixture(t);
  fixture.apply([
    input("U-QUESTIONS"),
    { op: "question.add", id: "Q-ANCESTOR", text: "Ancestor question?", inputId: "U-QUESTIONS" },
    { op: "question.add", id: "Q-LEAF", text: "Leaf question?", inputId: "U-QUESTIONS" },
    node("ROOT", { questionIds: ["Q-ANCESTOR"] }),
    node("A", { parentId: "ROOT", questionIds: ["Q-LEAF"] }),
    node("B", { parentId: "ROOT" }),
  ]);

  assert.deepEqual(nextTask(fixture.project), {
    revision: 2,
    rootId: null,
    autoContinue: { enabled: false, inputId: null },
    task: null,
    counts: { pending: 2, ready: 0, skipped: 2 },
    skipped: [
      {
        id: "A",
        title: "Task A",
        state: "planned",
        openQuestionIds: ["Q-ANCESTOR", "Q-LEAF"],
        waitsFor: [],
      },
      {
        id: "B",
        title: "Task B",
        state: "planned",
        openQuestionIds: ["Q-ANCESTOR"],
        waitsFor: [],
      },
    ],
  });

  fixture.apply([
    { op: "question.answer", id: "Q-ANCESTOR", answerInputId: "U-QUESTIONS", decision: "Resolved" },
    { op: "question.answer", id: "Q-LEAF", answerInputId: "U-QUESTIONS", decision: "Resolved" },
  ]);
  assert.equal(nextTask(fixture.project).task.id, "A");
});

test("next-task waits for unfinished prerequisites on a leaf or ancestor", (t) => {
  const fixture = projectFixture(t);
  fixture.apply([
    input("U-DEPENDENCIES"),
    node("P-ANCESTOR"),
    node("P-LEAF"),
    node("ROOT"),
    node("A", { parentId: "ROOT" }),
    node("B", { parentId: "ROOT" }),
    { op: "dependency.add", prerequisiteId: "P-ANCESTOR", dependentId: "ROOT", inputId: "U-DEPENDENCIES" },
    { op: "dependency.add", prerequisiteId: "P-LEAF", dependentId: "A", inputId: "U-DEPENDENCIES" },
  ]);

  const waiting = nextTask(fixture.project, "ROOT");
  assert.equal(waiting.task, null);
  assert.deepEqual(waiting.skipped, [
    {
      id: "A",
      title: "Task A",
      state: "planned",
      openQuestionIds: [],
      waitsFor: ["P-ANCESTOR", "P-LEAF"],
    },
    {
      id: "B",
      title: "Task B",
      state: "planned",
      openQuestionIds: [],
      waitsFor: ["P-ANCESTOR"],
    },
  ]);

  fixture.apply([
    { op: "node.update", id: "P-ANCESTOR", patch: { state: "done", acceptance: "Done", evidence: "Checked" } },
    { op: "node.update", id: "P-LEAF", patch: { state: "done", acceptance: "Done", evidence: "Checked" } },
  ]);
  assert.equal(nextTask(fixture.project, "ROOT").task.id, "A");

  const noEdges = projectFixture(t, "pm-next-task-no-edges-");
  noEdges.apply([node("ONLY")]);
  assert.equal(nextTask(noEdges.project).task.id, "ONLY");
});

test("next-task root limits candidates but retains blockers inherited above the root", (t) => {
  const fixture = projectFixture(t);
  fixture.apply([
    input("U-ROOT"),
    { op: "question.add", id: "Q-ABOVE", text: "Question above root?", inputId: "U-ROOT" },
    node("OUTER", { questionIds: ["Q-ABOVE"] }),
    node("ROOT", { parentId: "OUTER" }),
    node("A", { parentId: "ROOT" }),
    node("OTHER"),
  ]);

  const result = nextTask(fixture.project, "ROOT");
  assert.equal(result.rootId, "ROOT");
  assert.equal(result.counts.pending, 1);
  assert.equal(result.task, null);
  assert.deepEqual(result.skipped[0].openQuestionIds, ["Q-ABOVE"]);
  parseFailure(
    runCli(["next-task", "--project", fixture.project, "--root", "MISSING"]),
    "NOT_FOUND",
  );
});

test("next-task reads the confirmed pm.autoContinue fact", (t) => {
  const fixture = projectFixture(t);
  fixture.apply([node("TASK")]);
  assert.deepEqual(nextTask(fixture.project).autoContinue, { enabled: false, inputId: null });

  fixture.apply([
    input("U-AUTO-ON"),
    { op: "fact.set", key: "pm.autoContinue", value: "on", certainty: "confirmed", inputId: "U-AUTO-ON" },
  ]);
  assert.deepEqual(nextTask(fixture.project).autoContinue, { enabled: true, inputId: "U-AUTO-ON" });

  fixture.apply([
    input("U-AUTO-OFF"),
    { op: "fact.set", key: "pm.autoContinue", value: "off", certainty: "confirmed", inputId: "U-AUTO-OFF" },
  ]);
  assert.deepEqual(nextTask(fixture.project).autoContinue, { enabled: false, inputId: "U-AUTO-OFF" });

  fixture.apply([
    { op: "fact.set", key: "pm.autoContinue", value: "on", certainty: "proposed", inputId: null },
  ]);
  assert.deepEqual(nextTask(fixture.project).autoContinue, { enabled: false, inputId: null });
});

test("next-task lists at most 20 skipped candidates and preserves exact payload key order", (t) => {
  const fixture = projectFixture(t);
  const changes = [
    input("U-MANY"),
    { op: "question.add", id: "Q-MANY", text: "Block all leaves?", inputId: "U-MANY" },
    node("ROOT", { questionIds: ["Q-MANY"] }),
  ];
  for (let index = 24; index >= 0; index -= 1) {
    changes.push(node(`T${String(index).padStart(2, "0")}`, { parentId: "ROOT" }));
  }
  fixture.apply(changes);

  const result = nextTask(fixture.project);
  assert.deepEqual(Object.keys(result), [
    "revision",
    "rootId",
    "autoContinue",
    "task",
    "counts",
    "skipped",
  ]);
  assert.deepEqual(Object.keys(result.autoContinue), ["enabled", "inputId"]);
  assert.deepEqual(Object.keys(result.counts), ["pending", "ready", "skipped"]);
  assert.deepEqual(Object.keys(result.skipped[0]), [
    "id",
    "title",
    "state",
    "openQuestionIds",
    "waitsFor",
  ]);
  assert.deepEqual(result.counts, { pending: 25, ready: 0, skipped: 25 });
  assert.equal(result.skipped.length, 20);
  assert.equal(result.skipped[0].id, "T00");
  assert.equal(result.skipped[19].id, "T19");
});

test("next-task is read-only and an uninitialized directory remains untouched", (t) => {
  const fixture = projectFixture(t);
  fixture.apply([node("TASK")]);
  const store = new ProjectStore(fixture.project);
  try {
    const revision = store.info().revision;
    const history = store.history({ limit: 50 });
    store.nextTask();
    assert.equal(store.info().revision, revision);
    assert.deepEqual(store.history({ limit: 50 }), history);
  } finally {
    store.close();
  }

  const root = mkdtempSync(join(tmpdir(), "pm-next-task-uninitialized-"));
  const project = join(root, "empty project");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  parseFailure(runCli(["next-task", "--project", project]), "NOT_INITIALIZED");
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("next-task CLI help, option allowlist, and store options are closed", (t) => {
  const fixture = projectFixture(t);
  fixture.apply([node("TASK")]);
  const help = parseSuccess(runCli(["--help"]));
  assert.equal(help.commands["next-task"], "--project ROOT [--root ID]");
  parseFailure(
    runCli(["next-task", "--project", fixture.project, "--bogus", "value"]),
    "INVALID_ARGUMENT",
  );

  const store = new ProjectStore(fixture.project);
  try {
    assert.throws(
      () => store.nextTask({ bogus: 1 }),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  } finally {
    store.close();
  }
});
