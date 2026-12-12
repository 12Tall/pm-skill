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
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runCycle } from "../src/evolve.js";
import {
  defaultTaskModels,
  resolveTaskModel,
  selectTaskModel,
} from "../src/task-models.js";

const WINDOWS_NON_CORE_SKIP = process.platform === "win32" ? "headless jobs are not part of the Windows core scope" : false;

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

const KINDS = [
  "understand",
  "design",
  "plan",
  "write",
  "test",
  "review",
  "conclude",
  "confirm",
];

function temporaryDirectory(t, prefix = "pm-any-agent-acceptance-") {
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
      timeout: options.timeout ?? 20_000,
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
  assert.equal(
    result.status,
    0,
    `${label}: ${result.stderr || (result.error ?? "")}`,
  );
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

function clone(value) {
  return structuredClone(value);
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

function evolutionModels() {
  return {
    scheduler: { provider: "openai-codex", model: "gpt-6-astra" },
    implementer: { provider: "openai-codex", model: "gpt-5.6-sol" },
    tester: { provider: "openai-codex", model: "gpt-5.6-sol" },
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

function v3Config(options = {}) {
  const host = options.host ?? "pi";
  return {
    schemaVersion: 3,
    hosts: clone(options.hosts ?? [host]),
    compaction: { threshold: 0.7, capability: "unknown" },
    agents: clone(options.agents ?? {}),
    taskModels: clone(options.taskModels ?? expectedTaskModels(host)),
    evolution:
      options.evolution === undefined
        ? evolutionModels()
        : clone(options.evolution),
  };
}

function agentTaskModel(overrides = {}) {
  return {
    via: "agent",
    agent: "my-agent",
    provider: "synthetic-provider",
    model: "synthetic-model",
    effort: "high",
    ...overrides,
  };
}

function agentConfig(commands, options = {}) {
  const config = v3Config(options);
  config.agents = {
    "my-agent": { commands: clone(commands) },
  };
  config.taskModels.write = agentTaskModel(options.writeModel);
  return config;
}

function initializeProject(project, label = "synthetic any-agent project") {
  mkdirSync(project, { recursive: true });
  const initialized = runNode(projectCli, [
    "init",
    "--project",
    project,
    "--name",
    label,
    "--objective",
    "Exercise T-062 without network or real model calls",
  ]);
  assertCliSuccess(initialized, "project init");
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

function assertInvalidProposal(directory, label, config) {
  const safe = label.replace(/[^a-z0-9-]+/gi, "-").toLowerCase();
  const db = join(directory, `${safe}.sqlite`);
  const file = writeJson(join(directory, `${safe}.json`), config);
  assertCliFailure(
    runNode(runtimeCli, ["propose", "--db", db, "--config", file]),
    "INVALID_CONFIG",
    label,
  );
  assert.equal(existsSync(db), false, `${label} created a database`);
}

function writeCaptureScript(directory) {
  const script = join(directory, "capture-agent.mjs");
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs";
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
const record = { argv: process.argv.slice(2), stdin };
if (process.env.FAKE_AGENT_LOG) {
  appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify(record) + "\\n");
}
process.stdout.write(JSON.stringify(record));
`,
  );
  return script;
}

function makeFakePi(directory) {
  const bin = join(directory, "bin");
  mkdirSync(bin, { recursive: true });
  const executable = join(bin, "pi");
  writeFileSync(
    executable,
    `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--help") {
  process.stdout.write("  --mode  description\\n  --model  description\\n  --thinking  description\\n  --tools  description\\n  --no-session  description\\n  --no-extensions  description\\n  --no-skills  description\\n  --no-prompt-templates  description\\n  --no-mcp  description\\n  --no-approve  description\\n");
  process.exit(0);
}
if (process.env.FAKE_PI_LOG) appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify(args) + "\\n");
const modelIndex = args.indexOf("--model");
const selected = modelIndex >= 0 ? args[modelIndex + 1] : "missing/missing";
const slash = selected.indexOf("/");
const provider = slash < 0 ? "missing" : selected.slice(0, slash);
const model = slash < 0 ? "missing" : selected.slice(slash + 1);
for (const event of [
  { type: "agent_start" },
  {
    type: "message_end",
    message: {
      role: "assistant",
      provider,
      model,
      stopReason: "stop",
      content: [{ type: "text", text: "synthetic pi answer" }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }
    }
  },
  { type: "agent_settled", aborted: false }
]) process.stdout.write(JSON.stringify(event) + "\\n");
`,
  );
  chmodSync(executable, 0o755);
  return { bin, executable };
}

function captured(path) {
  return existsSync(path) ? jsonLines(readFileSync(path, "utf8")) : [];
}

function kindRunArgs({ project, kind, mode, cwd, prompt, out, extra = [] }) {
  return [
    "run",
    "--kind",
    kind,
    "--project",
    project,
    "--mode",
    mode,
    "--cwd",
    cwd,
    "--prompt-file",
    prompt,
    "--out",
    out,
    ...extra,
  ];
}

test("schema versions 1 and 2 keep their lifecycle and reject v3-only task model forms", (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "project");
  const db = initializeProject(project);

  const legacy = v1Config("pi");
  const v1Pending = proposeConfig(db, legacy, directory, "v1");
  assert.deepEqual(v1Pending.config, legacy);
  const v1Confirmed = confirmConfig(db, v1Pending.revision, "v1");
  assert.deepEqual(v1Confirmed.config, legacy);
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
      "v1 check",
    ),
    v1Confirmed,
  );
  expectCode(
    () => selectTaskModel(v1Confirmed, "write"),
    "TASK_MODELS_NOT_CONFIGURED",
  );

  const second = v2Config("claude-code");
  const v2Pending = proposeConfig(db, second, directory, "v2");
  assert.equal(v2Pending.revision, 2);
  const v2Confirmed = confirmConfig(db, v2Pending.revision, "v2");
  assert.deepEqual(v2Confirmed.config, second);
  assert.deepEqual(
    assertCliSuccess(
      runNode(runtimeCli, [
        "model",
        "--db",
        db,
        "--host",
        "claude-code",
        "--revision",
        "2",
        "--kind",
        "write",
      ]),
      "v2 model",
    ),
    {
      kind: "write",
      via: "pi",
      provider: "openai-codex",
      model: "gpt-5.6-sol",
      effort: "high",
      revision: 2,
    },
  );
  assert.deepEqual(defaultTaskModels("claude-code"), expectedTaskModels("claude-code"));

  const v2Agent = v2Config("pi");
  v2Agent.taskModels.write = agentTaskModel();
  assertInvalidProposal(directory, "v2 rejects agent", v2Agent);
  const v2Null = v2Config("pi");
  v2Null.taskModels.write = {
    via: "host",
    provider: null,
    model: null,
    effort: null,
  };
  assertInvalidProposal(directory, "v2 rejects null host model", v2Null);
});

test("defaults emits formatted v3 team/current presets without opening SQLite", (t) => {
  const directory = temporaryDirectory(t);
  const before = readdirSync(directory);
  const expectedTeam = v3Config({ host: "claude-code" });

  const omitted = runNode(
    runtimeCli,
    ["defaults", "--host", " claude-code "],
    { cwd: directory, nodeArgs: ["--no-experimental-sqlite"] },
  );
  assert.equal(omitted.status, 0, omitted.stderr);
  assert.equal(omitted.stderr, "");
  assert.ok(omitted.stdout.trim().split("\n").length > 2);
  assert.deepEqual(JSON.parse(omitted.stdout), expectedTeam);

  const explicitTeam = runNode(
    runtimeCli,
    ["defaults", "--host", "claude-code", "--preset", "team"],
    { cwd: directory, nodeArgs: ["--no-experimental-sqlite"] },
  );
  assert.equal(explicitTeam.status, 0, explicitTeam.stderr);
  assert.deepEqual(JSON.parse(explicitTeam.stdout), expectedTeam);

  const current = runNode(
    runtimeCli,
    ["defaults", "--host", "other-host", "--preset", "current"],
    { cwd: directory, nodeArgs: ["--no-experimental-sqlite"] },
  );
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(JSON.parse(current.stdout), {
    schemaVersion: 3,
    hosts: ["other-host"],
    compaction: { threshold: 0.7, capability: "unknown" },
    agents: {},
    taskModels: Object.fromEntries(
      KINDS.map((kind) => [
        kind,
        { via: "host", provider: null, model: null, effort: null },
      ]),
    ),
    evolution: null,
  });

  assertCliFailure(
    runNode(runtimeCli, [
      "defaults",
      "--host",
      "pi",
      "--preset",
      "unknown",
    ]),
    "INVALID_ARGUMENT",
    "invalid preset",
  );
  const help = assertCliSuccess(runNode(runtimeCli, ["--help"]), "runtime help");
  assert.match(help.commands.defaults, /preset/i);
  assert.deepEqual(readdirSync(directory), before);
});

test("v3 lifecycle, multi-host checks, history, backup, restore, and revoke preserve the profile", (t) => {
  const directory = temporaryDirectory(t);
  const source = join(directory, "source");
  const target = join(directory, "target");
  const db = initializeProject(source, "v3 lifecycle source");
  mkdirSync(target);
  const captureScript = writeCaptureScript(directory);
  const commands = {
    "read-only": [process.execPath, captureScript, "readonly"],
    write: [process.execPath, captureScript, "{prompt}"],
  };
  const config = agentConfig(commands, {
    hosts: ["pi", "claude-code"],
    writeModel: { effort: "xhigh" },
  });

  const pending = proposeConfig(db, config, directory, "v3-lifecycle");
  assert.deepEqual(pending, {
    revision: 1,
    state: "pending",
    config,
    confirmedBy: null,
    confirmationEvidence: null,
  });
  const confirmed = confirmConfig(db, pending.revision, "v3-lifecycle");
  for (const host of config.hosts) {
    assert.deepEqual(
      assertCliSuccess(
        runNode(runtimeCli, [
          "check",
          "--db",
          db,
          "--host",
          host,
          "--revision",
          "1",
        ]),
        `v3 check ${host}`,
      ),
      confirmed,
    );
  }
  assertCliFailure(
    runNode(runtimeCli, [
      "check",
      "--db",
      db,
      "--host",
      "unknown-host",
      "--revision",
      "2",
    ]),
    "STALE_REVISION",
    "v3 stale before host mismatch",
  );
  assertCliFailure(
    runNode(runtimeCli, [
      "check",
      "--db",
      db,
      "--host",
      "unknown-host",
      "--revision",
      "1",
    ]),
    "HOST_MISMATCH",
    "v3 host mismatch",
  );

  assert.deepEqual(
    assertCliSuccess(
      runNode(runtimeCli, [
        "model",
        "--db",
        db,
        "--host",
        "claude-code",
        "--revision",
        "1",
        "--kind",
        "write",
      ]),
      "v3 agent model",
    ),
    {
      kind: "write",
      via: "agent",
      agent: "my-agent",
      commands,
      provider: "synthetic-provider",
      model: "synthetic-model",
      effort: "xhigh",
      revision: 1,
    },
  );
  assert.deepEqual(
    assertCliSuccess(runNode(runtimeCli, ["history", "--db", db]), "v3 history"),
    [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      {
        id: 2,
        action: "confirm",
        revision: 1,
        actor: "synthetic-acceptance-user",
        evidence: "explicit synthetic confirmation for v3-lifecycle",
      },
    ],
  );

  const backup = join(directory, "v3-backup.sqlite");
  assertCliSuccess(
    runNode(backupCli, ["backup", "--project", source, "--out", backup]),
    "v3 backup",
  );
  assertCliSuccess(runNode(backupCli, ["check", "--file", backup]), "v3 backup check");
  assertCliSuccess(
    runNode(backupCli, ["restore", "--project", target, "--file", backup]),
    "v3 restore",
  );
  const restoredDb = join(target, ".pm", "project.sqlite");
  assert.deepEqual(
    assertCliSuccess(runNode(runtimeCli, ["show", "--db", restoredDb]), "restored v3 show"),
    confirmed,
  );
  assert.equal(resolveTaskModel({ project: target, kind: "write" }).agent, "my-agent");

  const revoked = assertCliSuccess(
    runNode(runtimeCli, ["revoke", "--db", db, "--reason", "synthetic revoke"]),
    "v3 revoke",
  );
  assert.equal(revoked.state, "revoked");
  assert.deepEqual(revoked.config, config);
  assert.deepEqual(
    assertCliSuccess(runNode(runtimeCli, ["history", "--db", db]), "revoked history").at(-1),
    { id: 3, action: "revoke", revision: 1, actor: null, evidence: "synthetic revoke" },
  );
  assert.deepEqual(
    assertCliSuccess(runNode(runtimeCli, ["show", "--db", restoredDb]), "restored stays confirmed"),
    confirmed,
  );
});

test("v3 root, hosts, compaction, and evolution validation is closed", (t) => {
  const directory = temporaryDirectory(t);
  const base = v3Config();
  const cases = [
    ["schema version", (value) => { value.schemaVersion = 4; }],
    ["missing hosts", (value) => { delete value.hosts; }],
    ["legacy host", (value) => { value.host = "pi"; }],
    ["legacy dispatch", (value) => { value.dispatchMode = "host"; }],
    ["root scheduler", (value) => { value.scheduler = evolutionModels().scheduler; }],
    ["extra root", (value) => { value.extra = true; }],
    ["hosts object", (value) => { value.hosts = {}; }],
    ["hosts empty", (value) => { value.hosts = []; }],
    ["hosts too many", (value) => { value.hosts = Array.from({ length: 17 }, (_, i) => `h${i}`); }],
    ["host non-string", (value) => { value.hosts = [1]; }],
    ["host blank", (value) => { value.hosts = ["   "]; }],
    ["host too long", (value) => { value.hosts = [`h${"x".repeat(80)}`]; }],
    ["host duplicate after trim", (value) => { value.hosts = ["pi", " pi "]; }],
    ["legacy threshold", (value) => { value.compaction.threshold = 0.5; }],
    ["evolution array", (value) => { value.evolution = []; }],
    ["evolution missing role", (value) => { delete value.evolution.tester; }],
    ["evolution extra role", (value) => { value.evolution.extra = evolutionModels().tester; }],
    ["evolution malformed role", (value) => { value.evolution.tester = { provider: "x" }; }],
    ["evolution blank model", (value) => { value.evolution.tester.model = " "; }],
  ];
  for (const [label, mutate] of cases) {
    const value = clone(base);
    mutate(value);
    assertInvalidProposal(directory, label, value);
  }

  const normalizedHosts = [
    " zeta ",
    ...Array.from({ length: 15 }, (_, index) => `host-${index}`),
  ];
  const normalized = v3Config({ hosts: normalizedHosts });
  const normalizedDb = join(directory, "normalized.sqlite");
  const proposed = proposeConfig(normalizedDb, normalized, directory, "normalized-hosts");
  assert.deepEqual(proposed.config.hosts, [
    "zeta",
    ...Array.from({ length: 15 }, (_, index) => `host-${index}`),
  ]);

  const nullEvolution = v3Config({ evolution: null });
  const nullDb = join(directory, "null-evolution.sqlite");
  assert.equal(
    proposeConfig(nullDb, nullEvolution, directory, "null-evolution").config.evolution,
    null,
  );
});

test("agents validates names, counts, closed command maps, argv limits, and placeholders", (t) => {
  const directory = temporaryDirectory(t);
  const baseCommands = {
    "read-only": [process.execPath, "worker.mjs"],
    write: [process.execPath, "worker.mjs", "{prompt}"],
  };
  const base = agentConfig(baseCommands);
  const cases = [
    ["agents array", (value) => { value.agents = []; }],
    ["too many agents", (value) => {
      value.agents = Object.fromEntries(
        Array.from({ length: 17 }, (_, i) => [`agent-${i}`, { commands: { "read-only": [process.execPath] } }]),
      );
      value.taskModels.write.agent = "agent-0";
    }],
    ["uppercase agent name", (value) => {
      value.agents = { Bad: value.agents["my-agent"] };
      value.taskModels.write.agent = "Bad";
    }],
    ["agent name leading dash", (value) => {
      value.agents = { "-bad": value.agents["my-agent"] };
      value.taskModels.write.agent = "-bad";
    }],
    ["agent name too long", (value) => {
      const name = `a${"b".repeat(40)}`;
      value.agents = { [name]: value.agents["my-agent"] };
      value.taskModels.write.agent = name;
    }],
    ["agent value array", (value) => { value.agents["my-agent"] = []; }],
    ["agent missing commands", (value) => { value.agents["my-agent"] = {}; }],
    ["agent extra key", (value) => { value.agents["my-agent"].extra = true; }],
    ["commands array", (value) => { value.agents["my-agent"].commands = []; }],
    ["commands empty", (value) => { value.agents["my-agent"].commands = {}; }],
    ["commands extra mode", (value) => { value.agents["my-agent"].commands.execute = [process.execPath]; }],
    ["command not array", (value) => { value.agents["my-agent"].commands.write = "node"; }],
    ["command empty", (value) => { value.agents["my-agent"].commands.write = []; }],
    ["command too many args", (value) => {
      value.agents["my-agent"].commands.write = Array.from(
        { length: 65 },
        (_, i) => (i === 0 ? process.execPath : `arg-${i}`),
      );
    }],
    ["command non-string", (value) => { value.agents["my-agent"].commands.write = [process.execPath, 1]; }],
    ["command arg too long", (value) => { value.agents["my-agent"].commands.write = [process.execPath, "x".repeat(4097)]; }],
    ["command nul", (value) => { value.agents["my-agent"].commands.write = [process.execPath, "a\0b"]; }],
    ["command blank executable", (value) => { value.agents["my-agent"].commands.write = ["   "]; }],
    ["two prompt placeholders", (value) => { value.agents["my-agent"].commands.write = [process.execPath, "{prompt}", "{prompt}"]; }],
    ["embedded prompt placeholder", (value) => { value.agents["my-agent"].commands.write = [process.execPath, "x{prompt}"]; }],
  ];
  for (const placeholder of ["{prompt}", "{provider}", "{model}", "{effort}"]) {
    cases.push([
      `executable contains ${placeholder}`,
      (value) => { value.agents["my-agent"].commands.write = [`node-${placeholder}`]; },
    ]);
  }
  for (const [label, mutate] of cases) {
    const value = clone(base);
    mutate(value);
    assertInvalidProposal(directory, label, value);
  }

  const names = [
    "constructor",
    "a".repeat(40),
    ...Array.from({ length: 14 }, (_, i) => `agent-${i}`),
  ];
  const maximum = v3Config();
  maximum.agents = Object.fromEntries(
    names.map((name) => [
      name,
      {
        commands: {
          "read-only": [
            process.execPath,
            "{provider}-{provider}",
            "{model}/{model}",
            "{effort}:{effort}",
            "{unknown}",
          ],
        },
      },
    ]),
  );
  maximum.taskModels.write = agentTaskModel({ agent: "constructor" });
  const maximumDb = join(directory, "maximum-agents.sqlite");
  assert.equal(
    proposeConfig(maximumDb, maximum, directory, "maximum-agents").config.agents
      .constructor.commands["read-only"][4],
    "{unknown}",
  );

  const sparse = clone(base);
  const sparseArgv = [];
  sparseArgv[0] = process.execPath;
  sparseArgv.length = 2;
  sparse.agents["my-agent"].commands.write = sparseArgv;
  expectCode(
    () =>
      selectTaskModel(
        {
          revision: 1,
          state: "confirmed",
          config: sparse,
          confirmedBy: "user",
          confirmationEvidence: "evidence",
        },
        "write",
      ),
    "INVALID_ARGUMENT",
  );
});

test("v3 taskModels validates agent registration, exact shapes, null host triples, and all eight kinds", (t) => {
  const directory = temporaryDirectory(t);
  const commands = {
    "read-only": [process.execPath, "worker.mjs"],
    write: [process.execPath, "worker.mjs"],
  };
  const base = agentConfig(commands);
  const cases = [
    ["missing task kind", (value) => { delete value.taskModels.confirm; }],
    ["extra task kind", (value) => { value.taskModels.extra = value.taskModels.write; }],
    ["task model array", (value) => { value.taskModels.write = []; }],
    ["agent missing agent key", (value) => { delete value.taskModels.write.agent; }],
    ["agent extra key", (value) => { value.taskModels.write.extra = true; }],
    ["unregistered agent", (value) => { value.taskModels.write.agent = "other-agent"; }],
    ["prototype name is not registration", (value) => { value.taskModels.write.agent = "constructor"; }],
    ["agent bad provider start", (value) => { value.taskModels.write.provider = "-bad"; }],
    ["agent bad provider character", (value) => { value.taskModels.write.provider = "bad value"; }],
    ["agent provider too long", (value) => { value.taskModels.write.provider = `a${"b".repeat(200)}`; }],
    ["agent bad model", (value) => { value.taskModels.write.model = "bad?model"; }],
    ["agent bad effort", (value) => { value.taskModels.write.effort = "ultra"; }],
    ["host partial null provider", (value) => {
      value.taskModels.write = { via: "host", provider: null, model: "m", effort: "high" };
    }],
    ["host partial null effort", (value) => {
      value.taskModels.write = { via: "host", provider: "p", model: "m", effort: null };
    }],
    ["host carries agent key", (value) => {
      value.taskModels.write = { via: "host", agent: "my-agent", provider: null, model: null, effort: null };
    }],
    ["pi null triple", (value) => {
      value.taskModels.write = { via: "pi", provider: null, model: null, effort: null };
    }],
    ["advisor remains kind-restricted", (value) => {
      value.taskModels.write = { via: "advisor", provider: "anthropic", model: "opus", effort: "high" };
    }],
  ];
  for (const [label, mutate] of cases) {
    const value = clone(base);
    mutate(value);
    assertInvalidProposal(directory, label, value);
  }

  const current = v3Config();
  current.taskModels.write = {
    via: "host",
    provider: null,
    model: null,
    effort: null,
  };
  const currentDb = join(directory, "current-host.sqlite");
  assert.deepEqual(
    proposeConfig(currentDb, current, directory, "current-host").config.taskModels.write,
    current.taskModels.write,
  );

  const ordinaryHost = v3Config({ host: "claude-code" });
  const ordinaryHostDb = join(directory, "ordinary-host.sqlite");
  assert.deepEqual(
    proposeConfig(ordinaryHostDb, ordinaryHost, directory, "ordinary-host").config
      .taskModels.understand,
    {
      via: "host",
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
    },
  );

  const allAgent = agentConfig(commands);
  for (const kind of KINDS) {
    allAgent.taskModels[kind] = agentTaskModel({
      provider: "Provider_1",
      model: "model:v1/path@[x]-_",
      effort: kind === "confirm" ? "max" : "low",
    });
  }
  const allAgentDb = join(directory, "all-agent.sqlite");
  assert.equal(
    proposeConfig(allAgentDb, allAgent, directory, "all-agent").config.taskModels.confirm.via,
    "agent",
  );
});

test("selectTaskModel and resolveTaskModel expose detached agent commands and current-host nulls", (t) => {
  const directory = temporaryDirectory(t);
  const commands = {
    "read-only": [process.execPath, "reader.mjs", "{provider}"],
    write: [process.execPath, "writer.mjs", "{prompt}", "{effort}"],
  };
  const config = agentConfig(commands, { writeModel: { effort: "max" } });
  const profile = {
    revision: 7,
    state: "confirmed",
    config,
    confirmedBy: "synthetic-user",
    confirmationEvidence: "synthetic evidence",
  };
  const selected = selectTaskModel(profile, "write");
  assert.deepEqual(selected, {
    kind: "write",
    via: "agent",
    agent: "my-agent",
    commands,
    provider: "synthetic-provider",
    model: "synthetic-model",
    effort: "max",
    revision: 7,
  });
  assert.notStrictEqual(selected.commands, config.agents["my-agent"].commands);
  assert.notStrictEqual(selected.commands.write, config.agents["my-agent"].commands.write);
  selected.commands.write[0] = "mutated";
  selected.commands["read-only"].push("mutated");
  assert.deepEqual(selectTaskModel(profile, "write").commands, commands);

  const current = v3Config({ evolution: null });
  for (const kind of KINDS) {
    current.taskModels[kind] = {
      via: "host",
      provider: null,
      model: null,
      effort: null,
    };
  }
  assert.deepEqual(
    selectTaskModel(
      {
        revision: 8,
        state: "confirmed",
        config: current,
        confirmedBy: "synthetic-user",
        confirmationEvidence: "synthetic evidence",
      },
      "design",
    ),
    {
      kind: "design",
      via: "host",
      provider: null,
      model: null,
      effort: null,
      revision: 8,
    },
  );

  const project = join(directory, "project");
  const db = initializeProject(project);
  const configured = configureProject(project, config, directory, "resolve-agent");
  const before = readFileSync(db);
  const resolved = resolveTaskModel({ project, kind: "write" });
  assert.deepEqual(resolved, {
    kind: "write",
    via: "agent",
    agent: "my-agent",
    commands,
    provider: "synthetic-provider",
    model: "synthetic-model",
    effort: "max",
    revision: configured.proposed.revision,
  });
  resolved.commands.write.push("mutated");
  assert.deepEqual(resolveTaskModel({ project, kind: "write" }).commands, commands);
  assert.deepEqual(readFileSync(db), before);
  assert.equal(existsSync(`${db}-wal`), false);
  assert.equal(existsSync(`${db}-shm`), false);
});

test("run dispatch substitutes placeholders once, preserves shell characters, and reports passed effort", (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "project");
  initializeProject(project);
  const work = join(directory, "work");
  mkdirSync(work);
  const captureScript = writeCaptureScript(directory);
  const log = join(directory, "agent.jsonl");
  const shellMarker = join(directory, "shell-must-not-run");
  const shellArgument = `$(touch ${shellMarker}); * ' \"`;
  const commands = {
    write: [
      process.execPath,
      captureScript,
      "provider={provider}|{provider}",
      "model={model}",
      "effort={effort}|{effort}",
      "{prompt}",
      shellArgument,
      "{unknown}",
    ],
  };
  const config = agentConfig(commands, {
    writeModel: {
      provider: "Provider_1",
      model: "model:v1/path@[x]-_",
      effort: "max",
    },
  });
  configureProject(project, config, directory, "run-placeholders");
  const promptText = `literal {provider} {model} {effort} {prompt} $(touch ${shellMarker})`;
  const prompt = join(directory, "prompt.txt");
  const out = join(directory, "answer.txt");
  writeFileSync(prompt, promptText);

  const result = assertCliSuccess(
    runNode(
      headlessCli,
      kindRunArgs({
        project,
        kind: "write",
        mode: "write",
        cwd: work,
        prompt,
        out,
        extra: ["--sandbox", "none"],
      }),
      { env: { FAKE_AGENT_LOG: log } },
    ),
    "agent placeholder run",
  );
  assert.equal(result.ok, true);
  assert.equal(result.kind, "write");
  assert.equal(result.agent, "my-agent");
  assert.equal(result.effort, "max");
  assert.equal(existsSync(shellMarker), false);
  const observed = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(observed, {
    argv: [
      "provider=Provider_1|Provider_1",
      "model=model:v1/path@[x]-_",
      "effort=max|max",
      promptText,
      shellArgument,
      "{unknown}",
    ],
    stdin: "",
  });
  assert.deepEqual(captured(log), [observed]);
});

test("run dispatch sends the prompt through stdin when no prompt placeholder exists and hides unused effort", (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "project");
  initializeProject(project);
  const work = join(directory, "work");
  mkdirSync(work);
  const captureScript = writeCaptureScript(directory);
  const log = join(directory, "agent.jsonl");
  const commands = {
    "read-only": [
      process.execPath,
      captureScript,
      "provider={provider}",
      "model={model}",
    ],
  };
  const config = agentConfig(commands);
  config.taskModels.test = agentTaskModel({ effort: "xhigh" });
  configureProject(project, config, directory, "run-stdin");
  const promptText = "stdin prompt with {model} left literal";
  const prompt = join(directory, "prompt.txt");
  const out = join(directory, "answer.txt");
  writeFileSync(prompt, promptText);

  const result = assertCliSuccess(
    runNode(
      headlessCli,
      kindRunArgs({
        project,
        kind: "test",
        mode: "read-only",
        cwd: work,
        prompt,
        out,
      }),
      { env: { FAKE_AGENT_LOG: log } },
    ),
    "agent stdin run",
  );
  assert.equal(result.agent, "my-agent");
  assert.equal(result.kind, "test");
  assert.equal(result.effort, null);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), {
    argv: [
      "provider=synthetic-provider",
      "model=synthetic-model",
    ],
    stdin: promptText,
  });
  assert.equal(captured(log).length, 1);
});

test("jobs resolves omitted cli for agent and pi, starts only after full resolution, and reports dispatch metadata", { skip: WINDOWS_NON_CORE_SKIP }, (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "project");
  initializeProject(project);
  const work = join(directory, "work");
  mkdirSync(work);
  const captureScript = writeCaptureScript(directory);
  const agentLog = join(directory, "agent.jsonl");
  const piLog = join(directory, "pi.jsonl");
  const { bin } = makeFakePi(directory);
  const config = agentConfig({
    write: [
      process.execPath,
      captureScript,
      "job={model}",
      "{pro{provider}}",
      "{prompt}",
    ],
  }, {
    writeModel: { provider: "mpt" },
  });
  configureProject(project, config, directory, "jobs-dispatch");

  const jobsFile = writeJson(join(directory, "jobs.json"), {
    jobs: [
      {
        name: "agent-job",
        kind: "write",
        project,
        mode: "write",
        cwd: work,
        prompt: "agent jobs prompt",
        timeoutSeconds: 5,
      },
      {
        name: "pi-job",
        kind: "test",
        project,
        mode: "read-only",
        cwd: work,
        prompt: "pi jobs prompt",
        timeoutSeconds: 5,
        sandbox: "none",
      },
    ],
  });
  const outDir = join(directory, "jobs-out");
  const result = runNode(
    headlessCli,
    [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
      "--concurrency",
      "1",
    ],
    {
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        FAKE_AGENT_LOG: agentLog,
        FAKE_PI_LOG: piLog,
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const lines = jsonLines(result.stdout);
  assert.equal(lines.length, 3);
  const agentResult = lines.find((entry) => entry.name === "agent-job");
  const piResult = lines.find((entry) => entry.name === "pi-job");
  assert.equal(agentResult.ok, true);
  assert.equal(agentResult.kind, "write");
  assert.equal(agentResult.agent, "my-agent");
  assert.equal(agentResult.effort, null);
  assert.equal(piResult.ok, true);
  assert.equal(piResult.kind, "test");
  assert.equal(piResult.effort, "high");
  assert.equal(Object.hasOwn(piResult, "agent"), false);
  assert.deepEqual(lines.at(-1), {
    summary: { rounds: 1, completed: 2, failed: 0, stoppedBy: "repeat" },
  });
  assert.deepEqual(
    JSON.parse(readFileSync(agentResult.out, "utf8")),
    {
      argv: ["job=synthetic-model", "{prompt}", "agent jobs prompt"],
      stdin: "",
    },
  );
  const piInvocation = captured(piLog)[0];
  const modelIndex = piInvocation.indexOf("--model");
  assert.deepEqual(piInvocation.slice(modelIndex, modelIndex + 4), [
    "--model",
    "openai-codex/gpt-5.6-sol",
    "--thinking",
    "high",
  ]);
  assert.equal(captured(agentLog).length, 1);
});

test("queue stores the resolved agent command at add time, rereads promptFile, and ignores later config changes", (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "project");
  const db = initializeProject(project);
  const work = join(directory, "work");
  mkdirSync(work);
  const captureScript = writeCaptureScript(directory);
  const log = join(directory, "agent.jsonl");
  const promptFile = join(directory, "queue-prompt.txt");
  writeFileSync(promptFile, "first prompt");

  const oldConfig = agentConfig({
    "read-only": [
      process.execPath,
      captureScript,
      "tag={provider}/{model}/{effort}",
      "{pro{provider}}",
      "{prompt}",
    ],
  }, {
    writeModel: {
      provider: "mpt",
      model: "old-model",
      effort: "low",
    },
  });
  const first = proposeConfig(db, oldConfig, directory, "queue-old");
  confirmConfig(db, first.revision, "queue-old");

  const queue = join(directory, "queue");
  const env = { FAKE_AGENT_LOG: log };
  assert.equal(
    runNode(
      headlessCli,
      ["queue", "start", "--dir", queue, "--exit-when-idle"],
      { env },
    ).status,
    0,
  );
  const invalidJobsFile = writeJson(join(directory, "queue-invalid-cli.json"), {
    jobs: [
      {
        name: "invalid-cli-agent",
        cli: "pi",
        kind: "write",
        project,
        mode: "read-only",
        cwd: work,
        promptFile,
        timeoutSeconds: 5,
      },
    ],
  });
  assertCliFailure(
    runNode(
      headlessCli,
      ["queue", "add", "--dir", queue, "--file", invalidJobsFile],
      { env },
    ),
    "KIND_NOT_HEADLESS",
    "queue explicit pi for agent",
  );
  assert.deepEqual(
    assertCliSuccess(
      runNode(headlessCli, ["queue", "status", "--dir", queue], { env }),
      "queue remains empty",
    ).jobs,
    [],
  );

  const jobsFile = writeJson(join(directory, "queue-jobs.json"), {
    jobs: [
      {
        name: "queued-agent",
        kind: "write",
        project,
        mode: "read-only",
        cwd: work,
        promptFile,
        timeoutSeconds: 5,
      },
    ],
  });
  assertCliSuccess(
    runNode(
      headlessCli,
      ["queue", "add", "--dir", queue, "--file", jobsFile],
      { env },
    ),
    "queue add agent",
  );
  assert.equal(captured(log).length, 0, "queue add must not launch the command");
  const stored = JSON.parse(readFileSync(join(queue, "state.json"), "utf8"));
  assert.deepEqual(stored.jobs[0].task.command, [
    process.execPath,
    captureScript,
    "tag=mpt/old-model/low",
    "{prompt}",
    "{prompt}",
  ]);

  const newConfig = agentConfig({
    "read-only": [process.execPath, captureScript, "new={model}", "{prompt}"],
  }, {
    writeModel: {
      provider: "new-provider",
      model: "new-model",
      effort: "max",
    },
  });
  const second = proposeConfig(db, newConfig, directory, "queue-new");
  confirmConfig(db, second.revision, "queue-new");
  writeFileSync(promptFile, "second prompt with {model}");

  const run = runNode(
    headlessCli,
    ["queue", "start", "--dir", queue, "--exit-when-idle"],
    { env, timeout: 20_000 },
  );
  assert.equal(run.status, 0, run.stderr);
  const invocation = captured(log);
  assert.deepEqual(invocation, [
    {
      argv: [
        "tag=mpt/old-model/low",
        "{prompt}",
        "second prompt with {model}",
      ],
      stdin: "",
    },
  ]);
  const status = assertCliSuccess(
    runNode(headlessCli, ["queue", "status", "--dir", queue], { env }),
    "queue final status",
  );
  assert.equal(status.jobs[0].state, "done");
  assert.deepEqual(JSON.parse(readFileSync(status.jobs[0].out, "utf8")), invocation[0]);
});

test("run enforces the documented error order and never launches an agent on preflight failure", (t) => {
  const directory = temporaryDirectory(t);
  const missingProject = join(directory, "missing-project");
  mkdirSync(missingProject);
  const project = join(directory, "project");
  initializeProject(project);
  const work = join(directory, "work");
  mkdirSync(work);
  const captureScript = writeCaptureScript(directory);
  const log = join(directory, "must-not-run.jsonl");
  const prompt = join(directory, "prompt.txt");
  writeFileSync(prompt, "bounded prompt");
  const config = agentConfig({
    "read-only": [process.execPath, captureScript],
  });
  configureProject(project, config, directory, "error-order");
  const env = { FAKE_AGENT_LOG: log };

  const cases = [
    [
      "parameter validation before config",
      kindRunArgs({
        project: missingProject,
        kind: "write",
        mode: "invalid",
        cwd: work,
        prompt,
        out: join(directory, "invalid-mode.txt"),
        extra: ["--cli", "pi", "--sandbox", "bwrap"],
      }),
      "INVALID_ARGUMENT",
    ],
    [
      "config before cli mismatch",
      kindRunArgs({
        project: missingProject,
        kind: "write",
        mode: "read-only",
        cwd: work,
        prompt,
        out: join(directory, "missing-config.txt"),
        extra: ["--cli", "pi", "--sandbox", "bwrap"],
      }),
      "NOT_INITIALIZED",
    ],
    [
      "cli mismatch before mode and sandbox",
      kindRunArgs({
        project,
        kind: "write",
        mode: "write",
        cwd: work,
        prompt,
        out: join(directory, "cli-mismatch.txt"),
        extra: ["--cli", "pi", "--sandbox", "bwrap"],
      }),
      "KIND_NOT_HEADLESS",
    ],
    [
      "mode before sandbox",
      kindRunArgs({
        project,
        kind: "write",
        mode: "write",
        cwd: work,
        prompt,
        out: join(directory, "unsupported-mode.txt"),
        extra: ["--sandbox", "bwrap"],
      }),
      "AGENT_MODE_UNSUPPORTED",
    ],
    [
      "sandbox after supported mode",
      kindRunArgs({
        project,
        kind: "write",
        mode: "read-only",
        cwd: work,
        prompt,
        out: join(directory, "unsupported-sandbox.txt"),
        extra: ["--sandbox", "bwrap"],
      }),
      "SANDBOX_UNSUPPORTED",
    ],
    [
      "advisor remains non-headless",
      kindRunArgs({
        project,
        kind: "understand",
        mode: "read-only",
        cwd: work,
        prompt,
        out: join(directory, "advisor-kind.txt"),
        extra: ["--sandbox", "none"],
      }),
      "KIND_NOT_HEADLESS",
    ],
  ];

  for (const [label, args, code] of cases) {
    assertCliFailure(runNode(headlessCli, args, { env }), code, label);
  }
  assert.equal(captured(log).length, 0);
  for (const [, args] of cases) {
    const outIndex = args.indexOf("--out");
    assert.equal(existsSync(args[outIndex + 1]), false);
  }
});

test("jobs resolves every kind before launch and rejects the whole document atomically", (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "project");
  initializeProject(project);
  const work = join(directory, "work");
  mkdirSync(work);
  const captureScript = writeCaptureScript(directory);
  const log = join(directory, "must-not-run.jsonl");
  const config = agentConfig({
    "read-only": [process.execPath, captureScript],
  });
  configureProject(project, config, directory, "jobs-atomic");
  const mismatchFile = writeJson(join(directory, "mismatch.json"), {
    jobs: [
      {
        name: "explicit-pi",
        cli: "pi",
        kind: "write",
        project,
        mode: "write",
        cwd: work,
        prompt: "mismatch prompt",
        sandbox: "bwrap",
      },
    ],
  });
  assertCliFailure(
    runNode(
      headlessCli,
      [
        "jobs",
        "--file",
        mismatchFile,
        "--out-dir",
        join(directory, "mismatch-out"),
      ],
      { env: { FAKE_AGENT_LOG: log } },
    ),
    "KIND_NOT_HEADLESS",
    "jobs explicit pi before mode and sandbox",
  );

  const jobsFile = writeJson(join(directory, "atomic.json"), {
    jobs: [
      {
        name: "would-run",
        kind: "write",
        project,
        mode: "read-only",
        cwd: work,
        prompt: "first prompt",
      },
      {
        name: "unsupported",
        kind: "write",
        project,
        mode: "write",
        cwd: work,
        prompt: "second prompt",
        sandbox: "bwrap",
      },
    ],
  });
  const outDir = join(directory, "atomic-out");
  assertCliFailure(
    runNode(
      headlessCli,
      ["jobs", "--file", jobsFile, "--out-dir", outDir],
      { env: { FAKE_AGENT_LOG: log } },
    ),
    "AGENT_MODE_UNSUPPORTED",
    "atomic jobs resolution",
  );
  assert.equal(captured(log).length, 0);
});

test("self-evolution accepts v3 evolution models regardless of hosts and rejects evolution null before any worker", async (t) => {
  const directory = temporaryDirectory(t);
  const project = join(directory, "synthetic-pm-skill");
  mkdirSync(join(project, "src"), { recursive: true });
  writeJson(join(project, "package.json"), {
    name: "pm-skill",
    private: true,
    type: "module",
  });
  writeFileSync(join(project, "SKILL.md"), "# Synthetic skill\n");
  writeFileSync(join(project, "src", "evolve.js"), "export const synthetic = true;\n");
  const db = initializeProject(project, "synthetic self-evolution project");
  const ready = v3Config({ hosts: ["not-pi"] });
  const pending = proposeConfig(db, ready, directory, "evolution-v3");
  confirmConfig(db, pending.revision, "evolution-v3");

  let workerCalls = 0;
  let gateCalls = 0;
  const deps = {
    runWorker: async () => {
      workerCalls += 1;
      throw new Error("worker must not run during this preflight test");
    },
    runGate: async () => {
      gateCalls += 1;
      throw new Error("gate must not run during this preflight test");
    },
  };
  await expectCodeAsync(() => runCycle({ project }, deps), "MAIN_NOT_SYNCED");
  assert.equal(workerCalls, 0);
  assert.equal(gateCalls, 0);

  const disabled = v3Config({ hosts: ["pi"], evolution: null });
  const disabledPending = proposeConfig(db, disabled, directory, "evolution-null");
  confirmConfig(db, disabledPending.revision, "evolution-null");
  await expectCodeAsync(() => runCycle({ project }, deps), "RUNTIME_NOT_READY");
  assert.equal(workerCalls, 0);
  assert.equal(gateCalls, 0);
});
