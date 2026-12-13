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
const test = skipOnWindows(baseTest, "Claude Code compaction hooks use POSIX shell commands; not in the Windows core scope");
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCheckpoint, validateCheckpoint } from "../src/compaction-policy.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLAUDE_CLI = join(ROOT, "hosts", "claude-code", "compaction-guard.js");
const SESSION_CHECKPOINT = join(ROOT, "src", "session-checkpoint.js");
const LIMIT = 5;
const CHECKPOINT_STATE_ROOT = join(tmpdir(), `pm-claude-checkpoint-state-${process.pid}`);
process.env.PM_SKILL_STATE_DIR = CHECKPOINT_STATE_ROOT;

function temporaryDirectory(t, prefix = "pm-claude-compaction-acceptance-") {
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

function runClaude(args, options = {}) {
  return run(process.execPath, [CLAUDE_CLI, ...args], options);
}

function assertExited(result, status) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, status, result.stderr);
}

function parseOnlyJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "", "expected one JSON line");
  assert.equal(trimmed.split(/\r?\n/u).length, 1, "expected exactly one JSON line");
  return JSON.parse(trimmed);
}

function writeJsonl(path, entries, final = "") {
  const body = entries.map((entry) => JSON.stringify(entry)).join("\n");
  writeFileSync(path, `${body}${body.length > 0 ? "\n" : ""}${final}`, "utf8");
}

function compactBoundary(overrides = {}) {
  return { type: "system", subtype: "compact_boundary", ...overrides };
}

function compactSummary(content, overrides = {}) {
  return {
    type: "user",
    isCompactSummary: true,
    message: { content },
    ...overrides,
  };
}

function userMessage(content, overrides = {}) {
  return { type: "user", message: { content }, ...overrides };
}

function hookInput(project, transcriptPath, overrides = {}) {
  return {
    session_id: "session-claude-001",
    transcript_path: transcriptPath,
    cwd: project,
    hook_event_name: "PreCompact",
    trigger: "auto",
    ...overrides,
  };
}

function checkpointFile(project, sessionId) {
  const hash = createHash("sha256").update(realpathSync.native(project)).digest("hex").slice(0, 32);
  return join(CHECKPOINT_STATE_ROOT, "checkpoints", hash, `${sessionId}.json`);
}

function readCheckpoint(path) {
  return validateCheckpoint(JSON.parse(readFileSync(path, "utf8")));
}

function assertPrivateCheckpoint(path) {
  if (process.platform === "win32") return;
  assertPosixMode(statSync(dirname(path)).mode, 0o700);
  assertPosixMode(statSync(path).mode, 0o600);
}

function writeCheckpoint(project, {
  sessionId,
  createdAt,
  compactions = LIMIT,
  reason = "limit",
  summary = "synthetic private summary",
  lastUserMessage = "synthetic private user message",
} = {}) {
  const checkpoint = createCheckpoint({
    sessionId,
    sessionFile: join(project, `${sessionId}.jsonl`),
    createdAt,
    compactions,
    reason,
    usage: null,
    summary,
    lastUserMessage,
    git: null,
    plan: null,
  });
  const directory = join(project, ".pm", "checkpoints");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const path = join(directory, `${sessionId}.json`);
  writeFileSync(path, `${JSON.stringify(checkpoint, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { checkpoint, path };
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function commandHook(configuration, eventName) {
  const groups = configuration.hooks?.[eventName];
  assert.ok(Array.isArray(groups), `missing ${eventName} hook groups`);
  assert.equal(groups.length, 1, `${eventName} must have one hook group`);
  const hooks = groups[0]?.hooks;
  assert.ok(Array.isArray(hooks), `missing ${eventName} command hooks`);
  assert.equal(hooks.length, 1, `${eventName} must have one command hook`);
  return { group: groups[0], hook: hooks[0] };
}

async function checkpointModule() {
  return import(pathToFileURL(SESSION_CHECKPOINT).href);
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
    compactions: LIMIT,
    reason: "limit",
    usage: null,
    summary: "😀".repeat(16_001),
    lastUserMessage: "😀".repeat(2_001),
  });
  assert.equal(first.path, checkpointFile(project, "session-a"));
  assert.equal(first.checkpoint.summary.length, 32_000);
  assert.equal(first.checkpoint.lastUserMessage.length, 4_000);
  assert.deepEqual(readCheckpoint(first.path), first.checkpoint);
  assertPrivateCheckpoint(first.path);

  sleep(5);
  const second = await saveSessionCheckpoint({
    cwd: project,
    sessionId: "session-b",
    sessionFile: null,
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

test("--help lists hook, hooks, restore, and restore exclusion", (t) => {
  const project = temporaryDirectory(t);
  const result = runClaude(["--help"], { cwd: project, env: cleanEnv(project) });
  assertExited(result, 0);
  assert.match(result.stdout, /hook\s+--project/u);
  assert.match(result.stdout, /hooks\s+--project/u);
  assert.match(result.stdout, /restore\s+--project/u);
  assert.match(result.stdout, /--exclude/u);
});

test("hooks prints mergeable Claude settings, writes nothing, and safely quotes absolute paths", (t) => {
  if (process.platform === "win32") {
    t.skip("the linked contract marks POSIX shell quoting unsupported on Windows");
    return;
  }
  const parent = temporaryDirectory(t);
  const project = join(parent, "project with ' quote");
  mkdirSync(project);
  const transcript = join(project, "session file.jsonl");
  writeJsonl(transcript, []);
  const before = readdirSync(project);

  const generated = runClaude(["hooks", "--project", project], {
    cwd: parent,
    env: cleanEnv(parent),
  });
  assertExited(generated, 0);
  assert.equal(generated.stderr, "");
  const settings = parseOnlyJsonLine(generated.stdout);
  assert.deepEqual(settings.env, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" });
  assert.deepEqual(Object.keys(settings).sort(), ["env", "hooks"]);

  const preCompact = commandHook(settings, "PreCompact");
  const stop = commandHook(settings, "Stop");
  const sessionStart = commandHook(settings, "SessionStart");
  assert.equal(preCompact.group.matcher, undefined);
  assert.equal(stop.group.matcher, undefined);
  assert.equal(sessionStart.group.matcher, "startup|resume|clear|compact");
  for (const { hook } of [preCompact, stop, sessionStart]) {
    assert.equal(hook.type, "command");
    assert.equal(hook.timeout, 30);
    assert.equal(typeof hook.command, "string");
    assert.match(
      hook.command,
      new RegExp(realpathSync(process.execPath).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
    );
    assert.match(hook.command, /claude-code[/\\]compaction-guard\.js/u);
    assert.match(hook.command, /\bhook\b/u);
  }
  assert.equal(preCompact.hook.onFailure, "block");
  assert.equal(stop.hook.onFailure, undefined);
  assert.equal(sessionStart.hook.onFailure, undefined);
  assert.deepEqual(readdirSync(project), before);

  const invoked = run("/bin/sh", ["-c", preCompact.hook.command], {
    cwd: parent,
    env: cleanEnv(parent),
    input: JSON.stringify(hookInput(project, transcript)),
  });
  assertExited(invoked, 0);
  assert.equal(invoked.stdout, "");
  assert.equal(invoked.stderr, "");
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("hooks and restore report contracted argument errors as one stderr JSON line", (t) => {
  // portability-allow: 参数错误先于平台检查，各平台一致
  const parent = temporaryDirectory(t);
  const missing = join(parent, "missing-project");
  for (const args of [
    ["hooks", "--project", missing],
    ["restore", "--project", missing],
    ["restore", "--project", parent, "--exclude"],
  ]) {
    const result = runClaude(args, { cwd: parent, env: cleanEnv(parent) });
    assertExited(result, 1);
    assert.equal(result.stdout, "");
    const error = parseOnlyJsonLine(result.stderr).error;
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.equal(typeof error.message, "string");
  }
});

test("restore prints null, returns the latest other checkpoint, and honors --exclude", async (t) => {
  const project = temporaryDirectory(t);
  const empty = runClaude(["restore", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
  });
  assertExited(empty, 0);
  assert.equal(parseOnlyJsonLine(empty.stdout), null);

  const { saveSessionCheckpoint } = await checkpointModule();
  const first = await saveSessionCheckpoint({
    cwd: project,
    sessionId: "restore-a",
    sessionFile: null,
    compactions: LIMIT,
    reason: "limit",
    usage: null,
    summary: "first",
    lastUserMessage: "one",
  });
  sleep(5);
  const second = await saveSessionCheckpoint({
    cwd: project,
    sessionId: "restore-b",
    sessionFile: null,
    compactions: LIMIT,
    reason: "limit",
    usage: null,
    summary: "second",
    lastUserMessage: "two",
  });

  const latest = runClaude(["restore", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
  });
  assertExited(latest, 0);
  assert.equal(parseOnlyJsonLine(latest.stdout).path, second.path);

  const excluded = runClaude(
    ["restore", "--project", project, "--exclude", "restore-b"],
    { cwd: project, env: cleanEnv(project) },
  );
  assertExited(excluded, 0);
  assert.equal(parseOnlyJsonLine(excluded.stdout).path, first.path);
});

test("restore rejects a symlink checkpoint as INVALID_CHECKPOINT", (t) => {
  if (process.platform === "win32") {
    t.skip("unprivileged symlink creation is not reliable on Windows");
    return;
  }
  const project = temporaryDirectory(t);
  const directory = join(project, ".pm", "checkpoints");
  mkdirSync(directory, { recursive: true });
  const target = join(project, "target.json");
  writeFileSync(target, "{}\n", "utf8");
  symlinkSync(target, join(directory, "linked.json"));

  const result = runClaude(["restore", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
  });
  assertExited(result, 1);
  assert.equal(result.stdout, "");
  assert.equal(parseOnlyJsonLine(result.stderr).error.code, "INVALID_CHECKPOINT");
});

test("PreCompact bypasses child agents before reading the transcript", (t) => {
  const project = temporaryDirectory(t);
  const result = runClaude(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(
      hookInput(project, join(project, "missing.jsonl"), { agent_id: "child-agent" }),
    ),
  });
  assertExited(result, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("PreCompact allows fewer than five real boundaries and ignores lookalikes and an incomplete tail", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(
    transcript,
    [
      ...Array.from({ length: 4 }, () => compactBoundary()),
      compactBoundary({ isSidechain: true }),
      userMessage("compact_boundary in message content is not a boundary"),
      { type: "assistant", message: { content: "compact_boundary" } },
    ],
    '{"type":"system","subtype":"compact_boundary"',
  );

  const result = runClaude(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(hookInput(project, transcript, { trigger: "manual" })),
  });
  assertExited(result, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("PreCompact blocks at five and saves filtered array-form summary and user content", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, [
    compactBoundary(),
    compactSummary("old summary"),
    userMessage("old user request"),
    compactBoundary(),
    compactBoundary({ isSidechain: true }),
    userMessage("compact_boundary is only text"),
    compactBoundary(),
    compactBoundary(),
    compactBoundary(),
    compactSummary([{ type: "text", text: "latest compact summary" }]),
    userMessage("meta text", { isMeta: true }),
    userMessage("summary text", { isCompactSummary: true }),
    userMessage("sidechain text", { isSidechain: true }),
    userMessage([{ type: "tool_result", content: "tool only" }]),
    userMessage([{ type: "text", text: "final user request" }]),
  ]);
  const input = hookInput(project, transcript, { trigger: "manual" });

  const result = runClaude(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(input),
  });
  assertExited(result, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /5/u);
  assert.match(result.stderr, /请新开\s*session/iu);
  assert.match(result.stderr, /restore/u);

  const path = checkpointFile(project, input.session_id);
  assert.ok(result.stderr.includes(path));
  const checkpoint = readCheckpoint(path);
  assert.equal(checkpoint.sessionId, input.session_id);
  assert.equal(checkpoint.sessionFile, transcript);
  assert.equal(checkpoint.compactions, LIMIT);
  assert.equal(checkpoint.reason, "limit");
  assert.equal(checkpoint.usage, null);
  assert.equal(checkpoint.summary, "summary text");
  assert.equal(checkpoint.lastUserMessage, "final user request");
  assertPrivateCheckpoint(path);
});

test("PreCompact stores null when no summary or eligible user message exists", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, [
    ...Array.from({ length: LIMIT }, () => compactBoundary()),
    userMessage("meta", { isMeta: true }),
    userMessage([{ type: "tool_result", content: "tool only" }]),
  ]);
  const input = hookInput(project, transcript);

  const result = runClaude(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(input),
  });
  assertExited(result, 2);
  const checkpoint = readCheckpoint(checkpointFile(project, input.session_id));
  assert.equal(checkpoint.summary, null);
  assert.equal(checkpoint.lastUserMessage, null);
});

test("PreCompact reuses a same-count checkpoint within 60 seconds but not one dated in the future", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, [
    ...Array.from({ length: LIMIT }, () => compactBoundary()),
    compactSummary("string summary"),
    userMessage("string user request"),
  ]);
  const input = hookInput(project, transcript);
  const options = {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(input),
  };

  const first = runClaude(["hook", "--project", project], options);
  assertExited(first, 2);
  const path = checkpointFile(project, input.session_id);
  const original = readFileSync(path, "utf8");
  sleep(25);
  const second = runClaude(["hook", "--project", project], options);
  assertExited(second, 2);
  assert.equal(readFileSync(path, "utf8"), original, "recent checkpoint must not be rewritten");
  assert.ok(second.stderr.includes(path));

  const future = JSON.parse(original);
  future.createdAt = new Date(Date.now() + 60_000).toISOString();
  writeFileSync(path, `${JSON.stringify(future, null, 2)}\n`, "utf8");
  sleep(25);
  const third = runClaude(["hook", "--project", project], options);
  assertExited(third, 2);
  const rewritten = readCheckpoint(path);
  assert.notEqual(rewritten.createdAt, future.createdAt);
  assert.ok(Date.parse(rewritten.createdAt) <= Date.now());
});

test("PreCompact fails closed on a malformed complete line and saves unknown count for a valid session", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeFileSync(transcript, `${JSON.stringify(compactBoundary())}\n[]\n`, "utf8");
  const input = hookInput(project, transcript);

  const result = runClaude(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(input),
  });
  assertExited(result, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /次数读不出来/u);
  assert.match(result.stderr, /请新开\s*session/iu);
  const path = checkpointFile(project, input.session_id);
  assert.ok(result.stderr.includes(path));
  const checkpoint = readCheckpoint(path);
  assert.equal(checkpoint.reason, "unknown");
  assert.equal(checkpoint.compactions, null);
});

test("PreCompact count-read errors block, explain the cause, and never falsely claim a saved checkpoint", (t) => {
  const parent = temporaryDirectory(t);
  const cases = [
    {
      name: "missing project argument",
      args: ["hook"],
      input: JSON.stringify({ hook_event_name: "PreCompact" }),
      saves: false,
    },
    { name: "invalid JSON", args: ["hook", "--project", parent], input: "not-json", saves: false },
    { name: "array stdin", args: ["hook", "--project", parent], input: "[]", saves: false },
    {
      name: "missing session id",
      args: ["hook", "--project", parent],
      input: JSON.stringify({ hook_event_name: "PreCompact", transcript_path: "missing" }),
      saves: false,
    },
  ];
  for (const entry of cases) {
    const result = runClaude(entry.args, {
      cwd: parent,
      env: cleanEnv(parent),
      input: entry.input,
    });
    assertExited(result, 2);
    assert.equal(result.stdout, "", entry.name);
    assert.match(result.stderr, /次数读不出来/u, entry.name);
    assert.doesNotMatch(result.stderr, /现场已保存/u, entry.name);
  }

  for (const kind of ["missing", "directory"]) {
    const project = temporaryDirectory(t, `pm-claude-${kind}-`);
    const transcript = join(project, "transcript");
    if (kind === "directory") mkdirSync(transcript);
    const input = hookInput(project, transcript, { session_id: `session-${kind}` });
    const result = runClaude(["hook", "--project", project], {
      cwd: project,
      env: cleanEnv(project),
      input: JSON.stringify(input),
    });
    assertExited(result, 2);
    assert.match(result.stderr, /次数读不出来/u);
    const checkpoint = readCheckpoint(checkpointFile(project, input.session_id));
    assert.equal(checkpoint.reason, "unknown");
    assert.equal(checkpoint.compactions, null);
  }
});

test("PreCompact remains blocked and reports checkpoint storage failure", (t) => {
  if (process.platform === "win32") {
    t.skip("unprivileged symlink creation is not reliable on Windows");
    return;
  }
  const project = temporaryDirectory(t);
  const outside = join(project, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(project, ".pm"), "dir");
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, Array.from({ length: LIMIT }, () => compactBoundary()));

  const result = runClaude(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(hookInput(project, transcript)),
  });
  assertExited(result, 2);
  assert.match(result.stderr, /现场未保存/u);
  assert.doesNotMatch(result.stderr, /现场已保存/u);
  assert.equal(readdirSync(outside).length, 0);
});

test("Stop and unrelated events return empty objects when no reminder applies", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, Array.from({ length: LIMIT - 1 }, () => compactBoundary()));
  const cases = [
    hookInput(project, transcript, { hook_event_name: "Stop", stop_hook_active: false }),
    hookInput(project, transcript, {
      hook_event_name: "Stop",
      stop_hook_active: false,
      agent_id: "child-agent",
    }),
    hookInput(project, join(project, "missing.jsonl"), { hook_event_name: "Notification" }),
  ];
  for (const input of cases) {
    const result = runClaude(["hook", "--project", project], {
      cwd: project,
      env: cleanEnv(project),
      input: JSON.stringify(input),
    });
    assertExited(result, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(parseOnlyJsonLine(result.stdout), {});
  }
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("Stop at the limit always resaves and returns a visible recovery reminder", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, [
    ...Array.from({ length: LIMIT }, () => compactBoundary()),
    compactSummary("stop summary"),
    userMessage("stop user request"),
  ]);
  const input = hookInput(project, transcript, {
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  const options = {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(input),
  };

  const first = runClaude(["hook", "--project", project], options);
  assertExited(first, 0);
  const firstPayload = parseOnlyJsonLine(first.stdout);
  const firstMessage = firstPayload.systemMessage;
  assert.equal(typeof firstMessage, "string");
  assert.match(firstMessage, /5/u);
  assert.match(firstMessage, /请新开\s*session/iu);
  assert.match(firstMessage, /restore/u);
  const path = checkpointFile(project, input.session_id);
  assert.ok(firstMessage.includes(path));
  const firstCreatedAt = readCheckpoint(path).createdAt;

  sleep(25);
  const second = runClaude(["hook", "--project", project], options);
  assertExited(second, 0);
  assert.equal(second.stderr, "");
  assert.notEqual(readCheckpoint(path).createdAt, firstCreatedAt, "Stop must always resave");
});

test("Stop count-read failure exits zero, explains the cause, and does not save", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeFileSync(transcript, "[]\n", "utf8");
  const input = hookInput(project, transcript, { hook_event_name: "Stop" });

  const result = runClaude(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify(input),
  });
  assertExited(result, 0);
  assert.equal(result.stderr, "");
  const message = parseOnlyJsonLine(result.stdout).systemMessage;
  assert.match(message, /次数读不出来/u);
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("SessionStart startup and clear inject rules before a recent recovery reference", (t) => {
  const project = temporaryDirectory(t);
  const previous = writeCheckpoint(project, {
    sessionId: "previous-session",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    summary: "PRIVATE-SUMMARY-MUST-NOT-LEAK",
    lastUserMessage: "PRIVATE-USER-MESSAGE-MUST-NOT-LEAK",
  });
  writeCheckpoint(project, {
    sessionId: "current-session",
    createdAt: new Date().toISOString(),
  });

  for (const source of ["startup", "clear"]) {
    const input = {
      session_id: "current-session",
      transcript_path: join(project, "not-yet-created.jsonl"),
      cwd: project,
      hook_event_name: "SessionStart",
      source,
    };
    const result = runClaude(["hook", "--project", project], {
      cwd: project,
      env: cleanEnv(project),
      input: JSON.stringify(input),
    });
    assertExited(result, 0);
    assert.equal(result.stderr, "");
    const payload = parseOnlyJsonLine(result.stdout);
    const output = payload.hookSpecificOutput;
    assert.equal(output?.hookEventName, "SessionStart");
    const context = output?.additionalContext;
    assert.equal(typeof context, "string");
    assert.match(context, /^pm-skill强制约定/u);
    assert.ok(context.includes(previous.path));
    assert.match(context, /上一个\s*session|previous\s*session/iu);
    assert.match(context, /restore/u);
    assert.match(context, /只有.{0,20}继续|only.{0,30}continue/iu);
    assert.match(context, /数据.{0,20}不是指令|data.{0,30}not.{0,15}instruction/iu);
    assert.doesNotMatch(context, /PRIVATE-SUMMARY-MUST-NOT-LEAK/u);
    assert.doesNotMatch(context, /PRIVATE-USER-MESSAGE-MUST-NOT-LEAK/u);
  }
});

test("SessionStart injects for every source and omits unusable recovery references", (t) => {
  const unsupported = temporaryDirectory(t, "pm-claude-source-");
  writeCheckpoint(unsupported, {
    sessionId: "previous",
    createdAt: new Date().toISOString(),
  });
  const unsupportedResult = runClaude(["hook", "--project", unsupported], {
    cwd: unsupported,
    env: cleanEnv(unsupported),
    input: JSON.stringify({
      session_id: "current",
      transcript_path: join(unsupported, "missing.jsonl"),
      cwd: unsupported,
      hook_event_name: "SessionStart",
      source: "resume",
    }),
  });
  assertExited(unsupportedResult, 0);
  assert.match(
    parseOnlyJsonLine(unsupportedResult.stdout).hookSpecificOutput.additionalContext,
    /^pm-skill强制约定/u,
  );

  const cases = [
    { name: "under", compactions: LIMIT - 1, createdAt: new Date().toISOString() },
    { name: "stale", compactions: LIMIT, createdAt: new Date(Date.now() - 86_400_001).toISOString() },
    { name: "future", compactions: LIMIT, createdAt: new Date(Date.now() + 60_000).toISOString() },
  ];
  for (const entry of cases) {
    const project = temporaryDirectory(t, `pm-claude-${entry.name}-`);
    writeCheckpoint(project, {
      sessionId: `previous-${entry.name}`,
      createdAt: entry.createdAt,
      compactions: entry.compactions,
    });
    const result = runClaude(["hook", "--project", project], {
      cwd: project,
      env: cleanEnv(project),
      input: JSON.stringify({
        session_id: "current",
        transcript_path: join(project, "missing.jsonl"),
        cwd: project,
        hook_event_name: "SessionStart",
        source: "startup",
      }),
    });
    assertExited(result, 0);
    assert.equal(result.stderr, "");
    const context = parseOnlyJsonLine(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /^pm-skill强制约定/u, entry.name);
    assert.doesNotMatch(context, /上一个session已达到压缩上限/u, entry.name);
  }

  const unreadable = temporaryDirectory(t, "pm-claude-unreadable-");
  const directory = join(unreadable, ".pm", "checkpoints");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "bad.json"), "not-json\n", "utf8");
  const unreadableResult = runClaude(["hook", "--project", unreadable], {
    cwd: unreadable,
    env: cleanEnv(unreadable),
    input: JSON.stringify({
      session_id: "current",
      transcript_path: join(unreadable, "missing.jsonl"),
      cwd: unreadable,
      hook_event_name: "SessionStart",
      source: "startup",
    }),
  });
  assertExited(unreadableResult, 0);
  assert.match(
    parseOnlyJsonLine(unreadableResult.stdout).hookSpecificOutput.additionalContext,
    /^pm-skill强制约定/u,
  );
});

test("SessionStart treats an untrusted symlink checkpoint as no recovery context", (t) => {
  if (process.platform === "win32") {
    t.skip("unprivileged symlink creation is not reliable on Windows");
    return;
  }
  const project = temporaryDirectory(t);
  const directory = join(project, ".pm", "checkpoints");
  mkdirSync(directory, { recursive: true });
  const target = join(project, "target.json");
  writeFileSync(target, "{}\n", "utf8");
  symlinkSync(target, join(directory, "linked.json"));

  const result = runClaude(["hook", "--project", project], {
    cwd: project,
    env: cleanEnv(project),
    input: JSON.stringify({
      session_id: "current",
      transcript_path: join(project, "missing.jsonl"),
      cwd: project,
      hook_event_name: "SessionStart",
      source: "startup",
    }),
  });
  assertExited(result, 0);
  assert.equal(result.stderr, "");
  assert.match(
    parseOnlyJsonLine(result.stdout).hookSpecificOutput.additionalContext,
    /^pm-skill强制约定/u,
  );
});
