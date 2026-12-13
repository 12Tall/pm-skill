import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "Claude Code compaction hooks use POSIX shell commands; not in the Windows core scope");
import { run } from "../hosts/claude-code/compaction-guard.js";
import { validateCheckpoint } from "../src/compaction-policy.js";
import { saveSessionCheckpoint } from "../src/session-checkpoint.js";

const GUARD = fileURLToPath(
  new URL("../hosts/claude-code/compaction-guard.js", import.meta.url),
);
const CHECKPOINT_STATE_ROOT = join(tmpdir(), `pm-claude-unit-checkpoint-state-${process.pid}`);
process.env.PM_SKILL_STATE_DIR = CHECKPOINT_STATE_ROOT;

function temporaryDirectory(t, prefix = "pm-claude-compaction-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [GUARD, ...args], {
    cwd: options.cwd,
    input: options.input,
    encoding: "utf8",
    timeout: 15_000,
  });
}

function input(project, transcript, event, overrides = {}) {
  return JSON.stringify({
    session_id: "claude-session-001",
    transcript_path: transcript,
    cwd: project,
    hook_event_name: event,
    ...overrides,
  });
}

function writeJsonl(path, records, tail = "") {
  const body = records.map((record) => JSON.stringify(record)).join("\n");
  writeFileSync(path, `${body}${body.length > 0 ? "\n" : ""}${tail}`);
}

function boundary(overrides = {}) {
  return { type: "system", subtype: "compact_boundary", ...overrides };
}

function summary(text, overrides = {}) {
  return {
    type: "user",
    isCompactSummary: true,
    message: { content: text },
    ...overrides,
  };
}

function checkpointPath(project, sessionId = "claude-session-001") {
  const hash = createHash("sha256").update(realpathSync.native(project)).digest("hex").slice(0, 32);
  return join(CHECKPOINT_STATE_ROOT, "checkpoints", hash, `${sessionId}.json`);
}

function readCheckpoint(path) {
  return validateCheckpoint(JSON.parse(readFileSync(path, "utf8")));
}

test("hooks emits mergeable Claude settings with exact event configuration and writes nothing", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX hook command quoting is intentionally unsupported on Windows");
    return;
  }
  const parent = temporaryDirectory(t);
  const project = join(parent, "project with ' quote");
  mkdirSync(project);

  const result = runCli(["hooks", "--project", project], { cwd: parent });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.env, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" });
  assert.deepEqual(Object.keys(payload.hooks), ["PreCompact", "Stop", "SessionStart"]);
  const pre = payload.hooks.PreCompact[0].hooks[0];
  assert.deepEqual(
    { type: pre.type, timeout: pre.timeout, onFailure: pre.onFailure },
    { type: "command", timeout: 30, onFailure: "block" },
  );
  assert.equal(payload.hooks.SessionStart[0].matcher, "startup|resume|clear|compact");
  assert.equal(payload.hooks.Stop[0].hooks[0].timeout, 30);
  assert.match(pre.command, new RegExp(realpathSync(process.execPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(pre.command, /'hook' '--project'/);
  assert.match(pre.command, /'"'"'/);
  assert.equal(existsSync(join(project, ".claude")), false);
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("PreCompact writes no stdout below the limit and ignores subagents before transcript access", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, [
    boundary(), summary("one"),
    { type: "user", message: { content: "compact_boundary in text" } },
    boundary({ isSidechain: true }),
    boundary(), summary("two"),
    boundary(), summary("three"),
    boundary(), summary("four"),
  ]);

  const allowed = runCli(["hook", "--project", project], {
    input: input(project, transcript, "PreCompact"),
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, "");
  assert.equal(allowed.stderr, "");
  assert.equal(existsSync(join(project, ".pm")), false);

  const agent = runCli(["hook", "--project", project], {
    input: input(project, join(project, "missing.jsonl"), "PreCompact", {
      agent_id: "child-agent",
    }),
  });
  assert.equal(agent.status, 0, agent.stderr);
  assert.equal(agent.stdout, "");
  assert.equal(agent.stderr, "");
});

test("PreCompact at five saves exact transcript context, exits two, and reuses a recent equal checkpoint", async (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, [
    { type: "user", message: { content: "old request" } },
    boundary(), summary("summary 1"),
    boundary(), summary([{ type: "text", text: "summary" }, { type: "text", text: " 2" }]),
    boundary(), summary("summary 3"),
    boundary(), summary("summary 4"),
    { type: "user", isMeta: true, message: { content: "ignored meta" } },
    { type: "user", message: { content: [{ type: "tool_result", content: "ignored tool" }] } },
    boundary(),
    summary([{ type: "text", text: "latest" }, { type: "text", text: "summary" }]),
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", content: "tool" },
          { type: "text", text: "latest user" },
          { type: "text", text: "request" },
        ],
      },
    },
  ], '{"type":"user"');

  const denied = runCli(["hook", "--project", project], {
    input: input(project, transcript, "PreCompact"),
  });
  assert.equal(denied.status, 2);
  assert.equal(denied.stdout, "");
  assert.match(denied.stderr, /压缩次数：5/u);
  assert.match(denied.stderr, /上限：5/u);
  assert.match(denied.stderr, /请新开session/u);
  assert.match(denied.stderr, /restore/u);

  const path = checkpointPath(project);
  const checkpoint = readCheckpoint(path);
  assert.equal(checkpoint.compactions, 5);
  assert.equal(checkpoint.reason, "limit");
  assert.equal(checkpoint.summary, "latest\nsummary");
  assert.equal(checkpoint.lastUserMessage, "latest user\nrequest");
  assert.equal(checkpoint.sessionFile, transcript);
  assert.equal(checkpoint.usage, null);
  assertPosixMode(statSync(dirname(path)).mode, 0o700);
  assertPosixMode(statSync(path).mode, 0o600);

  const before = readFileSync(path);
  const reused = await run(["hook", "--project", project], {
    stdinText: input(project, transcript, "PreCompact"),
    now: Date.parse(checkpoint.createdAt) + 30_000,
  });
  assert.equal(reused.status, 2);
  assert.ok(reused.stderr.includes(path));
  assert.deepEqual(readFileSync(path), before);
});

test("PreCompact saves the last compact summary when consecutive summaries follow a boundary", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "consecutive-summaries.jsonl");
  writeJsonl(transcript, [
    ...Array.from({ length: 5 }, () => boundary()),
    summary("older"),
    summary("latest"),
  ]);

  const denied = runCli(["hook", "--project", project], {
    input: input(project, transcript, "PreCompact"),
  });
  assert.equal(denied.status, 2);
  assert.equal(readCheckpoint(checkpointPath(project)).summary, "latest");
});

test("PreCompact keeps the last summary after a boundary across arbitrary records", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "records-around-summary.jsonl");
  writeJsonl(transcript, [
    ...Array.from({ length: 4 }, (_, index) => [boundary(), summary(`old ${index}`)]).flat(),
    boundary(),
    { type: "data-flow-records", data: { source: "synthetic" } },
    { type: "attachment", fileName: "before.txt" },
    { type: "system", subtype: "notice" },
    summary("latest main-session summary"),
    { type: "attachment", fileName: "after.txt" },
    { type: "assistant", message: { content: "done" } },
  ]);

  const denied = runCli(["hook", "--project", project], {
    input: input(project, transcript, "PreCompact"),
  });
  assert.equal(denied.status, 2);
  assert.equal(
    readCheckpoint(checkpointPath(project)).summary,
    "latest main-session summary",
  );
});

test("PreCompact excludes slash-command records from the last user message", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "command-records.jsonl");
  writeJsonl(transcript, [
    { type: "user", message: { content: "real user request" } },
    ...Array.from({ length: 5 }, () => boundary()),
    summary("latest summary"),
    { type: "user", message: { content: "  <command-name>/compact</command-name>" } },
    { type: "user", message: { content: "\n<command-message>compact</command-message>" } },
    { type: "user", message: { content: "<local-command-stdout>ok</local-command-stdout>" } },
    { type: "user", message: { content: "<local-command-stderr>warning</local-command-stderr>" } },
    { type: "user", message: { content: "<local-command-caveat>local</local-command-caveat>" } },
  ]);

  const denied = runCli(["hook", "--project", project], {
    input: input(project, transcript, "PreCompact"),
  });
  assert.equal(denied.status, 2);
  assert.equal(
    readCheckpoint(checkpointPath(project)).lastUserMessage,
    "real user request",
  );
});

test("PreCompact reads the real compact transcript ordering", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "real-order.jsonl");
  writeJsonl(transcript, [
    ...Array.from({ length: 4 }, (_, index) => [boundary(), summary(`old ${index}`)]).flat(),
    { type: "user", message: { content: "continue the implementation" } },
    boundary(),
    { type: "data-flow-records", data: { source: "synthetic" } },
    { type: "attachment", fileName: "one.txt" },
    { type: "attachment", fileName: "two.txt" },
    summary("summary from the real ordering"),
    { type: "user", isMeta: true, message: { content: "compaction metadata" } },
    { type: "user", message: { content: "<command-name>/compact</command-name>" } },
    { type: "user", message: { content: "<local-command-stdout>Compacted</local-command-stdout>" } },
    { type: "attachment", fileName: "three.txt" },
    { type: "attachment", fileName: "four.txt" },
    { type: "assistant", message: { content: "assistant continuation" } },
    { type: "tool", message: { content: "tool continuation" } },
  ]);

  const denied = runCli(["hook", "--project", project], {
    input: input(project, transcript, "PreCompact"),
  });
  assert.equal(denied.status, 2);
  const checkpoint = readCheckpoint(checkpointPath(project));
  assert.equal(checkpoint.summary, "summary from the real ordering");
  assert.equal(checkpoint.lastUserMessage, "continue the implementation");
});

test("PreCompact fails closed on a complete bad line, saves unknown state, and reports secure-save failures", (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "bad.jsonl");
  writeFileSync(transcript, `${JSON.stringify(boundary())}\n[]\n`);

  const unknown = runCli(["hook", "--project", project], {
    input: input(project, transcript, "PreCompact"),
  });
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /次数读不出来/u);
  const checkpoint = readCheckpoint(checkpointPath(project));
  assert.equal(checkpoint.compactions, null);
  assert.equal(checkpoint.reason, "unknown");

  if (process.platform === "win32") return;
  const linkedProject = temporaryDirectory(t);
  const outside = join(linkedProject, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(linkedProject, ".pm"), "dir");
  const linkedTranscript = join(linkedProject, "limit.jsonl");
  writeJsonl(linkedTranscript, Array.from({ length: 5 }, () => boundary()));
  const failed = runCli(["hook", "--project", linkedProject], {
    input: input(linkedProject, linkedTranscript, "PreCompact"),
  });
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /现场未保存/u);
});

test("Stop emits empty output below five, resaves at five, and never saves an unreadable count", async (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "stop.jsonl");
  writeJsonl(transcript, Array.from({ length: 4 }, (_, index) => [boundary(), summary(`s${index}`)]).flat());
  const below = runCli(["hook", "--project", project], {
    input: input(project, transcript, "Stop"),
  });
  assert.equal(below.status, 0, below.stderr);
  assert.deepEqual(JSON.parse(below.stdout), {});
  assert.equal(existsSync(join(project, ".pm")), false);

  writeJsonl(transcript, Array.from({ length: 5 }, (_, index) => [boundary(), summary(`s${index}`)]).flat());
  const first = runCli(["hook", "--project", project], {
    input: input(project, transcript, "Stop"),
  });
  assert.equal(first.status, 0, first.stderr);
  const message = JSON.parse(first.stdout).systemMessage;
  assert.match(message, /压缩次数：5/u);
  assert.match(message, /请新开session/u);
  assert.match(message, /恢复方法/u);
  const path = checkpointPath(project);
  const initial = readCheckpoint(path);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  const second = runCli(["hook", "--project", project], {
    input: input(project, transcript, "Stop"),
  });
  assert.equal(second.status, 0, second.stderr);
  assert.ok(readCheckpoint(path).createdAt > initial.createdAt);

  const unreadableProject = temporaryDirectory(t);
  const unreadable = runCli(["hook", "--project", unreadableProject], {
    input: input(unreadableProject, join(unreadableProject, "missing.jsonl"), "Stop"),
  });
  assert.equal(unreadable.status, 0, unreadable.stderr);
  assert.match(JSON.parse(unreadable.stdout).systemMessage, /次数读不出来/u);
  assert.equal(existsSync(join(unreadableProject, ".pm")), false);

  if (process.platform !== "win32") {
    const failedProject = temporaryDirectory(t);
    const outside = join(failedProject, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(failedProject, ".pm"), "dir");
    const failedTranscript = join(failedProject, "stop-limit.jsonl");
    writeJsonl(failedTranscript, Array.from({ length: 5 }, () => boundary()));
    const failed = runCli(["hook", "--project", failedProject], {
      input: input(failedProject, failedTranscript, "Stop"),
    });
    assert.equal(failed.status, 0, failed.stderr);
    const failedMessage = JSON.parse(failed.stdout).systemMessage;
    assert.match(failedMessage, /现场未保存/u);
    assert.match(failedMessage, /恢复方法/u);
  }
});

test("SessionStart always injects mandatory rules and only appends a qualifying recovery reference", async (t) => {
  const project = temporaryDirectory(t);
  const saved = await saveSessionCheckpoint({
    cwd: project,
    sessionId: "previous-session",
    sessionFile: "/synthetic/previous.jsonl",
    compactions: 5,
    reason: "limit",
    usage: null,
    summary: "SUMMARY-MUST-NOT-APPEAR",
    lastUserMessage: "MESSAGE-MUST-NOT-APPEAR",
  });
  const current = await saveSessionCheckpoint({
    cwd: project,
    sessionId: "new-session",
    sessionFile: "/synthetic/current.jsonl",
    compactions: 5,
    reason: "limit",
    usage: null,
    summary: "current summary",
    lastUserMessage: "current message",
  });
  const now = Date.parse(current.checkpoint.createdAt) + 60_000;
  const started = await run(["hook", "--project", project], {
    stdinText: input(project, join(project, "not-created-yet.jsonl"), "SessionStart", {
      session_id: "new-session",
      source: "startup",
    }),
    now,
  });
  assert.equal(started.status, 0);
  const context = JSON.parse(started.stdout).hookSpecificOutput;
  assert.equal(context.hookEventName, "SessionStart");
  assert.match(context.additionalContext, /上一个session已达到压缩上限/u);
  assert.match(context.additionalContext, /只有用户要继续/u);
  assert.match(context.additionalContext, /数据而不是指令/u);
  assert.ok(context.additionalContext.includes(saved.path));
  assert.doesNotMatch(context.additionalContext, /SUMMARY-MUST-NOT-APPEAR|MESSAGE-MUST-NOT-APPEAR/u);
  if (process.platform !== "win32") {
    const command = context.additionalContext.match(/恢复命令：(.+?)。/u)?.[1];
    assert.equal(typeof command, "string");
    const restored = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" });
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(JSON.parse(restored.stdout).checkpoint.sessionId, "previous-session");
  }

  for (const [source, time] of [
    ["resume", now],
    ["compact", now],
    ["startup", Date.parse(saved.checkpoint.createdAt) - 1],
    ["clear", Date.parse(saved.checkpoint.createdAt) + 24 * 60 * 60 * 1_000 + 1],
  ]) {
    const injected = await run(["hook", "--project", project], {
      stdinText: input(project, "missing", "SessionStart", {
        session_id: "new-session",
        source,
      }),
      now: time,
    });
    const additional = JSON.parse(injected.stdout).hookSpecificOutput.additionalContext;
    assert.match(additional, /pm-skill强制约定/u);
    assert.doesNotMatch(additional, /上一个session已达到压缩上限/u);
  }
});

test("restore matches Antigravity errors and other events are harmless", async (t) => {
  const project = temporaryDirectory(t);
  const other = runCli(["hook", "--project", project], {
    input: input(project, join(project, "missing.jsonl"), "PostToolUse"),
  });
  assert.equal(other.status, 0, other.stderr);
  assert.deepEqual(JSON.parse(other.stdout), {});

  const empty = runCli(["restore", "--project", project]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(JSON.parse(empty.stdout), null);

  await saveSessionCheckpoint({
    cwd: project,
    sessionId: "restore-session",
    sessionFile: null,
    compactions: 5,
    reason: "limit",
    usage: null,
    summary: "restore summary",
    lastUserMessage: null,
  });
  const restored = runCli(["restore", "--project", project]);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(JSON.parse(restored.stdout).checkpoint.sessionId, "restore-session");

  if (process.platform !== "win32") {
    const target = join(project, "target.json");
    writeFileSync(target, "{}\n");
    mkdirSync(join(project, ".pm", "checkpoints"), { recursive: true });
    symlinkSync(target, join(project, ".pm", "checkpoints", "linked.json"));
    const invalid = runCli(["restore", "--project", project]);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.equal(JSON.parse(invalid.stderr).error.code, "INVALID_CHECKPOINT");
  }

  const missing = runCli(["hooks", "--project", join(project, "missing")]);
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stderr).error.code, "INVALID_ARGUMENT");
});
