process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  EFFORT_LEVELS,
  TASK_KINDS,
  defaultTaskModels,
  resolveTaskModel,
  selectTaskModel,
} from "../src/task-models.js";
import { buildWorkerArgv, validateTask } from "../src/headless.js";
import {
  buildClaudeArgv,
  buildRequest,
  requestDigest,
} from "../src/advisor.js";

const WINDOWS_NON_CORE_SKIP = process.platform === "win32" ? "headless dispatch and advisor are not part of the Windows core scope" : false;

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const runtimeCli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const projectCli = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const backupCli = fileURLToPath(
  new URL("../src/backup-cli.js", import.meta.url),
);
const headlessCli = fileURLToPath(
  new URL("../src/headless-cli.js", import.meta.url),
);
const advisorCli = fileURLToPath(
  new URL("../src/advisor-cli.js", import.meta.url),
);
const taskModelsUrl = new URL("../src/task-models.js", import.meta.url).href;

const EXPECTED_KINDS = [
  "understand",
  "design",
  "plan",
  "write",
  "test",
  "review",
  "conclude",
  "confirm",
];
const EXPECTED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const LEGACY_ADVISOR_DIGEST =
  "86d77480ba69d5921050f08cd9445abc8b10e356b8bed770538f7d5c9634b403";
const LEGACY_ADVISOR_ARGV = [
  "claude",
  "-p",
  "--output-format",
  "json",
  "--model",
  "opus",
  "--max-budget-usd",
  "1",
  "--tools",
  "",
  "--safe-mode",
  "--strict-mcp-config",
  "--permission-mode",
  "dontAsk",
  "--no-session-persistence",
];

function temporaryDirectory(t, prefix = "pm-task-models-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
  );
  return directory;
}

function runNode(script, args, options = {}) {
  return spawnSync(
    process.execPath,
    [...(options.nodeArgs ?? []), script, ...args],
    {
      cwd: options.cwd ?? repositoryRoot,
      env: { ...process.env, ...(options.env ?? {}) },
      encoding: "utf8",
      timeout: options.timeout ?? 15_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

function runEval(source, options = {}) {
  return spawnSync(
    process.execPath,
    [
      ...(options.nodeArgs ?? []),
      "--input-type=module",
      "--eval",
      source,
    ],
    {
      cwd: options.cwd ?? repositoryRoot,
      env: { ...process.env, ...(options.env ?? {}) },
      encoding: "utf8",
      timeout: options.timeout ?? 15_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

function jsonLines(text) {
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function singleJsonLine(text, label = "output") {
  const lines = jsonLines(text);
  assert.equal(lines.length, 1, `${label} must contain exactly one JSON line`);
  return lines[0];
}

function assertCliSuccess(result, label = "CLI") {
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.signal, null, `${label} must not be signalled`);
  assert.equal(result.stderr, "", `${label} wrote unexpected stderr`);
  return singleJsonLine(result.stdout, `${label} stdout`);
}

function assertCliFailure(result, code, label = "CLI") {
  assert.notEqual(result.status, 0, `${label} unexpectedly succeeded`);
  assert.equal(result.signal, null, `${label} must not be signalled`);
  assert.equal(result.stdout, "", `${label} wrote unexpected stdout`);
  const payload = singleJsonLine(result.stderr, `${label} stderr`);
  assert.equal(payload?.error?.code, code, `${label}: ${result.stderr}`);
  assert.equal(typeof payload.error.message, "string");
  assert.ok(payload.error.message.length > 0);
  return payload.error;
}

function expectCode(operation, code) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, code);
    return true;
  });
}

async function expectCodeAsync(operation, code) {
  let caught = null;
  try {
    await operation();
  } catch (error) {
    caught = error;
  }
  assert.notEqual(caught, null, `expected ${code}`);
  assert.equal(caught?.code, code);
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
  return path;
}

function expectedTaskModels(host) {
  const opusVia = host === "claude-code" ? "host" : "advisor";
  return {
    understand: {
      via: opusVia,
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
    },
    design: {
      via: opusVia,
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
    },
    plan: {
      via: opusVia,
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
    },
    write: {
      via: "pi",
      provider: "openai-codex",
      model: "gpt-5.6-sol",
      effort: "high",
    },
    test: {
      via: "pi",
      provider: "openai-codex",
      model: "gpt-5.6-sol",
      effort: "high",
    },
    review: {
      via: "pi",
      provider: "openai-codex",
      model: "gpt-6-astra",
      effort: "high",
    },
    conclude: {
      via: "pi",
      provider: "openai-codex",
      model: "gpt-6-astra",
      effort: "high",
    },
    confirm: {
      via: opusVia,
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
    },
  };
}

function v1Config(host = "pi") {
  return {
    schemaVersion: 1,
    host,
    dispatchMode: "host",
    scheduler: { provider: "openai-codex", model: "gpt-6-astra" },
    implementer: { provider: "openai-codex", model: "gpt-5.6-sol" },
    tester: { provider: "openai-codex", model: "gpt-5.6-sol" },
    compaction: { threshold: 0.7, capability: "unknown" },
  };
}

function v2Config(host = "pi") {
  return {
    ...v1Config(host),
    schemaVersion: 2,
    taskModels: expectedTaskModels(host),
  };
}

function v3Defaults(host = "pi", preset = "team") {
  const current = Object.fromEntries(
    EXPECTED_KINDS.map((kind) => [
      kind,
      { via: "host", provider: null, model: null, effort: null },
    ]),
  );
  return {
    schemaVersion: 3,
    hosts: [host],
    compaction: { threshold: 0.7, capability: "unknown" },
    agents: {},
    taskModels: preset === "team" ? expectedTaskModels(host) : current,
    evolution:
      preset === "team"
        ? {
            scheduler: { provider: "openai-codex", model: "gpt-6-astra" },
            implementer: { provider: "openai-codex", model: "gpt-5.6-sol" },
            tester: { provider: "openai-codex", model: "gpt-5.6-sol" },
          }
        : null,
  };
}

function mixedV2Config() {
  const config = v2Config("claude-code");
  config.scheduler = { provider: "legacy-control", model: "scheduler-only" };
  config.implementer = { provider: "legacy-control", model: "implementer-only" };
  config.tester = { provider: "legacy-control", model: "tester-only" };
  config.taskModels.understand = {
    via: "host",
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "high",
  };
  config.taskModels.design = {
    via: "advisor",
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "xhigh",
  };
  config.taskModels.write = {
    via: "pi",
    provider: "openai-codex",
    model: "gpt-5.6-sol",
    effort: "max",
  };
  return config;
}

function initializeProject(project, label = "synthetic task-model project") {
  mkdirSync(project, { recursive: true });
  const result = runNode(projectCli, [
    "init",
    "--project",
    project,
    "--name",
    label,
    "--objective",
    "Exercise the T-061 public contract without real models",
  ]);
  assertCliSuccess(result, "project init");
  return join(project, ".pm", "project.sqlite");
}

function proposeConfig(db, config, directory, label = "runtime") {
  const file = writeJson(join(directory, `${label}.json`), config);
  return assertCliSuccess(
    runNode(runtimeCli, ["propose", "--db", db, "--config", file]),
    `${label} propose`,
  );
}

function confirmConfig(db, revision, label = "runtime") {
  return assertCliSuccess(
    runNode(runtimeCli, [
      "confirm",
      "--db",
      db,
      "--revision",
      String(revision),
      "--by",
      "synthetic-acceptance-user",
      "--evidence",
      `explicit synthetic confirmation for ${label}`,
    ]),
    `${label} confirm`,
  );
}

function configureProject(project, config, directory, label = "runtime") {
  const db = join(project, ".pm", "project.sqlite");
  const proposed = proposeConfig(db, config, directory, label);
  const confirmed = confirmConfig(db, proposed.revision, label);
  return { db, proposed, confirmed };
}

function makeFakePi(directory) {
  const bin = join(directory, "bin");
  mkdirSync(bin, { recursive: true });
  const executable = join(bin, "pi");
  writeFileSync(
    executable,
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--help") {
  process.stdout.write("  --mode  description\\n  --model  description\\n  --thinking  description\\n  --tools  description\\n  --no-session  description\\n  --no-extensions  description\\n  --no-skills  description\\n  --no-prompt-templates  description\\n  --no-mcp  description\\n  --no-approve  description\\n");
  process.exit(0);
}
if (process.env.FAKE_PI_LOG) appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify(args) + "\\n");
if (process.env.FAKE_PI_FAIL === "1") {
  process.stderr.write("synthetic pi failure");
  process.exit(7);
}
const modelIndex = args.indexOf("--model");
const selected = modelIndex >= 0 ? args[modelIndex + 1] : "missing/missing";
const slash = selected.indexOf("/");
const provider = slash < 0 ? "missing" : selected.slice(0, slash);
const model = slash < 0 ? "missing" : selected.slice(slash + 1);
const events = [
  { type: "agent_start" },
  {
    type: "message_end",
    message: {
      role: "assistant",
      provider,
      model,
      stopReason: "stop",
      content: [{ type: "text", text: "synthetic answer" }],
      usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }
    }
  },
  { type: "agent_settled", aborted: false }
];
for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n");
`,
  );
  chmodSync(executable, 0o755);
  const claudeGuard = join(bin, "claude");
  writeFileSync(
    claudeGuard,
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
if (process.env.FAKE_UNEXPECTED_CLAUDE_LOG) {
  appendFileSync(process.env.FAKE_UNEXPECTED_CLAUDE_LOG, "unexpected\\n");
}
process.exit(97);
`,
  );
  chmodSync(claudeGuard, 0o755);
  return { bin, executable, claudeGuard };
}

function makeFakeClaude(directory) {
  const executable = join(directory, "claude");
  writeFileSync(
    executable,
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  if (process.env.FAKE_CLAUDE_LOG) {
    appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
  }
  const advice = {
    contract: "pm.advisor-advice",
    version: 1,
    role: process.env.FAKE_CLAUDE_ROLE,
    taskId: process.env.FAKE_CLAUDE_TASK,
    digest: process.env.FAKE_CLAUDE_DIGEST,
    summary: "synthetic review",
    items: [],
    unknowns: []
  };
  process.stdout.write(JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: JSON.stringify(advice),
    total_cost_usd: 0
  }));
});
`,
  );
  chmodSync(executable, 0o755);
  return executable;
}

function piEnvironment(bin, capture, extra = {}) {
  return {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    FAKE_PI_LOG: capture,
    ...extra,
  };
}

function capturedInvocations(path) {
  return existsSync(path) ? jsonLines(readFileSync(path, "utf8")) : [];
}

function baseHeadlessRunArgs({ cwd, prompt, out }) {
  return [
    "run",
    "--mode",
    "read-only",
    "--cwd",
    cwd,
    "--prompt-file",
    prompt,
    "--out",
    out,
    "--sandbox",
    "none",
  ];
}

function kindJob(name, project, cwd, kind = "write") {
  return {
    name,
    cli: "pi",
    kind,
    project,
    mode: "read-only",
    cwd,
    prompt: `synthetic prompt for ${name}`,
    timeoutSeconds: 5,
    sandbox: "none",
  };
}

function legacyAdvisorDocument(overrides = {}) {
  return {
    contract: "pm.advisor-request",
    version: 1,
    role: "reviewer",
    taskId: "LEGACY-1",
    model: "opus",
    maxBudgetUsd: 1,
    goal: "Review legacy behavior",
    criteria: ["No regressions"],
    files: [],
    ...overrides,
  };
}

test("task kind and effort constants are frozen, ordered, and defaults are fresh", () => {
  assert.deepEqual(TASK_KINDS, EXPECTED_KINDS);
  assert.deepEqual(EFFORT_LEVELS, EXPECTED_EFFORTS);
  assert.equal(Object.isFrozen(TASK_KINDS), true);
  assert.equal(Object.isFrozen(EFFORT_LEVELS), true);

  const claudeOne = defaultTaskModels("claude-code");
  const claudeTwo = defaultTaskModels("claude-code");
  const pi = defaultTaskModels("pi");
  assert.deepEqual(claudeOne, expectedTaskModels("claude-code"));
  assert.deepEqual(pi, expectedTaskModels("pi"));
  assert.notStrictEqual(claudeOne, claudeTwo);
  for (const kind of EXPECTED_KINDS) {
    assert.notStrictEqual(claudeOne[kind], claudeTwo[kind]);
  }
});

test("task-models module loads with node:sqlite disabled", () => {
  const result = runEval(
    `const m = await import(${JSON.stringify(taskModelsUrl)}); process.stdout.write(JSON.stringify({ kinds: m.TASK_KINDS, efforts: m.EFFORT_LEVELS }));`,
    { nodeArgs: ["--no-experimental-sqlite"] },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), {
    kinds: EXPECTED_KINDS,
    efforts: EXPECTED_EFFORTS,
  });
});

test("runtime CLI help lists defaults/model and defaults is formatted without opening a database", (t) => {
  const directory = temporaryDirectory(t);
  const help = assertCliSuccess(runNode(runtimeCli, ["--help"]), "runtime help");
  assert.equal(typeof help.commands.defaults, "string");
  assert.equal(typeof help.commands.model, "string");

  const before = readdirSync(directory);
  const defaults = runNode(runtimeCli, ["defaults", "--host", "claude-code"], {
    cwd: directory,
    nodeArgs: ["--no-experimental-sqlite"],
  });
  assert.equal(defaults.status, 0, defaults.stderr);
  assert.equal(defaults.stderr, "");
  assert.ok(defaults.stdout.trim().split("\n").length > 2, "defaults must be formatted JSON");
  assert.deepEqual(JSON.parse(defaults.stdout), v3Defaults("claude-code"));
  assert.deepEqual(readdirSync(directory), before);
});

test("schemaVersion 2 validation is closed and enforces via/model/effort rules", (t) => {
  const directory = temporaryDirectory(t);
  const db = join(directory, "must-not-exist.sqlite");
  const cases = [
    ["missing-kind", (config) => delete config.taskModels.confirm],
    ["extra-kind", (config) => { config.taskModels.extra = config.taskModels.write; }],
    ["task-models-array", (config) => { config.taskModels = []; }],
    ["missing-entry-key", (config) => delete config.taskModels.write.effort],
    ["extra-entry-key", (config) => { config.taskModels.write.extra = true; }],
    ["bad-via", (config) => { config.taskModels.write.via = "other"; }],
    ["bad-effort", (config) => { config.taskModels.write.effort = "ultra"; }],
    ["bad-pi-model", (config) => { config.taskModels.write.model = "no-slash-needed-here?"; config.taskModels.write.provider = "bad/provider"; }],
    ["advisor-provider", (config) => { config.taskModels.design.provider = "other"; }],
    ["advisor-model", (config) => { config.taskModels.design.model = "bad/model"; }],
    ["advisor-disallowed-kind", (config) => { config.taskModels.write = { via: "advisor", provider: "anthropic", model: "opus", effort: "high" }; }],
    ["legacy-threshold-proposal", (config) => { config.compaction.threshold = 0.5; }],
  ];

  for (const [label, mutate] of cases) {
    const config = mixedV2Config();
    mutate(config);
    const file = writeJson(join(directory, `${label}.json`), config);
    assertCliFailure(
      runNode(runtimeCli, ["propose", "--db", db, "--config", file]),
      "INVALID_CONFIG",
      label,
    );
    assert.equal(existsSync(db), false, `${label} created a database`);
  }
});

test("selectTaskModel follows error order and returns all three via shapes", () => {
  const config = mixedV2Config();
  const profile = {
    revision: 7,
    state: "confirmed",
    config,
    confirmedBy: "synthetic-user",
    confirmationEvidence: "synthetic evidence",
  };

  assert.deepEqual(selectTaskModel(profile, "understand"), {
    kind: "understand",
    via: "host",
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "high",
    revision: 7,
  });
  assert.deepEqual(selectTaskModel(profile, "design"), {
    kind: "design",
    via: "advisor",
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "xhigh",
    revision: 7,
  });
  assert.deepEqual(selectTaskModel(profile, "write"), {
    kind: "write",
    via: "pi",
    provider: "openai-codex",
    model: "gpt-5.6-sol",
    effort: "max",
    revision: 7,
  });

  expectCode(() => selectTaskModel(null, "not-a-kind"), "INVALID_ARGUMENT");
  expectCode(() => selectTaskModel(profile, "not-a-kind"), "INVALID_ARGUMENT");
  expectCode(() => selectTaskModel([], "write"), "INVALID_ARGUMENT");
  expectCode(
    () => selectTaskModel({ ...profile, revision: 0 }, "write"),
    "INVALID_ARGUMENT",
  );
  expectCode(() => selectTaskModel(null, "write"), "RUNTIME_NOT_READY");
  expectCode(
    () => selectTaskModel({ ...profile, state: "pending" }, "write"),
    "RUNTIME_NOT_READY",
  );
  expectCode(
    () => selectTaskModel({
      revision: 1,
      state: "pending",
      config: 42,
      confirmedBy: null,
      confirmationEvidence: null,
    }, "write"),
    "INVALID_ARGUMENT",
  );
  expectCode(
    () =>
      selectTaskModel(
        { ...profile, config: v1Config("claude-code") },
        "write",
      ),
    "TASK_MODELS_NOT_CONFIGURED",
  );
});

test("resolveTaskModel is read-only and distinguishes missing, unready, v1, confirmed, and revoked", async (t) => {
  const directory = temporaryDirectory(t);
  const missing = join(directory, "missing-project");
  mkdirSync(missing);
  await expectCodeAsync(
    () => resolveTaskModel({ project: missing, kind: "not-a-kind" }),
    "INVALID_ARGUMENT",
  );
  await expectCodeAsync(
    () => resolveTaskModel({ project: missing, kind: "write" }),
    "NOT_INITIALIZED",
  );
  assert.equal(existsSync(join(missing, ".pm")), false);

  const project = join(directory, "project");
  const db = initializeProject(project);
  const initialBytes = readFileSync(db);
  await expectCodeAsync(
    () => resolveTaskModel({ project, kind: "write" }),
    "RUNTIME_NOT_READY",
  );
  assert.deepEqual(readFileSync(db), initialBytes);

  const pending = proposeConfig(db, mixedV2Config(), directory, "resolve-v2");
  const pendingBytes = readFileSync(db);
  await expectCodeAsync(
    () => resolveTaskModel({ project, kind: "write" }),
    "RUNTIME_NOT_READY",
  );
  assert.deepEqual(readFileSync(db), pendingBytes);

  confirmConfig(db, pending.revision, "resolve-v2");
  const confirmedBytes = readFileSync(db);
  assert.deepEqual(await resolveTaskModel({ project, kind: "write" }), {
    kind: "write",
    via: "pi",
    provider: "openai-codex",
    model: "gpt-5.6-sol",
    effort: "max",
    revision: pending.revision,
  });
  assert.deepEqual(readFileSync(db), confirmedBytes);
  assert.equal(existsSync(`${db}-wal`), false);
  assert.equal(existsSync(`${db}-shm`), false);

  assertCliSuccess(
    runNode(runtimeCli, ["revoke", "--db", db, "--reason", "synthetic revoke"]),
    "resolve revoke",
  );
  const revokedBytes = readFileSync(db);
  await expectCodeAsync(
    () => resolveTaskModel({ project, kind: "write" }),
    "RUNTIME_NOT_READY",
  );
  assert.deepEqual(readFileSync(db), revokedBytes);

  const legacy = proposeConfig(db, v1Config("claude-code"), directory, "resolve-v1");
  confirmConfig(db, legacy.revision, "resolve-v1");
  const legacyBytes = readFileSync(db);
  await expectCodeAsync(
    () => resolveTaskModel({ project, kind: "write" }),
    "TASK_MODELS_NOT_CONFIGURED",
  );
  assert.deepEqual(readFileSync(db), legacyBytes);
});

test("schemaVersion 1 lifecycle and backup/restore remain unchanged and are not upgraded", (t) => {
  const directory = temporaryDirectory(t);
  const source = join(directory, "source");
  const target = join(directory, "target");
  const db = initializeProject(source, "legacy source");
  mkdirSync(target);
  const config = v1Config("pi");
  const proposed = proposeConfig(db, config, directory, "legacy");
  assert.deepEqual(proposed, {
    revision: 1,
    state: "pending",
    config,
    confirmedBy: null,
    confirmationEvidence: null,
  });
  const confirmed = confirmConfig(db, 1, "legacy");
  assert.equal(confirmed.config.schemaVersion, 1);
  assert.deepEqual(
    assertCliSuccess(runNode(runtimeCli, ["show", "--db", db]), "legacy show"),
    confirmed,
  );
  assert.deepEqual(
    assertCliSuccess(
      runNode(runtimeCli, [
        "check",
        "--db",
        db,
        "--host",
        "pi",
        "--revision",
        "1",
      ]),
      "legacy check",
    ),
    confirmed,
  );
  assert.deepEqual(
    assertCliSuccess(runNode(runtimeCli, ["history", "--db", db]), "legacy history"),
    [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      {
        id: 2,
        action: "confirm",
        revision: 1,
        actor: "synthetic-acceptance-user",
        evidence: "explicit synthetic confirmation for legacy",
      },
    ],
  );
  assertCliFailure(
    runNode(runtimeCli, [
      "model",
      "--db",
      db,
      "--host",
      "pi",
      "--revision",
      "1",
      "--kind",
      "write",
    ]),
    "TASK_MODELS_NOT_CONFIGURED",
    "legacy model",
  );

  const backup = join(directory, "legacy-backup.sqlite");
  assertCliSuccess(
    runNode(backupCli, ["backup", "--project", source, "--out", backup]),
    "legacy backup",
  );
  assertCliSuccess(runNode(backupCli, ["check", "--file", backup]), "legacy check backup");
  assertCliSuccess(
    runNode(backupCli, ["restore", "--project", target, "--file", backup]),
    "legacy restore",
  );
  const restoredDb = join(target, ".pm", "project.sqlite");
  assert.deepEqual(
    assertCliSuccess(runNode(runtimeCli, ["show", "--db", restoredDb]), "restored legacy show"),
    confirmed,
  );

  const revoked = assertCliSuccess(
    runNode(runtimeCli, ["revoke", "--db", db, "--reason", "legacy revoke"]),
    "legacy revoke",
  );
  assert.equal(revoked.state, "revoked");
  assert.deepEqual(revoked.config, config);
  assert.deepEqual(
    assertCliSuccess(runNode(runtimeCli, ["show", "--db", restoredDb]), "restored remains confirmed"),
    confirmed,
  );
});

test("schemaVersion 2 survives project backup and restore", async (t) => {
  const directory = temporaryDirectory(t);
  const source = join(directory, "source");
  const target = join(directory, "target");
  const db = initializeProject(source, "v2 source");
  mkdirSync(target);
  const config = mixedV2Config();
  const proposed = proposeConfig(db, config, directory, "v2-backup");
  const confirmed = confirmConfig(db, proposed.revision, "v2-backup");

  const schema = runEval(`
    import { DatabaseSync } from "node:sqlite";
    const database = new DatabaseSync(${JSON.stringify(db)}, { readOnly: true });
    try {
      const version = database.prepare("SELECT version FROM pm_runtime_schema WHERE id = 1").get().version;
      const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pm_runtime_%' ORDER BY name").all().map((row) => row.name);
      process.stdout.write(JSON.stringify({ version, tables }));
    } finally {
      database.close();
    }
  `);
  assert.equal(schema.status, 0, schema.stderr);
  assert.deepEqual(JSON.parse(schema.stdout), {
    version: 1,
    tables: ["pm_runtime_history", "pm_runtime_profile", "pm_runtime_schema"],
  });

  const backup = join(directory, "v2-backup.sqlite");
  assertCliSuccess(
    runNode(backupCli, ["backup", "--project", source, "--out", backup]),
    "v2 backup",
  );
  assertCliSuccess(runNode(backupCli, ["check", "--file", backup]), "v2 backup check");
  assertCliSuccess(
    runNode(backupCli, ["restore", "--project", target, "--file", backup]),
    "v2 restore",
  );

  const restoredDb = join(target, ".pm", "project.sqlite");
  assert.deepEqual(
    assertCliSuccess(runNode(runtimeCli, ["show", "--db", restoredDb]), "v2 restored show"),
    confirmed,
  );
  assert.deepEqual(await resolveTaskModel({ project: target, kind: "design" }), {
    kind: "design",
    via: "advisor",
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "xhigh",
    revision: proposed.revision,
  });
});

test("runtime model CLI performs check first, exposes all vias, and never creates a missing database", (t) => {
  const directory = temporaryDirectory(t);
  const missing = join(directory, "missing.sqlite");
  assertCliFailure(
    runNode(runtimeCli, [
      "model",
      "--db",
      missing,
      "--host",
      "claude-code",
      "--revision",
      "1",
      "--kind",
      "write",
    ]),
    "NOT_INITIALIZED",
    "model missing database",
  );
  assert.equal(existsSync(missing), false);

  const db = join(directory, "runtime.sqlite");
  const proposed = proposeConfig(db, mixedV2Config(), directory, "model-cli");
  assertCliFailure(
    runNode(runtimeCli, [
      "model", "--db", db, "--host", "claude-code", "--revision", "1", "--kind", "write",
    ]),
    "NOT_CONFIRMED",
    "model pending",
  );
  confirmConfig(db, proposed.revision, "model-cli");

  const expected = {
    understand: ["host", "anthropic", "claude-opus-5-5", "high"],
    design: ["advisor", "anthropic", "claude-opus-5-5", "xhigh"],
    write: ["pi", "openai-codex", "gpt-5.6-sol", "max"],
  };
  for (const [kind, [via, provider, model, effort]] of Object.entries(expected)) {
    const result = runNode(runtimeCli, [
      "model",
      "--db",
      db,
      "--host",
      "claude-code",
      "--revision",
      String(proposed.revision),
      "--kind",
      kind,
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.trim().split("\n").length, 1);
    assert.deepEqual(JSON.parse(result.stdout), {
      kind,
      via,
      provider,
      model,
      effort,
      revision: proposed.revision,
    });
  }

  assertCliFailure(
    runNode(runtimeCli, [
      "model", "--db", db, "--host", "pi", "--revision", "1", "--kind", "write",
    ]),
    "HOST_MISMATCH",
    "model host mismatch",
  );
  assertCliFailure(
    runNode(runtimeCli, [
      "model", "--db", db, "--host", "claude-code", "--revision", "2", "--kind", "write",
    ]),
    "STALE_REVISION",
    "model stale revision",
  );
  assertCliSuccess(
    runNode(runtimeCli, ["revoke", "--db", db, "--reason", "model revoke"]),
    "model revoke",
  );
  assertCliFailure(
    runNode(runtimeCli, [
      "model", "--db", db, "--host", "claude-code", "--revision", "1", "--kind", "write",
    ]),
    "NOT_CONFIRMED",
    "model revoked",
  );
});

test("headless worker argv inserts thinking immediately after model and preserves legacy bytes", (t) => {
  const directory = temporaryDirectory(t);
  const legacyTask = {
    cli: "pi",
    model: "vendor/model",
    mode: "read-only",
    cwd: directory,
    prompt: "synthetic prompt",
    timeoutSeconds: 0,
    sandbox: "none",
  };
  const legacyArgv = [
    "--mode",
    "json",
    "--model",
    "vendor/model",
    "--tools",
    "read,grep,find,ls",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-mcp",
    "--no-approve",
    "--",
    "synthetic prompt",
  ];
  assert.deepEqual(validateTask(legacyTask), legacyTask);
  assert.deepEqual(buildWorkerArgv(legacyTask), legacyArgv);

  for (const effort of EXPECTED_EFFORTS) {
    const effortTask = { ...legacyTask, effort };
    assert.deepEqual(validateTask(effortTask), effortTask);
    assert.deepEqual(buildWorkerArgv(effortTask), [
      ...legacyArgv.slice(0, 4),
      "--thinking",
      effort,
      ...legacyArgv.slice(4),
    ]);
  }
  expectCode(
    () => validateTask({ ...legacyTask, effort: "ultra" }),
    "INVALID_ARGUMENT",
  );
  expectCode(
    () =>
      validateTask({
        command: [process.execPath, "--version"],
        cwd: directory,
        effort: "high",
      }),
    "INVALID_ARGUMENT",
  );
});

test("headless run supports explicit effort, keeps no-effort behavior, and rejects effort before launch", { skip: WINDOWS_NON_CORE_SKIP }, (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  mkdirSync(work);
  const prompt = join(directory, "prompt.txt");
  writeFileSync(prompt, "synthetic run prompt");
  const capture = join(directory, "pi.jsonl");
  const { bin } = makeFakePi(directory);
  const env = piEnvironment(bin, capture);

  const legacyOut = join(directory, "legacy.txt");
  const legacy = runNode(
    headlessCli,
    [
      "run", "--model", "vendor/model", "--mode", "read-only", "--cwd", work,
      "--prompt-file", prompt, "--out", legacyOut, "--sandbox", "none",
    ],
    { env, nodeArgs: ["--no-experimental-sqlite"] },
  );
  const legacyResult = assertCliSuccess(legacy, "legacy headless run");
  assert.equal(legacyResult.ok, true);
  assert.equal(Object.hasOwn(legacyResult, "kind"), false);
  assert.equal(Object.hasOwn(legacyResult, "effort"), false);
  assert.equal(readFileSync(legacyOut, "utf8"), "synthetic answer");
  const legacyArgv = capturedInvocations(capture)[0];
  assert.deepEqual(legacyArgv, [
    "--mode", "json", "--model", "vendor/model", "--tools", "read,grep,find,ls",
    "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
    "--no-mcp", "--no-approve", "--", "synthetic run prompt",
  ]);

  const effortOut = join(directory, "effort.txt");
  const effort = assertCliSuccess(
    runNode(
      headlessCli,
      [
        "run", "--model", "vendor/model", "--effort", "max", "--mode", "read-only",
        "--cwd", work, "--prompt-file", prompt, "--out", effortOut, "--sandbox", "none",
      ],
      { env },
    ),
    "effort headless run",
  );
  assert.equal(effort.ok, true);
  assert.equal(Object.hasOwn(effort, "kind"), false);
  assert.equal(Object.hasOwn(effort, "effort"), false);
  const effortArgv = capturedInvocations(capture)[1];
  const modelIndex = effortArgv.indexOf("--model");
  assert.deepEqual(effortArgv.slice(modelIndex, modelIndex + 4), [
    "--model", "vendor/model", "--thinking", "max",
  ]);

  const invalidOut = join(directory, "invalid.txt");
  assertCliFailure(
    runNode(headlessCli, [
      "run", "--model", "vendor/model", "--effort", "ultra", "--mode", "read-only",
      "--cwd", work, "--prompt-file", prompt, "--out", invalidOut, "--sandbox", "none",
    ], { env }),
    "INVALID_ARGUMENT",
    "invalid effort run",
  );
  assert.equal(capturedInvocations(capture).length, 2);
  assert.equal(existsSync(invalidOut), false);

  const marker = join(directory, "command-ran");
  assertCliFailure(
    runNode(headlessCli, [
      "run", "--cwd", work, "--out", join(directory, "command.txt"), "--effort", "high", "--",
      process.execPath, "--input-type=module", "--eval",
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran")`,
    ]),
    "INVALID_ARGUMENT",
    "command with effort",
  );
  assert.equal(existsSync(marker), false);
});

test("jobs and queue accept explicit effort without loading SQLite and preserve legacy result shapes", { skip: WINDOWS_NON_CORE_SKIP }, (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  mkdirSync(work);
  const capture = join(directory, "pi.jsonl");
  const { bin } = makeFakePi(directory);
  const env = piEnvironment(bin, capture);

  const jobsFile = writeJson(join(directory, "explicit-effort-jobs.json"), {
    jobs: [
      {
        name: "legacy-job",
        cli: "pi",
        model: "vendor/model",
        mode: "read-only",
        cwd: work,
        prompt: "legacy job prompt",
        sandbox: "none",
      },
      {
        name: "effort-job",
        cli: "pi",
        model: "vendor/model",
        effort: "xhigh",
        mode: "read-only",
        cwd: work,
        prompt: "effort job prompt",
        sandbox: "none",
      },
    ],
  });
  const jobs = runNode(headlessCli, [
    "jobs", "--file", jobsFile, "--out-dir", join(directory, "jobs-out"),
    "--concurrency", "1",
  ], { env, nodeArgs: ["--no-experimental-sqlite"] });
  assert.equal(jobs.status, 0, jobs.stderr);
  assert.equal(jobs.stderr, "");
  const jobLines = jsonLines(jobs.stdout);
  assert.equal(jobLines.length, 3);
  for (const result of jobLines.slice(0, -1)) {
    assert.equal(result.ok, true);
    assert.equal(Object.hasOwn(result, "kind"), false);
    assert.equal(Object.hasOwn(result, "effort"), false);
  }
  let invocations = capturedInvocations(capture);
  assert.equal(invocations.length, 2);
  assert.equal(invocations[0].includes("--thinking"), false);
  const effortModel = invocations[1].indexOf("--model");
  assert.deepEqual(invocations[1].slice(effortModel, effortModel + 4), [
    "--model", "vendor/model", "--thinking", "xhigh",
  ]);

  const queue = join(directory, "queue");
  const initial = runNode(
    headlessCli,
    ["queue", "start", "--dir", queue, "--exit-when-idle"],
    { env, nodeArgs: ["--no-experimental-sqlite"] },
  );
  assert.equal(initial.status, 0, initial.stderr);
  const queueFile = writeJson(join(directory, "explicit-effort-queue.json"), {
    jobs: [
      {
        name: "queued-effort",
        cli: "pi",
        model: "vendor/model",
        effort: "max",
        mode: "read-only",
        cwd: work,
        prompt: "queue effort prompt",
        sandbox: "none",
      },
    ],
  });
  assertCliSuccess(
    runNode(headlessCli, ["queue", "add", "--dir", queue, "--file", queueFile], {
      env,
      nodeArgs: ["--no-experimental-sqlite"],
    }),
    "explicit effort queue add",
  );
  const queuedState = JSON.parse(readFileSync(join(queue, "state.json"), "utf8"));
  assert.equal(queuedState.jobs[0].task.effort, "max");
  const queueRun = runNode(
    headlessCli,
    ["queue", "start", "--dir", queue, "--exit-when-idle"],
    { env, nodeArgs: ["--no-experimental-sqlite"], timeout: 20_000 },
  );
  assert.equal(queueRun.status, 0, queueRun.stderr);
  invocations = capturedInvocations(capture);
  assert.equal(invocations.length, 3);
  const queueModel = invocations[2].indexOf("--model");
  assert.deepEqual(invocations[2].slice(queueModel, queueModel + 4), [
    "--model", "vendor/model", "--thinking", "max",
  ]);

  const marker = join(directory, "queue-command-ran");
  const invalidFile = writeJson(join(directory, "invalid-queue-effort.json"), {
    jobs: [
      {
        name: "command-effort",
        command: [
          process.execPath,
          "--input-type=module",
          "--eval",
          `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran")`,
        ],
        cwd: work,
        effort: "high",
      },
    ],
  });
  assertCliFailure(
    runNode(headlessCli, ["queue", "add", "--dir", queue, "--file", invalidFile], {
      env,
      nodeArgs: ["--no-experimental-sqlite"],
    }),
    "INVALID_ARGUMENT",
    "queue command effort",
  );
  assert.equal(existsSync(marker), false);
  const finalStatus = assertCliSuccess(
    runNode(headlessCli, ["queue", "status", "--dir", queue], {
      env,
      nodeArgs: ["--no-experimental-sqlite"],
    }),
    "explicit effort queue status",
  );
  assert.deepEqual(finalStatus.jobs.map((job) => job.name), ["queued-effort"]);
});

test("headless run resolves kind to pi and rejects host/advisor without starting a process", { skip: WINDOWS_NON_CORE_SKIP }, (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "project");
  initializeProject(project);
  configureProject(project, mixedV2Config(), directory, "kind-run");
  const work = join(directory, "work");
  mkdirSync(work);
  const prompt = join(directory, "prompt.txt");
  writeFileSync(prompt, "kind prompt");
  const capture = join(directory, "pi.jsonl");
  const { bin } = makeFakePi(directory);
  const env = piEnvironment(bin, capture);

  const successOut = join(directory, "write.txt");
  const success = assertCliSuccess(
    runNode(headlessCli, [
      "run", "--kind", "write", "--project", project, "--mode", "read-only",
      "--cwd", work, "--prompt-file", prompt, "--out", successOut, "--sandbox", "none",
    ], { env }),
    "kind write run",
  );
  assert.equal(success.ok, true);
  assert.equal(success.kind, "write");
  assert.equal(success.effort, "max");
  assert.deepEqual(capturedInvocations(capture)[0].slice(2, 6), [
    "--model", "openai-codex/gpt-5.6-sol", "--thinking", "max",
  ]);

  const failureCapture = join(directory, "pi-failure.jsonl");
  const failureOut = join(directory, "model-failure.txt");
  const failed = runNode(headlessCli, [
    "run", "--kind", "write", "--project", project, "--mode", "read-only",
    "--cwd", work, "--prompt-file", prompt, "--out", failureOut, "--sandbox", "none",
  ], {
    env: piEnvironment(bin, failureCapture, { FAKE_PI_FAIL: "1" }),
  });
  assert.equal(failed.status, 2, failed.stderr);
  assert.equal(failed.stderr, "");
  const failedResult = singleJsonLine(failed.stdout, "failed kind run");
  assert.equal(failedResult.ok, false);
  assert.equal(failedResult.reason, "exit_nonzero");
  assert.equal(failedResult.kind, "write");
  assert.equal(failedResult.effort, "max");
  assert.equal(existsSync(failureOut), false);
  assert.deepEqual(capturedInvocations(failureCapture)[0].slice(2, 6), [
    "--model", "openai-codex/gpt-5.6-sol", "--thinking", "max",
  ]);
  assert.equal(capturedInvocations(failureCapture).length, 1, "must not retry or fall back");

  for (const [kind, via] of [["understand", "host"], ["design", "advisor"]]) {
    const out = join(directory, `${kind}.txt`);
    const failure = runNode(headlessCli, [
      "run", "--kind", kind, "--project", project, "--mode", "read-only",
      "--cwd", work, "--prompt-file", prompt, "--out", out, "--sandbox", "none",
    ], { env });
    assertCliFailure(failure, "KIND_NOT_HEADLESS", `${via} kind run`);
    assert.equal(existsSync(out), false);
    assert.equal(capturedInvocations(capture).length, 1);
  }
});

test("headless run rejects kind option conflicts before launch", (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "project");
  initializeProject(project);
  configureProject(project, mixedV2Config(), directory, "kind-conflicts");
  const work = join(directory, "work");
  mkdirSync(work);
  const prompt = join(directory, "prompt.txt");
  writeFileSync(prompt, "conflict prompt");
  const capture = join(directory, "pi.jsonl");
  const { bin } = makeFakePi(directory);
  const env = piEnvironment(bin, capture);
  const base = baseHeadlessRunArgs({ cwd: work, prompt, out: join(directory, "unused.txt") });
  const cases = [
    ["kind-and-model", [...base, "--kind", "write", "--project", project, "--model", "vendor/model"]],
    ["kind-and-effort", [...base, "--kind", "write", "--project", project, "--effort", "high"]],
    ["kind-without-project", [...base, "--kind", "write"]],
    ["project-with-model", [...base, "--project", project, "--model", "vendor/model"]],
    ["invalid-kind", [...base, "--kind", "other", "--project", project]],
    [
      "kind-command",
      [
        "run", "--cwd", work, "--out", join(directory, "command.txt"),
        "--kind", "write", "--project", project, "--", process.execPath, "--version",
      ],
    ],
  ];
  for (const [label, args] of cases) {
    assertCliFailure(runNode(headlessCli, args, { env }), "INVALID_ARGUMENT", label);
  }
  assert.equal(capturedInvocations(capture).length, 0);
});

test("headless kind configuration failures never start pi or create a project database", (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  mkdirSync(work);
  const prompt = join(directory, "prompt.txt");
  writeFileSync(prompt, "configuration failure prompt");
  const capture = join(directory, "pi.jsonl");
  const { bin } = makeFakePi(directory);
  const env = piEnvironment(bin, capture);

  const missing = join(directory, "missing");
  mkdirSync(missing);
  const noRuntime = join(directory, "no-runtime");
  initializeProject(noRuntime);
  const pending = join(directory, "pending");
  const pendingDb = initializeProject(pending);
  proposeConfig(pendingDb, mixedV2Config(), directory, "pending-kind");
  const revoked = join(directory, "revoked");
  initializeProject(revoked);
  const revokedProfile = configureProject(revoked, mixedV2Config(), directory, "revoked-kind");
  assertCliSuccess(
    runNode(runtimeCli, ["revoke", "--db", revokedProfile.db, "--reason", "synthetic revoke"]),
    "revoke kind config",
  );
  const legacy = join(directory, "legacy");
  initializeProject(legacy);
  configureProject(legacy, v1Config("pi"), directory, "legacy-kind");

  const cases = [
    [missing, "NOT_INITIALIZED"],
    [noRuntime, "RUNTIME_NOT_READY"],
    [pending, "RUNTIME_NOT_READY"],
    [revoked, "RUNTIME_NOT_READY"],
    [legacy, "TASK_MODELS_NOT_CONFIGURED"],
  ];
  for (let index = 0; index < cases.length; index += 1) {
    const [project, code] = cases[index];
    const out = join(directory, `${code}-${index}.txt`);
    assertCliFailure(
      runNode(headlessCli, [
        "run", "--kind", "write", "--project", project, "--mode", "read-only",
        "--cwd", work, "--prompt-file", prompt, "--out", out, "--sandbox", "none",
      ], { env }),
      code,
      `kind config ${code}`,
    );
    assert.equal(existsSync(out), false);
  }
  assert.equal(existsSync(join(missing, ".pm")), false);
  assert.equal(capturedInvocations(capture).length, 0);
});

test("jobs resolves the entire kind document before launch and enriches successful results", { skip: WINDOWS_NON_CORE_SKIP }, (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "project");
  initializeProject(project);
  configureProject(project, mixedV2Config(), directory, "kind-jobs");
  const work = join(directory, "work");
  mkdirSync(work);
  const capture = join(directory, "pi.jsonl");
  const { bin } = makeFakePi(directory);
  const env = piEnvironment(bin, capture);

  const atomicFile = writeJson(join(directory, "atomic.json"), {
    jobs: [
      kindJob("would-run", project, work, "write"),
      kindJob("not-headless", project, work, "understand"),
    ],
  });
  assertCliFailure(
    runNode(headlessCli, [
      "jobs", "--file", atomicFile, "--out-dir", join(directory, "atomic-out"),
    ], { env }),
    "KIND_NOT_HEADLESS",
    "jobs atomic resolution",
  );
  assert.equal(capturedInvocations(capture).length, 0);

  const successFile = writeJson(join(directory, "success.json"), {
    jobs: [
      kindJob("write-job", project, work, "write"),
      kindJob("test-job", project, work, "test"),
    ],
  });
  const success = runNode(headlessCli, [
    "jobs", "--file", successFile, "--out-dir", join(directory, "success-out"),
    "--concurrency", "1",
  ], { env });
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stderr, "");
  const lines = jsonLines(success.stdout);
  assert.equal(lines.length, 3);
  const results = lines.slice(0, -1);
  assert.deepEqual(results.map((entry) => entry.name), ["write-job", "test-job"]);
  for (const [index, result] of results.entries()) {
    assert.equal(result.ok, true);
    assert.equal(result.kind, index === 0 ? "write" : "test");
    assert.equal(result.effort, index === 0 ? "max" : "high");
  }
  assert.deepEqual(lines.at(-1), {
    summary: { rounds: 1, completed: 2, failed: 0, stoppedBy: "repeat" },
  });
  assert.equal(capturedInvocations(capture).length, 2);

  const failureCapture = join(directory, "pi-failed-job.jsonl");
  const failureFile = writeJson(join(directory, "failed-kind-job.json"), {
    jobs: [kindJob("failed-write", project, work, "write")],
  });
  const failure = runNode(headlessCli, [
    "jobs", "--file", failureFile, "--out-dir", join(directory, "failed-out"),
  ], { env: piEnvironment(bin, failureCapture, { FAKE_PI_FAIL: "1" }) });
  assert.equal(failure.status, 2, failure.stderr);
  assert.equal(failure.stderr, "");
  const failureLines = jsonLines(failure.stdout);
  assert.equal(failureLines.length, 2);
  assert.equal(failureLines[0].ok, false);
  assert.equal(failureLines[0].reason, "exit_nonzero");
  assert.equal(failureLines[0].kind, "write");
  assert.equal(failureLines[0].effort, "max");
  assert.deepEqual(failureLines[1], {
    summary: { rounds: 1, completed: 0, failed: 1, stoppedBy: "repeat" },
  });
  assert.equal(capturedInvocations(failureCapture).length, 1);
});

test("jobs rejects kind/model, kind/effort, relative project, and command effort before launch", (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "project");
  initializeProject(project);
  configureProject(project, mixedV2Config(), directory, "invalid-jobs");
  const work = join(directory, "work");
  mkdirSync(work);
  const capture = join(directory, "pi.jsonl");
  const { bin } = makeFakePi(directory);
  const env = piEnvironment(bin, capture);
  const base = kindJob("invalid", project, work, "write");
  const kindWithoutProject = { ...base };
  delete kindWithoutProject.project;
  const projectWithoutKind = { ...base };
  delete projectWithoutKind.kind;
  const cases = [
    { ...base, model: "vendor/model" },
    { ...base, effort: "high" },
    { ...base, project: "relative-project" },
    kindWithoutProject,
    projectWithoutKind,
    { ...base, command: [process.execPath, "--version"] },
    {
      name: "command-effort",
      command: [process.execPath, "--version"],
      cwd: work,
      effort: "high",
    },
  ];
  for (let index = 0; index < cases.length; index += 1) {
    const file = writeJson(join(directory, `invalid-${index}.json`), { jobs: [cases[index]] });
    assertCliFailure(
      runNode(headlessCli, [
        "jobs", "--file", file, "--out-dir", join(directory, `out-${index}`),
      ], { env }),
      "INVALID_ARGUMENT",
      `invalid jobs ${index}`,
    );
  }
  assert.equal(capturedInvocations(capture).length, 0);
});

test("queue resolves kind when added and later runtime changes do not alter queued model or effort", { skip: WINDOWS_NON_CORE_SKIP }, (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "project");
  const db = initializeProject(project);
  const first = v2Config("pi");
  first.taskModels.write = {
    via: "pi",
    provider: "vendor",
    model: "old-model",
    effort: "low",
  };
  const firstProfile = proposeConfig(db, first, directory, "queue-first");
  confirmConfig(db, firstProfile.revision, "queue-first");

  const work = join(directory, "work");
  mkdirSync(work);
  const capture = join(directory, "pi.jsonl");
  const { bin } = makeFakePi(directory);
  const env = piEnvironment(bin, capture);
  const queue = join(directory, "queue");
  assert.equal(
    runNode(headlessCli, ["queue", "start", "--dir", queue, "--exit-when-idle"], { env }).status,
    0,
  );

  const invalidQueue = join(directory, "invalid-queue");
  assert.equal(
    runNode(headlessCli, ["queue", "start", "--dir", invalidQueue, "--exit-when-idle"], { env }).status,
    0,
  );
  const invalidFile = writeJson(join(directory, "queue-invalid.json"), {
    jobs: [kindJob("host-job", project, work, "understand")],
  });
  assertCliFailure(
    runNode(headlessCli, ["queue", "add", "--dir", invalidQueue, "--file", invalidFile], { env }),
    "KIND_NOT_HEADLESS",
    "queue non-pi add",
  );
  const invalidStatus = assertCliSuccess(
    runNode(headlessCli, ["queue", "status", "--dir", invalidQueue], { env }),
    "invalid queue status",
  );
  assert.deepEqual(invalidStatus.jobs, []);
  assert.equal(capturedInvocations(capture).length, 0);

  const jobsFile = writeJson(join(directory, "queue-jobs.json"), {
    jobs: [kindJob("queued-write", project, work, "write")],
  });
  assertCliSuccess(
    runNode(headlessCli, ["queue", "add", "--dir", queue, "--file", jobsFile], { env }),
    "queue add",
  );

  const second = v2Config("pi");
  second.taskModels.write = {
    via: "pi",
    provider: "vendor",
    model: "new-model",
    effort: "max",
  };
  const secondProfile = proposeConfig(db, second, directory, "queue-second");
  confirmConfig(db, secondProfile.revision, "queue-second");

  const run = runNode(
    headlessCli,
    ["queue", "start", "--dir", queue, "--exit-when-idle"],
    { env, timeout: 20_000 },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  const invocations = capturedInvocations(capture);
  assert.equal(invocations.length, 1);
  const modelIndex = invocations[0].indexOf("--model");
  assert.deepEqual(invocations[0].slice(modelIndex, modelIndex + 4), [
    "--model", "vendor/old-model", "--thinking", "low",
  ]);
  const status = assertCliSuccess(
    runNode(headlessCli, ["queue", "status", "--dir", queue], { env }),
    "queue final status",
  );
  assert.equal(status.jobs[0].name, "queued-write");
  assert.equal(status.jobs[0].state, "done");
  assert.equal(status.jobs[0].ok, true);
});

test("advisor without effort preserves normalized request, digest, argv, preview, and summary", { skip: WINDOWS_NON_CORE_SKIP }, (t) => {
  const directory = temporaryDirectory(t);
  const document = legacyAdvisorDocument();
  const built = buildRequest({ directory, request: document });
  assert.deepEqual(built, document);
  assert.deepEqual(Object.keys(built), [
    "contract", "version", "role", "taskId", "model", "maxBudgetUsd",
    "goal", "criteria", "files",
  ]);
  assert.equal(requestDigest(built), LEGACY_ADVISOR_DIGEST);
  assert.deepEqual(buildClaudeArgv(built), LEGACY_ADVISOR_ARGV);

  const requestFile = writeJson(join(directory, "legacy-request.json"), document);
  const preview = assertCliSuccess(
    runNode(advisorCli, ["preview", "--request", requestFile], { cwd: directory }),
    "legacy advisor preview",
  );
  assert.deepEqual(preview, {
    digest: LEGACY_ADVISOR_DIGEST,
    role: "reviewer",
    taskId: "LEGACY-1",
    model: "opus",
    maxBudgetUsd: 1,
    files: [],
    totalBytes: 0,
    argv: LEGACY_ADVISOR_ARGV,
  });

  const fake = makeFakeClaude(directory);
  const capture = join(directory, "claude.jsonl");
  const out = join(directory, "legacy-result.json");
  const env = {
    PATH: `${directory}:${process.env.PATH ?? ""}`,
    FAKE_CLAUDE_LOG: capture,
    FAKE_CLAUDE_ROLE: "reviewer",
    FAKE_CLAUDE_TASK: "LEGACY-1",
    FAKE_CLAUDE_DIGEST: LEGACY_ADVISOR_DIGEST,
  };
  assertCliSuccess(
    runNode(advisorCli, [
      "run", "--request", requestFile, "--approve", LEGACY_ADVISOR_DIGEST,
      "--out", out, "--claude", fake,
    ], { cwd: directory, env }),
    "legacy advisor run",
  );
  assert.deepEqual(capturedInvocations(capture), [LEGACY_ADVISOR_ARGV.slice(1)]);
  const result = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(Object.keys(result.request), [
    "digest", "role", "taskId", "model", "maxBudgetUsd", "files",
  ]);
  assert.deepEqual(result.request, {
    digest: LEGACY_ADVISOR_DIGEST,
    role: "reviewer",
    taskId: "LEGACY-1",
    model: "opus",
    maxBudgetUsd: 1,
    files: [],
  });
});

test("advisor effort is validated, included in digest/preview/summary and argv, but omitted from run result", { skip: WINDOWS_NON_CORE_SKIP }, (t) => {
  const directory = temporaryDirectory(t);
  const document = legacyAdvisorDocument({ effort: "xhigh" });
  const built = buildRequest({ directory, request: document });
  assert.equal(built.effort, "xhigh");
  const digest = requestDigest(built);
  assert.notEqual(digest, LEGACY_ADVISOR_DIGEST);
  const argv = buildClaudeArgv(built);
  const modelIndex = argv.indexOf("--model");
  assert.deepEqual(argv.slice(modelIndex, modelIndex + 4), [
    "--model", "opus", "--effort", "xhigh",
  ]);

  const requestFile = writeJson(join(directory, "effort-request.json"), document);
  const preview = assertCliSuccess(
    runNode(advisorCli, ["preview", "--request", requestFile], { cwd: directory }),
    "effort advisor preview",
  );
  assert.equal(preview.effort, "xhigh");
  assert.equal(preview.digest, digest);
  assert.deepEqual(preview.argv, argv);

  const fake = makeFakeClaude(directory);
  const capture = join(directory, "claude.jsonl");
  const out = join(directory, "effort-result.json");
  const env = {
    PATH: `${directory}:${process.env.PATH ?? ""}`,
    FAKE_CLAUDE_LOG: capture,
    FAKE_CLAUDE_ROLE: "reviewer",
    FAKE_CLAUDE_TASK: "LEGACY-1",
    FAKE_CLAUDE_DIGEST: digest,
  };
  assertCliSuccess(
    runNode(advisorCli, [
      "run", "--request", requestFile, "--approve", digest,
      "--out", out, "--claude", fake,
    ], { cwd: directory, env }),
    "effort advisor run",
  );
  assert.deepEqual(capturedInvocations(capture), [argv.slice(1)]);
  const result = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(Object.keys(result.request), [
    "digest", "role", "taskId", "model", "maxBudgetUsd", "files",
  ]);
  assert.equal(Object.hasOwn(result.request, "effort"), false);

  const invalid = writeJson(
    join(directory, "invalid-effort.json"),
    legacyAdvisorDocument({ effort: "ultra" }),
  );
  assertCliFailure(
    runNode(advisorCli, ["preview", "--request", invalid], { cwd: directory, env }),
    "INVALID_ARGUMENT",
    "invalid advisor effort",
  );
  assert.equal(capturedInvocations(capture).length, 1);
});

test("advisor effort supports all five declared levels", (t) => {
  const directory = temporaryDirectory(t);
  for (const effort of EXPECTED_EFFORTS) {
    const request = buildRequest({
      directory,
      request: legacyAdvisorDocument({ effort }),
    });
    assert.equal(request.effort, effort);
    const argv = buildClaudeArgv(request);
    const modelIndex = argv.indexOf("--model");
    assert.deepEqual(argv.slice(modelIndex, modelIndex + 4), [
      "--model", "opus", "--effort", effort,
    ]);
  }
});
