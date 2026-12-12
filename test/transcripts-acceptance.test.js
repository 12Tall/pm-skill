import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const repositoryRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const transcriptsUrl = pathToFileURL(resolve(repositoryRoot, "src/transcripts.js")).href;
const monitorCli = resolve(repositoryRoot, "src/monitor-cli.js");

function workspace(t) {
  mkdirSync(tmpdir(), { recursive: true });
  const root = mkdtempSync(join(tmpdir(), "pm-transcripts-acceptance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const claudeCode = join(root, "claude-projects");
  const pi = join(root, "pi-sessions");
  mkdirSync(claudeCode, { recursive: true });
  mkdirSync(pi, { recursive: true });
  return { root, roots: { claudeCode, pi } };
}

function jsonl(path, rows, { truncated = null } = {}) {
  mkdirSync(resolve(path, ".."), { recursive: true });
  const complete = rows.map((row) => typeof row === "string" ? row : JSON.stringify(row));
  const suffix = truncated === null ? "\n" : `\n${truncated}`;
  writeFileSync(path, `${complete.join("\n")}${suffix}`);
  return path;
}

function claudeFile(roots, project = "project-a", session = "session-a") {
  return join(roots.claudeCode, project, `${session}.jsonl`);
}

function piFile(roots, project = "project-a", session = "session-a") {
  return join(roots.pi, project, `${session}.jsonl`);
}

function claudeUser({ ts, sessionId, cwd, text, sidechain = false }) {
  return {
    type: "user",
    timestamp: ts,
    sessionId,
    cwd,
    isSidechain: sidechain,
    message: { role: "user", content: text },
  };
}

function claudeAssistant({ ts, sessionId, cwd, calls, sidechain = false }) {
  return {
    type: "assistant",
    timestamp: ts,
    sessionId,
    cwd,
    isSidechain: sidechain,
    message: { content: calls },
  };
}

function claudeResult({ ts, sessionId, cwd, id, content, isError = false }) {
  return {
    type: "user",
    timestamp: ts,
    sessionId,
    cwd,
    isSidechain: false,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }],
    },
  };
}

function piSession({ id, ts, cwd }) {
  return { type: "session", id, timestamp: ts, cwd };
}

function piMessage(ts, role, content) {
  return { type: "message", timestamp: ts, message: { role, content } };
}

async function api() {
  return import(transcriptsUrl);
}

async function scan(roots, options = {}) {
  const { scanConversations } = await api();
  return scanConversations({ roots, ...options });
}

function cli(root, roots, args = []) {
  return spawnSync(process.execPath, [monitorCli, "conversations", ...args], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      HOME: root,
      PM_SKILL_CLAUDE_PROJECTS: roots.claudeCode,
      PM_SKILL_PI_SESSIONS: roots.pi,
    },
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function simpleClaudeTurn(roots, {
  projectDir = "fixture-project",
  sessionId = "claude-session",
  ts = "2026-12-12T10:00:00.000Z",
  text = "please inspect",
  project = "project-a",
} = {}) {
  const file = claudeFile(roots, project, sessionId);
  jsonl(file, [
    claudeUser({ ts, sessionId, cwd: projectDir, text }),
    claudeAssistant({
      ts,
      sessionId,
      cwd: projectDir,
      calls: [{ type: "tool_use", id: `${sessionId}-call`, name: "mcp__pm-skill__pm_brief", input: {} }],
    }),
  ]);
  return file;
}

test("T1 Claude Code joins MCP and CLI calls with their results into one turn", async (t) => {
  const { roots } = workspace(t);
  const cwd = "/work/example";
  const sessionId = "claude-t1";
  const file = claudeFile(roots, "encoded-project", sessionId);
  jsonl(file, [
    claudeUser({
      ts: "2026-12-12T10:00:00.000Z",
      sessionId,
      cwd,
      text: [{ type: "text", text: "Show the current brief" }],
      sidechain: true,
    }),
    claudeAssistant({
      ts: "2026-12-12T10:00:01.000Z",
      sessionId,
      cwd,
      sidechain: true,
      calls: [
        { type: "tool_use", id: "mcp-1", name: "mcp__pm-skill__pm_brief", input: { project: cwd } },
        { type: "text", text: "working" },
        {
          type: "tool_use",
          id: "bash-1",
          name: "Bash",
          input: { command: `node /opt/pm-skill/src/project-cli.js brief --project ${cwd}` },
        },
      ],
    }),
    claudeResult({
      ts: "2026-12-12T10:00:02.000Z",
      sessionId,
      cwd,
      id: "mcp-1",
      content: [{ type: "text", text: "MCP brief result" }],
    }),
    claudeResult({
      ts: "2026-12-12T10:00:03.000Z",
      sessionId,
      cwd,
      id: "bash-1",
      content: "CLI brief result",
    }),
  ]);

  const output = await scan(roots);
  assert.deepEqual(output.skipped, []);
  assert.equal(output.turns.length, 1);
  const [turn] = output.turns;
  assert.equal(turn.host, "claude-code");
  assert.equal(turn.sessionId, sessionId);
  assert.equal(turn.file, file);
  assert.equal(turn.project, cwd);
  assert.equal(turn.ts, "2026-12-12T10:00:01.000Z");
  assert.equal(turn.sidechain, true);
  assert.equal(turn.userText, "Show the current brief");
  assert.deepEqual(turn.calls.map(({ kind }) => kind), ["mcp", "cli"]);
  assert.deepEqual(turn.calls.map(({ tool }) => tool), ["mcp__pm-skill__pm_brief", "Bash"]);
  assert.match(turn.calls[0].input, /work\/example/);
  assert.equal(turn.calls[0].result, "MCP brief result");
  assert.equal(turn.calls[0].isError, false);
  assert.equal(turn.calls[1].result, "CLI brief result");
  assert.equal(turn.calls[1].isError, false);
});

test("T2 Claude Code recognizes only the pm-skill Skill invocation", async (t) => {
  const { roots } = workspace(t);
  const file = claudeFile(roots, "project", "claude-t2");
  jsonl(file, [
    claudeUser({
      ts: "2026-12-12T11:00:00.000Z",
      sessionId: "claude-t2",
      cwd: "/work/t2",
      text: "Load the project skill",
    }),
    claudeAssistant({
      ts: "2026-12-12T11:00:01.000Z",
      sessionId: "claude-t2",
      cwd: "/work/t2",
      calls: [
        { type: "tool_use", id: "other", name: "Skill", input: { skill: "another-skill" } },
        { type: "tool_use", id: "pm", name: "Skill", input: { skill: "pm-skill" } },
      ],
    }),
  ]);

  const { turns } = await scan(roots);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].file, file);
  assert.deepEqual(turns[0].calls.map(({ kind }) => kind), ["skill"]);
  assert.deepEqual(turns[0].calls.map(({ tool }) => tool), ["Skill"]);
});

test("T3 unrelated calls produce no turns", async (t) => {
  const { roots } = workspace(t);
  jsonl(claudeFile(roots, "project", "claude-t3"), [
    claudeUser({
      ts: "2026-12-12T12:00:00.000Z",
      sessionId: "claude-t3",
      cwd: "/work/t3",
      text: "List files",
    }),
    claudeAssistant({
      ts: "2026-12-12T12:00:01.000Z",
      sessionId: "claude-t3",
      cwd: "/work/t3",
      calls: [
        { type: "tool_use", id: "readme", name: "Read", input: { file_path: "/work/t3/README.md" } },
        { type: "tool_use", id: "echo", name: "Bash", input: { command: "echo unrelated" } },
      ],
    }),
  ]);
  jsonl(piFile(roots, "project", "pi-t3"), [
    piSession({ id: "pi-t3", ts: "2026-12-12T12:10:00.000Z", cwd: "/work/t3-pi" }),
    piMessage("2026-12-12T12:10:01.000Z", "assistant", [
      { type: "toolCall", id: "readme", name: "read", arguments: { path: "/work/t3-pi/README.md" } },
    ]),
  ]);

  assert.deepEqual(await scan(roots), { turns: [], skipped: [], total: 0 });
});

test("T4 pi recognizes CLI and SKILL.md reads and uses the session cwd", async (t) => {
  const { roots } = workspace(t);
  const file = piFile(roots, "project", "pi-t4");
  jsonl(file, [
    piSession({ id: "pi-t4", ts: "2026-12-12T13:00:00.000Z", cwd: "/work/pi-project" }),
    piMessage("2026-12-12T13:00:01.000Z", "user", [{ type: "text", text: "Install and load it" }]),
    piMessage("2026-12-12T13:00:02.000Z", "assistant", [
      {
        type: "toolCall",
        id: "pi-bash",
        name: "bash",
        arguments: { command: "node /opt/pm-skill/scripts/install.js --help" },
      },
      {
        type: "toolCall",
        id: "pi-read",
        name: "read",
        arguments: { path: "/opt/pm-skill/SKILL.md" },
      },
    ]),
    piMessage("2026-12-12T13:00:03.000Z", "toolResult", [
      { type: "text", text: "install help" },
    ]),
    {
      type: "message",
      timestamp: "2026-12-12T13:00:04.000Z",
      message: {
        role: "toolResult",
        toolCallId: "pi-read",
        toolName: "read",
        content: [{ type: "text", text: "skill contents" }],
        isError: false,
      },
    },
  ].map((row) => {
    if (row?.message?.role === "toolResult" && row.message.toolCallId === undefined) {
      row.message.toolCallId = "pi-bash";
      row.message.toolName = "bash";
      row.message.isError = false;
    }
    return row;
  }));

  const { turns, skipped } = await scan(roots);
  assert.deepEqual(skipped, []);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].host, "pi");
  assert.equal(turns[0].sessionId, "pi-t4");
  assert.equal(turns[0].file, file);
  assert.equal(turns[0].project, "/work/pi-project");
  assert.equal(turns[0].userText, "Install and load it");
  assert.deepEqual(turns[0].calls.map(({ kind }) => kind), ["cli", "skill"]);
  assert.deepEqual(turns[0].calls.map(({ result }) => result), ["install help", "skill contents"]);
});

test("T5 malformed and truncated lines are ignored and oversized files are reported", async (t) => {
  const { roots } = workspace(t);
  const good = claudeFile(roots, "project", "recoverable");
  jsonl(good, [
    "not-json",
    claudeUser({
      ts: "2026-12-12T14:00:00.000Z",
      sessionId: "recoverable",
      cwd: "/work/recoverable",
      text: "Continue after damage",
    }),
    "{bad json}",
    claudeAssistant({
      ts: "2026-12-12T14:00:01.000Z",
      sessionId: "recoverable",
      cwd: "/work/recoverable",
      calls: [{ type: "tool_use", id: "ok", name: "mcp__pm-skill__pm_tree", input: {} }],
    }),
  ], { truncated: "{\"type\":\"assistant\"" });
  const oversized = claudeFile(roots, "project", "oversized");
  writeFileSync(oversized, "x".repeat(1025));

  const { turns, skipped } = await scan(roots, { maxFileBytes: 1024 });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].file, good);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].file, oversized);
  assert.match(skipped[0].reason, /size|large|limit|1024/i);
});

test("T6 secrets are redacted and long results are bounded to 2048 UTF-8 bytes", async (t) => {
  const { roots } = workspace(t);
  const token = "ghp_12345678901234567890";
  jsonl(claudeFile(roots, "project", "claude-t6"), [
    claudeUser({
      ts: "2026-12-12T15:00:00.000Z",
      sessionId: "claude-t6",
      cwd: "/work/t6",
      text: `Use ${token}`,
    }),
    claudeAssistant({
      ts: "2026-12-12T15:00:01.000Z",
      sessionId: "claude-t6",
      cwd: "/work/t6",
      calls: [{
        type: "tool_use",
        id: "secret-call",
        name: "mcp__pm-skill__pm_brief",
        input: { token, project: "/work/t6" },
      }],
    }),
    claudeResult({
      ts: "2026-12-12T15:00:02.000Z",
      sessionId: "claude-t6",
      cwd: "/work/t6",
      id: "secret-call",
      content: "界".repeat(2000),
    }),
  ]);

  const { turns } = await scan(roots);
  const [turn] = turns;
  assert.equal(turn.userText.includes(token), false);
  assert.match(turn.userText, /\[REDACTED\]/);
  assert.equal(turn.calls[0].input.includes(token), false);
  assert.match(turn.calls[0].input, /\[REDACTED\]/);
  assert.ok(Buffer.byteLength(turn.calls[0].result, "utf8") <= 2048);
});

test("T7 limit, since, and CLI host filters apply after newest-first sorting", async (t) => {
  const { root, roots } = workspace(t);
  simpleClaudeTurn(roots, {
    sessionId: "old",
    ts: "2026-12-10T10:00:00.000Z",
    text: "old",
    project: "old-project",
  });
  simpleClaudeTurn(roots, {
    sessionId: "middle",
    ts: "2026-12-11T10:00:00.000Z",
    text: "middle",
    project: "middle-project",
  });
  const newest = piFile(roots, "new-project", "new");
  jsonl(newest, [
    piSession({ id: "new", ts: "2026-12-12T00:00:00.000Z", cwd: "/work/new" }),
    piMessage("2026-12-12T10:00:00.000Z", "user", [{ type: "text", text: "new" }]),
    piMessage("2026-12-12T10:00:01.000Z", "assistant", [{
      type: "toolCall",
      id: "new-call",
      name: "pm-skill-brief",
      arguments: {},
    }]),
  ]);

  const all = await scan(roots);
  assert.deepEqual(all.turns.map(({ sessionId }) => sessionId), ["new", "middle", "old"]);
  const limited = await scan(roots, { limit: 2 });
  assert.deepEqual(limited.turns.map(({ sessionId }) => sessionId), ["new", "middle"]);
  const recent = await scan(roots, { since: "2026-12-11T10:00:01.000Z" });
  assert.deepEqual(recent.turns.map(({ sessionId }) => sessionId), ["new"]);

  const piOnly = cli(root, roots, ["--host", "pi"]);
  assert.equal(piOnly.status, 0, piOnly.stderr);
  assert.deepEqual(JSON.parse(piOnly.stdout).turns.map(({ sessionId }) => sessionId), ["new"]);
});

test("T8 symlinked session files are not read", async (t) => {
  const { root, roots } = workspace(t);
  const outside = join(root, "outside.jsonl");
  jsonl(outside, [
    claudeUser({
      ts: "2026-12-12T16:00:00.000Z",
      sessionId: "linked",
      cwd: "/work/linked",
      text: "do not follow",
    }),
    claudeAssistant({
      ts: "2026-12-12T16:00:01.000Z",
      sessionId: "linked",
      cwd: "/work/linked",
      calls: [{ type: "tool_use", id: "linked-call", name: "mcp__pm-skill__pm_brief", input: {} }],
    }),
  ]);
  const linked = claudeFile(roots, "project", "linked");
  mkdirSync(resolve(linked, ".."), { recursive: true });
  symlinkSync(outside, linked);

  assert.deepEqual(await scan(roots), { turns: [], skipped: [], total: 0 });
});

test("T9 CLI honors absolute overrides and prints the same host-filtered turns as the API", async (t) => {
  const { root, roots } = workspace(t);
  simpleClaudeTurn(roots, {
    sessionId: "cli-claude",
    ts: "2026-12-12T17:00:00.000Z",
    text: "claude",
  });
  jsonl(piFile(roots, "project", "cli-pi"), [
    piSession({ id: "cli-pi", ts: "2026-12-12T17:10:00.000Z", cwd: "/work/cli-pi" }),
    piMessage("2026-12-12T17:10:01.000Z", "user", [{ type: "text", text: "pi" }]),
    piMessage("2026-12-12T17:10:02.000Z", "assistant", [{
      type: "toolCall",
      id: "cli-pi-call",
      name: "pm_skill_brief",
      arguments: { project: "/work/cli-pi" },
    }]),
  ]);

  const { transcriptRoots, scanConversations } = await api();
  assert.deepEqual(
    transcriptRoots({
      env: {
        PM_SKILL_CLAUDE_PROJECTS: roots.claudeCode,
        PM_SKILL_PI_SESSIONS: roots.pi,
      },
      home: join(root, "unused-home"),
    }),
    roots,
  );
  assert.deepEqual(
    transcriptRoots({
      env: {
        PM_SKILL_CLAUDE_PROJECTS: "relative-claude",
        PM_SKILL_PI_SESSIONS: "relative-pi",
      },
      home: join(root, "safe-home"),
    }),
    {
      claudeCode: join(root, "safe-home", ".claude/projects"),
      pi: join(root, "safe-home", ".pi/agent/sessions"),
    },
  );

  const expected = await scanConversations({ roots });
  const result = cli(root, roots);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.ok(result.stdout.endsWith("\n"));
  assert.deepEqual(JSON.parse(result.stdout), expected);

  const piOnly = cli(root, roots, ["--host", "pi"]);
  assert.equal(piOnly.status, 0, piOnly.stderr);
  assert.deepEqual(JSON.parse(piOnly.stdout).turns.map(({ host }) => host), ["pi"]);

  const claudeOnly = cli(root, roots, ["--host", "claude-code"]);
  assert.equal(claudeOnly.status, 0, claudeOnly.stderr);
  assert.deepEqual(JSON.parse(claudeOnly.stdout).turns.map(({ host }) => host), ["claude-code"]);

  assert.equal(basename(expected.turns[0].file), "cli-pi.jsonl");
  assert.equal(readFileSync(expected.turns[0].file, "utf8").includes("cli-pi-call"), true);
});
