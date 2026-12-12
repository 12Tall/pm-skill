process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import {
  buildClaudeArgv,
  buildRequest,
  requestDigest,
  runAdvisor,
} from "../src/advisor.js";
import { run as runRuntimeCli } from "../src/cli.js";
import { buildWorkerArgv, validateTask } from "../src/headless.js";
import { run as runHeadlessCli } from "../src/headless-cli.js";
import {
  runJobs,
  validateJobs,
} from "../src/headless-jobs.js";
import {
  addQueueJobs,
  runQueue,
} from "../src/headless-queue.js";
import {
  backupProject,
  checkBackup,
  restoreProject,
} from "../src/project-backup.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import {
  EFFORT_LEVELS,
  TASK_KINDS,
  defaultTaskModels,
  resolveTaskModel,
  selectTaskModel,
} from "../src/task-models.js";
import { validateConfig, validateStoredConfig } from "../src/runtime-config.js";
import { RuntimeStore } from "../src/store.js";

function temporaryDirectory(t, prefix = "pm-task-models-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function runtimeV1(overrides = {}) {
  return {
    schemaVersion: 1,
    host: "pi",
    dispatchMode: "host",
    scheduler: { provider: "openai", model: "scheduler" },
    implementer: { provider: "openai", model: "implementer" },
    tester: { provider: "openai", model: "tester" },
    compaction: { threshold: 0.7, capability: "unknown" },
    ...overrides,
  };
}

function runtimeV2({ host = "pi", taskModels = defaultTaskModels(host), ...overrides } = {}) {
  return {
    schemaVersion: 2,
    host,
    dispatchMode: "host",
    scheduler: { provider: "openai-codex", model: "gpt-6-astra" },
    implementer: { provider: "openai-codex", model: "gpt-5.6-sol" },
    tester: { provider: "openai-codex", model: "gpt-5.6-sol" },
    compaction: { threshold: 0.7, capability: "unknown" },
    taskModels,
    ...overrides,
  };
}

function initializeRuntimeProject(t, config = runtimeV2()) {
  const root = temporaryDirectory(t);
  const project = join(root, "project");
  mkdirSync(project);
  const dbPath = join(project, ".pm", "project.sqlite");
  const store = new RuntimeStore(dbPath);
  store.propose(config);
  store.confirm({ revision: 1, actor: "synthetic-user", evidence: "approved" });
  store.close();
  return { root, project, dbPath };
}

function successfulWorker(task, text = "ok") {
  return {
    ok: true,
    reason: null,
    text,
    stderr: "",
    exitCode: 0,
    signal: null,
    durationMs: 1,
    model: Object.hasOwn(task, "model") ? task.model : null,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: Object.hasOwn(task, "model") ? 1 : 0,
  };
}

function fileHash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("task kind and effort constants are frozen in contract order and defaults are fresh", () => {
  assert.deepEqual(TASK_KINDS, [
    "understand",
    "design",
    "plan",
    "write",
    "test",
    "review",
    "conclude",
    "confirm",
  ]);
  assert.deepEqual(EFFORT_LEVELS, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(Object.isFrozen(TASK_KINDS), true);
  assert.equal(Object.isFrozen(EFFORT_LEVELS), true);

  const pi = defaultTaskModels("pi");
  const claude = defaultTaskModels("claude-code");
  assert.deepEqual(
    [pi.understand.via, pi.design.via, pi.plan.via, pi.confirm.via],
    ["advisor", "advisor", "advisor", "advisor"],
  );
  assert.deepEqual(
    [claude.understand.via, claude.design.via, claude.plan.via, claude.confirm.via],
    ["host", "host", "host", "host"],
  );
  assert.deepEqual(
    TASK_KINDS.filter((kind) => !["understand", "design", "plan", "confirm"].includes(kind))
      .map((kind) => claude[kind].via),
    ["pi", "pi", "pi", "pi"],
  );
  assert.notEqual(defaultTaskModels("pi"), pi);
  assert.notEqual(defaultTaskModels("pi").write, pi.write);
});

test("runtime schema v2 is closed while every v1 rule and legacy stored threshold remains unchanged", () => {
  const v1 = runtimeV1();
  assert.deepEqual(validateConfig(v1), v1);
  assert.equal(validateStoredConfig(runtimeV1({
    compaction: { threshold: 0.5, capability: "unknown" },
  })).compaction.threshold, 0.5);

  const v2 = runtimeV2();
  const checked = validateConfig(v2);
  assert.deepEqual(checked, v2);
  assert.notEqual(checked.taskModels, v2.taskModels);
  assert.notEqual(checked.taskModels.write, v2.taskModels.write);

  const invalid = [];
  invalid.push({ ...v2, extra: true });
  invalid.push({ ...v2, taskModels: { ...v2.taskModels, extra: v2.taskModels.write } });
  invalid.push(runtimeV2({
    taskModels: {
      ...defaultTaskModels("pi"),
      write: { ...defaultTaskModels("pi").write, effort: "ultra" },
    },
  }));
  invalid.push(runtimeV2({
    taskModels: {
      ...defaultTaskModels("pi"),
      write: { via: "pi", provider: "bad/provider", model: "x", effort: "high" },
    },
  }));
  invalid.push(runtimeV2({
    taskModels: {
      ...defaultTaskModels("pi"),
      write: { via: "advisor", provider: "anthropic", model: "opus", effort: "high" },
    },
  }));
  invalid.push(runtimeV2({
    compaction: { threshold: 0.5, capability: "unknown" },
  }));
  for (const value of invalid) {
    assert.throws(() => validateConfig(value), expectCode("INVALID_CONFIG"));
  }
  assert.throws(
    () => validateStoredConfig(runtimeV2({
      compaction: { threshold: 0.5, capability: "unknown" },
    })),
    expectCode("INVALID_CONFIG"),
  );
});

test("selectTaskModel follows the exact readiness order and returns all three via forms", () => {
  const taskModels = defaultTaskModels("pi");
  taskModels.confirm = {
    via: "host",
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "max",
  };
  const profile = {
    revision: 7,
    state: "confirmed",
    config: runtimeV2({ taskModels }),
    confirmedBy: "user",
    confirmationEvidence: "yes",
  };
  assert.deepEqual(selectTaskModel(profile, "write"), {
    kind: "write",
    via: "pi",
    provider: "openai-codex",
    model: "gpt-5.6-sol",
    effort: "high",
    revision: 7,
  });
  assert.equal(selectTaskModel(profile, "understand").via, "advisor");
  assert.equal(selectTaskModel(profile, "confirm").via, "host");

  assert.throws(() => selectTaskModel(null, "bad"), expectCode("INVALID_ARGUMENT"));
  assert.throws(() => selectTaskModel(null, "write"), expectCode("RUNTIME_NOT_READY"));
  assert.throws(
    () => selectTaskModel({ ...profile, state: "revoked", confirmedBy: null, confirmationEvidence: null }, "write"),
    expectCode("RUNTIME_NOT_READY"),
  );
  assert.throws(
    () => selectTaskModel({ ...profile, config: runtimeV1() }, "write"),
    expectCode("TASK_MODELS_NOT_CONFIGURED"),
  );
});

test("selectTaskModel validates an invalid config before reporting runtime readiness", () => {
  assert.throws(
    () => selectTaskModel({
      revision: 1,
      state: "pending",
      config: 42,
      confirmedBy: null,
      confirmationEvidence: null,
    }, "write"),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("resolveTaskModel is read-only and distinguishes missing, unready, v1, and v2 projects", (t) => {
  const root = temporaryDirectory(t);
  const project = join(root, "project");
  mkdirSync(project);
  const dbPath = join(project, ".pm", "project.sqlite");
  assert.throws(
    () => resolveTaskModel({ project, kind: "write" }),
    expectCode("NOT_INITIALIZED"),
  );
  assert.equal(existsSync(dbPath), false);

  let store = new RuntimeStore(dbPath);
  store.propose(runtimeV2());
  store.close();
  assert.throws(
    () => resolveTaskModel({ project, kind: "write" }),
    expectCode("RUNTIME_NOT_READY"),
  );

  store = new RuntimeStore(dbPath);
  store.confirm({ revision: 1, actor: "user", evidence: "yes" });
  store.close();
  const before = fileHash(dbPath);
  assert.equal(resolveTaskModel({ project, kind: "write" }).model, "gpt-5.6-sol");
  assert.equal(
    resolveTaskModel({ project: relative(process.cwd(), project), kind: "write" }).model,
    "gpt-5.6-sol",
  );
  assert.equal(fileHash(dbPath), before);

  store = new RuntimeStore(dbPath);
  store.propose(runtimeV1());
  store.confirm({ revision: 2, actor: "user", evidence: "v1" });
  store.close();
  assert.throws(
    () => resolveTaskModel({ project, kind: "write" }),
    expectCode("TASK_MODELS_NOT_CONFIGURED"),
  );
});

test("runtime CLI defaults and model preserve check ordering and never create a missing database", async (t) => {
  const defaults = await runRuntimeCli(["defaults", "--host", "claude-code"]);
  assert.equal(defaults.schemaVersion, 3);
  assert.deepEqual(defaults.hosts, ["claude-code"]);
  assert.deepEqual(defaults.agents, {});
  assert.deepEqual(defaults.evolution.scheduler, {
    provider: "openai-codex",
    model: "gpt-6-astra",
  });
  assert.equal(defaults.taskModels.understand.via, "host");

  const root = temporaryDirectory(t);
  const missing = join(root, "missing.sqlite");
  await assert.rejects(
    runRuntimeCli([
      "model", "--db", missing, "--host", "pi", "--revision", "1", "--kind", "write",
    ]),
    expectCode("NOT_INITIALIZED"),
  );
  assert.equal(existsSync(missing), false);

  const dbPath = join(root, "runtime.sqlite");
  const store = new RuntimeStore(dbPath);
  store.propose(runtimeV1());
  store.confirm({ revision: 1, actor: "user", evidence: "yes" });
  store.close();
  await assert.rejects(
    runRuntimeCli([
      "model", "--db", dbPath, "--host", "other", "--revision", "1", "--kind", "write",
    ]),
    expectCode("HOST_MISMATCH"),
  );
  await assert.rejects(
    runRuntimeCli([
      "model", "--db", dbPath, "--host", "pi", "--revision", "1", "--kind", "write",
    ]),
    expectCode("TASK_MODELS_NOT_CONFIGURED"),
  );
});

test("pi and advisor effort arguments are adjacent to model while omitted effort is byte-compatible", async (t) => {
  const directory = temporaryDirectory(t);
  const baseTask = {
    cli: "pi",
    model: "provider/model",
    mode: "read-only",
    cwd: directory,
    prompt: "task",
  };
  const oldArgv = [
    "--mode", "json", "--model", "provider/model", "--tools", "read,grep,find,ls",
    "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
    "--no-mcp", "--no-approve", "--", "task",
  ];
  assert.deepEqual(buildWorkerArgv(baseTask), oldArgv);
  const effortArgv = buildWorkerArgv({ ...baseTask, effort: "xhigh" });
  assert.deepEqual(effortArgv.slice(2, 8), [
    "--model", "provider/model", "--thinking", "xhigh", "--tools", "read,grep,find,ls",
  ]);
  assert.throws(
    () => validateTask({ command: ["echo"], cwd: directory, effort: "high" }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.throws(
    () => validateTask({ ...baseTask, effort: null }),
    expectCode("INVALID_ARGUMENT"),
  );

  const oldRequest = buildRequest({
    directory,
    request: {
      contract: "pm.advisor-request",
      version: 1,
      role: "planner",
      taskId: "T-OLD",
      model: "opus",
      maxBudgetUsd: 1,
      goal: "plan",
      criteria: [],
      files: [],
    },
  });
  assert.deepEqual(buildClaudeArgv(oldRequest), [
    "claude", "-p", "--output-format", "json", "--model", "opus",
    "--max-budget-usd", "1", "--tools", "", "--safe-mode", "--strict-mcp-config",
    "--permission-mode", "dontAsk", "--no-session-persistence",
  ]);
  assert.equal(Object.hasOwn(oldRequest, "effort"), false);

  assert.throws(
    () => buildRequest({
      directory,
      request: {
        contract: "pm.advisor-request",
        version: 1,
        role: "planner",
        taskId: "T-NULL",
        model: "opus",
        effort: null,
        maxBudgetUsd: 1,
        goal: "plan",
        criteria: [],
        files: [],
      },
    }),
    expectCode("INVALID_ARGUMENT"),
  );

  const request = buildRequest({
    directory,
    request: {
      contract: "pm.advisor-request",
      version: 1,
      role: "planner",
      taskId: "T-EFFORT",
      model: "opus",
      effort: "max",
      maxBudgetUsd: 1,
      goal: "plan",
      criteria: [],
      files: [],
    },
  });
  assert.deepEqual(buildClaudeArgv(request).slice(4, 10), [
    "--model", "opus", "--effort", "max", "--max-budget-usd", "1",
  ]);
  const digest = requestDigest(request);
  let captured;
  const result = await runAdvisor(request, {
    runWorker: async (task) => {
      captured = task;
      return {
        ...successfulWorker(task),
        text: JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: JSON.stringify({
            contract: "pm.advisor-advice",
            version: 1,
            role: "planner",
            taskId: "T-EFFORT",
            digest,
            summary: "ok",
            items: [],
            unknowns: [],
          }),
        }),
      };
    },
  });
  assert.deepEqual(captured.command.slice(4, 10), [
    "--model", "opus", "--effort", "max", "--max-budget-usd", "1",
  ]);
  assert.deepEqual(Object.keys(result.request), [
    "digest", "role", "taskId", "model", "maxBudgetUsd", "files",
  ]);
  assert.equal(Object.hasOwn(result.request, "effort"), false);
});

test("advisor run keeps the legacy saved request schema when effort is provided", async (t) => {
  const directory = temporaryDirectory(t);
  const request = buildRequest({
    directory,
    request: {
      contract: "pm.advisor-request",
      version: 1,
      role: "planner",
      taskId: "R1",
      model: "opus",
      effort: "high",
      maxBudgetUsd: 1,
      goal: "Synthetic review",
      criteria: [],
      files: [],
    },
  });
  const digest = requestDigest(request);
  const result = await runAdvisor(request, {
    runWorker: async (task) => ({
      ...successfulWorker(task),
      text: JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: JSON.stringify({
          contract: "pm.advisor-advice",
          version: 1,
          role: "planner",
          taskId: "R1",
          digest,
          summary: "OK",
          items: [],
          unknowns: [],
        }),
      }),
    }),
  });
  assert.deepEqual(Object.keys(result.request), [
    "digest", "role", "taskId", "model", "maxBudgetUsd", "files",
  ]);
});

test("runtime onboarding documents the multiline defaults success exception", () => {
  const guide = readFileSync(
    new URL("../docs/runtime-onboarding.md", import.meta.url),
    "utf8",
  );
  assert.match(
    guide,
    /\| 成功（除`defaults`） \| 单行JSON \| 空 \| 0 \|/u,
  );
  assert.match(
    guide,
    /\| `defaults`成功 \| 格式化多行JSON \| 空 \| 0 \|/u,
  );
});

test("headless run resolves kind before launch and rejects host or advisor kinds without a process", async (t) => {
  const { root, project } = initializeRuntimeProject(t);
  const prompt = join(root, "prompt.txt");
  writeFileSync(prompt, "synthetic task");
  let calls = 0;
  const out = join(root, "write.txt");
  const outcome = await runHeadlessCli([
    "run", "--cwd", project, "--out", out, "--kind", "write", "--project", project,
    "--mode", "read-only", "--sandbox", "none", "--prompt-file", prompt,
  ], {
    runWorker: async (task) => {
      calls += 1;
      assert.equal(task.model, "openai-codex/gpt-5.6-sol");
      assert.equal(task.effort, "high");
      return successfulWorker(task, "written");
    },
  });
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.result.kind, "write");
  assert.equal(outcome.result.effort, "high");
  assert.equal(calls, 1);

  await assert.rejects(
    runHeadlessCli([
      "run", "--cwd", project, "--out", join(root, "advisor.txt"),
      "--kind", "understand", "--project", project, "--mode", "read-only",
      "--sandbox", "none", "--prompt-file", prompt,
    ], {
      runWorker: async () => {
        calls += 1;
        return successfulWorker({});
      },
    }),
    expectCode("KIND_NOT_HEADLESS"),
  );
  assert.equal(calls, 1);
});

test("jobs resolves the whole file once before launch and adds kind metadata only for kind jobs", async (t) => {
  const { root, project, dbPath } = initializeRuntimeProject(t);
  const jobs = validateJobs({
    jobs: [
      {
        name: "writer",
        cli: "pi",
        kind: "write",
        project,
        mode: "read-only",
        cwd: project,
        prompt: "write",
        sandbox: "none",
      },
    ],
  }, { baseDir: root });
  const visible = [];
  const models = [];
  let changed = false;
  const result = await runJobs(jobs, {
    outDir: join(root, "jobs-out"),
    concurrency: 1,
    repeat: 2,
    intervalSeconds: 0,
    maxTimeSeconds: null,
    stopOnFail: false,
    onResult: (entry) => visible.push(entry),
    signal: null,
  }, {
    runWorker: async (task) => {
      models.push([task.model, task.effort]);
      if (!changed) {
        changed = true;
        const next = runtimeV2();
        next.taskModels.write.model = "changed-after-start";
        const store = new RuntimeStore(dbPath);
        store.propose(next);
        store.close();
      }
      return successfulWorker(task);
    },
  });
  assert.deepEqual(result.summary, {
    rounds: 2,
    completed: 2,
    failed: 0,
    stoppedBy: "repeat",
  });
  assert.deepEqual(models, [
    ["openai-codex/gpt-5.6-sol", "high"],
    ["openai-codex/gpt-5.6-sol", "high"],
  ]);
  assert.deepEqual(visible.map(({ kind, effort }) => ({ kind, effort })), [
    { kind: "write", effort: "high" },
    { kind: "write", effort: "high" },
  ]);

  const failingRoot = temporaryDirectory(t, "pm-task-models-jobs-fail-");
  const failingProject = join(failingRoot, "project");
  mkdirSync(failingProject);
  const store = new RuntimeStore(join(failingProject, ".pm", "project.sqlite"));
  store.propose(runtimeV2());
  store.confirm({ revision: 1, actor: "user", evidence: "yes" });
  store.close();
  let launches = 0;
  await assert.rejects(
    runJobs({ jobs: [
      {
        name: "writer",
        cli: "pi",
        kind: "write",
        project: failingProject,
        mode: "read-only",
        cwd: failingProject,
        prompt: "write",
        sandbox: "none",
      },
      {
        name: "advisor",
        cli: "pi",
        kind: "understand",
        project: failingProject,
        mode: "read-only",
        cwd: failingProject,
        prompt: "understand",
        sandbox: "none",
      },
    ] }, {
      outDir: join(failingRoot, "must-not-exist"),
      concurrency: 2,
      repeat: 1,
      intervalSeconds: 0,
      maxTimeSeconds: null,
      stopOnFail: false,
      onResult: null,
      signal: null,
    }, {
      runWorker: async (task) => {
        launches += 1;
        return successfulWorker(task);
      },
    }),
    expectCode("KIND_NOT_HEADLESS"),
  );
  assert.equal(launches, 0);
  assert.equal(existsSync(join(failingRoot, "must-not-exist")), false);
});

test("queue stores the resolved model and effort so later configuration changes do not affect it", async (t) => {
  const { root, project, dbPath } = initializeRuntimeProject(t);
  const queue = join(root, "queue");
  await runQueue({
    dir: queue,
    jobs: null,
    concurrency: 1,
    exitWhenIdle: true,
    onState: null,
    signal: null,
  }, { now: () => 0, sleep: async () => {} });

  await addQueueJobs(queue, { jobs: [
    {
      name: "writer",
      cli: "pi",
      kind: "write",
      project,
      mode: "read-only",
      cwd: project,
      prompt: "write",
      sandbox: "none",
    },
  ] }, { baseDir: root });
  const stored = JSON.parse(readFileSync(join(queue, "state.json"), "utf8"));
  assert.equal(stored.jobs[0].task.model, "openai-codex/gpt-5.6-sol");
  assert.equal(stored.jobs[0].task.effort, "high");
  assert.equal(Object.hasOwn(stored.jobs[0].task, "kind"), false);
  assert.equal(Object.hasOwn(stored.jobs[0].task, "project"), false);

  const changed = runtimeV2();
  changed.taskModels.write.model = "new-model";
  const store = new RuntimeStore(dbPath);
  store.propose(changed);
  store.close();

  const launched = [];
  const outcome = await runQueue({
    dir: queue,
    jobs: null,
    concurrency: 1,
    exitWhenIdle: true,
    onState: null,
    signal: null,
  }, {
    runWorker: async (task) => {
      launched.push([task.model, task.effort]);
      return successfulWorker(task);
    },
    sleep: async () => {},
  });
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(launched, [["openai-codex/gpt-5.6-sol", "high"]]);
});

test("schema v2 runtime configuration survives project backup and restore without upgrading schema tables", (t) => {
  const root = temporaryDirectory(t);
  const source = join(root, "source");
  const target = join(root, "target");
  mkdirSync(source);
  mkdirSync(target);
  ProjectStore.initialize(source, {
    name: "Synthetic project",
    objective: "Verify task model backup",
  });
  const runtime = new RuntimeStore(projectDatabasePath(source));
  runtime.propose(runtimeV2());
  runtime.confirm({ revision: 1, actor: "user", evidence: "yes" });
  runtime.close();

  const backupPath = join(root, "runtime-v2.sqlite");
  const backup = backupProject(source, { out: backupPath });
  assert.equal(checkBackup(backup.out).sha256, backup.sha256);
  restoreProject(target, backup.out);

  const restored = new RuntimeStore(projectDatabasePath(target), { readOnly: true });
  try {
    const profile = restored.get();
    assert.equal(profile.state, "confirmed");
    assert.equal(profile.config.schemaVersion, 2);
    assert.deepEqual(profile.config.taskModels, runtimeV2().taskModels);
  } finally {
    restored.close();
  }
});
