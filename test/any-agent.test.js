process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { onCleanup } from "./cleanup.js";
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
import { run as runRuntimeCli } from "../src/cli.js";
import { selectEvolutionModels } from "../src/evolve.js";
import { run as runHeadlessCli } from "../src/headless-cli.js";
import { runJobs } from "../src/headless-jobs.js";
import { resolveKindTask, runWorker } from "../src/headless.js";
import {
  addQueueJobs,
  runQueue,
} from "../src/headless-queue.js";
import {
  backupProject,
  restoreProject,
} from "../src/project-backup.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { validateConfig } from "../src/runtime-config.js";
import { RuntimeStore } from "../src/store.js";
import {
  TASK_KINDS,
  defaultTaskModels,
  recommendedTaskModels,
  selectTaskModel,
} from "../src/task-models.js";

function temporaryDirectory(t, prefix = "pm-any-agent-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  onCleanup(t, () => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function commandAgent(commands = {
  "read-only": [process.execPath, "--version"],
  write: [process.execPath, "--version", "{effort}"],
}) {
  return { commands };
}

function agentTaskModels({
  agent = "my-agent",
  provider = "vendor",
  model = "model",
  effort = "high",
} = {}) {
  return Object.fromEntries(
    TASK_KINDS.map((kind) => [
      kind,
      { via: "agent", agent, provider, model, effort },
    ]),
  );
}

function evolutionModels(prefix = "evo") {
  return {
    scheduler: { provider: prefix, model: "scheduler" },
    implementer: { provider: prefix, model: "implementer" },
    tester: { provider: prefix, model: "tester" },
  };
}

function runtimeV3({
  hosts = ["host-a", "host-b"],
  agents = { "my-agent": commandAgent() },
  taskModels = agentTaskModels(),
  evolution = evolutionModels(),
} = {}) {
  return {
    schemaVersion: 3,
    hosts,
    compaction: { threshold: 0.7, capability: "unknown" },
    agents,
    taskModels,
    evolution,
  };
}

function confirmedProfile(config, revision = 1) {
  return {
    revision,
    state: "confirmed",
    config,
    confirmedBy: "synthetic-user",
    confirmationEvidence: "approved",
  };
}

function initializeRuntimeProject(t, config = runtimeV3()) {
  const root = temporaryDirectory(t);
  const project = join(root, "project");
  mkdirSync(project);
  const dbPath = join(project, ".pm", "project.sqlite");
  const store = new RuntimeStore(dbPath);
  const pending = store.propose(config);
  store.confirm({ revision: pending.revision, actor: "user", evidence: "yes" });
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

test("v3 defaults support team/current without touching a database", async (t) => {
  const directory = temporaryDirectory(t);
  const before = existsSync(join(directory, ".pm"));
  const team = await runRuntimeCli([
    "defaults", "--host", " claude-code ", "--preset", "team",
  ]);
  assert.deepEqual(Object.keys(team), [
    "schemaVersion", "hosts", "compaction", "agents", "taskModels", "evolution",
  ]);
  assert.equal(team.schemaVersion, 3);
  assert.deepEqual(team.hosts, ["claude-code"]);
  assert.deepEqual(team.agents, {});
  assert.deepEqual(team.taskModels, defaultTaskModels("claude-code"));
  assert.deepEqual(team.evolution, {
    scheduler: { provider: "openai-codex", model: "gpt-6-astra" },
    implementer: { provider: "openai-codex", model: "gpt-5.6-sol" },
    tester: { provider: "openai-codex", model: "gpt-5.6-sol" },
  });

  const current = await runRuntimeCli([
    "defaults", "--host", "pi", "--preset", "current",
  ]);
  assert.equal(current.evolution, null);
  for (const kind of TASK_KINDS) {
    assert.deepEqual(current.taskModels[kind], {
      via: "host",
      provider: null,
      model: null,
      effort: null,
    });
  }
  await assert.rejects(
    runRuntimeCli(["defaults", "--host", "pi", "--preset", "other"]),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(existsSync(join(directory, ".pm")), before);
});

test("v3 validation is closed and enforces hosts, agents, placeholders, and evolution", () => {
  const checked = validateConfig(runtimeV3({ hosts: [" host-a ", "host-b"] }));
  assert.deepEqual(checked.hosts, ["host-a", "host-b"]);

  const invalid = [];
  invalid.push({ ...runtimeV3(), host: "legacy" });
  invalid.push(runtimeV3({ hosts: [] }));
  invalid.push(runtimeV3({ hosts: ["same", " same "] }));
  invalid.push(runtimeV3({ hosts: Array.from({ length: 17 }, (_, index) => `h${index}`) }));
  const sparseHosts = ["host-a", "host-b"];
  delete sparseHosts[0];
  invalid.push(runtimeV3({ hosts: sparseHosts }));
  invalid.push(runtimeV3({ agents: { Bad: commandAgent() } }));
  invalid.push(runtimeV3({ agents: { "my-agent": { commands: {} } } }));
  invalid.push(runtimeV3({ agents: { "my-agent": { commands: { execute: ["node"] } } } }));
  invalid.push(runtimeV3({ agents: { "my-agent": commandAgent({ "read-only": [] }) } }));
  invalid.push(runtimeV3({ agents: { "my-agent": commandAgent({ "read-only": ["   "] }) } }));
  invalid.push(runtimeV3({ agents: { "my-agent": commandAgent({ "read-only": ["{model}"] }) } }));
  invalid.push(runtimeV3({ agents: { "my-agent": commandAgent({ "read-only": ["node", "x{prompt}"] }) } }));
  invalid.push(runtimeV3({ agents: { "my-agent": commandAgent({ "read-only": ["node", "{prompt}", "{prompt}"] }) } }));
  invalid.push(runtimeV3({ agents: { "my-agent": commandAgent({ "read-only": ["node", "x\0y"] }) } }));
  invalid.push(runtimeV3({ agents: { "my-agent": commandAgent({ "read-only": ["node", "x".repeat(4097)] }) } }));
  invalid.push(runtimeV3({
    taskModels: agentTaskModels({ agent: "missing" }),
  }));
  invalid.push(runtimeV3({
    taskModels: agentTaskModels({ provider: " bad" }),
  }));
  invalid.push(runtimeV3({
    taskModels: agentTaskModels({ model: "bad?" }),
  }));
  const partialCurrent = agentTaskModels();
  partialCurrent.write = { via: "host", provider: null, model: "m", effort: null };
  invalid.push(runtimeV3({ taskModels: partialCurrent }));
  invalid.push(runtimeV3({ evolution: { scheduler: { provider: "p", model: "m" } } }));

  for (const value of invalid) {
    assert.throws(() => validateConfig(value), expectCode("INVALID_CONFIG"));
  }

  const v2 = {
    schemaVersion: 2,
    host: "pi",
    dispatchMode: "host",
    scheduler: { provider: "p", model: "s" },
    implementer: { provider: "p", model: "i" },
    tester: { provider: "p", model: "t" },
    compaction: { threshold: 0.7, capability: "unknown" },
    taskModels: defaultTaskModels("pi"),
  };
  v2.taskModels.write = {
    via: "agent",
    agent: "my-agent",
    provider: "p",
    model: "m",
    effort: "high",
  };
  assert.throws(() => validateConfig(v2), expectCode("INVALID_CONFIG"));
});

test("agent lookup uses own properties and selected commands are independent clones", () => {
  const agents = {};
  Object.defineProperty(agents, "constructor", {
    value: commandAgent({
      "read-only": [process.execPath, "--version", "{provider}"],
    }),
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const config = validateConfig(runtimeV3({
    agents,
    taskModels: agentTaskModels({ agent: "constructor" }),
  }));
  const selected = selectTaskModel(confirmedProfile(config, 9), "write");
  assert.deepEqual(Object.keys(selected), [
    "kind", "via", "agent", "commands", "provider", "model", "effort", "revision",
  ]);
  assert.equal(selected.agent, "constructor");
  selected.commands["read-only"][0] = "changed";
  assert.equal(config.agents.constructor.commands["read-only"][0], process.execPath);

  const inherited = runtimeV3({ agents: {}, taskModels: agentTaskModels({ agent: "constructor" }) });
  assert.throws(() => validateConfig(inherited), expectCode("INVALID_CONFIG"));
});

test("v3 lifecycle, multi-host checks, history, backup, and restore retain schema table version", (t) => {
  const root = temporaryDirectory(t);
  const source = join(root, "source");
  const target = join(root, "target");
  mkdirSync(source);
  mkdirSync(target);
  ProjectStore.initialize(source, { name: "Source", objective: "v3 lifecycle" });
  const dbPath = projectDatabasePath(source);
  const store = new RuntimeStore(dbPath);
  const pending = store.propose(runtimeV3());
  const confirmed = store.confirm({
    revision: pending.revision,
    actor: "user",
    evidence: "explicit",
  });
  assert.equal(store.assertConfirmed({ host: "host-a", revision: 1 }).state, "confirmed");
  assert.equal(store.assertConfirmed({ host: "host-b", revision: 1 }).state, "confirmed");
  assert.throws(
    () => store.assertConfirmed({ host: "host-c", revision: 1 }),
    expectCode("HOST_MISMATCH"),
  );
  assert.deepEqual(store.history().map((entry) => entry.action), ["propose", "confirm"]);
  store.close();

  const backup = backupProject(source, { out: join(root, "v3.sqlite") });
  restoreProject(target, backup.out);
  const restored = new RuntimeStore(projectDatabasePath(target), { readOnly: true });
  assert.deepEqual(restored.get(), confirmed);
  restored.close();

  const revoked = new RuntimeStore(dbPath);
  assert.equal(revoked.revoke({ reason: "change" }).state, "revoked");
  assert.deepEqual(revoked.history().map((entry) => entry.action), [
    "propose", "confirm", "revoke",
  ]);
  revoked.close();
});

test("run dispatches agent commands without a shell, substitutes once, and uses argv or stdin", async (t) => {
  const root = temporaryDirectory(t);
  const project = join(root, "project");
  const work = join(root, "work");
  mkdirSync(project);
  mkdirSync(work);
  const script = join(root, "capture.mjs");
  writeFileSync(script, [
    'let input = "";',
    'for await (const chunk of process.stdin) input += chunk;',
    'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), input }));',
    "",
  ].join("\n"));
  const commands = {
    "read-only": [
      process.execPath,
      script,
      "provider={provider}",
      "{model}",
      "{prompt}",
      "literal=$(touch should-not-run)",
      "{effort}",
    ],
    write: [process.execPath, script, "model={model}", "literal={other}"],
  };
  const config = runtimeV3({
    agents: { "my-agent": commandAgent(commands) },
    taskModels: agentTaskModels({
      provider: "vendor/name",
      model: "model:v1@[x]",
      effort: "xhigh",
    }),
  });
  mkdirSync(join(project, ".pm"));
  const store = new RuntimeStore(join(project, ".pm", "project.sqlite"));
  store.propose(config);
  store.confirm({ revision: 1, actor: "user", evidence: "yes" });
  store.close();

  const argvPrompt = join(root, "argv.txt");
  writeFileSync(argvPrompt, "{model}; $HOME & *");
  const argvOut = join(root, "argv-out.txt");
  const argvResult = await runHeadlessCli([
    "run", "--kind", "write", "--project", project, "--mode", "read-only",
    "--cwd", work, "--prompt-file", argvPrompt, "--out", argvOut,
  ]);
  assert.equal(argvResult.exitCode, 0);
  assert.equal(argvResult.result.kind, "write");
  assert.equal(argvResult.result.effort, "xhigh");
  assert.equal(argvResult.result.agent, "my-agent");
  assert.deepEqual(JSON.parse(readFileSync(argvOut, "utf8")), {
    argv: [
      "provider=vendor/name",
      "model:v1@[x]",
      "{model}; $HOME & *",
      "literal=$(touch should-not-run)",
      "xhigh",
    ],
    input: "",
  });
  assert.equal(existsSync(join(work, "should-not-run")), false);

  const stdinPrompt = join(root, "stdin.txt");
  writeFileSync(stdinPrompt, "{effort} stays literal");
  const stdinOut = join(root, "stdin-out.txt");
  const stdinResult = await runHeadlessCli([
    "run", "--kind", "write", "--project", project, "--mode", "write",
    "--cwd", work, "--prompt-file", stdinPrompt, "--out", stdinOut,
    "--sandbox", "none",
  ]);
  assert.equal(stdinResult.result.effort, null);
  assert.deepEqual(JSON.parse(readFileSync(stdinOut, "utf8")), {
    argv: ["model=model:v1@[x]", "literal={other}"],
    input: "{effort} stays literal",
  });
});

test("generated prompt placeholder text is not rescanned and the prompt stays on stdin", async (t) => {
  const root = temporaryDirectory(t);
  const capture = [
    'let input = "";',
    "for await (const chunk of process.stdin) input += chunk;",
    "process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), input }));",
  ].join("\n");
  const config = runtimeV3({
    agents: {
      "my-agent": commandAgent({
        "read-only": [
          process.execPath,
          "--input-type=module",
          "-e",
          capture,
          "--",
          "{pro{model}}",
        ],
      }),
    },
    taskModels: agentTaskModels({ model: "mpt" }),
  });
  const selected = selectTaskModel(confirmedProfile(config), "write");
  const { task } = resolveKindTask({
    mode: "read-only",
    cwd: root,
    prompt: "PAYLOAD",
    timeoutSeconds: 5,
  }, selected);

  const result = await runWorker(task);

  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(result.text), {
    argv: ["{prompt}"],
    input: "PAYLOAD",
  });
});

test("single-element agent commands execute with an empty argument list", async (t) => {
  const root = temporaryDirectory(t);
  const config = runtimeV3({
    agents: {
      "my-agent": commandAgent({ "read-only": [process.execPath] }),
    },
  });
  const selected = selectTaskModel(confirmedProfile(config), "write");
  const { task } = resolveKindTask({
    mode: "read-only",
    cwd: root,
    prompt: 'process.stdout.write("OK")',
    timeoutSeconds: 5,
  }, selected);

  const result = await runWorker(task);

  assert.deepEqual(
    { ok: result.ok, reason: result.reason, text: result.text },
    { ok: true, reason: null, text: "OK" },
  );
});

test("queue supports the public runWorker injection for command tasks", async (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  mkdirSync(work);

  const result = await runQueue({
    dir: join(root, "queue"),
    exitWhenIdle: true,
    jobs: [{
      name: "job",
      cwd: work,
      command: [process.execPath, "-e", 'process.stdout.write("ok")'],
      timeoutSeconds: 5,
    }],
  }, { runWorker });

  const job = result.status.jobs[0];
  assert.deepEqual(
    {
      exitCode: result.exitCode,
      state: job.state,
      reason: job.reason,
      output: readFileSync(job.out, "utf8"),
    },
    { exitCode: 0, state: "done", reason: null, output: "ok" },
  );
});

test("queue path arguments are rejected before task model configuration is loaded", async (t) => {
  const root = temporaryDirectory(t);
  const queue = join(root, "queue");

  await assert.rejects(
    runQueue({
      dir: queue,
      exitWhenIdle: true,
      jobs: [{
        name: "job",
        kind: "write",
        project: root,
        mode: "write",
        cwd: root,
        prompt: "task",
      }],
    }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(existsSync(queue), false);
});

test("queue add checks its location before task model configuration", async (t) => {
  const root = temporaryDirectory(t);
  const queue = join(root, "queue");
  await runQueue({ dir: queue, exitWhenIdle: true });

  await assert.rejects(
    addQueueJobs(queue, { jobs: [{
      name: "job",
      kind: "write",
      project: root,
      mode: "write",
      cwd: root,
      prompt: "task",
    }] }, { baseDir: root }),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("run error order is config, KIND, agent mode, then sandbox and never launches", async (t) => {
  const taskModels = agentTaskModels();
  taskModels.understand = {
    via: "host",
    provider: "anthropic",
    model: "host-model",
    effort: "high",
  };
  const { root, project } = initializeRuntimeProject(t, runtimeV3({
    agents: { "my-agent": commandAgent({ "read-only": [process.execPath, "--version"] }) },
    taskModels,
  }));
  const prompt = join(root, "prompt.txt");
  writeFileSync(prompt, "task");
  let launches = 0;
  const deps = {
    runWorker: async (task) => {
      launches += 1;
      return successfulWorker(task);
    },
  };
  const base = [
    "run", "--kind", "write", "--project", project, "--cwd", project,
    "--prompt-file", prompt,
  ];

  await assert.rejects(
    runHeadlessCli([
      ...base, "--mode", "write", "--cli", "pi", "--sandbox", "bwrap",
      "--out", join(root, "kind.txt"),
    ], deps),
    expectCode("KIND_NOT_HEADLESS"),
  );
  await assert.rejects(
    runHeadlessCli([
      ...base, "--mode", "write", "--sandbox", "bwrap",
      "--out", join(root, "mode.txt"),
    ], deps),
    expectCode("AGENT_MODE_UNSUPPORTED"),
  );
  await assert.rejects(
    runHeadlessCli([
      ...base, "--mode", "read-only", "--sandbox", "bwrap",
      "--out", join(root, "sandbox.txt"),
    ], deps),
    expectCode("SANDBOX_UNSUPPORTED"),
  );
  await assert.rejects(
    runHeadlessCli([
      "run", "--kind", "understand", "--project", project, "--mode", "read-only",
      "--cwd", project, "--prompt-file", prompt, "--out", join(root, "host.txt"),
    ], deps),
    expectCode("KIND_NOT_HEADLESS"),
  );
  assert.equal(launches, 0);
});

test("jobs resolves every config before dispatch errors and reports agent metadata", async (t) => {
  const taskModels = agentTaskModels();
  taskModels.understand = {
    via: "host",
    provider: "anthropic",
    model: "host-model",
    effort: "high",
  };
  const { root, project } = initializeRuntimeProject(t, runtimeV3({
    agents: { "my-agent": commandAgent({ "read-only": [process.execPath, "--version", "{effort}"] }) },
    taskModels,
  }));
  let launches = 0;
  await assert.rejects(
    runJobs({ jobs: [
      {
        name: "unsupported-mode",
        kind: "write",
        project,
        mode: "write",
        cwd: project,
        prompt: "write",
      },
      {
        name: "host-kind",
        kind: "understand",
        project,
        mode: "read-only",
        cwd: project,
        prompt: "understand",
      },
    ] }, {
      outDir: join(root, "must-not-exist"),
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
  assert.equal(existsSync(join(root, "must-not-exist")), false);

  const visible = [];
  const commands = [];
  const result = await runJobs({ jobs: [
    {
      name: "agent-job",
      kind: "write",
      project,
      mode: "read-only",
      cwd: project,
      prompt: "task",
      sandbox: "none",
    },
  ] }, {
    outDir: join(root, "jobs-out"),
    concurrency: 1,
    repeat: 1,
    intervalSeconds: 0,
    maxTimeSeconds: null,
    stopOnFail: false,
    onResult: (entry) => visible.push(entry),
    signal: null,
  }, {
    runWorker: async (task) => {
      commands.push(task.command);
      return successfulWorker(task);
    },
  });
  assert.equal(result.summary.completed, 1);
  assert.deepEqual(commands[0].slice(-1), ["high"]);
  assert.deepEqual(
    { kind: visible[0].kind, effort: visible[0].effort, agent: visible[0].agent },
    { kind: "write", effort: "high", agent: "my-agent" },
  );
});

test("queue freezes resolved agent commands, rereads prompt files, and treats them as command writes", async (t) => {
  const root = temporaryDirectory(t);
  const project = join(root, "project");
  const work = join(root, "work");
  mkdirSync(project);
  mkdirSync(work);
  mkdirSync(join(project, ".pm"));
  const oldConfig = runtimeV3({
    agents: {
      "my-agent": commandAgent({
        "read-only": [process.execPath, "--version", "model={model}"],
      }),
    },
    taskModels: agentTaskModels({ model: "old-model", effort: "max" }),
  });
  const store = new RuntimeStore(join(project, ".pm", "project.sqlite"));
  store.propose(oldConfig);
  store.confirm({ revision: 1, actor: "user", evidence: "yes" });
  store.close();

  const queue = join(root, "queue");
  await runQueue({
    dir: queue,
    jobs: null,
    concurrency: 1,
    exitWhenIdle: true,
    onState: null,
    signal: null,
  });
  const promptFile = join(root, "prompt.txt");
  writeFileSync(promptFile, "first");
  const added = await addQueueJobs(queue, { jobs: [
    {
      name: "first",
      kind: "write",
      project,
      mode: "read-only",
      cwd: work,
      promptFile,
    },
    {
      name: "second",
      kind: "write",
      project,
      mode: "read-only",
      cwd: work,
      prompt: "second prompt",
    },
  ] }, { baseDir: root });
  assert.deepEqual(added.jobs.map((job) => job.after), [[], ["first"]]);
  assert.deepEqual(
    added.jobs.map((job) => [job.kind, job.effort, job.agent]),
    [["write", null, "my-agent"], ["write", null, "my-agent"]],
  );

  const changed = runtimeV3({
    agents: { "my-agent": commandAgent({ "read-only": [process.execPath, "--help", "{model}"] }) },
    taskModels: agentTaskModels({ model: "new-model", effort: "low" }),
  });
  const changedStore = new RuntimeStore(join(project, ".pm", "project.sqlite"));
  changedStore.propose(changed);
  changedStore.confirm({ revision: 2, actor: "user", evidence: "changed" });
  changedStore.close();
  writeFileSync(promptFile, "updated prompt");

  const observed = [];
  const outcome = await runQueue({
    dir: queue,
    jobs: null,
    concurrency: 1,
    exitWhenIdle: true,
    onState: null,
    signal: null,
  }, {
    runWorker: async (task) => {
      observed.push({ command: [...task.command], prompt: task.prompt });
      return successfulWorker(task);
    },
  });
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(observed.map((entry) => entry.command.slice(-1)), [
    ["model=old-model"],
    ["model=old-model"],
  ]);
  assert.deepEqual(observed.map((entry) => entry.prompt), [
    "updated prompt",
    "second prompt",
  ]);
  assert.deepEqual(
    outcome.status.jobs.map((job) => [job.kind, job.effort, job.agent, job.state]),
    [
      ["write", null, "my-agent", "done"],
      ["write", null, "my-agent", "done"],
    ],
  );
});

test("self-evolution uses v3 evolution models without inspecting hosts", () => {
  const config = validateConfig(runtimeV3({
    hosts: ["not-pi"],
    evolution: evolutionModels("v3"),
  }));
  assert.deepEqual(selectEvolutionModels(confirmedProfile(config)), {
    scheduler: "v3/scheduler",
    implementer: "v3/implementer",
    tester: "v3/tester",
  });
  assert.throws(
    () => selectEvolutionModels(confirmedProfile({ ...config, evolution: null })),
    expectCode("RUNTIME_NOT_READY"),
  );

  const legacy = {
    schemaVersion: 1,
    host: "pi",
    dispatchMode: "external-cli",
    scheduler: { provider: "old", model: "scheduler" },
    implementer: { provider: "old", model: "implementer" },
    tester: { provider: "old", model: "tester" },
    compaction: { threshold: 0.7, capability: "unknown" },
  };
  assert.deepEqual(selectEvolutionModels(confirmedProfile(legacy)), {
    scheduler: "old/scheduler",
    implementer: "old/implementer",
    tester: "old/tester",
  });
});

test("recommended preset fixes strong/standard tiers and accepts any host", async (t) => {
  const config = await runRuntimeCli([
    "defaults", "--host", "claude-code", "--preset", "recommended",
  ]);
  assert.deepEqual(config.hosts, ["*"]);
  assert.equal(config.evolution, null);
  assert.deepEqual(config.agents, {});
  const strong = { via: "host", provider: null, model: null, effort: "high" };
  const sol = { via: "pi", provider: "openai-codex", model: "gpt-5.6-sol", effort: "medium" };
  assert.deepEqual(config.taskModels, {
    understand: strong,
    design: strong,
    plan: strong,
    write: sol,
    test: sol,
    review: { ...sol, model: "gpt-6-astra" },
    conclude: sol,
    confirm: strong,
  });
  assert.deepEqual(config.taskModels, recommendedTaskModels());

  const { dbPath } = initializeRuntimeProject(t, config);
  const store = new RuntimeStore(dbPath);
  onCleanup(t, () => store.close());
  for (const host of ["claude-code", "pi", "antigravity-cli", "unknown-agent"]) {
    assert.equal(store.assertConfirmed({ host, revision: 1 }).revision, 1);
  }
  assert.deepEqual(
    selectTaskModel(store.assertConfirmed({ host: "x", revision: 1 }), "design"),
    { kind: "design", ...strong, revision: 1 },
  );
});

test("hosts wildcard must stand alone and host entries may fix effort only", () => {
  assert.throws(
    () => validateConfig(runtimeV3({ hosts: ["*", "pi"] })),
    expectCode("INVALID_CONFIG"),
  );
  assert.throws(
    () => validateConfig(runtimeV3({ hosts: ["pi", " * "] })),
    expectCode("INVALID_CONFIG"),
  );
  const models = recommendedTaskModels();
  const bad = [
    { via: "host", provider: null, model: null, effort: "huge" },
    { via: "host", provider: "anthropic", model: null, effort: "high" },
    { via: "host", provider: null, model: "m", effort: "high" },
  ];
  for (const entry of bad) {
    assert.throws(
      () => validateConfig(runtimeV3({ agents: {}, taskModels: { ...models, design: entry } })),
      expectCode("INVALID_CONFIG"),
    );
  }
});

test("a literal v2 host named * is not a wildcard", (t) => {
  const v2 = {
    schemaVersion: 2,
    host: "*",
    dispatchMode: "host",
    scheduler: { provider: "p", model: "s" },
    implementer: { provider: "p", model: "i" },
    tester: { provider: "p", model: "t" },
    compaction: { threshold: 0.7, capability: "unknown" },
    taskModels: defaultTaskModels("pi"),
  };
  const { dbPath } = initializeRuntimeProject(t, v2);
  const store = new RuntimeStore(dbPath);
  onCleanup(t, () => store.close());
  assert.equal(store.assertConfirmed({ host: "*", revision: 1 }).revision, 1);
  assert.throws(
    () => store.assertConfirmed({ host: "other-host", revision: 1 }),
    expectCode("HOST_MISMATCH"),
  );
});
