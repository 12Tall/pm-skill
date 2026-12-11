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
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "self-evolution is for this repository's Linux CI only");
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";
import {
  checkScope,
  isProtectedPath,
  listEligible,
  parseJsonReply,
  runCycle,
  runGate,
  validatePlan,
} from "../src/evolve.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const evolveCli = fileURLToPath(new URL("../src/evolve-cli.js", import.meta.url));
const MODELS = {
  scheduler: "provider/scheduler",
  implementer: "provider/implementer",
  tester: "provider/tester",
};
const ORIGINAL_DIRTY_BYTES = Buffer.from([1, 2, 3, 4]);

function temporaryDirectory(t, prefix = "pm-evolve-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function snapshotProjectFiles(root) {
  const snapshot = {};
  const visit = (directory, relative = "") => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      if (relative === "" && entry.name === ".git") continue;
      const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        snapshot[relativePath] = "directory";
        visit(absolutePath, relativePath);
      } else if (entry.isSymbolicLink()) {
        snapshot[relativePath] = `symlink:${readlinkSync(absolutePath)}`;
      } else {
        snapshot[relativePath] = `file:${readFileSync(absolutePath).toString("base64")}`;
      }
    }
  };
  visit(root);
  return snapshot;
}

function createForeignRepository(
  t,
  { name = "not-pm-skill", includeSkill = true, includeEvolve = true, malformedPackage = false } = {},
) {
  const project = temporaryDirectory(t, "pm-evolve-foreign-");
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.email", "foreign@example.invalid"]);
  git(project, ["config", "user.name", "Foreign Repository"]);
  writeFileSync(join(project, ".gitignore"), ".pm/\n");
  writeFileSync(
    join(project, "package.json"),
    malformedPackage ? "{not-json\n" : `${JSON.stringify({ name, private: true, type: "module" })}\n`,
  );
  writeFileSync(join(project, "README.md"), "foreign repository\n");
  if (includeSkill) writeFileSync(join(project, "SKILL.md"), "# Foreign skill marker\n");
  if (includeEvolve) {
    mkdirSync(join(project, "src"));
    writeFileSync(join(project, "src", "evolve.js"), "export const foreign = true;\n");
  }
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "foreign base"]);

  mkdirSync(join(project, ".pm", "project.sqlite"), { recursive: true });
  writeFileSync(join(project, ".pm", "sentinel.txt"), "database must not be opened\n");
  return project;
}

function findExecutable(name, pathValue = process.env.PATH ?? "") {
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function command(commandPath, args, options = {}) {
  return spawnSync(commandPath, args, {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: Object.hasOwn(options, "encoding") ? options.encoding : "utf8",
    timeout: options.timeout ?? 15000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function gitResult(cwd, args, options = {}) {
  return command("git", args, { cwd, ...options });
}

function git(cwd, args, options = {}) {
  const result = gitResult(cwd, args, options);
  if (result.status !== 0) {
    throw new Error(`git ${args[0] ?? "command"} failed with status ${result.status}`);
  }
  return result.stdout;
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "acceptance-tester",
    reason: "exercise the T-026 public contract",
    changes,
  };
}

function runtimeConfig(overrides = {}) {
  return {
    schemaVersion: 1,
    host: "pi",
    dispatchMode: "external-cli",
    scheduler: { provider: "provider", model: "scheduler" },
    implementer: { provider: "provider", model: "implementer" },
    tester: { provider: "provider", model: "tester" },
    compaction: { threshold: 0.7, capability: "unknown" },
    ...overrides,
  };
}

function initializeRuntime(project, config = runtimeConfig()) {
  const store = new RuntimeStore(projectDatabasePath(project));
  try {
    const pending = store.propose(config);
    return store.confirm({
      revision: pending.revision,
      actor: "acceptance-owner",
      evidence: "explicit synthetic fixture approval",
    });
  } finally {
    store.close();
  }
}

function createProjectFixture(
  t,
  {
    withNode = true,
    acceptance = "",
    description = "A synthetic eligible leaf",
    config = runtimeConfig(),
  } = {},
) {
  const parent = temporaryDirectory(t);
  const remote = join(parent, "origin.git");
  const project = join(parent, "project");
  mkdirSync(project);
  git(parent, ["init", "--bare", remote]);
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.email", "acceptance@example.invalid"]);
  git(project, ["config", "user.name", "Acceptance Test"]);
  writeFileSync(join(project, ".gitignore"), ".pm/\n*.ignored\n");
  mkdirSync(join(project, "src"));
  mkdirSync(join(project, "test"));
  writeFileSync(join(project, "README.md"), "fixture\n");
  writeFileSync(join(project, "SKILL.md"), "# Synthetic pm-skill fixture\n");
  writeFileSync(
    join(project, "package.json"),
    `${JSON.stringify({
      name: "pm-skill",
      private: true,
      type: "module",
      scripts: {
        test: "node --test --test-reporter=tap test/base.test.js",
      },
    })}\n`,
  );
  writeFileSync(
    join(project, "test", "base.test.js"),
    `import assert from "node:assert/strict"; import test from "node:test"; test("base", () => assert.equal(1, 1));\n`,
  );
  writeFileSync(join(project, "src", "evolve.js"), "export const fixture = true;\n");
  writeFileSync(join(project, "src", "feature.js"), "export const value = 1;\n");
  writeFileSync(join(project, "src", "other.js"), "export const other = 1;\n");
  writeFileSync(join(project, "dirty.bin"), ORIGINAL_DIRTY_BYTES);
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "initial"]);
  git(project, ["remote", "add", "origin", remote]);
  git(project, ["push", "-u", "origin", "main"]);
  git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  const baseSha = git(project, ["rev-parse", "HEAD"]).trim();

  ProjectStore.initialize(project, {
    name: "Evolution fixture",
    objective: "Exercise a single safe evolution cycle",
  });
  if (withNode) {
    const store = new ProjectStore(project);
    try {
      store.apply(
        batch(1, [
          {
            op: "node.add",
            id: "N-001",
            title: "Implement the bounded feature",
            description,
            category: "improvement",
            state: "planned",
            acceptance,
          },
        ]),
      );
    } finally {
      store.close();
    }
  }
  initializeRuntime(project, config);
  return { parent, project, remote, baseSha };
}

function defaultPlan(overrides = {}) {
  return {
    decision: "implement",
    nodeId: "N-001",
    summary: "Implement bounded feature",
    files: ["src/feature.js"],
    testFile: "test/evolved/bounded-feature.test.js",
    acceptance: ["The bounded feature is covered by an evolved test."],
    brief: "Change only the declared implementation file and add the declared test.",
    ...overrides,
  };
}

function workerSuccess(task, text, overrides = {}) {
  return {
    ok: true,
    reason: null,
    text,
    stderr: "",
    exitCode: 0,
    signal: null,
    durationMs: 1,
    model: task.model,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
    ...overrides,
  };
}

function workerFailure(task, reason = "model_error") {
  return {
    ok: false,
    reason,
    text: "",
    stderr: "",
    exitCode: 0,
    signal: null,
    durationMs: 1,
    model: task.model,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
  };
}

function gateResult(ok, { evolved = true } = {}) {
  return {
    ok,
    regression: { pass: ok ? 3 : 2, fail: ok ? 0 : 1, skipped: 0 },
    evolved: evolved ? { pass: ok ? 1 : 0, fail: ok ? 0 : 1, skipped: 0 } : null,
    reasons: ok ? [] : ["synthetic gate failure"],
    outputTail: ok ? "gate passed" : "gate failed",
  };
}

function createCycleHarness(options = {}) {
  const state = {
    calls: [],
    schedulerCalls: 0,
    implementerCalls: 0,
    testerCalls: 0,
    gateCalls: 0,
  };
  const plan = options.plan ?? defaultPlan();
  const acceptances = options.acceptances ?? [
    { accept: true, nodeComplete: true, reasons: ["accepted"] },
  ];

  const runWorkerFake = async (task) => {
    const call = {
      model: task.model,
      mode: task.mode,
      sandbox: task.sandbox,
      cwd: task.cwd,
      prompt: task.prompt,
    };
    state.calls.push(call);

    if (task.model === MODELS.scheduler) {
      const index = state.schedulerCalls++;
      if (index === 0) {
        if (options.planningFailure) return options.planningFailure(task);
        const text = options.planText ?? JSON.stringify(plan);
        return workerSuccess(task, text);
      }
      const acceptanceIndex = index - 1;
      if (options.beforeAcceptance) {
        await options.beforeAcceptance(acceptanceIndex, task, state);
      }
      const value = acceptances[Math.min(acceptanceIndex, acceptances.length - 1)];
      return workerSuccess(task, JSON.stringify(value));
    }

    if (task.model === MODELS.implementer) {
      const index = state.implementerCalls++;
      if (options.implementerFailure) return options.implementerFailure(task, index);
      if (options.implement) {
        await options.implement(task, index, state);
      } else {
        mkdirSync(join(task.cwd, "src"), { recursive: true });
        const suffix = index === 0 ? "" : "// repaired once\n";
        writeFileSync(
          join(task.cwd, "src", "feature.js"),
          `export const value = ${index + 2};\n${suffix}`,
        );
      }
      return workerSuccess(
        task,
        options.implementerText ?? "IMPLEMENTER_PRIVATE_SENTINEL",
      );
    }

    if (task.model === MODELS.tester) {
      const index = state.testerCalls++;
      if (options.testerFailure) return options.testerFailure(task, index);
      if (options.test) {
        await options.test(task, index, state);
      } else {
        mkdirSync(join(task.cwd, "test", "evolved"), { recursive: true });
        writeFileSync(
          join(task.cwd, "test", "evolved", "bounded-feature.test.js"),
          `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("bounded", () => assert.equal(2, 2));\n`,
        );
      }
      return workerSuccess(task, "tester completed independently");
    }

    throw new Error(`unexpected model ${task.model}`);
  };

  const runGateFake = async (input) => {
    const index = state.gateCalls++;
    state.calls.push({ gate: true, input });
    if (options.gate) return options.gate(input, index, state);
    const sequence = options.gateSequence ?? [true, true, true];
    const ok = sequence[Math.min(index, sequence.length - 1)];
    return gateResult(ok, { evolved: index > 0 });
  };

  return {
    state,
    deps: { runWorker: runWorkerFake, runGate: runGateFake },
  };
}

function readNode(project, id = "N-001") {
  const store = new ProjectStore(project);
  try {
    return store.tree({ rootId: id })[0];
  } finally {
    store.close();
  }
}

function readObservation(project, report) {
  const store = new ProjectStore(project);
  try {
    return store.input(`O-EVOLVE-${report.runId.toUpperCase()}`);
  } finally {
    store.close();
  }
}

function serializePlanDatabase(project) {
  const store = new ProjectStore(project);
  try {
    return JSON.stringify({
      info: store.info(),
      tree: store.tree(),
      brief: store.brief(),
      history: store.history(),
    });
  } finally {
    store.close();
  }
}

function assertRecordedStatus(project, report, status) {
  assert.equal(report.recorded, true);
  const observation = readObservation(project, report);
  assert.equal(observation.kind, "observation");
  assert.ok(observation.text.includes(status));
  return observation;
}

function branchExists(project, branch) {
  return (
    gitResult(project, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
      .status === 0
  );
}

function branchFile(project, branch, path, encoding = null) {
  const result = gitResult(project, ["show", `${branch}:${path}`], { encoding });
  assert.equal(result.status, 0, `expected ${path} on ${branch}`);
  return result.stdout;
}

function remoteMain(project) {
  const output = git(project, ["ls-remote", "origin", "refs/heads/main"]);
  return output.trim().split(/\s+/)[0];
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function runNode(script, args, options = {}) {
  return command(process.execPath, [script, ...args], {
    cwd: repositoryRoot,
    env: options.env,
    timeout: options.timeout ?? 30000,
  });
}

function executableNodeScript(path, source) {
  writeFileSync(path, `#!${process.execPath}\n${source}`);
  chmodSync(path, 0o755);
}

function advanceRemote(fixture) {
  const attacker = join(fixture.parent, `attacker-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  git(fixture.parent, ["clone", fixture.remote, attacker]);
  git(attacker, ["config", "user.email", "remote@example.invalid"]);
  git(attacker, ["config", "user.name", "Remote Mover"]);
  writeFileSync(join(attacker, "remote-moved.txt"), "remote advanced\n");
  git(attacker, ["add", "remote-moved.txt"]);
  git(attacker, ["commit", "-m", "advance remote"]);
  git(attacker, ["push", "origin", "main"]);
  return git(attacker, ["rev-parse", "HEAD"]).trim();
}

function createScopeRepo(t) {
  const tree = temporaryDirectory(t, "pm-evolve-scope-");
  git(tree, ["init", "-b", "main"]);
  git(tree, ["config", "user.email", "scope@example.invalid"]);
  git(tree, ["config", "user.name", "Scope Test"]);
  git(tree, ["config", "core.fileMode", "true"]);
  mkdirSync(join(tree, "src"));
  writeFileSync(join(tree, ".gitignore"), "*.ignored\n");
  writeFileSync(join(tree, "README.md"), "readme\n");
  writeFileSync(join(tree, "src", "allowed.js"), "export const allowed = 1;\n");
  writeFileSync(join(tree, "src", "outside.js"), "export const outside = 1;\n");
  git(tree, ["add", "."]);
  git(tree, ["commit", "-m", "base"]);
  return { tree, base: git(tree, ["rev-parse", "HEAD"]).trim() };
}

function assertScopeViolation(result, ...paths) {
  assert.equal(result.ok, false);
  const serialized = JSON.stringify(result);
  for (const path of paths) assert.ok(serialized.includes(path), `missing ${path}`);
}

test("protected-path classification is conservative and plan/reply validation is closed", () => {
  const protectedPaths = [
    "",
    ".",
    "/absolute",
    "a/../b",
    "a/./b",
    "a//b",
    "a\\b",
    "a\u0000b",
    ".git",
    ".git/config",
    "nested/.git/config",
    ".gitignore",
    "nested/.gitignore",
    ".gitattributes",
    "nested/.gitattributes",
    ".gitmodules",
    ".github/workflows/ci.yml",
    ".pm/project.sqlite",
    ".pi/settings.json",
    ".env",
    ".env.local",
    "dist/output.js",
    "node_modules/pkg/index.js",
    "AGENTS.md",
    "nested/AGENTS.md",
    "CLAUDE.md",
    "nested/CLAUDE.md",
    "nested/AGENTS.override.md",
    "package.json",
    "package-lock.json",
    "src/headless.js",
    "src/headless-helper.js",
    "src/headless-jobs.js",
    "src/evolve.js",
    "src/evolve-cli.js",
    "test/unit.test.js",
  ];
  for (const path of protectedPaths) assert.equal(isProtectedPath(path), true, path);
  for (const path of [
    "src/feature.js",
    "docs/feature.md",
    "test/evolved/feature.test.js",
  ]) {
    assert.equal(isProtectedPath(path), false, path);
  }

  const context = {
    eligibleIds: new Set(["N-001"]),
    dirtyPaths: new Set([
      "src/dirty.js",
      "test/evolved/dirty.test.js",
    ]),
    trackedPaths: new Set(["test/evolved/already.test.js"]),
  };
  const valid = defaultPlan();
  assert.equal(validatePlan(valid, context).decision, "implement");
  assert.deepEqual(
    validatePlan(
      { decision: "ask", nodeId: "N-001", question: "Which policy should be used?" },
      context,
    ),
    { decision: "ask", nodeId: "N-001", question: "Which policy should be used?" },
  );

  const invalidPlans = [
    { ...valid, unexpected: true },
    { ...valid, nodeId: "N-MISSING" },
    { ...valid, summary: "two\nlines" },
    { ...valid, files: ["src/feature.js", "src/feature.js"] },
    { ...valid, files: ["package.json"] },
    { ...valid, files: ["src/dirty.js"] },
    { ...valid, files: ["test/not-allowed.test.js"] },
    { ...valid, testFile: "test/not-evolved.test.js" },
    { ...valid, testFile: "test/evolved/already.test.js" },
    { ...valid, testFile: "test/evolved/dirty.test.js" },
    { ...valid, acceptance: [] },
    { ...valid, acceptance: [" "] },
    { ...valid, brief: "" },
    { decision: "ask", nodeId: "N-001", question: "", extra: true },
  ];
  for (const value of invalidPlans) {
    assert.throws(
      () => validatePlan(value, context),
      (error) => error?.code === "INVALID_PLAN",
    );
  }

  assert.deepEqual(parseJsonReply(JSON.stringify({ accept: true })), { accept: true });
  assert.deepEqual(
    parseJsonReply("```json\n{\"accept\":false}\n```"),
    { accept: false },
  );
  for (const text of [
    "prefix {\"accept\":true}",
    "```json\n{}\n``` trailing",
    "```text\n{}\n```",
    "[]",
    "not json",
  ]) {
    assert.throws(
      () => parseJsonReply(text),
      (error) => error?.code === "INVALID_REPLY",
    );
  }
});

test("listEligible returns only sorted planned leaves without open questions or terminal ancestors", () => {
  const leaf = (id, overrides = {}) => ({
    id,
    title: id,
    parentId: null,
    description: `${id} description`,
    category: "test",
    state: "planned",
    acceptance: `${id} acceptance`,
    evidence: "",
    inputId: null,
    questionIds: [],
    children: [],
    ...overrides,
  });
  const forest = [
    {
      ...leaf("ROOT"),
      children: [
        leaf("Z-ELIGIBLE", { parentId: "ROOT" }),
        leaf("Q-BLOCKED", { parentId: "ROOT", questionIds: ["Q-OPEN"] }),
        {
          ...leaf("BLOCKED-PARENT", { parentId: "ROOT", state: "blocked" }),
          children: [leaf("UNDER-BLOCKED", { parentId: "BLOCKED-PARENT" })],
        },
        {
          ...leaf("PLANNED-PARENT", { parentId: "ROOT" }),
          children: [leaf("A-ELIGIBLE", { parentId: "PLANNED-PARENT" })],
        },
        {
          ...leaf("DONE-PARENT", { parentId: "ROOT", state: "done" }),
          children: [leaf("UNDER-DONE", { parentId: "DONE-PARENT" })],
        },
        leaf("ACTIVE", { parentId: "ROOT", state: "in_progress" }),
      ],
    },
  ];
  assert.deepEqual(listEligible(forest, new Set(["Q-OPEN"])), [
    {
      id: "A-ELIGIBLE",
      title: "A-ELIGIBLE",
      description: "A-ELIGIBLE description",
      acceptance: "A-ELIGIBLE acceptance",
      category: "test",
      parentId: "PLANNED-PARENT",
    },
    {
      id: "Z-ELIGIBLE",
      title: "Z-ELIGIBLE",
      description: "Z-ELIGIBLE description",
      acceptance: "Z-ELIGIBLE acceptance",
      category: "test",
      parentId: "ROOT",
    },
  ]);
});

test("checkScope detects ordinary success plus out-of-scope, ignored, deleted, renamed, symlink, executable, and protected changes", async (t) => {
  await t.test("ordinary allowed file", () => {
    const { tree, base } = createScopeRepo(t);
    writeFileSync(join(tree, "src", "allowed.js"), "export const allowed = 2;\n");
    const result = checkScope({ tree, base, allowed: ["src/allowed.js"] });
    assert.equal(result.ok, true);
    assert.ok(JSON.stringify(result.changed).includes("src/allowed.js"));
  });

  await t.test("tracked out-of-scope file", () => {
    const { tree, base } = createScopeRepo(t);
    writeFileSync(join(tree, "src", "outside.js"), "changed\n");
    assertScopeViolation(
      checkScope({ tree, base, allowed: ["src/allowed.js"] }),
      "src/outside.js",
    );
  });

  await t.test("ignored untracked file", () => {
    const { tree, base } = createScopeRepo(t);
    writeFileSync(join(tree, "hidden.ignored"), "must still be seen\n");
    assertScopeViolation(
      checkScope({ tree, base, allowed: ["src/allowed.js"] }),
      "hidden.ignored",
    );
  });

  await t.test("deleted tracked file", () => {
    const { tree, base } = createScopeRepo(t);
    unlinkSync(join(tree, "src", "outside.js"));
    assertScopeViolation(
      checkScope({ tree, base, allowed: ["src/allowed.js"] }),
      "src/outside.js",
    );
  });

  await t.test("rename exposes both sides of the move", () => {
    const { tree, base } = createScopeRepo(t);
    git(tree, ["mv", "src/outside.js", "src/renamed.js"]);
    const result = checkScope({ tree, base, allowed: ["src/allowed.js"] });
    assertScopeViolation(result, "src/outside.js", "src/renamed.js");
  });

  await t.test("symlink at an allowed path", (subtest) => {
    if (process.platform === "win32") {
      subtest.skip("symbolic-link mode is platform dependent");
      return;
    }
    const { tree, base } = createScopeRepo(t);
    unlinkSync(join(tree, "src", "allowed.js"));
    symlinkSync("../README.md", join(tree, "src", "allowed.js"));
    assertScopeViolation(
      checkScope({ tree, base, allowed: ["src/allowed.js"] }),
      "src/allowed.js",
    );
  });

  await t.test("executable bit at an allowed path", () => {
    const { tree, base } = createScopeRepo(t);
    chmodSync(join(tree, "src", "allowed.js"), 0o755);
    assertScopeViolation(
      checkScope({ tree, base, allowed: ["src/allowed.js"] }),
      "src/allowed.js",
    );
  });

  await t.test("protected path cannot be authorized", () => {
    const { tree, base } = createScopeRepo(t);
    mkdirSync(join(tree, ".github", "workflows"), { recursive: true });
    writeFileSync(join(tree, ".github", "workflows", "ci.yml"), "name: unsafe\n");
    assertScopeViolation(
      checkScope({
        tree,
        base,
        allowed: [".github/workflows/ci.yml"],
      }),
      ".github/workflows/ci.yml",
    );
  });
});

test("cycle and eligible reject non-pm-skill repositories before database, file, gate, or model activity", async (t) => {
  const cases = [
    {
      label: "wrong package name",
      options: { name: "another-project" },
    },
    {
      label: "missing SKILL.md",
      options: { name: "pm-skill", includeSkill: false },
    },
    {
      label: "missing src/evolve.js",
      options: { name: "pm-skill", includeEvolve: false },
    },
    {
      label: "malformed package.json",
      options: { malformedPackage: true },
    },
  ];

  for (const [index, fixtureCase] of cases.entries()) {
    const project = createForeignRepository(t, fixtureCase.options);
    const before = snapshotProjectFiles(project);
    let workerCalls = 0;
    let gateCalls = 0;
    await assert.rejects(
      runCycle(
        { project },
        {
          runWorker: async () => {
            workerCalls += 1;
            throw new Error("foreign repositories must not invoke a model");
          },
          runGate: async () => {
            gateCalls += 1;
            throw new Error("foreign repositories must not run a gate");
          },
        },
      ),
      (error) => error?.code === "NOT_THIS_REPO",
      fixtureCase.label,
    );
    assert.equal(workerCalls, 0, fixtureCase.label);
    assert.equal(gateCalls, 0, fixtureCase.label);
    assert.deepEqual(snapshotProjectFiles(project), before, fixtureCase.label);
    assert.equal(existsSync(join(project, ".pm", "evolve")), false);
    assert.equal(existsSync(join(project, ".git", "FETCH_HEAD")), false);

    const eligible = runNode(evolveCli, ["eligible", "--project", project]);
    assert.equal(eligible.status, 1, `${fixtureCase.label}: ${eligible.stderr}`);
    assert.equal(eligible.stdout, "");
    assert.equal(parseSingleJsonLine(eligible.stderr).error.code, "NOT_THIS_REPO");
    assert.deepEqual(snapshotProjectFiles(project), before, fixtureCase.label);
    assert.equal(existsSync(join(project, ".pm", "evolve")), false);
    assert.equal(existsSync(join(project, ".git", "FETCH_HEAD")), false);

    if (index === 0) {
      const cycle = runNode(evolveCli, ["cycle", "--project", project]);
      assert.equal(cycle.status, 1, cycle.stderr);
      assert.equal(cycle.stdout, "");
      assert.equal(parseSingleJsonLine(cycle.stderr).error.code, "NOT_THIS_REPO");
      assert.deepEqual(snapshotProjectFiles(project), before);
      assert.equal(existsSync(join(project, ".pm", "evolve")), false);
      assert.equal(existsSync(join(project, ".git", "FETCH_HEAD")), false);
    }
  }
});

test("runCycle preflight rejects an unready runtime and an existing lock without invoking workers", async (t) => {
  const unready = createProjectFixture(t);
  const runtime = new RuntimeStore(projectDatabasePath(unready.project));
  try {
    const changed = runtime.propose(runtimeConfig({ dispatchMode: "host" }));
    runtime.confirm({
      revision: changed.revision,
      actor: "owner",
      evidence: "synthetic change",
    });
  } finally {
    runtime.close();
  }
  let workerCalls = 0;
  let gateCalls = 0;
  await assert.rejects(
    runCycle(
      { project: unready.project },
      {
        runWorker: async () => {
          workerCalls += 1;
          throw new Error("must not run");
        },
        runGate: async () => {
          gateCalls += 1;
          throw new Error("must not run");
        },
      },
    ),
    (error) => error?.code === "RUNTIME_NOT_READY",
  );
  assert.equal(workerCalls, 0);
  assert.equal(gateCalls, 0);

  const locked = createProjectFixture(t);
  mkdirSync(join(locked.project, ".pm", "evolve", "lock"), { recursive: true });
  await assert.rejects(
    runCycle({ project: locked.project }, createCycleHarness().deps),
    (error) => error?.code === "CYCLE_RUNNING",
  );
});

test("baseline failure calls no model, records only an observation, retains a branch, and releases the lock", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const harness = createCycleHarness({ gateSequence: [false] });
  const report = await runCycle({ project: fixture.project }, harness.deps);
  assert.equal(report.status, "baseline_failed");
  assert.equal(report.phase, "baseline");
  assert.equal(harness.state.schedulerCalls, 0);
  assert.equal(harness.state.implementerCalls, 0);
  assert.equal(harness.state.testerCalls, 0);
  assert.equal(existsSync(join(fixture.project, ".pm", "evolve", "lock")), false);
  assert.equal(branchExists(fixture.project, report.branch), true);
  assert.equal(readNode(fixture.project).state, "planned");
  assertRecordedStatus(fixture.project, report, "baseline_failed");

  const thrownFixture = createProjectFixture(t);
  const thrownNodeBefore = readNode(thrownFixture.project);
  let thrownWorkerCalls = 0;
  const thrownReport = await runCycle(
    { project: thrownFixture.project },
    {
      runGate: async () => {
        throw new Error("synthetic gate exception");
      },
      runWorker: async () => {
        thrownWorkerCalls += 1;
        throw new Error("model must not run");
      },
    },
  );
  assert.equal(thrownReport.status, "baseline_failed");
  assert.equal(thrownReport.phase, "baseline");
  assert.equal(thrownWorkerCalls, 0);
  assert.deepEqual(readNode(thrownFixture.project), thrownNodeBefore);
  assertRecordedStatus(thrownFixture.project, thrownReport, "baseline_failed");
  assert.equal(
    existsSync(join(thrownFixture.project, ".pm", "evolve", "lock")),
    false,
  );
});

test("ready cycle uses configured role models, never pushes, excludes dirty main files, and preserves them byte-for-byte", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const dirtyTracked = Buffer.from([0, 255, 10, 13, 99, 0, 42]);
  const dirtyUntracked = Buffer.from([9, 8, 7, 0, 6]);
  writeFileSync(join(fixture.project, "dirty.bin"), dirtyTracked);
  writeFileSync(join(fixture.project, "scratch dirty.bin"), dirtyUntracked);
  const harness = createCycleHarness();
  const traceFile = join(fixture.parent, "ready-git-trace.jsonl");
  const oldTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = traceFile;
  let report;
  try {
    report = await runCycle(
      { project: fixture.project, push: false },
      harness.deps,
    );
  } finally {
    if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = oldTrace;
  }
  assert.equal(report.status, "ready");
  assert.equal(report.pushed, false);
  const gitStarts = readFileSync(traceFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((event) => event.event === "start" && Array.isArray(event.argv));
  assert.equal(gitStarts.some(({ argv }) => argv.includes("push")), false);
  assert.equal(remoteMain(fixture.project), fixture.baseSha);
  assert.equal(git(fixture.project, ["rev-parse", "HEAD"]).trim(), fixture.baseSha);
  assert.deepEqual(readFileSync(join(fixture.project, "dirty.bin")), dirtyTracked);
  assert.deepEqual(
    readFileSync(join(fixture.project, "scratch dirty.bin")),
    dirtyUntracked,
  );
  assert.equal(branchExists(fixture.project, report.branch), true);
  assert.deepEqual(
    branchFile(fixture.project, report.branch, "dirty.bin", null),
    ORIGINAL_DIRTY_BYTES,
  );
  const branchPaths = git(fixture.project, [
    "ls-tree",
    "-r",
    "--name-only",
    report.branch,
  ]);
  assert.equal(branchPaths.includes("scratch dirty.bin"), false);
  const changed = git(fixture.project, [
    "diff",
    "--name-only",
    `${fixture.baseSha}..${report.headSha}`,
  ])
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort();
  assert.deepEqual(changed, [
    "src/feature.js",
    "test/evolved/bounded-feature.test.js",
  ]);

  assert.equal(harness.state.schedulerCalls, 2);
  assert.equal(harness.state.implementerCalls, 1);
  assert.equal(harness.state.testerCalls, 1);
  const workerCalls = harness.state.calls.filter((entry) => entry.model);
  assert.deepEqual(
    workerCalls.map(({ model }) => model),
    [MODELS.scheduler, MODELS.implementer, MODELS.tester, MODELS.scheduler],
  );
  assert.deepEqual(
    workerCalls.map(({ sandbox }) => sandbox),
    ["bwrap", "bwrap", "bwrap", "bwrap"],
  );
  const testerCall = workerCalls.find(({ model }) => model === MODELS.tester);
  assert.equal(testerCall.prompt.includes("IMPLEMENTER_PRIVATE_SENTINEL"), false);
  const acceptanceCall = workerCalls.at(-1);
  assert.ok(acceptanceCall.prompt.includes("value = 2"));
  assert.ok(acceptanceCall.prompt.includes("bounded-feature.test.js"));
  const gateCalls = harness.state.calls.filter((entry) => entry.gate);
  assert.equal(gateCalls.length, 2);
  assert.deepEqual(
    gateCalls[1].input.baseline,
    gateResult(true, { evolved: false }),
  );
  assert.equal(
    git(fixture.project, ["worktree", "list", "--porcelain"]).includes(
      `branch refs/heads/${report.branch}`,
    ),
    false,
  );
  assert.equal(existsSync(join(fixture.project, ".pm", "evolve", report.runId)), true);
});

test("planning is sent to the scheduler in read-only mode with the section 4 authorization", { timeout: 30000 }, async (t) => {
  const historicalInstruction = [
    "HISTORICAL_STARTUP_SENTINEL:",
    "freeze a separate task packet, obtain a separate approval, and do not start a worker.",
  ].join(" ");
  const fixture = createProjectFixture(t, {
    description: historicalInstruction,
  });
  const harness = createCycleHarness();
  const report = await runCycle({ project: fixture.project }, harness.deps);
  assert.equal(report.status, "ready");

  const planningCall = harness.state.calls.find(
    (entry) => entry.model === MODELS.scheduler,
  );
  assert.ok(planningCall);
  assert.equal(planningCall.model, MODELS.scheduler);
  assert.equal(planningCall.mode, "read-only");
  assert.ok(planningCall.prompt.includes(historicalInstruction));
  assert.match(
    planningCall.prompt,
    /user[\s\S]{0,120}(?:authoriz|approv)|用户[\s\S]{0,120}(?:授权|同意)/i,
  );
  for (const required of [
    /plan|规划/i,
    /implement|实现/i,
    /test|测试/i,
    /deliver|交付/i,
  ]) {
    assert.match(planningCall.prompt, required);
  }
  assert.match(
    planningCall.prompt,
    /historical|历史|satisf(?:y|ied)|满足|do not choose ask solely/i,
  );
});

test("out-of-scope implementation is rejected, blocked in the plan database, and all failed work is committed on its branch", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const harness = createCycleHarness({
    implement: async (task) => {
      writeFileSync(join(task.cwd, "src", "feature.js"), "export const value = 2;\n");
      writeFileSync(join(task.cwd, "src", "outside-new.js"), "out of scope\n");
    },
  });
  const report = await runCycle({ project: fixture.project }, harness.deps);
  assert.equal(report.status, "rejected");
  assert.equal(harness.state.testerCalls, 0);
  assert.equal(branchExists(fixture.project, report.branch), true);
  assert.match(branchFile(fixture.project, report.branch, "src/feature.js", "utf8"), /value = 2/);
  assert.match(branchFile(fixture.project, report.branch, "src/outside-new.js", "utf8"), /out of scope/);
  assert.equal(readNode(fixture.project).state, "blocked");
  assertRecordedStatus(fixture.project, report, "rejected");
  assert.equal(remoteMain(fixture.project), fixture.baseSha);
});

test("a failed gate skips acceptance and sends gate reasons plus output tail to the single rework", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const gateReasons = [
    "GATE_REASON_ONE: regression failed",
    "GATE_REASON_TWO: evolved test failed",
  ];
  const outputTail = "GATE_OUTPUT_TAIL_SENTINEL: TAP assertion details";
  const harness = createCycleHarness({
    gate: async (_input, index) => {
      if (index === 0) return gateResult(true, { evolved: false });
      return {
        ok: false,
        regression: { pass: 2, fail: 1, skipped: 0 },
        evolved: { pass: 0, fail: 1, skipped: 0 },
        reasons: gateReasons,
        outputTail,
      };
    },
  });

  const report = await runCycle({ project: fixture.project }, harness.deps);
  assert.equal(report.status, "rejected");
  assert.equal(harness.state.schedulerCalls, 1, "only planning may use scheduler");
  assert.equal(harness.state.implementerCalls, 2);
  assert.equal(harness.state.testerCalls, 1);
  assert.equal(harness.state.gateCalls, 3);

  const implementerCalls = harness.state.calls.filter(
    (entry) => entry.model === MODELS.implementer,
  );
  assert.equal(implementerCalls.length, 2);
  for (const reason of gateReasons) {
    assert.ok(implementerCalls[1].prompt.includes(reason));
  }
  assert.ok(implementerCalls[1].prompt.includes(outputTail));
});

test("a gate exception after implementation is a cycle worker failure without rework or node mutation", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const nodeBefore = readNode(fixture.project);
  const harness = createCycleHarness({
    gate: async (_input, index) => {
      if (index === 0) return gateResult(true, { evolved: false });
      throw new Error("synthetic post-implementation gate exception");
    },
  });

  const report = await runCycle({ project: fixture.project }, harness.deps);
  assert.equal(report.status, "worker_failed");
  assert.equal(report.phase, "cycle");
  assert.equal(harness.state.gateCalls, 2);
  assert.equal(harness.state.schedulerCalls, 1, "acceptance must not run");
  assert.equal(harness.state.implementerCalls, 1, "gate exceptions must not trigger rework");
  assert.equal(harness.state.testerCalls, 1);
  assert.deepEqual(readNode(fixture.project), nodeBefore);
  assertRecordedStatus(fixture.project, report, "worker_failed");
  assert.equal(existsSync(join(fixture.project, ".pm", "evolve", "lock")), false);
});

test("a rejected review permits exactly one repair and no third implementation attempt", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const firstReviewReasons = [
    "first review rejects",
    "review requires an additional edge-case fix",
  ];
  const harness = createCycleHarness({
    acceptances: [
      { accept: false, nodeComplete: false, reasons: firstReviewReasons },
      { accept: false, nodeComplete: false, reasons: ["second review rejects"] },
    ],
  });
  const report = await runCycle({ project: fixture.project }, harness.deps);
  assert.equal(report.status, "rejected");
  assert.equal(harness.state.implementerCalls, 2);
  assert.equal(harness.state.testerCalls, 1);
  assert.equal(harness.state.schedulerCalls, 3);
  assert.equal(harness.state.gateCalls, 3);
  const implementerCalls = harness.state.calls.filter(
    (entry) => entry.model === MODELS.implementer,
  );
  assert.equal(implementerCalls.length, 2);
  for (const reason of firstReviewReasons) {
    assert.ok(implementerCalls[1].prompt.includes(reason));
  }
  assert.match(
    branchFile(fixture.project, report.branch, "src/feature.js", "utf8"),
    /repaired once/,
  );
  assert.equal(readNode(fixture.project).state, "blocked");
});

test("secret-shaped added lines are rejected without echoing the matched value and the failed branch is retained", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const secret = ["github", "_pat_", "A".repeat(48)].join("");
  const harness = createCycleHarness({
    plan: defaultPlan({ files: ["src/secret.js"] }),
    implement: async (task) => {
      writeFileSync(
        join(task.cwd, "src", "secret.js"),
        `export const token = ${JSON.stringify(secret)};\n`,
      );
    },
  });
  const report = await runCycle({ project: fixture.project }, harness.deps);
  assert.equal(report.status, "rejected");
  assert.equal(JSON.stringify(report).includes(secret), false);
  const observation = assertRecordedStatus(fixture.project, report, "rejected");
  assert.equal(observation.text.includes(secret), false);
  assert.equal(serializePlanDatabase(fixture.project).includes(secret), false);
  assert.equal(readNode(fixture.project).state, "blocked");
  assert.equal(branchExists(fixture.project, report.branch), true);
  const retained = branchFile(
    fixture.project,
    report.branch,
    "src/secret.js",
    null,
  );
  assert.equal(retained.includes(Buffer.from(secret)), true);
  assert.equal(remoteMain(fixture.project), fixture.baseSha);
});

test("ordinary long property access in an added line is delivered rather than treated as a JWT", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const propertyAccess = [
    "applicationConfigurationNamespace",
    "authenticationSettingsForAccounts",
    "refreshIntervalMilliseconds",
  ].join(".");
  const harness = createCycleHarness({
    plan: defaultPlan({ files: ["src/property-access.js"] }),
    implement: async (task) => {
      writeFileSync(
        join(task.cwd, "src", "property-access.js"),
        `export const refreshInterval = ${propertyAccess};\n`,
      );
    },
  });

  const report = await runCycle(
    { project: fixture.project, push: true },
    harness.deps,
  );
  assert.equal(report.status, "delivered");
  assert.equal(report.pushed, true);
  assert.equal(remoteMain(fixture.project), report.headSha);
  assert.equal(readNode(fixture.project).state, "done");
});

test("an eyJ JWT is rejected without being echoed in the report or plan database", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const jwt = [
    ["e", "yJ", "A".repeat(30)].join(""),
    "B".repeat(36),
    "C".repeat(43),
  ].join(".");
  const harness = createCycleHarness({
    plan: defaultPlan({ files: ["src/jwt.js"] }),
    implement: async (task) => {
      writeFileSync(
        join(task.cwd, "src", "jwt.js"),
        `export const token = ${JSON.stringify(jwt)};\n`,
      );
    },
  });

  const report = await runCycle({ project: fixture.project }, harness.deps);
  assert.equal(report.status, "rejected");
  assert.equal(JSON.stringify(report).includes(jwt), false);
  const observation = assertRecordedStatus(fixture.project, report, "rejected");
  assert.equal(observation.text.includes(jwt), false);
  assert.equal(serializePlanDatabase(fixture.project).includes(jwt), false);
  assert.equal(readNode(fixture.project).state, "blocked");
  assert.equal(branchExists(fixture.project, report.branch), true);
  const retained = branchFile(fixture.project, report.branch, "src/jwt.js", null);
  assert.equal(retained.includes(Buffer.from(jwt)), true);
  assert.equal(remoteMain(fixture.project), fixture.baseSha);
});

test("remote movement before delivery yields stale_remote, does not push or touch local main, and retains the completed branch", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  let movedSha = null;
  const harness = createCycleHarness({
    beforeAcceptance: async (index) => {
      if (index === 0) movedSha = advanceRemote(fixture);
    },
  });
  const report = await runCycle(
    { project: fixture.project, push: true },
    harness.deps,
  );
  assert.equal(report.status, "stale_remote");
  assert.equal(report.pushed, false);
  assert.equal(remoteMain(fixture.project), movedSha);
  assert.equal(git(fixture.project, ["rev-parse", "HEAD"]).trim(), fixture.baseSha);
  assert.equal(branchExists(fixture.project, report.branch), true);
  assert.equal(readNode(fixture.project).state, "planned");
  assertRecordedStatus(fixture.project, report, "stale_remote");
});

test("push:true delivers by a non-force main refspec, updates local main, removes the branch, and completes the node with evidence", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t, { acceptance: "" });
  const traceFile = join(fixture.parent, "git-trace.jsonl");
  const oldTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = traceFile;
  let report;
  try {
    report = await runCycle(
      { project: fixture.project, push: true },
      createCycleHarness().deps,
    );
  } finally {
    if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = oldTrace;
  }

  assert.equal(report.status, "delivered");
  assert.equal(report.pushed, true);
  assert.equal(remoteMain(fixture.project), report.headSha);
  assert.equal(git(fixture.project, ["rev-parse", "HEAD"]).trim(), report.headSha);
  assert.equal(branchExists(fixture.project, report.branch), false);

  const invocations = readFileSync(traceFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((event) => event.event === "start" && Array.isArray(event.argv))
    .map((event) => event.argv);
  const pushes = invocations.filter((args) => args.includes("push"));
  assert.equal(pushes.length, 1);
  const push = pushes[0];
  assert.ok(push.includes("origin"));
  assert.ok(push.includes(`${report.headSha}:refs/heads/main`));
  assert.equal(
    push.some(
      (arg) =>
        arg === "-f" ||
        arg === "--force" ||
        arg.startsWith("--force-") ||
        arg.startsWith("+"),
    ),
    false,
  );

  const node = readNode(fixture.project);
  assert.equal(node.state, "done");
  assert.notEqual(node.acceptance, "");
  assert.notEqual(node.evidence, "");
  assertRecordedStatus(fixture.project, report, "delivered");
});

test("delivered but incomplete work records delivery without marking the node done", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const harness = createCycleHarness({
    acceptances: [
      { accept: true, nodeComplete: false, reasons: ["slice accepted; node remains"] },
    ],
  });
  const report = await runCycle(
    { project: fixture.project, push: true },
    harness.deps,
  );
  assert.equal(report.status, "delivered");
  assert.equal(report.pushed, true);
  assert.equal(readNode(fixture.project).state, "planned");
  assert.equal(branchExists(fixture.project, report.branch), false);
  assertRecordedStatus(fixture.project, report, "delivered");
});

test("ask plans become needs_user with a linked open question and no implementation or test worker", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const question = "Which user-controlled policy should this node use?";
  const harness = createCycleHarness({
    plan: { decision: "ask", nodeId: "N-001", question },
  });
  const report = await runCycle({ project: fixture.project }, harness.deps);
  assert.equal(report.status, "needs_user");
  assert.equal(harness.state.implementerCalls, 0);
  assert.equal(harness.state.testerCalls, 0);
  const expectedQuestionId = `Q-EVOLVE-${report.runId.toUpperCase()}`;
  const node = readNode(fixture.project);
  assert.ok(node.questionIds.includes(expectedQuestionId));
  const store = new ProjectStore(fixture.project);
  try {
    const open = store.nextQuestion();
    assert.equal(open.id, expectedQuestionId);
    assert.equal(open.text, question);
  } finally {
    store.close();
  }
  assertRecordedStatus(fixture.project, report, "needs_user");
  assert.equal(branchExists(fixture.project, report.branch), true);
});

test("worker failure records no node transition, releases the lock for a later cycle, and invalid plans fail in planning", { timeout: 30000 }, async (t) => {
  const fixture = createProjectFixture(t);
  const failedHarness = createCycleHarness({
    planningFailure: (task) => workerFailure(task, "model_error"),
  });
  const failed = await runCycle({ project: fixture.project }, failedHarness.deps);
  assert.equal(failed.status, "worker_failed");
  assert.equal(failed.phase, "plan");
  assert.ok(JSON.stringify(failed).includes("model_error"));
  assert.equal(readNode(fixture.project).state, "planned");
  assertRecordedStatus(fixture.project, failed, "worker_failed");
  assert.equal(existsSync(join(fixture.project, ".pm", "evolve", "lock")), false);

  const retried = await runCycle(
    { project: fixture.project },
    createCycleHarness().deps,
  );
  assert.equal(retried.status, "ready");

  const invalidFixture = createProjectFixture(t);
  const invalidHarness = createCycleHarness({
    plan: defaultPlan({ files: ["package.json"] }),
  });
  const invalid = await runCycle(
    { project: invalidFixture.project },
    invalidHarness.deps,
  );
  assert.equal(invalid.status, "worker_failed");
  assert.equal(invalid.phase, "plan");
  assert.equal(invalidHarness.state.implementerCalls, 0);
  assert.equal(invalidHarness.state.testerCalls, 0);
  assert.equal(readNode(invalidFixture.project).state, "planned");
});

test("evolve CLI maps success, status failure, and thrown argument errors to exits 0, 2, and 1", { timeout: 60000 }, (t) => {
  const noWork = createProjectFixture(t, { withNode: false });
  const noWorkResult = runNode(evolveCli, ["cycle", "--project", noWork.project]);
  assert.equal(noWorkResult.status, 0, noWorkResult.stderr);
  assert.equal(parseSingleJsonLine(noWorkResult.stdout).status, "no_work");

  const eligibleFixture = createProjectFixture(t);
  const eligible = runNode(evolveCli, [
    "eligible",
    "--project",
    eligibleFixture.project,
  ]);
  assert.equal(eligible.status, 0, eligible.stderr);
  assert.deepEqual(
    parseSingleJsonLine(eligible.stdout).map(({ id }) => id),
    ["N-001"],
  );

  const invalidInvocations = [
    [
      "cycle",
      "--project",
      eligibleFixture.project,
      "--project",
      eligibleFixture.project,
    ],
    ["cycle", "--project"],
    ["cycle", "--project", eligibleFixture.project, "--unknown", "value"],
  ];
  for (const args of invalidInvocations) {
    const invalid = runNode(evolveCli, args);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.equal(parseSingleJsonLine(invalid.stderr).error.code, "INVALID_ARGUMENT");
  }

  const baselineFixture = createProjectFixture(t);
  const bin = join(baselineFixture.parent, "fake-bin");
  mkdirSync(bin);
  executableNodeScript(join(bin, "bwrap"), "process.stderr.write('synthetic gate failure\\n'); process.exit(7);");
  const baseline = runNode(
    evolveCli,
    ["cycle", "--project", baselineFixture.project],
    { env: { PATH: `${bin}:${process.env.PATH ?? ""}` } },
  );
  assert.equal(baseline.status, 2, baseline.stderr);
  assert.equal(parseSingleJsonLine(baseline.stdout).status, "baseline_failed");
});

test("runGate rejects a malformed non-null baseline", async (t) => {
  const tree = temporaryDirectory(t, "pm-evolve-malformed-baseline-");
  for (const baseline of [
    {},
    { regression: {} },
    { regression: { pass: 1 } },
    { regression: { pass: "1", skipped: 0 } },
    { regression: { pass: 1, skipped: "0" } },
  ]) {
    await assert.rejects(
      runGate({ tree, baseline }),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
});

function bubblewrapUsable() {
  const bwrap = findExecutable("bwrap");
  if (!bwrap) return false;
  const probe = command(
    bwrap,
    [
      "--die-with-parent",
      "--new-session",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-net",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
      "--",
      "/bin/true",
    ],
    { timeout: 5000 },
  );
  return probe.status === 0;
}

test("runGate executes regression and evolved tests in a cleared, network-isolated bubblewrap sandbox", { timeout: 30000 }, async (t) => {
  if (!bubblewrapUsable()) {
    t.skip("requires a host that permits bubblewrap user/network namespaces");
    return;
  }
  if (!findExecutable("npm")) {
    t.skip("npm is required by the runGate contract");
    return;
  }
  const tree = temporaryDirectory(t, "pm-evolve-gate-");
  git(tree, ["init", "-b", "main"]);
  git(tree, ["config", "user.email", "gate@example.invalid"]);
  git(tree, ["config", "user.name", "Gate Test"]);
  mkdirSync(join(tree, "test", "evolved"), { recursive: true });
  const hostNet = readlinkSync("/proc/self/ns/net");
  writeFileSync(
    join(tree, "package.json"),
    `${JSON.stringify({
      name: "pm-skill",
      private: true,
      type: "module",
      scripts: { test: "node --test --test-reporter=tap test/base.test.js" },
    })}\n`,
  );
  writeFileSync(
    join(tree, "test", "base.test.js"),
    `
      import assert from "node:assert/strict";
      import { readlinkSync } from "node:fs";
      import test from "node:test";
      test("sandbox boundary", () => {
        assert.equal(process.env.T026_HOST_SECRET, undefined);
        assert.notEqual(readlinkSync("/proc/self/ns/net"), ${JSON.stringify(hostNet)});
      });
    `,
  );
  git(tree, ["add", "."]);
  git(tree, ["commit", "-m", "gate base"]);

  const previous = process.env.T026_HOST_SECRET;
  process.env.T026_HOST_SECRET = "must-not-enter-sandbox";
  let baseline;
  try {
    baseline = await runGate({ tree });
  } finally {
    if (previous === undefined) delete process.env.T026_HOST_SECRET;
    else process.env.T026_HOST_SECRET = previous;
  }
  assert.equal(baseline.ok, true, baseline.outputTail);
  assert.ok(baseline.regression.pass > 0);
  assert.equal(baseline.regression.fail, 0);
  assert.equal(baseline.outputTail.length <= 8000, true);

  const testFile = "test/evolved/gate.test.js";
  writeFileSync(
    join(tree, testFile),
    `import assert from "node:assert/strict"; import test from "node:test"; test("evolved", () => assert.equal(1, 1));\n`,
  );
  git(tree, ["add", testFile]);
  git(tree, ["commit", "-m", "add evolved test"]);
  const checked = await runGate({
    tree,
    baseline,
    testFile,
  });
  assert.equal(checked.ok, true, checked.outputTail);
  assert.ok(checked.evolved.pass > 0);
  assert.equal(checked.evolved.fail, 0);
  assert.equal(checked.evolved.skipped, 0);
  assert.equal(git(tree, ["status", "--porcelain"]), "");
});
