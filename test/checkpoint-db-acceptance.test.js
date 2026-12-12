import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCheckpoint } from "../src/compaction-policy.js";
import {
  latestSessionCheckpoint,
  readSessionCheckpoint,
  saveSessionCheckpoint,
} from "../src/session-checkpoint.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROJECT_CLI = join(ROOT, "src", "project-cli.js");
const CLAUDE_GUARD = join(ROOT, "hosts", "claude-code", "compaction-guard.js");

function temporaryRoot(t, prefix = "pm-checkpoint-db-acceptance-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function run(command, args, { cwd = ROOT, env = process.env } = {}) {
  return spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function runOk(command, args, options) {
  const result = run(command, args, options);
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function cli(project, command, ...args) {
  const result = runOk(process.execPath, [PROJECT_CLI, command, "--project", project, ...args], {
    cwd: project,
  });
  return JSON.parse(result.stdout);
}

function initializeGitProject(project, { ignored = true, database = false } = {}) {
  mkdirSync(project, { recursive: true });
  runOk("git", ["init", "-q", project]);
  writeFileSync(
    join(project, ".gitignore"),
    ignored ? ".pm/\n" : "# .pm is deliberately not ignored\n",
  );
  writeFileSync(join(project, "README.md"), "synthetic checkpoint acceptance project\n");
  runOk("git", ["-C", project, "config", "user.name", "Checkpoint Acceptance"]);
  runOk("git", ["-C", project, "config", "user.email", "checkpoint@example.invalid"]);
  runOk("git", ["-C", project, "add", ".gitignore", "README.md"]);
  runOk("git", ["-C", project, "commit", "-q", "-m", "synthetic baseline"]);
  if (database) {
    cli(
      project,
      "init",
      "--name",
      "Synthetic checkpoint DB",
      "--objective",
      "Exercise T-096 checkpoint persistence",
    );
  }
}

function saveInput(project, sessionId, overrides = {}) {
  return {
    cwd: project,
    sessionId,
    sessionFile: join(project, `${sessionId}.jsonl`),
    compactions: 5,
    reason: "limit",
    usage: { tokens: 70_000, contextWindow: 100_000, percent: 70 },
    summary: "Synthetic session summary",
    lastUserMessage: "Synthetic final user message",
    ...overrides,
  };
}

function checkpoint(sessionId, createdAt, overrides = {}) {
  return createCheckpoint({
    sessionId,
    sessionFile: null,
    createdAt,
    compactions: 5,
    reason: "limit",
    usage: null,
    summary: `summary ${sessionId}`,
    lastUserMessage: `last message ${sessionId}`,
    git: null,
    plan: null,
    ...overrides,
  });
}

function writeLegacy(project, value) {
  const directory = join(project, ".pm", "checkpoints");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${value.sessionId}.json`);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

function stateCheckpointPath(stateRoot, project, sessionId) {
  const cwdHash = createHash("sha256")
    .update(realpathSync.native(project))
    .digest("hex")
    .slice(0, 32);
  return join(stateRoot, "checkpoints", cwdHash, `${sessionId}.json`);
}

function writeState(stateRoot, project, value) {
  const path = stateCheckpointPath(stateRoot, project, value.sessionId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

async function withStateRoot(root, operation) {
  const previous = process.env.PM_SKILL_STATE_DIR;
  process.env.PM_SKILL_STATE_DIR = root;
  try {
    return await operation();
  } finally {
    if (previous === undefined) delete process.env.PM_SKILL_STATE_DIR;
    else process.env.PM_SKILL_STATE_DIR = previous;
  }
}

function document(project, id) {
  return cli(project, "doc", "--id", id).document;
}

function checkpointDocs(project) {
  return cli(project, "docs", "--kind", "checkpoint");
}

function summaryRowNames(body) {
  const summary = body.split("## 会话摘要", 1)[0];
  return summary
    .split(/\r?\n/u)
    .filter((line) => /^\| .+ \| .+ \|$/u.test(line))
    .slice(2)
    .map((line) => line.split("|")[1].trim());
}

test("C1 DB save creates one checkpoint document with the contracted summary and no legacy directory", async (t) => {
  const root = temporaryRoot(t);
  const project = join(root, "project");
  initializeGitProject(project, { database: true });

  const saved = await saveSessionCheckpoint(saveInput(project, "session-c1"));
  assert.equal(saved.location, "db");
  assert.equal(saved.path, `${join(project, ".pm", "project.sqlite")}#checkpoint:session-c1`);

  const listed = checkpointDocs(project);
  assert.deepEqual(listed.items.map(({ id }) => id), ["checkpoint:session-c1"]);
  const doc = document(project, "checkpoint:session-c1");
  assert.match(doc.body, /^## 摘要$/mu);
  assert.match(doc.body, /^## 会话摘要$/mu);
  assert.match(doc.body, /^## 数据$/mu);
  assert.match(doc.body, /```json\n[\s\S]+\n```/u);
  assert.deepEqual(summaryRowNames(doc.body), [
    "时间",
    "会话",
    "压缩",
    "用量",
    "分支",
    "改动文件",
    "计划",
    "待答问题",
    "最后用户消息",
  ]);
  assert.equal(existsSync(join(project, ".pm", "checkpoints")), false);
});

test("C2 saving the same session twice updates one document by one revision", async (t) => {
  const root = temporaryRoot(t);
  const project = join(root, "project");
  initializeGitProject(project, { database: true });

  await saveSessionCheckpoint(saveInput(project, "session-c2", { summary: "first" }));
  const first = checkpointDocs(project);
  const firstDoc = document(project, "checkpoint:session-c2");
  await saveSessionCheckpoint(saveInput(project, "session-c2", { summary: "second" }));
  const second = checkpointDocs(project);
  const secondDoc = document(project, "checkpoint:session-c2");

  assert.equal(first.items.length, 1);
  assert.equal(second.items.length, 1);
  assert.equal(second.revision, first.revision + 1);
  assert.equal(secondDoc.updatedRevision, firstDoc.updatedRevision + 1);
  assert.equal(secondDoc.createdRevision, firstDoc.createdRevision);
  assert.match(secondDoc.body, /second/u);
  assert.doesNotMatch(secondDoc.body, /first/u);
});

test("C3 DB read returns a checkpoint deep-equal to the saved value", async (t) => {
  const root = temporaryRoot(t);
  const project = join(root, "project");
  initializeGitProject(project, { database: true });

  const saved = await saveSessionCheckpoint(saveInput(project, "session-c3"));
  const read = await readSessionCheckpoint(project, "session-c3");
  assert.equal(read.location, "db");
  assert.deepEqual(read.checkpoint, saved.checkpoint);
  assert.equal(read.path, saved.path);
});

test("C4 no-DB save uses the external state directory and never creates .pm", async (t) => {
  const root = temporaryRoot(t);
  const project = join(root, "project");
  const stateRoot = join(root, "state");
  initializeGitProject(project);

  const saved = await withStateRoot(stateRoot, () =>
    saveSessionCheckpoint(saveInput(project, "session-c4")));
  const expected = stateCheckpointPath(stateRoot, project, "session-c4");
  assert.equal(saved.location, "state");
  assert.equal(saved.path, expected);
  assert.equal(existsSync(expected), true);
  assert.match(expected, new RegExp(`checkpoints[/\\\\][0-9a-f]{32}[/\\\\]session-c4\\.json$`, "u"));
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("C5 read falls back to a valid legacy checkpoint without modifying it", async (t) => {
  const root = temporaryRoot(t);
  const project = join(root, "project");
  mkdirSync(project);
  const value = checkpoint("session-c5", "2026-01-02T03:04:05.678Z");
  const path = writeLegacy(project, value);
  const before = readFileSync(path);

  const read = await readSessionCheckpoint(project, "session-c5");
  assert.equal(read.location, "legacy");
  assert.equal(read.path, path);
  assert.deepEqual(read.checkpoint, value);
  assert.deepEqual(readFileSync(path), before);
});

test("C6 latest selects across DB, state, and legacy while excluding the current session", async (t) => {
  const root = temporaryRoot(t);
  const project = join(root, "project");
  const stateRoot = join(root, "state");
  initializeGitProject(project, { database: true });
  await saveSessionCheckpoint(saveInput(project, "db-session"));

  const chosen = checkpoint("state-session", "2099-01-02T00:00:00.000Z");
  const chosenPath = writeState(stateRoot, project, chosen);
  writeLegacy(project, checkpoint("current-session", "2099-01-03T00:00:00.000Z"));
  writeLegacy(project, checkpoint("legacy-session", "2099-01-01T00:00:00.000Z"));

  const latest = await withStateRoot(stateRoot, () =>
    latestSessionCheckpoint(project, "current-session"));
  assert.equal(latest.location, "state");
  assert.equal(latest.path, chosenPath);
  assert.deepEqual(latest.checkpoint, chosen);
});

test("C7 a 150-character session id (ids are ≤200 chars) uses a full SHA-256 document id", async (t) => {
  const root = temporaryRoot(t);
  const project = join(root, "project");
  initializeGitProject(project, { database: true });
  const sessionId = `s${"x".repeat(149)}`;
  const hash = createHash("sha256").update(sessionId).digest("hex");

  const saved = await saveSessionCheckpoint(saveInput(project, sessionId));
  assert.equal(saved.location, "db");
  assert.equal(saved.path, `${join(project, ".pm", "project.sqlite")}#checkpoint:h${hash}`);
  assert.deepEqual(checkpointDocs(project).items.map(({ id }) => id), [`checkpoint:h${hash}`]);
});

test("C8 an unignored .pm rejects saving and writes no checkpoint", async (t) => {
  const root = temporaryRoot(t);
  const project = join(root, "project");
  const stateRoot = join(root, "state");
  initializeGitProject(project, { ignored: false, database: true });

  await withStateRoot(stateRoot, async () => {
    await assert.rejects(
      saveSessionCheckpoint(saveInput(project, "session-c8")),
      /not ignored|ignore|忽略/iu,
    );
  });
  assert.deepEqual(checkpointDocs(project).items, []);
  assert.equal(existsSync(join(project, ".pm", "checkpoints")), false);
  assert.equal(existsSync(join(stateRoot, "checkpoints")), false);
});

test("C9 Claude Code restore prints a DB checkpoint", async (t) => {
  const root = temporaryRoot(t);
  const project = join(root, "project");
  initializeGitProject(project, { database: true });
  const saved = await saveSessionCheckpoint(saveInput(project, "session-c9"));

  const result = runOk(process.execPath, [CLAUDE_GUARD, "restore", "--project", project], {
    cwd: project,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: join(root, "home"),
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
    },
  });
  const restored = JSON.parse(result.stdout);
  // The guard prints { path, checkpoint }; a DB locator path proves the source.
  // Windows may spell the same directory with an 8.3 short name; compare canonically.
  const [restoredDb, restoredId] = restored.path.split("#");
  const [savedDb, savedId] = saved.path.split("#");
  assert.equal(realpathSync.native(restoredDb), realpathSync.native(savedDb));
  assert.equal(restoredId, savedId);
  assert.match(restored.path, /project\.sqlite#checkpoint:session-c9$/u);
  assert.deepEqual(restored.checkpoint, saved.checkpoint);
});
