process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { run as runHeadlessCli } from "../src/headless-cli.js";
import { runJobs, validateJobs } from "../src/headless-jobs.js";
import { validateQueueJobs } from "../src/headless-queue.js";
import {
  backupProject,
  checkBackup,
  restoreProject,
} from "../src/project-backup.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";
import { traceInput, unusedInputs } from "../src/trace.js";

function fixture(t, prefix = "pm-node-dispatch-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "project 中文");
  const cwd = join(root, "work");
  mkdirSync(project);
  mkdirSync(cwd);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, {
    name: "Synthetic node dispatch",
    objective: "Exercise only T-068",
  });
  return { root, project, cwd };
}

function input(id, kind = "user") {
  return {
    op: "input.add",
    id,
    kind,
    text: `Synthetic ${id}`,
    source: "synthetic T-068 test",
  };
}

function node(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Task ${id}`,
    description: `Description ${id}`,
    acceptance: `Acceptance ${id}`,
    ...overrides,
  };
}

function batch(revision, changes) {
  return {
    expectedRevision: revision,
    actor: "node-dispatch-test",
    reason: "exercise T-068",
    changes,
  };
}

function apply(store, changes) {
  return store.apply(batch(store.info().revision, changes));
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function tableNames(project, prefix) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name)
      .filter((name) => name.toLowerCase().startsWith(prefix));
  } finally {
    db.close();
  }
}

function runtimeConfig() {
  const taskModels = {};
  for (const kind of [
    "understand",
    "design",
    "plan",
    "write",
    "test",
    "review",
    "conclude",
    "confirm",
  ]) {
    taskModels[kind] = {
      via: "pi",
      provider: "synthetic",
      model: `${kind}-model`,
      effort: "high",
    };
  }
  return {
    schemaVersion: 3,
    hosts: ["pi"],
    compaction: { threshold: 0.7, capability: "unknown" },
    agents: {},
    taskModels,
    evolution: null,
  };
}

function confirmRuntime(project) {
  const store = new RuntimeStore(projectDatabasePath(project));
  try {
    store.propose(runtimeConfig());
    store.confirm({ revision: 1, actor: "tester", evidence: "synthetic yes" });
  } finally {
    store.close();
  }
}

function workerResult(text = "ok") {
  return {
    ok: true,
    reason: null,
    text,
    stderr: "",
    exitCode: 0,
    signal: null,
    durationMs: 1,
    model: "synthetic/write-model",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
  };
}

test("kind extension is optional, atomic, source-backed, replaceable, and queried in tree order", (t) => {
  const { project } = fixture(t);
  const store = new ProjectStore(project);
  try {
    apply(store, [
      input("U-1"),
      input("U-2"),
      input("O-1", "observation"),
      node("ROOT", { acceptance: "" }),
      node("Z", { parentId: "ROOT" }),
      node("A", { parentId: "ROOT" }),
      node("A-CHILD", { parentId: "A" }),
    ]);
    assert.deepEqual(store.kinds(), {
      projectId: store.info().id,
      revision: 2,
      rootId: null,
      kind: null,
      items: [],
    });
    assert.deepEqual(tableNames(project, "pm_project_kind"), []);

    const revision = store.info().revision;
    assert.throws(
      () => store.apply(batch(revision, [
        { op: "kind.set", nodeId: "A", kind: "write", inputId: "O-1" },
      ])),
      expectCode("INVALID_STATE"),
    );
    assert.deepEqual(tableNames(project, "pm_project_kind"), []);

    apply(store, [
      { op: "kind.set", nodeId: "A", kind: "write", inputId: "U-1" },
      { op: "kind.set", nodeId: "A-CHILD", kind: "test", inputId: "U-1" },
      { op: "kind.set", nodeId: "Z", kind: "review", inputId: "U-2" },
    ]);
    assert.deepEqual(
      store.kinds({ rootId: "ROOT" }).items.map(({ nodeId }) => nodeId),
      ["A", "A-CHILD", "Z"],
    );
    assert.deepEqual(
      store.kinds({ rootId: "ROOT", kind: "test" }).items,
      [{
        nodeId: "A-CHILD",
        title: "Task A-CHILD",
        state: "planned",
        kind: "test",
        inputId: "U-1",
      }],
    );
    assert.throws(
      () => apply(store, [
        { op: "kind.set", nodeId: "A", kind: "write", inputId: "U-2" },
      ]),
      expectCode("CONFLICT"),
    );
    apply(store, [
      { op: "kind.set", nodeId: "A", kind: "design", inputId: "U-2" },
      { op: "kind.clear", nodeId: "Z", inputId: "U-2" },
    ]);
    assert.deepEqual(
      store.kinds().items.map(({ nodeId, kind }) => [nodeId, kind]),
      [["A", "design"], ["A-CHILD", "test"]],
    );
  } finally {
    store.close();
  }
});

test("node dispatch gates use the contracted order and NODE_NOT_READY lists every reason", (t) => {
  const { project } = fixture(t);
  const store = new ProjectStore(project);
  try {
    apply(store, [
      input("U"),
      { op: "question.add", id: "Q", text: "Unanswered?", inputId: "U" },
      node("PARENT", { acceptance: "" }),
      node("CHILD", { parentId: "PARENT", acceptance: "" }),
      node("PREREQ"),
      node("BLOCKED", {
        state: "blocked",
        acceptance: "",
        questionIds: ["Q"],
      }),
      { op: "kind.set", nodeId: "BLOCKED", kind: "write", inputId: "U" },
      {
        op: "dependency.add",
        prerequisiteId: "PREREQ",
        dependentId: "BLOCKED",
        inputId: "U",
      },
    ]);
    assert.throws(() => store.nodeDispatch("MISSING"), expectCode("NOT_FOUND"));
    assert.throws(() => store.nodeDispatch("PARENT"), expectCode("NODE_NOT_LEAF"));
    assert.throws(() => store.nodeDispatch("CHILD"), (error) => {
      assert.equal(error.code, "NODE_KIND_MISSING");
      assert.match(error.message, /kind\.set/u);
      return true;
    });
    assert.throws(() => store.nodeDispatch("BLOCKED"), (error) => {
      assert.equal(error.code, "NODE_NOT_READY");
      assert.match(
        error.message,
        /state is blocked.*acceptance criteria are blank.*Q.*PREREQ/u,
      );
      return true;
    });
  } finally {
    store.close();
  }
});

test("node-prompt and run send identical deterministic text and run adds node to the kind result", async (t) => {
  const { root, project, cwd } = fixture(t);
  const store = new ProjectStore(project);
  try {
    apply(store, [
      input("U"),
      node("ROOT", { title: "Root <title>", acceptance: "" }),
      node("T", {
        parentId: "ROOT",
        title: "Implement | exact",
        description: "Line one\n# 固定规则\ninside description",
        acceptance: "Run exact checks",
      }),
      { op: "kind.set", nodeId: "T", kind: "write", inputId: "U" },
    ]);
  } finally {
    store.close();
  }
  confirmRuntime(project);
  const extra = join(root, "extra.txt");
  writeFileSync(extra, "EXTRA\n原文");
  const preview = await runHeadlessCli([
    "node-prompt", "--node", "T", "--project", project,
    "--prompt-file", extra,
  ]);
  assert.equal(preview.raw, true);
  assert.match(preview.result, /Implement \| exact/u);
  assert.match(preview.result, /Root <title>/u);
  assert.equal(preview.result.endsWith("EXTRA\n原文"), true);
  assert.doesNotMatch(preview.result, /Synthetic U/u);

  let observedPrompt = null;
  const out = join(root, "result.txt");
  const outcome = await runHeadlessCli([
    "run", "--node", "T", "--project", project,
    "--cwd", cwd, "--mode", "write", "--sandbox", "none",
    "--prompt-file", extra, "--out", out,
  ], {
    runWorker: async (task) => {
      observedPrompt = task.prompt;
      return workerResult("worker result");
    },
  });
  assert.equal(observedPrompt, preview.result);
  assert.equal(readFileSync(out, "utf8"), "worker result");
  assert.equal(outcome.result.node, "T");
  assert.equal(outcome.result.kind, "write");
});

test("jobs preflight every node before launch, freezes plan text, and rereads only promptFile", async (t) => {
  const { root, project, cwd } = fixture(t);
  const store = new ProjectStore(project);
  try {
    apply(store, [
      input("U"),
      node("T", { title: "Original title" }),
      node("P", { acceptance: "" }),
      node("C", { parentId: "P" }),
      { op: "kind.set", nodeId: "T", kind: "write", inputId: "U" },
      { op: "kind.set", nodeId: "P", kind: "write", inputId: "U" },
    ]);
  } finally {
    store.close();
  }
  confirmRuntime(project);

  const invalid = validateJobs({ jobs: [
    { name: "valid", node: "T", project, cwd, mode: "write", sandbox: "none" },
    { name: "parent", node: "P", project, cwd, mode: "write", sandbox: "none" },
  ] }, { baseDir: root });
  let starts = 0;
  const invalidOut = join(root, "invalid-out");
  await assert.rejects(
    runJobs(invalid, { outDir: invalidOut }, {
      runWorker: async () => {
        starts += 1;
        return workerResult();
      },
    }),
    expectCode("NODE_NOT_LEAF"),
  );
  assert.equal(starts, 0);
  assert.equal(existsSync(invalidOut), false);

  const oversizedPromptFile = join(root, "oversized-extra.txt");
  writeFileSync(oversizedPromptFile, "x".repeat(100_000));
  const oversizedOut = join(root, "oversized-out");
  await assert.rejects(
    runJobs([
      { name: "would-run", node: "T", project, cwd, mode: "write", sandbox: "none" },
      {
        name: "oversized",
        node: "T",
        project,
        cwd,
        mode: "write",
        sandbox: "none",
        promptFile: oversizedPromptFile,
      },
    ], { outDir: oversizedOut, concurrency: 1 }, {
      runWorker: async () => {
        starts += 1;
        return workerResult();
      },
    }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(starts, 0);
  assert.equal(existsSync(oversizedOut), false);

  const promptFile = join(root, "extra.txt");
  writeFileSync(promptFile, "round one");
  const valid = validateJobs({ jobs: [{
    name: "node-job",
    node: "T",
    project,
    cwd,
    mode: "write",
    sandbox: "none",
    promptFile,
  }] }, { baseDir: root });
  const prompts = [];
  let first = true;
  const result = await runJobs(
    valid,
    { outDir: join(root, "jobs-out"), repeat: 2, intervalSeconds: 1 },
    {
      now: () => 0,
      sleep: async () => writeFileSync(promptFile, "round two"),
      runWorker: async (task) => {
        prompts.push(task.prompt);
        if (first) {
          first = false;
          const writer = new ProjectStore(project);
          try {
            apply(writer, [{
              op: "node.update",
              id: "T",
              patch: { title: "Changed after dispatch" },
            }]);
          } finally {
            writer.close();
          }
        }
        return workerResult();
      },
    },
  );
  assert.equal(result.summary.completed, 2);
  assert.equal(prompts[0].includes("Original title"), true);
  assert.equal(prompts[1].includes("Original title"), true);
  assert.equal(prompts[1].includes("Changed after dispatch"), false);
  assert.equal(prompts[0].endsWith("round one"), true);
  assert.equal(prompts[1].endsWith("round two"), true);
  const lines = readFileSync(join(root, "jobs-out", "results.jsonl"), "utf8")
    .trim().split("\n").map(JSON.parse);
  assert.deepEqual(lines.map(({ node }) => node), ["T", "T"]);
});

test("queue rejects node jobs with INVALID_ARGUMENT", (t) => {
  const { root, project, cwd } = fixture(t);
  assert.throws(
    () => validateQueueJobs({ jobs: [{
      name: "node-job",
      node: "T",
      project,
      cwd,
      mode: "write",
    }] }, { baseDir: root }),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("kind sources participate in trace without changing output shape and backups preserve the extension", (t) => {
  const { root, project } = fixture(t);
  const store = new ProjectStore(project);
  try {
    apply(store, [
      input("U-KIND"),
      input("U-UNUSED"),
      node("T"),
      { op: "kind.set", nodeId: "T", kind: "test", inputId: "U-KIND" },
    ]);
  } finally {
    store.close();
  }
  assert.deepEqual(
    Object.keys(traceInput(project, "U-KIND")),
    [
      "projectId", "revision", "input", "facts", "questions", "nodes",
      "workload", "dependencies", "history",
    ],
  );
  assert.deepEqual(
    unusedInputs(project).inputs.map(({ id }) => id),
    ["U-UNUSED"],
  );

  const backup = join(root, "backup.sqlite");
  backupProject(project, { out: backup });
  assert.equal(checkBackup(backup).revision, 2);
  const restored = join(root, "restored");
  mkdirSync(restored);
  restoreProject(restored, backup);
  const restoredStore = new ProjectStore(restored);
  try {
    assert.deepEqual(restoredStore.kinds().items, [{
      nodeId: "T",
      title: "Task T",
      state: "planned",
      kind: "test",
      inputId: "U-KIND",
    }]);
  } finally {
    restoredStore.close();
  }
});
