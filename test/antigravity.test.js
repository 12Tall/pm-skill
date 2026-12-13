import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "Antigravity compaction hooks are not supported on Windows by design");
import { run } from "../hosts/antigravity/compaction-guard.js";
import { validateCheckpoint } from "../src/compaction-policy.js";
import {
  latestSessionCheckpoint,
  saveSessionCheckpoint,
} from "../src/session-checkpoint.js";

const GUARD = fileURLToPath(
  new URL("../hosts/antigravity/compaction-guard.js", import.meta.url),
);
const CHECKPOINT_STATE_ROOT = join(tmpdir(), `pm-antigravity-unit-state-${process.pid}`);
process.env.PM_SKILL_STATE_DIR = CHECKPOINT_STATE_ROOT;

function checkpointPath(project, sessionId = "session-a") {
  const hash = createHash("sha256").update(realpathSync.native(project)).digest("hex").slice(0, 32);
  return join(CHECKPOINT_STATE_ROOT, "checkpoints", hash, `${sessionId}.json`);
}

function temporaryDirectory(t, prefix = "pm-antigravity-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function checkpoint(conversationId, content, overrides = {}) {
  return {
    conversationId,
    type: "CHECKPOINT",
    status: "DONE",
    content,
    ...overrides,
  };
}

function writeJsonl(path, records, { finalNewline = true } = {}) {
  const text = records
    .map((record) => (typeof record === "string" ? record : JSON.stringify(record)))
    .join("\n");
  writeFileSync(path, `${text}${finalNewline ? "\n" : ""}`);
}

function hookInput(conversationId, transcriptPath, overrides = {}) {
  return JSON.stringify({
    conversationId,
    transcriptPath,
    hookEventName: "PreInvocation",
    lastUserInput: "continue the synthetic task",
    ...overrides,
  });
}

function messageOf(decision) {
  return decision.injectSteps[0].errorMessage.userMessage;
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [GUARD, ...args], {
    encoding: "utf8",
    input: options.input,
  });
}

test("shared session checkpoints truncate input, round-trip, and exclude the current session", async (t) => {
  const project = temporaryDirectory(t);
  const saved = await saveSessionCheckpoint({
    cwd: project,
    sessionId: "session-a",
    sessionFile: "/tmp/session-a.jsonl",
    compactions: 5,
    reason: "limit",
    usage: null,
    summary: "s".repeat(32_001),
    lastUserMessage: "u".repeat(4_001),
  });
  assert.equal(saved.checkpoint.summary.length, 32_000);
  assert.equal(saved.checkpoint.lastUserMessage.length, 4_000);
  assert.deepEqual(await latestSessionCheckpoint(project, "session-a"), null);
  assert.deepEqual(await latestSessionCheckpoint(project, null), saved);
  assertPosixMode(lstatSync(saved.path).mode, 0o600);
});

test("hooks prints a mergeable hook object with canonical shell-quoted absolute paths and writes nothing", async (t) => {
  const parent = temporaryDirectory(t);
  const project = join(parent, "project with ' quote");
  mkdirSync(project);
  const before = existsSync(join(project, ".agents"));
  const payload = await run(["hooks", "--project", project]);
  assert.deepEqual(Object.keys(payload), ["pm-compaction-limit"]);
  const hook = payload["pm-compaction-limit"].PreInvocation[0];
  assert.equal(hook.type, "command");
  assert.equal(hook.timeout, 30);
  assert.match(hook.command, new RegExp(realpathSync(process.execPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(hook.command, /'hook' '--project'/);
  assert.match(hook.command, /'"'"'/);
  assert.equal(existsSync(join(project, ".agents")), before);
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("hook ignores other events and allows fewer than five matching completed checkpoints", async (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, [
    { type: "CHECKPOINT", status: "DONE", content: "one" },
    { conversationId: "session-a", type: "MESSAGE", content: "CHECKPOINT" },
    checkpoint("other-session", "other"),
    checkpoint("session-a", "pending", { status: "PENDING" }),
    checkpoint("session-a", "two", { status: undefined }),
  ]);

  assert.deepEqual(
    await run(["hook", "--project", project], {
      stdinText: hookInput("session-a", transcript, { hookEventName: "AfterInvocation" }),
    }),
    {},
  );
  const injected = await run(["hook", "--project", project], {
    stdinText: hookInput("session-a", transcript),
  });
  assert.match(
    injected.injectSteps[0].systemMessage.systemMessage,
    /^pm-skill强制约定/u,
  );
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("the next invocation after five checkpoints saves the latest summary and terminates", async (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(
    transcript,
    Array.from({ length: 5 }, (_, index) =>
      checkpoint("session-a", `summary-${index + 1}`),
    ),
  );

  const decision = await run(["hook", "--project", project], {
    stdinText: hookInput("session-a", transcript),
  });
  assert.equal(decision.terminationBehavior, "terminate");
  assert.match(messageOf(decision), /压缩次数：5/);
  assert.match(messageOf(decision), /上限：5/);
  assert.match(messageOf(decision), /请新开session/);
  assert.match(messageOf(decision), /restore/);

  const path = checkpointPath(project);
  const saved = validateCheckpoint(JSON.parse(readFileSync(path, "utf8")));
  assert.equal(saved.compactions, 5);
  assert.equal(saved.reason, "limit");
  assert.equal(saved.summary, "summary-5");
  assert.equal(saved.lastUserMessage, "continue the synthetic task");
  assert.equal(saved.sessionFile, transcript);
  assert.equal(saved.usage, null);
});

test("a valid non-object unterminated tail fails closed and saves unknown state", async (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeFileSync(transcript, "null");

  const decision = await run(["hook", "--project", project], {
    stdinText: hookInput("session-a", transcript),
  });
  assert.equal(decision.terminationBehavior, "terminate");
  assert.match(messageOf(decision), /次数读不出来/);
  const saved = validateCheckpoint(
    JSON.parse(readFileSync(checkpointPath(project), "utf8")),
  );
  assert.equal(saved.compactions, null);
  assert.equal(saved.reason, "unknown");
});

test("an invalid unterminated tail is ignored, but an invalid complete line fails closed and saves unknown state", async (t) => {
  const project = temporaryDirectory(t);
  const transcript = join(project, "session.jsonl");
  writeJsonl(transcript, [checkpoint("session-a", "one"), "{unfinished"], {
    finalNewline: false,
  });
  const injected = await run(["hook", "--project", project], {
    stdinText: hookInput("session-a", transcript),
  });
  assert.match(
    injected.injectSteps[0].systemMessage.systemMessage,
    /^pm-skill强制约定/u,
  );

  writeJsonl(transcript, [checkpoint("session-a", "one"), "not-json"]);
  const decision = await run(["hook", "--project", project], {
    stdinText: hookInput("session-a", transcript),
  });
  assert.equal(decision.terminationBehavior, "terminate");
  assert.match(messageOf(decision), /次数读不出来/);
  const saved = validateCheckpoint(
    JSON.parse(readFileSync(checkpointPath(project), "utf8")),
  );
  assert.equal(saved.compactions, null);
  assert.equal(saved.reason, "unknown");
});

test("hook argument, stdin, transcript, and checkpoint-save failures always terminate with exit zero", (t) => {
  const project = temporaryDirectory(t);
  const badArgument = runCli(["hook"]);
  assert.equal(badArgument.status, 0);
  assert.match(JSON.parse(badArgument.stdout).injectSteps[0].errorMessage.userMessage, /次数读不出来/);
  assert.equal(badArgument.stderr, "");

  const badStdin = runCli(["hook", "--project", project], { input: "[]" });
  assert.equal(badStdin.status, 0);
  assert.match(JSON.parse(badStdin.stdout).injectSteps[0].errorMessage.userMessage, /次数读不出来/);

  const missing = runCli(["hook", "--project", project], {
    input: hookInput("session-a", join(project, "missing.jsonl")),
  });
  assert.equal(missing.status, 0);
  assert.match(JSON.parse(missing.stdout).injectSteps[0].errorMessage.userMessage, /次数读不出来/);
});

test("restore returns the latest checkpoint, supports exclusion, returns null, and rejects symlinks", async (t) => {
  const project = temporaryDirectory(t);
  await saveSessionCheckpoint({
    cwd: project,
    sessionId: "older",
    sessionFile: null,
    compactions: 1,
    reason: "limit",
    usage: null,
    summary: "older",
    lastUserMessage: null,
  });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  await saveSessionCheckpoint({
    cwd: project,
    sessionId: "latest",
    sessionFile: null,
    compactions: 2,
    reason: "limit",
    usage: null,
    summary: "latest",
    lastUserMessage: null,
  });

  const latest = await run(["restore", "--project", project]);
  assert.equal(latest.checkpoint.sessionId, "latest");
  const excluded = await run([
    "restore",
    "--project",
    project,
    "--exclude",
    "latest",
  ]);
  assert.equal(excluded.checkpoint.sessionId, "older");
  assert.equal(
    await run(["restore", "--project", temporaryDirectory(t)]),
    null,
  );

  const outside = join(temporaryDirectory(t), "outside.json");
  writeFileSync(outside, readFileSync(latest.path));
  mkdirSync(join(project, ".pm", "checkpoints"), { recursive: true });
  symlinkSync(outside, join(project, ".pm", "checkpoints", "linked.json"));
  const failed = runCli(["restore", "--project", project]);
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  const error = JSON.parse(failed.stderr).error;
  assert.equal(error.code, "INVALID_CHECKPOINT");
  assert.match(error.message, /symlink/);
});

test("hooks and restore report ordered CLI errors on stderr", (t) => {
  const missing = join(temporaryDirectory(t), "missing");
  for (const command of ["hooks", "restore"]) {
    const result = runCli([command, "--project", missing]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(JSON.parse(result.stderr).error.code, "INVALID_ARGUMENT");
  }
  const unknown = runCli(["unknown"]);
  assert.equal(unknown.status, 1);
  assert.equal(JSON.parse(unknown.stderr).error.code, "INVALID_ARGUMENT");
});
