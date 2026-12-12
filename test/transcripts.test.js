import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { scanConversations, transcriptRoots } from "../src/transcripts.js";

const cliPath = fileURLToPath(new URL("../src/monitor-cli.js", import.meta.url));

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "pm-transcripts-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function sessionFile(root, project, name, records) {
  const directory = join(root, project);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, name);
  writeFileSync(file, records.map((record) => (
    typeof record === "string" ? record : JSON.stringify(record)
  )).join("\n") + "\n");
  return file;
}

function rootsAt(base) {
  return {
    claudeCode: join(base, "claude"),
    pi: join(base, "pi"),
  };
}

test("transcriptRoots accepts only absolute overrides", () => {
  const home = "/tmp/synthetic-home";
  assert.deepEqual(transcriptRoots({
    home,
    env: {
      PM_SKILL_CLAUDE_PROJECTS: "/fixtures/claude",
      PM_SKILL_PI_SESSIONS: "relative/pi",
    },
  }), {
    claudeCode: "/fixtures/claude",
    pi: join(home, ".pi", "agent", "sessions"),
  });
});

test("Claude calls form one turn and join tool results", async (t) => {
  const roots = rootsAt(temporaryDirectory(t));
  const token = "ghp_123456789012345678901234567890";
  sessionFile(roots.claudeCode, "project-a", "session.jsonl", [
    { type: "user", timestamp: "2026-12-12T10:00:00Z", sessionId: "c1", cwd: "/work/a", isSidechain: false,
      message: { role: "user", content: `inspect ${token}` } },
    { type: "assistant", timestamp: "2026-12-12T10:01:00Z", sessionId: "c1", cwd: "/work/a", isSidechain: false,
      message: { content: [
        { type: "tool_use", id: "m1", name: "mcp__pm-skill__pm_brief", input: { token } },
        { type: "tool_use", id: "b1", name: "Bash", input: { command: "/opt/pm-skill/src/project-cli.js brief" } },
      ] } },
    { type: "user", timestamp: "2026-12-12T10:02:00Z", sessionId: "c1", cwd: "/work/a", isSidechain: false,
      message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "m1", content: "brief-result", is_error: false },
        { type: "tool_result", tool_use_id: "b1", content: [{ type: "text", text: "x".repeat(3000) }], is_error: true },
      ] } },
  ]);

  const { turns, skipped } = await scanConversations({ roots });
  assert.deepEqual(skipped, []);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].project, "/work/a");
  assert.equal(turns[0].userText, "inspect [REDACTED]");
  assert.deepEqual(turns[0].calls.map(({ kind }) => kind), ["mcp", "cli"]);
  assert.match(turns[0].calls[0].input, /\[REDACTED\]/u);
  assert.equal(turns[0].calls[0].result, "brief-result");
  assert.equal(turns[0].calls[1].isError, true);
  assert.ok(Buffer.byteLength(turns[0].calls[1].result, "utf8") <= 2048);
});

test("Claude Skill detection ignores other skills and unrelated tools", async (t) => {
  const roots = rootsAt(temporaryDirectory(t));
  sessionFile(roots.claudeCode, "project", "skill.jsonl", [
    { type: "user", timestamp: "2026-12-12T09:00:00Z", sessionId: "c2", cwd: "/work/b", message: { content: "load" } },
    { type: "assistant", timestamp: "2026-12-12T09:01:00Z", sessionId: "c2", cwd: "/work/b", message: { content: [
      { type: "tool_use", id: "s1", name: "Skill", input: { skill: "pm-skill" } },
      { type: "tool_use", id: "s2", name: "Skill", input: { skill: "other" } },
      { type: "tool_use", id: "x1", name: "Read", input: { file: "README.md" } },
    ] } },
  ]);
  const { turns } = await scanConversations({ roots });
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].calls.map(({ kind }) => kind), ["skill"]);
});

test("pi calls use session metadata and preserve call kinds", async (t) => {
  const roots = rootsAt(temporaryDirectory(t));
  sessionFile(roots.pi, "project", "pi.jsonl", [
    { type: "session", id: "p1", timestamp: "2026-12-12T08:00:00Z", cwd: "/work/pi" },
    { type: "message", timestamp: "2026-12-12T08:01:00Z", message: { role: "user", content: [{ type: "text", text: "install" }] } },
    { type: "message", timestamp: "2026-12-12T08:02:00Z", message: { role: "assistant", content: [
      { type: "toolCall", id: "p-bash", name: "bash", arguments: { command: "node /opt/pm-skill/scripts/install.js" } },
      { type: "toolCall", id: "p-read", name: "read", arguments: { path: "/opt/pm-skill/SKILL.md" } },
      { type: "toolCall", id: "p-other", name: "read", arguments: { path: "/tmp/other" } },
    ] } },
    { type: "message", timestamp: "2026-12-12T08:03:00Z", message: { role: "toolResult", toolCallId: "p-bash", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false } },
  ]);
  const { turns } = await scanConversations({ roots });
  assert.equal(turns[0].sessionId, "p1");
  assert.equal(turns[0].project, "/work/pi");
  assert.equal(turns[0].sidechain, false);
  assert.deepEqual(turns[0].calls.map(({ kind }) => kind), ["cli", "skill"]);
  assert.equal(turns[0].calls[0].result, "ok");
});

test("malformed lines are ignored while oversized and symlink files are not read", async (t) => {
  const base = temporaryDirectory(t);
  const roots = rootsAt(base);
  const valid = sessionFile(roots.pi, "project", "valid.jsonl", [
    "not-json",
    { type: "session", id: "p2", cwd: "/work/pi2" },
    { type: "message", timestamp: "2026-12-12T07:00:00Z", message: { role: "assistant", content: [
      { type: "toolCall", id: "m", name: "pm_skill_brief", arguments: {} },
    ] } },
    "{truncated",
  ]);
  const oversized = sessionFile(roots.pi, "project", "large.jsonl", ["x".repeat(5000)]);
  symlinkSync(valid, join(roots.pi, "project", "linked.jsonl"));

  const { turns, skipped } = await scanConversations({ roots, maxFileBytes: 1000 });
  assert.equal(turns.length, 1);
  assert.deepEqual(skipped, [{ file: oversized, reason: "oversized" }]);
});

test("sorting, since, limit, and CLI host filtering use only synthetic roots", async (t) => {
  const roots = rootsAt(temporaryDirectory(t));
  sessionFile(roots.claudeCode, "project", "old.jsonl", [
    { type: "user", message: { content: "old" } },
    { type: "assistant", timestamp: "2026-12-10T00:00:00Z", sessionId: "old", cwd: "/old", message: { content: [
      { type: "tool_use", id: "o", name: "mcp__pm-skill__pm_tree", input: {} },
    ] } },
  ]);
  sessionFile(roots.pi, "project", "new.jsonl", [
    { type: "session", id: "new", cwd: "/new" },
    { type: "message", timestamp: "2026-12-12T00:00:00Z", message: { role: "assistant", content: [
      { type: "toolCall", id: "n", name: "pm-skill-tree", arguments: {} },
    ] } },
  ]);

  const result = await scanConversations({ roots, since: "2026-12-11T00:00:00Z", limit: 1 });
  assert.deepEqual(result.turns.map(({ sessionId }) => sessionId), ["new"]);

  const cli = spawnSync(process.execPath, [cliPath, "conversations", "--host", "claude-code"], {
    encoding: "utf8",
    env: {
      ...process.env,
      PM_SKILL_CLAUDE_PROJECTS: roots.claudeCode,
      PM_SKILL_PI_SESSIONS: roots.pi,
    },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stderr, "");
  const payload = JSON.parse(cli.stdout);
  assert.deepEqual(payload.turns.map(({ host }) => host), ["claude-code"]);
});

test("monitor CLI help and errors are structured", () => {
  const help = spawnSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.equal(JSON.parse(help.stdout).commands.conversations,
    "conversations [--limit N] [--since ISO] [--host claude-code|pi]");

  const failure = spawnSync(process.execPath, [cliPath, "conversations", "--host", "secret"], {
    encoding: "utf8",
  });
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, "");
  assert.equal(JSON.parse(failure.stderr).error.code, "INVALID_ARGUMENT");
  assert.equal(failure.stderr.includes("secret"), false);
});

test("ignored Claude record types do not change turn metadata", async (t) => {
  const roots = rootsAt(temporaryDirectory(t));
  sessionFile(roots.claudeCode, "project", "meta.jsonl", [
    { type: "user", timestamp: "2026-12-12T08:00:00Z", sessionId: "c3", cwd: "/work/c", isSidechain: false,
      message: { content: "go" } },
    { type: "summary", sessionId: "evil", cwd: "/evil", isSidechain: true, summary: "x" },
    { type: "system", sessionId: "evil2", cwd: "/evil2", isSidechain: true },
    { type: "assistant", timestamp: "2026-12-12T08:01:00Z", message: { content: [
      { type: "tool_use", id: "m9", name: "mcp__pm-skill__pm_tree", input: {} },
    ] } },
  ]);
  const { turns } = await scanConversations({ roots });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].sessionId, "c3");
  assert.equal(turns[0].project, "/work/c");
  assert.equal(turns[0].sidechain, false);
});

test("a file with many turns is appended without argument spreading", async (t) => {
  const roots = rootsAt(temporaryDirectory(t));
  const records = [];
  for (let index = 0; index < 1200; index += 1) {
    const ts = new Date(Date.UTC(2026, 11, 1) + index * 1000).toISOString();
    records.push({ type: "user", timestamp: ts, sessionId: "many", cwd: "/work/m", message: { content: `q${index}` } });
    records.push({ type: "assistant", timestamp: ts, sessionId: "many", cwd: "/work/m", message: { content: [
      { type: "tool_use", id: `t${index}`, name: "mcp__pm-skill__pm_brief", input: {} },
    ] } });
  }
  sessionFile(roots.claudeCode, "project", "many.jsonl", records);
  const original = Array.prototype.push;
  // Emulate V8's argument-count limit at a small size so the test stays fast.
  Array.prototype.push = function guardedPush(...items) {
    if (items.length > 1000) throw new RangeError("Maximum call stack size exceeded");
    return original.apply(this, items);
  };
  let result;
  try {
    result = await scanConversations({ roots, limit: 5000 });
  } finally {
    Array.prototype.push = original;
  }
  assert.equal(result.turns.length, 1200);
  assert.deepEqual(result.skipped, []);
});

test("with since, files last modified before it are skipped without reading", async (t) => {
  const { utimesSync } = await import("node:fs");
  const roots = rootsAt(temporaryDirectory(t));
  const file = sessionFile(roots.claudeCode, "project", "old.jsonl", [
    { type: "user", timestamp: "2026-12-12T10:00:00Z", sessionId: "o1", cwd: "/work/o", message: { content: "x" } },
    { type: "assistant", timestamp: "2026-12-12T10:00:01Z", sessionId: "o1", cwd: "/work/o", message: { content: [
      { type: "tool_use", id: "o1", name: "mcp__pm-skill__pm_brief", input: {} },
    ] } },
  ]);
  const old = new Date("2020-01-01T00:00:00Z");
  utimesSync(file, old, old);
  assert.equal((await scanConversations({ roots })).turns.length, 1);
  const result = await scanConversations({ roots, since: "2025-01-01T00:00:00Z" });
  assert.deepEqual(result.turns, []);
  assert.deepEqual(result.skipped, []);
});
