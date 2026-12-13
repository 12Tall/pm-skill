process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "Antigravity compaction hooks are not supported on Windows by design");
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateCheckpoint } from "../src/compaction-policy.js";
import {
  materializeKindTask,
  runWorker,
  validateKindTask,
} from "../src/headless.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ANTIGRAVITY_CLI = join(ROOT, "hosts", "antigravity", "compaction-guard.js");
const SESSION_CHECKPOINT = join(ROOT, "src", "session-checkpoint.js");
const HEADLESS_CLI = join(ROOT, "src", "headless-cli.js");
const CHECKPOINT_STATE_ROOT = join(tmpdir(), `pm-antigravity-checkpoint-state-${process.pid}`);
process.env.PM_SKILL_STATE_DIR = CHECKPOINT_STATE_ROOT;

function temporaryDirectory(t, prefix = "pm-antigravity-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function cleanEnv(home) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TMPDIR: tmpdir(),
    PM_SKILL_STATE_DIR: CHECKPOINT_STATE_ROOT,
  };
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? cleanEnv(options.cwd ?? tmpdir()),
    input: options.input,
    encoding: "utf8",
    timeout: options.timeout ?? 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function runAntigravity(args, options = {}) {
  return run(process.execPath, [ANTIGRAVITY_CLI, ...args], options);
}

function parseOnlyJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "", "expected one JSON line");
  assert.equal(trimmed.split(/\r?\n/u).length, 1, "expected exactly one JSON line");
  return JSON.parse(trimmed);
}

function assertSuccessfulProcess(result) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr);
}

function checkpointEntries(count, prefix = "summary") {
  return Array.from({ length: count }, (_, index) => ({
    type: "CHECKPOINT",
    status: "DONE",
    content: `${prefix}-${index + 1}`,
  }));
}

function writeJsonl(path, entries, final = "") {
  const body = entries.map((entry) => JSON.stringify(entry)).join("\n");
  writeFileSync(path, `${body}${body.length > 0 ? "\n" : ""}${final}`, "utf8");
}

function hookInput(project, transcriptPath, overrides = {}) {
  return {
    conversationId: "session-antigravity-001",
    transcriptPath,
    hookEventName: "PreInvocation",
    lastUserInput: "continue the synthetic acceptance task",
    cwd: project,
    workspacePaths: [project],
    invocationNum: 9,
    ...overrides,
  };
}

function hookMessage(payload) {
  assert.equal(payload.terminationBehavior, "terminate");
  assert.ok(Array.isArray(payload.injectSteps));
  const message = payload.injectSteps[0]?.errorMessage?.userMessage;
  assert.equal(typeof message, "string");
  return message;
}

async function checkpointModule() {
  return import(pathToFileURL(SESSION_CHECKPOINT).href);
}

function checkpointFile(project, sessionId) {
  const hash = createHash("sha256").update(realpathSync.native(project)).digest("hex").slice(0, 32);
  return join(CHECKPOINT_STATE_ROOT, "checkpoints", hash, `${sessionId}.json`);
}

function assertPrivateCheckpoint(path) {
  if (process.platform === "win32") return;
  assertPosixMode(statSync(dirname(path)).mode, 0o700);
  assertPosixMode(statSync(path).mode, 0o600);
}

function writeScript(path, source) {
  writeFileSync(path, source, "utf8");
  return path;
}

function syntheticAgentTask(cwd, command, overrides = {}) {
  const selected = {
    kind: "test",
    via: "agent",
    agent: "synthetic-agent",
    provider: "synthetic-provider",
    model: "synthetic-model",
    effort: "high",
    commands: { "read-only": command },
  };
  const task = validateKindTask({
    mode: "read-only",
    cwd,
    prompt: "SYNTHETIC TEST ONLY",
    timeoutSeconds: 5,
    ...overrides,
  });
  return materializeKindTask(task, selected).task;
}

test("session checkpoint exports save, truncate, secure, and select the latest other session", async (t) => {
  const project = temporaryDirectory(t);
  const { latestSessionCheckpoint, saveSessionCheckpoint } = await checkpointModule();
  assert.equal(typeof saveSessionCheckpoint, "function");
  assert.equal(typeof latestSessionCheckpoint, "function");

  const first = await saveSessionCheckpoint({
    cwd: project,
    sessionId: "session-a",
    sessionFile: join(project, "a.jsonl"),
    compactions: 5,
    reason: "limit",
    usage: null,
    summary: "😀".repeat(16_001),
    lastUserMessage: "😀".repeat(2_001),
  });
  assert.equal(first.path, checkpointFile(project, "session-a"));
  assert.equal(first.checkpoint.summary.length, 32_000);
  assert.equal(first.checkpoint.lastUserMessage.length, 4_000);
  assert.deepEqual(validateCheckpoint(JSON.parse(readFileSync(first.path, "utf8"))), first.checkpoint);
  assertPrivateCheckpoint(first.path);

  const second = await saveSessionCheckpoint({
    cwd: project,
    sessionId: "session-b",
    sessionFile: join(project, "b.jsonl"),
    compactions: null,
    reason: "unknown",
    usage: null,
    summary: null,
    lastUserMessage: null,
  });
  assert.equal((await latestSessionCheckpoint(project, null)).path, second.path);
  assert.equal((await latestSessionCheckpoint(project, "session-b")).path, first.path);
  assert.equal(await latestSessionCheckpoint(temporaryDirectory(t), null), null);
});

test("antigravity --help lists all three contracted commands", (t) => {
  const project = temporaryDirectory(t);
  const result = runAntigravity(["--help"], { cwd: project, env: cleanEnv(project) });
  assertSuccessfulProcess(result);
  assert.match(result.stdout, /hook\s+--project/u);
  assert.match(result.stdout, /hooks\s+--project/u);
  assert.match(result.stdout, /restore\s+--project/u);
  assert.match(result.stdout, /--exclude/u);
});

test("hooks prints mergeable JSON, writes nothing, and safely quotes real absolute paths", (t) => {
  if (process.platform === "win32") {
    t.skip("the contract requires hooks to reject Windows because POSIX quoting is unverified");
    return;
  }
  const parent = temporaryDirectory(t);
  const project = join(parent, "project with ' quote");
  mkdirSync(project);
  const transcript = join(project, "transcript file.jsonl");
  writeJsonl(transcript, []);
  const before = readdirSync(project);

  const generated = runAntigravity(["hooks", "--project", project], {
    cwd: parent,
    env: cleanEnv(parent),
  });
  assertSuccessfulProcess(generated);
  assert.equal(generated.stderr, "");
  const payload = parseOnlyJsonLine(generated.stdout);
  const hook = payload["pm-compaction-limit"]?.PreInvocation?.[0];
  assert.deepEqual(
    { type: hook?.type, timeout: hook?.timeout },
    { type: "command", timeout: 30 },
  );
  assert.equal(typeof hook.command, "string");
  assert.match(hook.command, new RegExp(realpathSync(process.execPath).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.match(hook.command, /compaction-guard\.js/u);

  const invoked = run("/bin/sh", ["-c", hook.command], {
    cwd: parent,
    env: cleanEnv(parent),
    input: JSON.stringify(hookInput(project, transcript)),
  });
  assertSuccessfulProcess(invoked);
  assert.deepEqual(parseOnlyJsonLine(invoked.stdout), {});
  assert.deepEqual(readdirSync(project), before);
});

test("hooks reports its contracted errors as one stderr JSON line", (t) => {
  // portability-allow: 参数错误先于平台检查，各平台一致
  const parent = temporaryDirectory(t);
  const missing = join(parent, "missing-project");
  const result = runAntigravity(["hooks", "--project", missing], {
    cwd: parent,
    env: cleanEnv(parent),
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const error = parseOnlyJsonLine(result.stderr).error;
  assert.equal(error.code, "INVALID_ARGUMENT");
  assert.equal(typeof error.message, "string");
});

test("restore prints null, returns the latest other checkpoint, and honors --exclude", async (t) => {
  const project = temporaryDirectory(t);
  const empty = runAntigravity(["restore", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
  });
  assertSuccessfulProcess(empty);
  assert.equal(parseOnlyJsonLine(empty.stdout), null);

  const { saveSessionCheckpoint } = await checkpointModule();
  const first = await saveSessionCheckpoint({
    cwd: project,
    sessionId: "restore-a",
    sessionFile: null,
    compactions: 5,
    reason: "limit",
    usage: null,
    summary: "first",
    lastUserMessage: "one",
  });
  const second = await saveSessionCheckpoint({
    cwd: project,
    sessionId: "restore-b",
    sessionFile: null,
    compactions: 5,
    reason: "limit",
    usage: null,
    summary: "second",
    lastUserMessage: "two",
  });

  const latest = runAntigravity(["restore", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
  });
  assertSuccessfulProcess(latest);
  assert.equal(parseOnlyJsonLine(latest.stdout).path, second.path);

  const excluded = runAntigravity(
    ["restore", "--project", project, "--exclude", "restore-b"],
    { cwd: project, env: cleanEnv(project) },
  );
  assertSuccessfulProcess(excluded);
  assert.equal(parseOnlyJsonLine(excluded.stdout).path, first.path);
});

test("restore rejects a symlink checkpoint as INVALID_CHECKPOINT", (t) => {
  if (process.platform === "win32") {
    t.skip("symlink creation is not reliably available to an unprivileged Windows test");
    return;
  }
  const project = temporaryDirectory(t);
  const directory = join(project, ".pm", "checkpoints");
  mkdirSync(directory, { recursive: true });
  const target = join(project, "target.json");
  writeFileSync(target, "{}\n", "utf8");
  symlinkSync(target, join(directory, "linked.json"));

  const result = runAntigravity(["restore", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
  });
  assert.equal(result.status, 1);
  assert.equal(parseOnlyJsonLine(result.stderr).error.code, "INVALID_CHECKPOINT");
});

test("hook ignores events other than PreInvocation before inspecting the transcript", (t) => {
  const project = temporaryDirectory(t);
  const result = runAntigravity(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(
      hookInput(project, join(project, "does-not-exist.jsonl"), {
        hookEventName: "PostInvocation",
      }),
    ),
  });
  assertSuccessfulProcess(result);
  assert.deepEqual(parseOnlyJsonLine(result.stdout), {});
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("hook allows fewer than five completed checkpoints and ignores lookalikes", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, [
    ...checkpointEntries(4),
    { type: "CHECKPOINT", status: "PENDING", content: "not done" },
    { type: "MESSAGE", content: "the word CHECKPOINT is not a checkpoint" },
    { type: "CHECKPOINT", status: "FAILED", content: "failed" },
  ]);

  const result = runAntigravity(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(hookInput(project, transcript)),
  });
  assertSuccessfulProcess(result);
  assert.match(
    parseOnlyJsonLine(result.stdout).injectSteps[0].systemMessage.systemMessage,
    /^pm-skill强制约定/u,
  );
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("hook stops at five, ignores an incomplete trailing line, and saves the contracted checkpoint", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  const entries = [
    ...checkpointEntries(4),
    { type: "CHECKPOINT", content: "latest summary" },
    { type: "CHECKPOINT", status: "PENDING", content: "not counted" },
    { type: "MESSAGE", content: "CHECKPOINT" },
  ];
  writeJsonl(transcript, entries, '{"type":"CHECKPOINT"');
  const input = hookInput(project, transcript, {
    lastUserInput: "last synthetic user message",
  });

  const result = runAntigravity(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(input),
  });
  assertSuccessfulProcess(result);
  const payload = parseOnlyJsonLine(result.stdout);
  const message = hookMessage(payload);
  const path = checkpointFile(project, input.conversationId);
  assert.match(message, /5/u);
  assert.match(message, /请新开\s*session/iu);
  assert.ok(message.includes(path));
  assert.match(message, /restore/u);

  const checkpoint = validateCheckpoint(JSON.parse(readFileSync(path, "utf8")));
  assert.equal(checkpoint.sessionId, input.conversationId);
  assert.equal(checkpoint.sessionFile, transcript);
  assert.equal(checkpoint.compactions, 5);
  assert.equal(checkpoint.reason, "limit");
  assert.equal(checkpoint.usage, null);
  assert.equal(checkpoint.summary, "latest summary");
  assert.equal(checkpoint.lastUserMessage, "last synthetic user message");
  assertPrivateCheckpoint(path);
});

test("hook fails closed on an unreadable complete transcript line and still saves when session id is valid", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "CHECKPOINT", content: "seen" })}\n[]\n`, "utf8");
  const input = hookInput(project, transcript);

  const result = runAntigravity(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(input),
  });
  assertSuccessfulProcess(result);
  const message = hookMessage(parseOnlyJsonLine(result.stdout));
  assert.match(message, /次数读不出来/u);
  const path = checkpointFile(project, input.conversationId);
  assert.ok(message.includes(path));
  const checkpoint = validateCheckpoint(JSON.parse(readFileSync(path, "utf8")));
  assert.equal(checkpoint.reason, "unknown");
  assert.equal(checkpoint.compactions, null);
});

test("hook parameter and stdin errors terminate with count-unreadable output and no false checkpoint claim", (t) => {
  const project = temporaryDirectory(t);
  const cases = [
    { args: ["hook"], input: "{}" },
    { args: ["hook", "--project", project], input: "[]" },
    { args: ["hook", "--project", project], input: "not-json" },
  ];
  for (const entry of cases) {
    const result = runAntigravity(entry.args, {
      cwd: project,
      env: cleanEnv(project),
      input: entry.input,
    });
    assertSuccessfulProcess(result);
    const message = hookMessage(parseOnlyJsonLine(result.stdout));
    assert.match(message, /次数读不出来/u);
    assert.doesNotMatch(message, /现场已保存/u);
  }
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("hook still terminates and says the checkpoint was not saved when secure storage fails", (t) => {
  if (process.platform === "win32") {
    t.skip("symlink creation is not reliably available to an unprivileged Windows test");
    return;
  }
  const project = temporaryDirectory(t);
  const outside = join(project, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(project, ".pm"), "dir");
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, checkpointEntries(5));

  const result = runAntigravity(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(hookInput(project, transcript)),
  });
  assertSuccessfulProcess(result);
  const message = hookMessage(parseOnlyJsonLine(result.stdout));
  assert.match(message, /现场未保存/u);
  assert.doesNotMatch(message, /现场已保存/u);
  assert.equal(readdirSync(outside).length, 0);
});

test("registered agent whitespace is empty_output while preserving stderr and exit zero", async (t) => {
  const directory = temporaryDirectory(t);
  const script = writeScript(
    join(directory, "blank-agent.mjs"),
    'process.stdout.write(" \\n\\t"); process.stderr.write("synthetic warning");\n',
  );
  const result = await runWorker(
    syntheticAgentTask(directory, [process.execPath, script]),
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "empty_output");
  assert.equal(result.text, " \n\t");
  assert.equal(result.stderr, "synthetic warning");
  assert.equal(result.exitCode, 0);
});

test("direct headless CLI commands still accept whitespace output and write it", (t) => {
  const directory = temporaryDirectory(t);
  const cwd = join(directory, "work");
  mkdirSync(cwd);
  const script = writeScript(join(directory, "blank-command.mjs"), 'process.stdout.write(" \\n\\t");\n');
  const out = join(directory, "result.txt");
  const result = run(
    process.execPath,
    [
      HEADLESS_CLI,
      "run",
      "--cwd",
      cwd,
      "--out",
      out,
      "--",
      process.execPath,
      script,
    ],
    { cwd: directory, env: cleanEnv(directory) },
  );
  assertSuccessfulProcess(result);
  const payload = parseOnlyJsonLine(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.reason, null);
  assert.equal(payload.exitCode, 0);
  assert.equal(readFileSync(out, "utf8"), " \n\t");
  if (process.platform !== "win32") assertPosixMode(statSync(out).mode, 0o600);
});

test("registered agent timeout, stopped, spawn failure, and nonzero exit outrank empty_output", { timeout: 12_000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const nonzeroScript = writeScript(
    join(directory, "nonzero.mjs"),
    'process.stdout.write(" "); process.stderr.write("failed"); process.exitCode = 7;\n',
  );
  const nonzero = await runWorker(
    syntheticAgentTask(directory, [process.execPath, nonzeroScript]),
  );
  assert.equal(nonzero.reason, "exit_nonzero");
  assert.equal(nonzero.exitCode, 7);
  assert.equal(nonzero.stderr, "failed");

  const missing = await runWorker(
    syntheticAgentTask(directory, [join(directory, "missing-agent")]),
  );
  assert.equal(missing.reason, "spawn_failed");

  const controller = new AbortController();
  controller.abort();
  const marker = join(directory, "must-not-run");
  const stoppedScript = writeScript(
    join(directory, "stopped.mjs"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");\n`,
  );
  const stopped = await runWorker(
    syntheticAgentTask(directory, [process.execPath, stoppedScript]),
    { signal: controller.signal },
  );
  assert.equal(stopped.reason, "stopped");
  assert.equal(existsSync(marker), false);

  const timeoutScript = writeScript(
    join(directory, "timeout.mjs"),
    'process.stdout.write(" "); setTimeout(() => {}, 3000);\n',
  );
  const timedOut = await runWorker(
    syntheticAgentTask(directory, [process.execPath, timeoutScript], { timeoutSeconds: 1 }),
    { killGraceMs: 100 },
  );
  assert.equal(timedOut.reason, "timeout");
});
