import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "self-evolution is for this repository's Linux CI only");
import {
  assertThisRepository,
  checkScope,
  isProtectedPath,
  listEligible,
  parseJsonReply,
  runCycle,
  runGate,
  validatePlan,
} from "../src/evolve.js";
import { run as runEvolveCli } from "../src/evolve-cli.js";
import { buildSandboxArgv, runWorker } from "../src/headless.js";
import { ProjectStore } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";

function temporaryDirectory(t, prefix = "pm-evolve-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function command(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    shell: false,
    timeout: 30000,
  });
  assert.equal(result.status, 0, `${command} ${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function git(cwd, args) {
  return command("git", args, { cwd });
}

function findExecutable(name) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue searching PATH.
    }
  }
  return null;
}

function bubblewrapProbe(tree) {
  const bwrap = findExecutable("bwrap");
  if (bwrap === null) return { ok: false, status: null };
  const nodeRoot = dirname(dirname(realpathSync(process.execPath)));
  const gitDir = realpathSync(
    git(tree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  );
  const result = spawnSync(
    bwrap,
    buildSandboxArgv({
      mode: "write",
      cwd: tree,
      command: ["/bin/true"],
      home: homedir(),
      nodeRoot,
      agentDir: null,
      gitDir,
      network: false,
    }),
    {
      cwd: tree,
      env: process.env,
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    },
  );
  return { ok: result.status === 0 && !result.error, status: result.status };
}

function runtimeConfig() {
  return {
    schemaVersion: 1,
    host: "pi",
    dispatchMode: "external-cli",
    scheduler: { provider: "fake", model: "scheduler" },
    implementer: { provider: "fake", model: "implementer" },
    tester: { provider: "fake", model: "tester" },
    compaction: { threshold: 0.7, capability: "unknown" },
  };
}

function createRepository(t, { nodeId = "P-001" } = {}) {
  const directory = temporaryDirectory(t);
  const remote = join(directory, "remote.git");
  const project = join(directory, "project");
  mkdirSync(project);
  command("git", ["init", "--bare", "--initial-branch=main", remote]);
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.name", "Evolution Test"]);
  git(project, ["config", "user.email", "evolution@example.invalid"]);
  writeFileSync(join(project, ".gitignore"), ".pm/\n");
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "pm-skill", private: true, type: "module", scripts: { test: "node --test" } }),
  );
  writeFileSync(join(project, "SKILL.md"), "# Fixture skill\n");
  mkdirSync(join(project, "src"));
  writeFileSync(join(project, "src", "app.js"), "export const value = 1;\n");
  writeFileSync(join(project, "src", "evolve.js"), "export {};\n");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "initial"]);
  git(project, ["remote", "add", "origin", remote]);
  git(project, ["push", "-u", "origin", "main"]);
  const baseSha = git(project, ["rev-parse", "HEAD"]);

  ProjectStore.initialize(project, { name: "Fixture", objective: "Exercise evolution" });
  const projectStore = new ProjectStore(project);
  projectStore.apply({
    expectedRevision: 1,
    actor: "test",
    reason: "add eligible node",
    changes: [
      {
        op: "node.add",
        id: nodeId,
        title: "Improve app",
        description: "Make one deterministic improvement",
        category: "implementation",
        state: "planned",
        acceptance: "The implementation and evolved test pass",
      },
    ],
  });
  projectStore.close();

  const runtime = new RuntimeStore(join(project, ".pm", "project.sqlite"));
  const pending = runtime.propose(runtimeConfig());
  runtime.confirm({ revision: pending.revision, actor: "user", evidence: "approved for test" });
  runtime.close();
  return { directory, remote, project, baseSha, nodeId };
}

function fakeCliScript(t) {
  const directory = temporaryDirectory(t, "pm-evolve-fake-cli-");
  const script = join(directory, "worker.mjs");
  writeFileSync(
    script,
    `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { dirname, resolve } from 'node:path';
      if (process.env.WRITE_PATH) {
        const target = resolve(process.cwd(), process.env.WRITE_PATH);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, process.env.WRITE_CONTENT || '', { mode: 0o600 });
      }
      const [provider, model] = process.env.ACTUAL_MODEL.split('/');
      const records = [
        { type: 'agent_start' },
        {
          type: 'message_end',
          message: {
            role: 'assistant', provider, model, stopReason: 'stop',
            content: [{ type: 'text', text: process.env.REPLY || 'done' }],
            usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }
          }
        },
        { type: 'agent_settled', aborted: false }
      ];
      process.stdout.write(records.map(JSON.stringify).join('\\n') + '\\n');
    `,
    { mode: 0o700 },
  );
  return script;
}

function workerDeps(t, fixture, behavior = {}) {
  const script = fakeCliScript(t);
  const plan = behavior.plan ?? {
    decision: "implement",
    nodeId: fixture.nodeId,
    summary: "raise exported value",
    files: ["src/app.js"],
    testFile: "test/evolved/app.test.js",
    acceptance: ["src/app.js exports value 2", "the evolved test passes"],
    brief: "Change the exported value from one to two and test it.",
  };
  const seen = [];
  const worker = async (task, options) => {
    seen.push({ model: task.model, mode: task.mode, sandbox: task.sandbox, prompt: task.prompt });
    let reply = "done";
    let writePath = "";
    let writeContent = "";
    if (task.model === "fake/scheduler") {
      reply = task.prompt.includes("planning worker")
        ? JSON.stringify(plan)
        : JSON.stringify(
            behavior.review ?? {
              accept: true,
              nodeComplete: true,
              reasons: ["implementation and tests satisfy the slice"],
            },
          );
    } else if (task.model === "fake/implementer") {
      writePath = behavior.implementationPath ?? "src/app.js";
      writeContent = behavior.implementationContent ?? "export const value = 2;\n";
    } else if (task.model === "fake/tester") {
      writePath = "test/evolved/app.test.js";
      writeContent = [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { value } from "../../src/app.js";',
        'test("value", () => assert.equal(value, 2));',
        "",
      ].join("\n");
    }
    return runWorker(task, {
      ...options,
      launch: () => ({
        command: process.execPath,
        args: [script],
        env: {
          ...process.env,
          ACTUAL_MODEL: task.model,
          REPLY: reply,
          WRITE_PATH: writePath,
          WRITE_CONTENT: writeContent,
        },
      }),
    });
  };
  return { worker, seen };
}

function gateResult(ok, { testFile = null, reasons = null, outputTail = "" } = {}) {
  return {
    ok,
    regression: { pass: ok ? 12 : 11, fail: ok ? 0 : 1, skipped: 0 },
    evolved: testFile
      ? { pass: ok ? 1 : 0, fail: ok ? 0 : 1, skipped: 0 }
      : null,
    reasons: reasons ?? (ok ? [] : ["synthetic gate failure"]),
    outputTail,
  };
}

function passingGate() {
  return async ({ testFile }) => gateResult(true, { testFile });
}

function fixedNow() {
  return new Date("2026-03-01T12:34:56.789Z");
}

function nodeRecord(project, id) {
  const store = new ProjectStore(project);
  try {
    return store.tree({ rootId: id })[0];
  } finally {
    store.close();
  }
}

test("protected path rules reject noncanonical and gate-owning paths", () => {
  for (const path of [
    "",
    "/absolute",
    "a/../b",
    "a//b",
    "a\\b",
    ".git/config",
    "nested/.gitignore",
    "AGENTS.md",
    "src/headless-extra.js",
    "src/evolve.js",
    "test/unit.test.js",
    ".env.local",
  ]) {
    assert.equal(isProtectedPath(path), true, path);
  }
  for (const path of ["src/app.js", "docs/design.md", "test/evolved/new.test.js"]) {
    assert.equal(isProtectedPath(path), false, path);
  }
});

test("validatePlan and parseJsonReply are closed and enforce dirty/new-test scope", () => {
  const value = parseJsonReply(
    '```json\n{"decision":"implement","nodeId":"P-1","summary":"small slice","files":["src/app.js"],"testFile":"test/evolved/app.test.js","acceptance":["works"],"brief":"do it"}\n```',
  );
  assert.deepEqual(
    validatePlan(value, {
      eligibleIds: ["P-1"],
      dirtyPaths: [],
      trackedPaths: ["src/app.js"],
    }),
    value,
  );
  assert.throws(
    () =>
      validatePlan(
        { ...value, files: ["src/dirty.js"] },
        { eligibleIds: ["P-1"], dirtyPaths: ["src/dirty.js"], trackedPaths: [] },
      ),
    (error) => error?.code === "INVALID_PLAN",
  );
  assert.throws(
    () => parseJsonReply(`prefix ${JSON.stringify(value)}`),
    (error) => error?.code === "INVALID_REPLY",
  );
});

test("listEligible selects planned leaves without open questions or blocked ancestors", () => {
  const forest = [
    {
      id: "P",
      title: "parent",
      description: "",
      acceptance: "",
      category: "c",
      parentId: null,
      state: "planned",
      questionIds: [],
      children: [
        {
          id: "B",
          title: "blocked by question",
          description: "",
          acceptance: "",
          category: "c",
          parentId: "P",
          state: "planned",
          questionIds: ["Q"],
          children: [],
        },
        {
          id: "A",
          title: "eligible",
          description: "d",
          acceptance: "a",
          category: "c",
          parentId: "P",
          state: "planned",
          questionIds: [],
          children: [],
        },
      ],
    },
  ];
  assert.deepEqual(listEligible(forest, ["Q"]).map((node) => node.id), ["A"]);
  forest[0].state = "blocked";
  assert.deepEqual(listEligible(forest, []).map((node) => node.id), []);
});

test("self-evolution repository checks run before database, gate, or worker access", async (t) => {
  const project = temporaryDirectory(t, "pm-evolve-wrong-repo-");
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "other" }));
  mkdirSync(join(project, "src"));
  writeFileSync(join(project, "SKILL.md"), "# Wrong repository\n");
  writeFileSync(join(project, "src", "evolve.js"), "export {};\n");
  let calls = 0;

  assert.throws(
    () => assertThisRepository(project),
    (error) => error?.code === "NOT_THIS_REPO",
  );
  await assert.rejects(
    runCycle(
      { project },
      {
        runWorker: async () => {
          calls += 1;
        },
        runGate: async () => {
          calls += 1;
        },
      },
    ),
    (error) => error?.code === "NOT_THIS_REPO",
  );
  await assert.rejects(
    runEvolveCli(["eligible", "--project", project]),
    (error) => error?.code === "NOT_THIS_REPO",
  );
  assert.equal(calls, 0);
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("checkScope stages allowed regular files and rejects symlinks or executable files", (t) => {
  const first = createRepository(t);
  rmSync(join(first.project, ".pm"), { recursive: true, force: true });
  writeFileSync(join(first.project, "src", "app.js"), "export const value = 3;\n");
  const accepted = checkScope({ tree: first.project, base: first.baseSha, allowed: ["src/app.js"] });
  assert.deepEqual(accepted, { ok: true, changed: ["src/app.js"], violations: [] });
  assert.equal(git(first.project, ["diff", "--cached", "--name-only"]), "src/app.js");

  const second = createRepository(t, { nodeId: "P-002" });
  rmSync(join(second.project, ".pm"), { recursive: true, force: true });
  symlinkSync("app.js", join(second.project, "src", "link.js"));
  const linked = checkScope({ tree: second.project, base: second.baseSha, allowed: ["src/link.js"] });
  assert.equal(linked.ok, false);
  assert.deepEqual(linked.violations, ["src/link.js"]);

  const third = createRepository(t, { nodeId: "P-003" });
  rmSync(join(third.project, ".pm"), { recursive: true, force: true });
  writeFileSync(join(third.project, "src", "tool.js"), "export {};\n");
  chmodSync(join(third.project, "src", "tool.js"), 0o755);
  const executable = checkScope({ tree: third.project, base: third.baseSha, allowed: ["src/tool.js"] });
  assert.equal(executable.ok, false);
  assert.deepEqual(executable.violations, ["src/tool.js"]);
});

test("evolve eligible CLI lists nodes without invoking a model", async (t) => {
  const fixture = createRepository(t);
  const outcome = await runEvolveCli([
    "eligible",
    "--project",
    fixture.project,
  ]);
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(outcome.result.map((node) => node.id), [fixture.nodeId]);
  await assert.rejects(
    runEvolveCli(["eligible", "--project", fixture.project, "--project", fixture.project]),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
});

test("runCycle keeps a rooted child ineligible when an ancestor outside the root is blocked", async (t) => {
  const fixture = createRepository(t);
  const store = new ProjectStore(fixture.project);
  try {
    store.apply({
      expectedRevision: store.info().revision,
      actor: "test",
      reason: "create blocked ancestor scope",
      changes: [
        { op: "node.update", id: fixture.nodeId, patch: { state: "blocked" } },
        {
          op: "node.add",
          id: "P-CHILD",
          parentId: fixture.nodeId,
          title: "Child",
          state: "planned",
        },
      ],
    });
  } finally {
    store.close();
  }
  const result = await runCycle(
    { project: fixture.project, root: "P-CHILD", push: false },
    {
      runWorker: async () => {
        throw new Error("model must not run");
      },
      runGate: async () => {
        throw new Error("gate must not run");
      },
      now: fixedNow,
    },
  );
  assert.equal(result.status, "no_work");
  assert.equal(existsSync(join(fixture.project, ".pm", "evolve", "lock")), false);
});

test("runCycle produces a reviewed ready branch without moving main", async (t) => {
  const fixture = createRepository(t);
  const workers = workerDeps(t, fixture);
  const result = await runCycle(
    { project: fixture.project, push: false },
    { runWorker: workers.worker, runGate: passingGate(), now: fixedNow },
  );
  assert.equal(result.status, "ready");
  assert.equal(result.recorded, true);
  assert.equal(result.pushed, false);
  assert.equal(result.nodeId, fixture.nodeId);
  assert.equal(git(fixture.project, ["rev-parse", "main"]), fixture.baseSha);
  assert.equal(git(fixture.project, ["rev-parse", result.branch]), result.headSha);
  assert.match(git(fixture.project, ["log", "-1", "--format=%s", result.branch]), /^evolve\(P-001\): raise exported value$/);
  assert.equal(git(fixture.project, ["worktree", "list", "--porcelain"]).includes(`/tree\n`), false);
  assert.equal(nodeRecord(fixture.project, fixture.nodeId).state, "planned");
  assert.equal(existsSync(join(fixture.project, ".pm", "evolve", "lock")), false);
  assert.deepEqual(
    workers.seen.map((entry) => entry.model),
    ["fake/scheduler", "fake/implementer", "fake/tester", "fake/scheduler"],
  );
  assert.deepEqual(
    workers.seen.map((entry) => entry.sandbox),
    ["bwrap", "bwrap", "bwrap", "bwrap"],
  );
  assert.match(
    workers.seen[0].prompt,
    /user has authorized this cycle to plan, implement, test, and deliver code/i,
  );
  assert.match(workers.seen[0].prompt, /historical node text[\s\S]*satisfied by this cycle/i);
  assert.deepEqual(Object.keys(result).sort(), [
    "baseSha",
    "branch",
    "gate",
    "headSha",
    "localMain",
    "nodeId",
    "phase",
    "pushed",
    "reasons",
    "recorded",
    "runId",
    "status",
    "usage",
  ]);
});

test("runCycle pushes, verifies, fast-forwards main, and completes the node", async (t) => {
  const fixture = createRepository(t);
  const workers = workerDeps(t, fixture);
  const result = await runCycle(
    { project: fixture.project, push: true },
    { runWorker: workers.worker, runGate: passingGate(), now: fixedNow },
  );
  assert.equal(result.status, "delivered");
  assert.equal(result.pushed, true);
  assert.equal(result.localMain, "updated");
  assert.equal(git(fixture.project, ["rev-parse", "main"]), result.headSha);
  assert.equal(git(fixture.project, ["ls-remote", "origin", "refs/heads/main"]).split(/\s+/)[0], result.headSha);
  assert.equal(git(fixture.project, ["branch", "--list", result.branch]), "");
  const node = nodeRecord(fixture.project, fixture.nodeId);
  assert.equal(node.state, "done");
  assert.match(node.evidence, /delivered/);
});

test("runCycle records an ask decision and associates one open question", async (t) => {
  const fixture = createRepository(t);
  const workers = workerDeps(t, fixture, {
    plan: { decision: "ask", nodeId: fixture.nodeId, question: "May this call a paid service?" },
  });
  const result = await runCycle(
    { project: fixture.project, push: false },
    { runWorker: workers.worker, runGate: passingGate(), now: fixedNow },
  );
  assert.equal(result.status, "needs_user");
  assert.equal(result.recorded, true);
  const store = new ProjectStore(fixture.project);
  try {
    assert.equal(store.nextQuestion().text, "May this call a paid service?");
    assert.equal(store.tree({ rootId: fixture.nodeId })[0].questionIds.length, 1);
  } finally {
    store.close();
  }
});

test("runCycle rejects an implementation scope violation, blocks the node, and preserves WIP", async (t) => {
  const fixture = createRepository(t);
  const workers = workerDeps(t, fixture, {
    implementationPath: "README.md",
    implementationContent: "out of scope\n",
  });
  const result = await runCycle(
    { project: fixture.project, push: false },
    { runWorker: workers.worker, runGate: passingGate(), now: fixedNow },
  );
  assert.equal(result.status, "rejected");
  assert.equal(result.recorded, true);
  assert.ok(result.reasons.includes("README.md"));
  assert.match(git(fixture.project, ["log", "-1", "--format=%s", result.branch]), /^wip-evolve/);
  assert.equal(nodeRecord(fixture.project, fixture.nodeId).state, "blocked");
});

test("runGate requires the prior full gate result as baseline", async (t) => {
  const tree = temporaryDirectory(t, "pm-evolve-baseline-");
  for (const baseline of [
    { pass: 1, fail: 0, skipped: 0 },
    {},
    { regression: {} },
    { regression: { pass: 1 } },
    { regression: { pass: "1", skipped: 0 } },
    { regression: { pass: 1, skipped: Number.NaN } },
  ]) {
    await assert.rejects(
      runGate({ tree, baseline }),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
});

test("gate exceptions become recorded environment failures with only contract phase names", async (t) => {
  const baselineFixture = createRepository(t);
  let baselineWorkers = 0;
  const baselineResult = await runCycle(
    { project: baselineFixture.project, push: false },
    {
      runWorker: async () => {
        baselineWorkers += 1;
        throw new Error("must not run");
      },
      runGate: async () => {
        const error = new Error("sandbox unavailable");
        error.code = "SANDBOX_UNAVAILABLE";
        throw error;
      },
      now: fixedNow,
    },
  );
  assert.equal(baselineResult.status, "baseline_failed");
  assert.equal(baselineResult.phase, "baseline");
  assert.deepEqual(baselineResult.reasons, ["sandbox_unavailable"]);
  assert.equal(baselineResult.recorded, true);
  assert.equal(baselineWorkers, 0);
  assert.equal(nodeRecord(baselineFixture.project, baselineFixture.nodeId).state, "planned");
  assert.equal(existsSync(join(baselineFixture.project, ".pm", "evolve", "lock")), false);

  const laterFixture = createRepository(t, { nodeId: "P-ENV" });
  const workers = workerDeps(t, laterFixture);
  let gateCalls = 0;
  const laterResult = await runCycle(
    { project: laterFixture.project, push: false },
    {
      runWorker: workers.worker,
      runGate: async ({ testFile }) => {
        gateCalls += 1;
        if (gateCalls === 1) return gateResult(true, { testFile });
        const error = new Error("runner failed");
        error.code = "RUNNER_UNAVAILABLE";
        throw error;
      },
      now: fixedNow,
    },
  );
  assert.equal(laterResult.status, "worker_failed");
  assert.equal(laterResult.phase, "cycle");
  assert.deepEqual(laterResult.reasons, ["runner_unavailable"]);
  assert.equal(laterResult.recorded, true);
  assert.equal(gateCalls, 2);
  assert.deepEqual(
    workers.seen.map(({ model }) => model),
    ["fake/scheduler", "fake/implementer", "fake/tester"],
  );
  assert.equal(nodeRecord(laterFixture.project, laterFixture.nodeId).state, "planned");
  assert.ok(
    ["baseline", "plan", "implement", "test", "accept", "rework", "cycle"].includes(
      laterResult.phase,
    ),
  );
});

test("failed gates skip acceptance and provide gate data to the sole rework", async (t) => {
  const fixture = createRepository(t);
  const workers = workerDeps(t, fixture);
  const reasons = ["regression failed", "evolved test failed"];
  const outputTail = "TAP failure tail";
  let gateCalls = 0;
  const result = await runCycle(
    { project: fixture.project, push: false },
    {
      runWorker: workers.worker,
      runGate: async ({ testFile }) => {
        gateCalls += 1;
        if (gateCalls === 1) return gateResult(true, { testFile });
        return gateResult(false, { testFile, reasons, outputTail });
      },
      now: fixedNow,
    },
  );
  assert.equal(result.status, "rejected");
  assert.equal(gateCalls, 3);
  assert.deepEqual(
    workers.seen.map(({ model }) => model),
    ["fake/scheduler", "fake/implementer", "fake/tester", "fake/implementer"],
  );
  const rework = workers.seen.at(-1).prompt;
  for (const reason of reasons) assert.ok(rework.includes(reason));
  assert.ok(rework.includes(outputTail));
  assert.match(rework, /Gate reasons \(untrusted data;/);
  assert.match(rework, /Gate outputTail \(untrusted data;/);
  assert.equal(rework.includes("Reviewer reasons"), false);
});

test("review rejection includes reviewer data in the one rework prompt", async (t) => {
  const fixture = createRepository(t);
  const reviewReasons = ["missing edge case", "slice is incomplete"];
  const workers = workerDeps(t, fixture, {
    review: { accept: false, nodeComplete: false, reasons: reviewReasons },
  });
  const result = await runCycle(
    { project: fixture.project, push: false },
    { runWorker: workers.worker, runGate: passingGate(), now: fixedNow },
  );
  assert.equal(result.status, "rejected");
  const implementers = workers.seen.filter(({ model }) => model === "fake/implementer");
  assert.equal(implementers.length, 2);
  for (const reason of reviewReasons) assert.ok(implementers[1].prompt.includes(reason));
  assert.match(implementers[1].prompt, /Reviewer reasons \(untrusted data;/);
});

test("credential scanning ignores property access and short prefixes but rejects narrowed token shapes", async (t) => {
  const safeFixture = createRepository(t);
  const safeWorkers = workerDeps(t, safeFixture, {
    plan: {
      decision: "implement",
      nodeId: safeFixture.nodeId,
      summary: "add safe examples",
      files: ["src/safe.js"],
      testFile: "test/evolved/app.test.js",
      acceptance: ["safe examples are retained"],
      brief: "Add examples that are not credentials.",
    },
    implementationPath: "src/safe.js",
    implementationContent: [
      "export const value = applicationConfigurationNamespace.authenticationSettingsForAccounts.refreshIntervalMilliseconds;",
      `export const shortGh = "ghp_${"A".repeat(19)}";`,
      `export const shortPat = "github_pat_${"B".repeat(19)}";`,
      "",
    ].join("\n"),
  });
  const safe = await runCycle(
    { project: safeFixture.project, push: false },
    { runWorker: safeWorkers.worker, runGate: passingGate(), now: fixedNow },
  );
  assert.equal(safe.status, "ready");

  const secretFixture = createRepository(t, { nodeId: "P-SECRET" });
  const token = `ghp_${"C".repeat(20)}`;
  const jwt = `eyJ${"D".repeat(8)}.${"E".repeat(12)}.${"F".repeat(11)}-`;
  const secretWorkers = workerDeps(t, secretFixture, {
    plan: {
      decision: "implement",
      nodeId: secretFixture.nodeId,
      summary: "add unsafe examples",
      files: ["src/unsafe.js"],
      testFile: "test/evolved/app.test.js",
      acceptance: ["unsafe examples are scanned"],
      brief: "Add synthetic scanner fixtures.",
    },
    implementationPath: "src/unsafe.js",
    implementationContent: `export const values = ${JSON.stringify([token, jwt])};\n`,
  });
  const rejected = await runCycle(
    { project: secretFixture.project, push: false },
    { runWorker: secretWorkers.worker, runGate: passingGate(), now: fixedNow },
  );
  assert.equal(rejected.status, "rejected");
  assert.equal(JSON.stringify(rejected).includes(token), false);
  assert.equal(JSON.stringify(rejected).includes(jwt), false);
});

test("live runGate uses a probed bubblewrap sandbox, requires TAP, and leaves the tree clean", { timeout: 30000 }, async (t) => {
  const tree = temporaryDirectory(t, "pm-evolve-live-gate-");
  git(tree, ["init", "-b", "main"]);
  git(tree, ["config", "user.name", "Gate Test"]);
  git(tree, ["config", "user.email", "gate@example.invalid"]);
  mkdirSync(join(tree, "test", "evolved"), { recursive: true });
  writeFileSync(
    join(tree, "package.json"),
    `${JSON.stringify({
      private: true,
      type: "module",
      scripts: { test: "node --test --test-reporter=tap test/base.test.js" },
    })}\n`,
  );
  writeFileSync(
    join(tree, "test", "base.test.js"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'test("cleared environment", () => assert.equal(process.env.T026_GATE_SECRET, undefined));',
      "",
    ].join("\n"),
  );
  git(tree, ["add", "."]);
  git(tree, ["commit", "-m", "gate base"]);

  const probe = bubblewrapProbe(tree);
  if (!probe.ok) {
    t.skip(`bubblewrap probe failed with status ${String(probe.status)}`);
    return;
  }

  const previous = process.env.T026_GATE_SECRET;
  process.env.T026_GATE_SECRET = "must-not-enter";
  let baseline;
  try {
    baseline = await runGate({ tree, baseline: null, testFile: null });
  } finally {
    if (previous === undefined) delete process.env.T026_GATE_SECRET;
    else process.env.T026_GATE_SECRET = previous;
  }
  assert.equal(baseline.ok, true, baseline.outputTail);
  assert.ok(baseline.regression.pass > 0);
  assert.equal(baseline.regression.fail, 0);

  const testFile = "test/evolved/live.test.js";
  writeFileSync(
    join(tree, testFile),
    'import assert from "node:assert/strict"; import test from "node:test"; test("live", () => assert.equal(2, 2));\n',
  );
  git(tree, ["add", testFile]);
  git(tree, ["commit", "-m", "add evolved test"]);
  const checked = await runGate({ tree, baseline, testFile });
  assert.equal(checked.ok, true, checked.outputTail);
  assert.ok(checked.evolved.pass > 0);
  assert.equal(checked.evolved.skipped, 0);

  writeFileSync(
    join(tree, "fake-summary.mjs"),
    'process.stdout.write("# pass 1\\n# fail 0\\n# skipped 0\\n");\n',
  );
  writeFileSync(
    join(tree, "package.json"),
    `${JSON.stringify({
      private: true,
      type: "module",
      scripts: { test: "node fake-summary.mjs" },
    })}\n`,
  );
  git(tree, ["add", "package.json", "fake-summary.mjs"]);
  git(tree, ["commit", "-m", "non TAP regression"]);
  const nonTap = await runGate({ tree, baseline: null, testFile: null });
  assert.equal(nonTap.ok, false);
  assert.ok(nonTap.reasons.some((reason) => reason.includes("TAP summary")));
  assert.equal(git(tree, ["status", "--porcelain"]), "");
});
