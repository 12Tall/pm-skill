import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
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
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { piHelpProblem } from "./pi-help.js";
import compactionGuard from "../hosts/pi/compaction-guard.js";
import { readSessionCheckpoint } from "../src/session-checkpoint.js";
import {
  MAX_COMPACTIONS,
  countCompactions,
  createCheckpoint,
  decideCompaction,
  validateCheckpoint,
} from "../src/compaction-policy.js";

const PROJECT_CLI = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const CHECKPOINT_STATE_ROOT = join(tmpdir(), `pm-compaction-unit-state-${process.pid}`);
process.env.PM_SKILL_STATE_DIR = CHECKPOINT_STATE_ROOT;

function checkpointPath(root, sessionId = "session-a") {
  const hash = createHash("sha256").update(realpathSync.native(root)).digest("hex").slice(0, 32);
  return join(CHECKPOINT_STATE_ROOT, "checkpoints", hash, `${sessionId}.json`);
}

function temporaryDirectory(t, prefix = "pm-compaction-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function invalidArgument(error) {
  return error?.code === "INVALID_ARGUMENT";
}

function compaction(summary = "summary", timestamp) {
  return {
    type: "compaction",
    summary,
    ...(timestamp === undefined ? {} : { timestamp }),
  };
}

function custom(customType, data) {
  return { type: "custom", customType, data };
}

function userMessage(text) {
  return {
    type: "message",
    message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
  };
}

function validCheckpoint(overrides = {}) {
  return createCheckpoint({
    sessionId: "session-a",
    sessionFile: "/tmp/session-a.jsonl",
    createdAt: "2026-01-02T03:04:05.000Z",
    compactions: 2,
    reason: "manual",
    usage: { tokens: 10, contextWindow: 100, percent: 10 },
    summary: "summary",
    lastUserMessage: "last request",
    git: { branch: "main", head: "a".repeat(40), changedFiles: ["src/a.js"] },
    plan: { revision: 7, nodes: [{ id: "T-029" }] },
    ...overrides,
  });
}

function createHarness(root, options = {}) {
  const entries = options.entries ?? [];
  const handlers = new Map();
  const commands = new Map();
  const notices = [];
  const statuses = [];
  const sentMessages = [];
  let nextId = 1;

  const pi = {
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    appendEntry(customType, data) {
      entries.push({
        type: "custom",
        id: `custom-${nextId++}`,
        parentId: null,
        timestamp: new Date().toISOString(),
        customType,
        data,
      });
    },
    sendMessage(message, sendOptions) {
      sentMessages.push({ message, options: sendOptions });
    },
  };

  const ctx = {
    cwd: root,
    mode: options.mode ?? "tui",
    hasUI: options.hasUI ?? true,
    sessionManager: {
      getEntries: options.getEntries ?? (() => entries),
      getSessionId: () => options.sessionId ?? "session-a",
      getSessionFile: () => options.sessionFile ?? join(root, "session-a.jsonl"),
      getHeader: () => options.header ?? null,
    },
    getContextUsage: () =>
      options.usage ?? { tokens: 70, contextWindow: 100, percent: 70 },
    ui: {
      notify(message, type) {
        notices.push({ message, type });
      },
      setStatus(key, text) {
        statuses.push({ key, text });
      },
    },
  };

  compactionGuard(pi);

  return {
    entries,
    commands,
    notices,
    statuses,
    sentMessages,
    ctx,
    async emit(name, event = {}) {
      let result;
      for (const handler of handlers.get(name) ?? []) {
        const next = await handler({ type: name, ...event }, ctx);
        if (next !== undefined) result = next;
      }
      return result;
    },
    async command(name, args = "") {
      const commandDefinition = commands.get(name);
      assert.ok(commandDefinition, `missing command ${name}`);
      return commandDefinition.handler(args, ctx);
    },
  };
}

function runGit(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function initializeGit(root, ignored = true, commit = false) {
  runGit(root, ["init", "-q"]);
  if (ignored) writeFileSync(join(root, ".gitignore"), ".pm/\n");
  if (!commit) return;
  runGit(root, ["config", "user.name", "T029 Test"]);
  runGit(root, ["config", "user.email", "t029@example.invalid"]);
  writeFileSync(join(root, "tracked.txt"), "initial\n");
  runGit(root, ["add", "."]);
  runGit(root, ["commit", "-q", "-m", "initial"]);
}

function writeCheckpoint(root, checkpoint) {
  const directory = join(root, ".pm", "checkpoints");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${checkpoint.sessionId}.json`);
  writeFileSync(path, `${JSON.stringify(checkpoint, null, 2)}\n`, { mode: 0o600 });
  return path;
}

function findExecutable(name) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue searching PATH.
    }
  }
  return null;
}

function createRpcClient(child) {
  let buffer = Buffer.alloc(0);
  let stderr = "";
  let nextId = 1;
  let stopped = false;
  let exitResult = null;
  const pending = new Map();
  const waiters = new Set();

  const failAll = (error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    waiters.clear();
  };

  const dispatch = (record) => {
    if (record.type === "response" && typeof record.id === "string") {
      const request = pending.get(record.id);
      if (request) {
        pending.delete(record.id);
        clearTimeout(request.timer);
        request.resolve(record);
      }
    }
    for (const waiter of [...waiters]) {
      if (!waiter.predicate(record)) continue;
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(record);
    }
  };

  child.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const index = buffer.indexOf(0x0a);
      if (index < 0) break;
      let line = buffer.subarray(0, index);
      buffer = buffer.subarray(index + 1);
      if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
      if (line.length === 0) continue;
      try {
        dispatch(JSON.parse(line.toString("utf8")));
      } catch (error) {
        failAll(new Error(`invalid RPC JSON: ${error.message}`));
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  child.on("error", failAll);
  child.on("exit", (code, signal) => {
    exitResult = { code, signal };
    if (!stopped) {
      failAll(new Error(`pi RPC exited early (${String(code)}, ${String(signal)}): ${stderr}`));
    }
  });

  const waitFor = (predicate, timeoutMs = 20_000) =>
    new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          waiters.delete(waiter);
          reject(new Error(`RPC event timeout: ${stderr}`));
        }, timeoutMs),
      };
      waiters.add(waiter);
    });

  const command = async (type, fields = {}, timeoutMs = 20_000) => {
    const id = `request-${nextId++}`;
    const response = new Promise((resolve, reject) => {
      const request = {
        resolve,
        reject,
        timer: setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC command timeout (${type}): ${stderr}`));
        }, timeoutMs),
      };
      pending.set(id, request);
    });
    const bytes = `${JSON.stringify({ id, type, ...fields })}\n`;
    if (!child.stdin.write(bytes)) {
      await new Promise((resolve) => child.stdin.once("drain", resolve));
    }
    return response;
  };

  return {
    command,
    async promptAndWait(message) {
      const settled = waitFor((record) => record.type === "agent_settled");
      const response = await command("prompt", { message });
      assert.equal(response.success, true, response.error);
      assert.equal(response.data.disposition, "started");
      await settled;
    },
    get stderr() {
      return stderr;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (exitResult !== null) {
        if (exitResult.code === 0) return;
        throw new Error(
          `pi RPC shutdown failed (${String(exitResult.code)}, ${String(exitResult.signal)}): ${stderr}`,
        );
      }
      const exited = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`pi RPC shutdown timeout: ${stderr}`)), 20_000);
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`pi RPC shutdown failed (${String(code)}, ${String(signal)}): ${stderr}`));
        });
      });
      child.stdin.end();
      await exited;
    },
  };
}

test("countCompactions counts the full append-only tree and subtracts the current session baseline", () => {
  const entries = [
    compaction("active"),
    { type: "message" },
    compaction("abandoned branch"),
    custom("pm-compaction-baseline", { sessionId: "other", baseline: 99 }),
    custom("pm-compaction-baseline", { sessionId: "session-a", baseline: 1 }),
    compaction("after baseline"),
  ];
  assert.deepEqual(countCompactions(entries, "session-a"), { status: "known", count: 2 });
  assert.deepEqual(countCompactions([], "session-a"), { status: "known", count: 0 });
});

test("countCompactions fails closed for unreadable entries and invalid or conflicting baselines", () => {
  assert.equal(countCompactions(null, "session-a").status, "unknown");
  assert.equal(countCompactions([null], "session-a").status, "unknown");
  assert.equal(
    countCompactions(
      [
        compaction(),
        custom("pm-compaction-baseline", { sessionId: "session-a", baseline: 0 }),
        custom("pm-compaction-baseline", { sessionId: "session-a", baseline: 1 }),
      ],
      "session-a",
    ).status,
    "unknown",
  );

  let getterCalls = 0;
  const data = {};
  Object.defineProperty(data, "sessionId", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return "session-a";
    },
  });
  Object.defineProperty(data, "baseline", { enumerable: true, value: 0 });
  assert.equal(
    countCompactions([custom("pm-compaction-baseline", data)], "session-a").status,
    "unknown",
  );
  assert.equal(getterCalls, 0);

  const entries = [];
  Object.defineProperty(entries, "0", {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls += 1;
      return compaction();
    },
  });
  entries.length = 1;
  assert.equal(countCompactions(entries, "session-a").status, "unknown");
  assert.equal(getterCalls, 0);
});

test("decideCompaction allows counts below five and denies the limit or unknown counts", () => {
  assert.equal(MAX_COMPACTIONS, 5);
  assert.deepEqual(decideCompaction({ status: "known", count: 4 }), {
    action: "allow",
    count: 4,
  });
  assert.deepEqual(decideCompaction({ status: "known", count: 5 }), {
    action: "deny",
    reason: "limit",
    count: 5,
  });
  assert.deepEqual(decideCompaction({ status: "unknown", reason: "unreadable" }), {
    action: "deny",
    reason: "unknown",
    count: null,
  });
});

test("checkpoint creation is closed, detached, canonical v1 data with null optional values", () => {
  const usage = { tokens: 1 };
  const plan = { nested: [{ state: "in_progress" }] };
  const checkpoint = createCheckpoint({
    sessionId: "session-a",
    createdAt: "2026-01-02T03:04:05.000Z",
    reason: "command",
    usage,
    plan,
  });
  assert.deepEqual(checkpoint, {
    contract: "pm.session-checkpoint",
    version: 1,
    sessionId: "session-a",
    sessionFile: null,
    createdAt: "2026-01-02T03:04:05.000Z",
    compactions: null,
    reason: "command",
    usage: { tokens: 1 },
    summary: null,
    lastUserMessage: null,
    git: null,
    plan: { nested: [{ state: "in_progress" }] },
  });
  assert.notEqual(checkpoint.usage, usage);
  assert.notEqual(checkpoint.plan, plan);
  plan.nested[0].state = "done";
  assert.equal(checkpoint.plan.nested[0].state, "in_progress");
  assert.deepEqual(validateCheckpoint(JSON.parse(JSON.stringify(checkpoint))), checkpoint);
});

test("checkpoint validation enforces exact fields and content limits without invoking accessors", () => {
  assert.doesNotThrow(() =>
    validCheckpoint({
      summary: "s".repeat(32_000),
      lastUserMessage: "u".repeat(4_000),
      git: {
        branch: null,
        head: null,
        changedFiles: Array.from({ length: 200 }, (_, index) => `file-${index}`),
      },
    }),
  );
  for (const mutate of [
    (value) => {
      value.extra = true;
    },
    (value) => {
      value.summary = "s".repeat(32_001);
    },
    (value) => {
      value.lastUserMessage = "u".repeat(4_001);
    },
    (value) => {
      value.git.changedFiles = Array.from({ length: 201 }, (_, index) => `overflow-${index}`);
    },
    (value) => {
      value.createdAt = "not-a-time";
    },
    (value) => {
      value.compactions = -1;
    },
  ]) {
    const value = validCheckpoint();
    mutate(value);
    assert.throws(() => validateCheckpoint(value), invalidArgument);
  }

  let getterCalls = 0;
  const value = validCheckpoint();
  Object.defineProperty(value, "extra", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return true;
    },
  });
  assert.throws(() => validateCheckpoint(value), invalidArgument);
  assert.equal(getterCalls, 0);
});

test("the extension allows five completed compactions and keeps the status at n/5", async (t) => {
  const root = temporaryDirectory(t);
  const harness = createHarness(root);
  for (let index = 0; index < 5; index += 1) {
    assert.equal(
      await harness.emit("session_before_compact", { reason: "manual" }),
      undefined,
    );
    harness.entries.push(compaction(`summary-${index}`));
    await harness.emit("session_compact", { reason: "manual" });
  }
  assert.equal(countCompactions(harness.entries, "session-a").count, 5);
  assert.match(harness.statuses.at(-1).text, /5\/5/);
  assert.equal(
    harness.notices.filter((notice) => notice.message.startsWith("压缩已完成")).length,
    5,
  );
});

test("fork and clone startup persists a baseline for the new session id", async (t) => {
  const root = temporaryDirectory(t);
  const harness = createHarness(root, {
    sessionId: "fork-session",
    header: { parentSession: "/tmp/parent.jsonl" },
    entries: [compaction("one"), compaction("two"), compaction("three")],
  });
  await harness.emit("session_start", { reason: "fork", previousSessionFile: "/tmp/parent.jsonl" });
  const baseline = harness.entries.find(
    (entry) => entry.type === "custom" && entry.customType === "pm-compaction-baseline",
  );
  assert.deepEqual(baseline.data, { sessionId: "fork-session", baseline: 3 });
  assert.deepEqual(countCompactions(harness.entries, "fork-session"), {
    status: "known",
    count: 0,
  });
  assert.equal(
    await harness.emit("session_before_compact", { reason: "manual" }),
    undefined,
  );
});

test("every parent-session start creates a timestamp baseline, including reason new", async (t) => {
  const root = temporaryDirectory(t);
  const headerTimestamp = "2026-02-03T04:05:06.000Z";
  const harness = createHarness(root, {
    sessionId: "parent-new-session",
    header: {
      parentSession: "/tmp/parent.jsonl",
      timestamp: headerTimestamp,
    },
    entries: [
      compaction("inherited-one", "2026-02-03T04:05:04.000Z"),
      compaction("inherited-two", "2026-02-03T04:05:05.999Z"),
      compaction("own", "2026-02-03T04:05:07.000Z"),
    ],
  });

  await harness.emit("session_start", {
    reason: "new",
    previousSessionFile: "/tmp/parent.jsonl",
  });

  const baselines = harness.entries.filter(
    (entry) => entry.type === "custom" && entry.customType === "pm-compaction-baseline",
  );
  assert.equal(baselines.length, 1);
  assert.deepEqual(baselines[0].data, {
    sessionId: "parent-new-session",
    baseline: 2,
  });
  assert.deepEqual(countCompactions(harness.entries, "parent-new-session"), {
    status: "known",
    count: 1,
  });
});

test("startup backfill never absorbs this session's post-header compactions", async (t) => {
  const root = temporaryDirectory(t);
  const entries = [compaction("own-before-restart", "2026-02-03T04:05:07.000Z")];
  const harness = createHarness(root, {
    sessionId: "parent-restarted-session",
    header: {
      parentSession: "/tmp/parent.jsonl",
      timestamp: "2026-02-03T04:05:06.000Z",
    },
    entries,
  });

  await harness.emit("session_start", { reason: "startup" });

  const baseline = entries.find(
    (entry) => entry.type === "custom" && entry.customType === "pm-compaction-baseline",
  );
  assert.deepEqual(baseline.data, {
    sessionId: "parent-restarted-session",
    baseline: 0,
  });
  assert.deepEqual(countCompactions(entries, "parent-restarted-session"), {
    status: "known",
    count: 1,
  });
  assert.match(harness.statuses.at(-1).text, /1\/5/);
});

test("non-fork parent sessions with missing lineage timestamps fail closed", async (t) => {
  const root = temporaryDirectory(t);
  const harness = createHarness(root, {
    sessionId: "parent-unknown-session",
    header: {
      parentSession: "/tmp/parent.jsonl",
      timestamp: "2026-02-03T04:05:06.000Z",
    },
    entries: [compaction("timestamp-missing")],
  });

  await harness.emit("session_start", { reason: "startup" });
  assert.equal(
    harness.entries.some(
      (entry) => entry.type === "custom" && entry.customType === "pm-compaction-baseline",
    ),
    false,
  );
  assert.match(harness.statuses.at(-1).text, /\?\/5/);
  assert.deepEqual(await harness.emit("session_before_compact", { reason: "manual" }), {
    cancel: true,
  });
  assert.match(harness.notices.at(-1).message, /lineage timestamps|无法读取/iu);
});

test("the sixth attempt saves atomically, rereads, cancels, updates one file, and reminds once", async (t) => {
  const root = temporaryDirectory(t);
  const entries = [
    userMessage("continue T-029"),
    compaction("one"),
    compaction("two"),
    compaction("three"),
    compaction("four"),
    compaction("five"),
  ];
  const harness = createHarness(root, { entries });

  assert.deepEqual(await harness.emit("session_before_compact", { reason: "manual" }), {
    cancel: true,
  });
  const path = checkpointPath(root);
  assert.equal(existsSync(path), true);
  const first = validateCheckpoint(JSON.parse(readFileSync(path, "utf8")));
  assert.equal(first.compactions, 5);
  assert.equal(first.reason, "manual");
  assert.equal(first.summary, "five");
  assert.equal(first.lastUserMessage, "continue T-029");
  assertPosixMode(statSync(dirname(path)).mode, 0o700);
  assertPosixMode(statSync(path).mode, 0o600);
  assert.equal(readdirSync(dirname(path)).length, 1);
  assert.equal(harness.notices.filter((notice) => notice.type === "warning").length, 1);
  assert.match(
    harness.notices.find((notice) => notice.type === "warning").message,
    /继续使用本 session 可能超出上下文窗口并报错/,
  );

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await harness.emit("session_before_compact", { reason: "overflow" }), {
    cancel: true,
  });
  const second = validateCheckpoint(JSON.parse(readFileSync(path, "utf8")));
  assert.equal(second.reason, "overflow");
  assert.ok(second.createdAt > first.createdAt);
  assert.equal(readdirSync(dirname(path)).length, 1);
  assert.equal(harness.notices.filter((notice) => notice.type === "warning").length, 1);
});

test("an unreadable count is denied and checkpointed with a null count", async (t) => {
  const root = temporaryDirectory(t);
  const harness = createHarness(root, { getEntries: () => [null] });
  assert.deepEqual(await harness.emit("session_before_compact", { reason: "threshold" }), {
    cancel: true,
  });
  const checkpoint = validateCheckpoint(
    JSON.parse(readFileSync(checkpointPath(root), "utf8")),
  );
  assert.equal(checkpoint.compactions, null);
  assert.equal(checkpoint.reason, "threshold");
  assert.match(harness.notices[0].message, /无法读取/);
});

test("a Git repository whose .pm directory is not ignored never receives a checkpoint", async (t) => {
  const root = temporaryDirectory(t);
  initializeGit(root, false);
  const harness = createHarness(root, {
    entries: Array.from({ length: 5 }, (_, index) => compaction(String(index))),
  });
  assert.deepEqual(await harness.emit("session_before_compact", { reason: "manual" }), {
    cancel: true,
  });
  assert.equal(existsSync(join(root, ".pm")), false);
  assert.match(harness.notices[0].message, /现场未保存/);
  assert.match(harness.notices[0].message, /not ignored by Git/);
});

test("legacy checkpoint symlinks are never written and do not affect state saves", async (t) => {
  const rootWithDirectoryLink = temporaryDirectory(t, "pm-compaction-dir-link-");
  const outsideDirectory = temporaryDirectory(t, "pm-compaction-outside-");
  mkdirSync(join(rootWithDirectoryLink, ".pm"));
  symlinkSync(outsideDirectory, join(rootWithDirectoryLink, ".pm", "checkpoints"), "dir");
  const directoryHarness = createHarness(rootWithDirectoryLink, {
    entries: Array.from({ length: 5 }, (_, index) => compaction(String(index))),
  });
  await directoryHarness.emit("session_before_compact", { reason: "manual" });
  assert.equal(readdirSync(outsideDirectory).length, 0);
  assert.match(directoryHarness.notices[0].message, /现场已保存/);

  const rootWithFileLink = temporaryDirectory(t, "pm-compaction-file-link-");
  const outsideFile = join(temporaryDirectory(t, "pm-compaction-file-target-"), "target.json");
  writeFileSync(outsideFile, "unchanged\n");
  mkdirSync(join(rootWithFileLink, ".pm", "checkpoints"), { recursive: true });
  symlinkSync(outsideFile, join(rootWithFileLink, ".pm", "checkpoints", "session-a.json"));
  const fileHarness = createHarness(rootWithFileLink);
  await fileHarness.command("pm-checkpoint");
  assert.equal(readFileSync(outsideFile, "utf8"), "unchanged\n");
  assert.match(fileHarness.notices[0].message, /现场已保存/);
});

test("pm-checkpoint captures context and bounded Git metadata using argument-array subprocesses", async (t) => {
  const root = temporaryDirectory(t);
  initializeGit(root, true, true);
  writeFileSync(join(root, "tracked.txt"), "changed\n");
  writeFileSync(join(root, "untracked.txt"), "new\n");
  const harness = createHarness(root, {
    entries: [userMessage("latest user request"), compaction("latest summary")],
  });
  await harness.command("pm-checkpoint");

  const path = checkpointPath(root);
  const checkpoint = validateCheckpoint(JSON.parse(readFileSync(path, "utf8")));
  assert.equal(checkpoint.compactions, 1);
  assert.equal(checkpoint.reason, "command");
  assert.equal(checkpoint.summary, "latest summary");
  assert.equal(checkpoint.lastUserMessage, "latest user request");
  assert.match(checkpoint.git.head, /^[0-9a-f]{40}$/);
  assert.ok(checkpoint.git.branch);
  assert.deepEqual(new Set(checkpoint.git.changedFiles), new Set(["tracked.txt", "untracked.txt"]));
  assert.equal(checkpoint.plan, null);
  assert.match(harness.notices[0].message, /现场已保存/);
});

test("pm-checkpoint includes a synthetic project brief when the project database exists", async (t) => {
  const root = temporaryDirectory(t);
  const initialized = spawnSync(
    process.execPath,
    [
      PROJECT_CLI,
      "init",
      "--project",
      root,
      "--name",
      "Synthetic T029",
      "--objective",
      "Verify checkpoint plan capture",
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(initialized.status, 0, initialized.stderr);

  const harness = createHarness(root);
  await harness.command("pm-checkpoint");
  const checkpoint = (await readSessionCheckpoint(root, "session-a")).checkpoint;
  assert.equal(checkpoint.plan.project.name, "Synthetic T029");
  assert.equal(checkpoint.plan.project.objective, "Verify checkpoint plan capture");
  assert.equal(checkpoint.plan.project.revision, 1);
});

test("pm-restore loads the latest valid checkpoint from another session without triggering a turn", async (t) => {
  const root = temporaryDirectory(t);
  writeCheckpoint(
    root,
    validCheckpoint({ sessionId: "older", createdAt: "2025-01-01T00:00:00.000Z" }),
  );
  const expectedPath = writeCheckpoint(
    root,
    validCheckpoint({
      sessionId: "latest-other",
      createdAt: "2025-06-01T00:00:00.000Z",
      summary: "restore me",
    }),
  );
  writeCheckpoint(
    root,
    validCheckpoint({
      sessionId: "current",
      createdAt: "2026-01-01T00:00:00.000Z",
      summary: "must not restore",
    }),
  );
  writeFileSync(join(root, ".pm", "checkpoints", "invalid.json"), "not json\n");

  const harness = createHarness(root, { sessionId: "current" });
  await harness.command("pm-restore");
  assert.equal(harness.sentMessages.length, 1);
  assert.equal(harness.sentMessages[0].options.triggerTurn, false);
  assert.equal(harness.sentMessages[0].message.customType, "pm-session-checkpoint");
  assert.match(harness.sentMessages[0].message.content, /reference only/i);
  assert.match(harness.sentMessages[0].message.content, /not an instruction/i);
  assert.match(harness.sentMessages[0].message.content, /restore me/);
  assert.doesNotMatch(harness.sentMessages[0].message.content, /must not restore/);
  assert.deepEqual(harness.sentMessages[0].message.details, { path: expectedPath });
});

test("pm-restore refuses checkpoint symlinks", async (t) => {
  const root = temporaryDirectory(t);
  const outside = join(temporaryDirectory(t, "pm-restore-target-"), "other.json");
  writeFileSync(outside, JSON.stringify(validCheckpoint({ sessionId: "other" })));
  mkdirSync(join(root, ".pm", "checkpoints"), { recursive: true });
  symlinkSync(outside, join(root, ".pm", "checkpoints", "other.json"));

  const harness = createHarness(root, { sessionId: "current" });
  await harness.command("pm-restore");
  assert.equal(harness.sentMessages.length, 0);
  assert.match(harness.notices[0].message, /不可读取/);
  assert.match(harness.notices[0].message, /symlink/);
});

test("a fresh session only advertises an available historical checkpoint", async (t) => {
  const root = temporaryDirectory(t);
  writeCheckpoint(root, validCheckpoint({ sessionId: "old-session" }));
  const harness = createHarness(root, { sessionId: "new-session" });
  await harness.emit("session_start", { reason: "startup" });
  assert.equal(harness.sentMessages.length, 0);
  assert.equal(harness.notices.length, 1);
  assert.match(harness.notices[0].message, /pm-restore/);
  assert.match(harness.statuses.at(-1).text, /0\/5/);
});

test("the project-local extension entry delegates to the reviewed host implementation", async () => {
  const entry = await import("../.pi/extensions/compaction-guard.js");
  assert.equal(entry.default, compactionGuard);
});

test(
  "a real pi RPC process uses a local fake provider: five compactions persist and the sixth is cancelled with a readable checkpoint",
  { timeout: 120_000 },
  async (t) => {
    const piPath = findExecutable("pi");
    if (piPath === null) {
      t.skip("pi executable is unavailable");
      return;
    }
    const piProblem = piHelpProblem(piPath, ["--agent-dir", "--api-key", "--extension", "--mode", "--model", "--no-approve", "--no-context-files", "--no-extensions", "--no-mcp", "--no-prompt-templates", "--no-skills", "--no-tools", "--offline", "--session-dir", "--session-id"]);
    if (piProblem !== null) {
      t.skip(piProblem);
      return;
    }

    const root = temporaryDirectory(t, "pm-compaction-real-pi-");
    const agentDir = join(root, "agent");
    const sessionDir = join(root, "sessions");
    const home = join(root, "home");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        compaction: { enabled: false, reserveTokens: 100, keepRecentTokens: 0 },
        retry: { enabled: false },
      }),
    );

    const providerLog = join(root, "fake-provider-calls.log");
    const providerExtension = join(root, "fake-provider.js");
    writeFileSync(
      providerExtension,
      [
        'import { appendFileSync } from "node:fs";',
        'import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";',
        '',
        'function streamLocal(model, _context, options = {}) {',
        '  const stream = createAssistantMessageEventStream();',
        '  queueMicrotask(() => {',
        '    const output = {',
        '      role: "assistant",',
        '      content: [],',
        '      api: model.api,',
        '      provider: model.provider,',
        '      model: model.id,',
        '      usage: {',
        '        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,',
        '        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },',
        '      },',
        '      stopReason: "pending",',
        '      timestamp: Date.now(),',
        '    };',
        '    if (options.signal?.aborted) {',
        '      output.stopReason = "aborted";',
        '      output.errorMessage = "aborted";',
        '      stream.push({ type: "error", reason: "aborted", error: output });',
        '      stream.end();',
        '      return;',
        '    }',
        '    appendFileSync(process.env.T029_FAKE_PROVIDER_LOG, "call\\n");',
        '    const text = "local fake response";',
        '    stream.push({ type: "start", partial: output });',
        '    output.content.push({ type: "text", text: "" });',
        '    stream.push({ type: "text_start", contentIndex: 0, partial: output });',
        '    output.content[0].text = text;',
        '    stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });',
        '    stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });',
        '    output.stopReason = "stop";',
        '    stream.push({ type: "done", reason: "stop", message: output });',
        '    stream.end();',
        '  });',
        '  return stream;',
        '}',
        '',
        'export default function (pi) {',
        '  pi.registerProvider("fake-local", {',
        '    name: "T029 Fake Local",',
        '    baseUrl: "http://127.0.0.1:1",',
        '    apiKey: "local",',
        '    api: "t029-fake-api",',
        '    models: [{',
        '      id: "echo", name: "T029 Echo", reasoning: false, input: ["text"],',
        '      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },',
        '      contextWindow: 1000000, maxTokens: 1024,',
        '    }],',
        '    streamSimple: streamLocal,',
        '  });',
        '}',
        '',
      ].join("\n"),
    );

    const extensionEntry = fileURLToPath(
      new URL("../.pi/extensions/compaction-guard.js", import.meta.url),
    );
    const child = spawn(
      piPath,
      [
        "--mode",
        "rpc",
        "--agent-dir",
        agentDir,
        "--session-dir",
        sessionDir,
        "--session-id",
        "t029-real",
        "--model",
        "fake-local/echo",
        "--api-key",
        "local",
        "--no-extensions",
        "--extension",
        extensionEntry,
        "--extension",
        providerExtension,
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-mcp",
        "--no-tools",
        "--no-approve",
        "--offline",
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
          PI_OFFLINE: "1",
          PM_SKILL_STATE_DIR: CHECKPOINT_STATE_ROOT,
          T029_FAKE_PROVIDER_LOG: providerLog,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const rpc = createRpcClient(child);
    t.after(async () => {
      await rpc.stop().catch(() => {});
    });

    const state = await rpc.command("get_state");
    assert.equal(state.success, true, state.error);
    assert.equal(state.data.model.provider, "fake-local");
    assert.equal(state.data.model.id, "echo");
    assert.equal(state.data.sessionId, "t029-real");

    const providerCallCount = () =>
      existsSync(providerLog)
        ? readFileSync(providerLog, "utf8").trim().split("\n").filter(Boolean).length
        : 0;

    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await rpc.promptAndWait(`local turn ${attempt}`);
      const callsBeforeCompaction = providerCallCount();
      const result = await rpc.command("compact", {}, 30_000);
      const callsAfterCompaction = providerCallCount();
      if (attempt <= 5) {
        assert.equal(result.success, true, result.error);
        assert.match(result.data.summary, /local fake response/);
        assert.ok(callsAfterCompaction > callsBeforeCompaction);
      } else {
        assert.equal(result.success, false);
        assert.match(result.error, /Compaction cancelled/);
        assert.equal(callsAfterCompaction, callsBeforeCompaction);
      }
    }

    const entriesResponse = await rpc.command("get_entries");
    assert.equal(entriesResponse.success, true, entriesResponse.error);
    const compactions = entriesResponse.data.entries.filter((entry) => entry.type === "compaction");
    assert.equal(compactions.length, 5);
    assert.ok(compactions.every((entry) => entry.summary.includes("local fake response")));
    assert.ok(
      entriesResponse.data.entries.some(
        (entry) =>
          entry.type === "message" &&
          entry.message?.role === "assistant" &&
          entry.message.provider === "fake-local",
      ),
    );

    const savedPath = checkpointPath(root, "t029-real");
    const checkpoint = validateCheckpoint(JSON.parse(readFileSync(savedPath, "utf8")));
    assert.equal(checkpoint.sessionId, "t029-real");
    assert.equal(checkpoint.compactions, 5);
    assert.equal(checkpoint.reason, "manual");
    assert.match(checkpoint.summary, /local fake response/);
    assert.match(checkpoint.lastUserMessage, /local turn 6/);
    assertPosixMode(statSync(savedPath).mode, 0o600);

    await rpc.stop();
    assert.ok(providerCallCount() >= 11);
    assert.equal(rpc.stderr.includes("sk-"), false);
  },
);

test(
  "a real pi RPC process enforces the exact automatic threshold and cancels the sixth threshold compaction",
  { timeout: 120_000 },
  async (t) => {
    const piPath = findExecutable("pi");
    assert.ok(piPath, "pi executable is required for the real automatic-threshold test");
    const piProblem = piHelpProblem(piPath, ["--agent-dir", "--api-key", "--extension", "--mode", "--model", "--no-approve", "--no-context-files", "--no-extensions", "--no-mcp", "--no-prompt-templates", "--no-skills", "--no-tools", "--offline", "--session-dir", "--session-id"]);
    if (piProblem !== null) {
      t.skip(piProblem);
      return;
    }

    const root = temporaryDirectory(t, "pm-compaction-real-threshold-");
    const agentDir = join(root, "agent");
    const sessionDir = join(root, "sessions");
    const home = join(root, "home");
    for (const directory of [agentDir, sessionDir, home]) {
      mkdirSync(directory, { recursive: true });
    }

    const repositorySettingsPath = fileURLToPath(
      new URL("../.pi/settings.json", import.meta.url),
    );
    const repositorySettings = JSON.parse(readFileSync(repositorySettingsPath, "utf8"));
    const modelKey = "openai-codex/gpt-5.6-sol";
    const reserveTokens = repositorySettings.compaction?.modelOverrides?.[modelKey]?.reserveTokens;
    assert.equal(reserveTokens, 81_601);
    assert.equal(272_000 - reserveTokens, 190_399);
    writeFileSync(
      join(agentDir, "settings.json"),
      `${JSON.stringify({ ...repositorySettings, retry: { enabled: false } }, null, 2)}\n`,
    );

    const usageControl = join(root, "usage.txt");
    const providerLog = join(root, "provider-calls.jsonl");
    const compactionLog = join(root, "compaction-events.jsonl");
    writeFileSync(usageControl, "190399\n");

    const providerExtension = join(root, "threshold-provider.js");
    writeFileSync(
      providerExtension,
      `
import { appendFileSync, readFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
const usagePath = ${JSON.stringify(usageControl)};
const logPath = ${JSON.stringify(providerLog)};
function streamLocal(model, _context, options = {}) {
  const stream = createAssistantMessageEventStream();
  const output = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    try {
      if (options.signal?.aborted) throw new Error("aborted");
      const totalTokens = Number(readFileSync(usagePath, "utf8").trim());
      if (!Number.isSafeInteger(totalTokens) || totalTokens <= 0) {
        throw new Error("invalid synthetic usage");
      }
      output.usage.input = totalTokens;
      output.usage.totalTokens = totalTokens;
      appendFileSync(logPath, JSON.stringify({ totalTokens }) + "\\n", { mode: 0o600 });
      const text = "local automatic-threshold response";
      stream.push({ type: "start", partial: output });
      output.content.push({ type: "text", text: "" });
      stream.push({ type: "text_start", contentIndex: 0, partial: output });
      output.content[0].text = text;
      stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
      stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
      output.stopReason = "stop";
      stream.push({ type: "done", reason: "stop", message: output });
      stream.end();
    } catch (error) {
      output.stopReason = options.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? error.message : String(error);
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  });
  return stream;
}
export default function registerThresholdProvider(pi) {
  pi.registerProvider("openai-codex", {
    name: "T029 local automatic-threshold provider",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "local",
    api: "t029-threshold-local",
    models: [{
      id: "gpt-5.6-sol",
      name: "T029 local GPT-5.6",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 272000,
      maxTokens: 8192,
    }],
    streamSimple: streamLocal,
  });
}
`,
    );

    const compactionExtension = join(root, "threshold-compaction.js");
    writeFileSync(
      compactionExtension,
      `
import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(compactionLog)};
let sequence = 0;
function record(type, event) {
  appendFileSync(logPath, JSON.stringify({
    type,
    reason: event.reason ?? null,
    aborted: event.aborted ?? null,
    reserveTokens: event.preparation?.settings?.reserveTokens ?? null,
    keepRecentTokens: event.preparation?.settings?.keepRecentTokens ?? null,
    tokensBefore: event.preparation?.tokensBefore ?? null,
  }) + "\\n", { mode: 0o600 });
}
export default function provideLocalCompactions(pi) {
  pi.on("session_before_compact", (event) => {
    record("session_before_compact", event);
    sequence += 1;
    return {
      compaction: {
        summary: "automatic threshold compaction " + sequence,
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
      },
    };
  });
  pi.on("session_compact", (event) => record("session_compact", event));
  pi.on("session_compact_failed", (event) => record("session_compact_failed", event));
}
`,
    );

    const extensionEntry = fileURLToPath(
      new URL("../.pi/extensions/compaction-guard.js", import.meta.url),
    );
    const child = spawn(
      piPath,
      [
        "--mode",
        "rpc",
        "--agent-dir",
        agentDir,
        "--session-dir",
        sessionDir,
        "--session-id",
        "t029-threshold-low",
        "--model",
        modelKey,
        "--api-key",
        "local",
        "--no-extensions",
        "--extension",
        providerExtension,
        "--extension",
        compactionExtension,
        "--extension",
        extensionEntry,
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-mcp",
        "--no-tools",
        "--no-approve",
        "--offline",
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
          PI_OFFLINE: "1",
          PM_SKILL_STATE_DIR: CHECKPOINT_STATE_ROOT,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const rpc = createRpcClient(child);
    t.after(async () => {
      await rpc.stop().catch(() => {});
    });

    const parseJsonLines = (path) =>
      existsSync(path)
        ? readFileSync(path, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
    const largeOutputCommand = `node -e "process.stdout.write('x'.repeat(120000))"`;
    const appendLargeContext = async () => {
      for (let index = 0; index < 3; index += 1) {
        const result = await rpc.command(
          "bash",
          { command: largeOutputCommand, excludeFromContext: false },
          30_000,
        );
        assert.equal(result.success, true, result.error);
        assert.equal(result.data.truncated, true);
      }
    };

    const initialState = await rpc.command("get_state");
    assert.equal(initialState.success, true, initialState.error);
    assert.equal(initialState.data.model.provider, "openai-codex");
    assert.equal(initialState.data.model.id, "gpt-5.6-sol");
    assert.equal(initialState.data.model.contextWindow, 272_000);

    await appendLargeContext();
    await rpc.promptAndWait("exact lower automatic threshold boundary");
    const lowerStats = await rpc.command("get_session_stats");
    assert.equal(lowerStats.success, true, lowerStats.error);
    assert.equal(lowerStats.data.contextUsage.tokens, 190_399);
    assert.equal(lowerStats.data.contextUsage.contextWindow, 272_000);
    const lowerEntries = await rpc.command("get_entries");
    assert.equal(lowerEntries.success, true, lowerEntries.error);
    assert.equal(
      lowerEntries.data.entries.filter((entry) => entry.type === "compaction").length,
      0,
    );
    assert.deepEqual(parseJsonLines(compactionLog), []);

    const newSession = await rpc.command("new_session");
    assert.equal(newSession.success, true, newSession.error);
    assert.equal(newSession.data.cancelled, false);
    const highState = await rpc.command("get_state");
    assert.equal(highState.success, true, highState.error);
    assert.notEqual(highState.data.sessionId, initialState.data.sessionId);
    writeFileSync(usageControl, "190400\n");

    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await appendLargeContext();
      await rpc.promptAndWait(`automatic threshold turn ${attempt}`);
      const entries = await rpc.command("get_entries");
      assert.equal(entries.success, true, entries.error);
      assert.equal(
        entries.data.entries.filter((entry) => entry.type === "compaction").length,
        Math.min(attempt, 5),
      );
    }

    const providerCalls = parseJsonLines(providerLog);
    assert.deepEqual(
      providerCalls.map(({ totalTokens }) => totalTokens),
      [190_399, 190_400, 190_400, 190_400, 190_400, 190_400, 190_400],
    );

    const observed = parseJsonLines(compactionLog);
    const before = observed.filter(({ type }) => type === "session_before_compact");
    const completed = observed.filter(({ type }) => type === "session_compact");
    const failed = observed.filter(({ type }) => type === "session_compact_failed");
    assert.equal(before.length, 6);
    assert.equal(completed.length, 5);
    assert.equal(failed.length, 1);
    assert.ok(before.every(({ reason }) => reason === "threshold"));
    assert.ok(before.every((event) => event.reserveTokens === 81_601));
    assert.ok(before.every((event) => event.keepRecentTokens === 20_000));
    assert.ok(before.every((event) => event.tokensBefore === 190_400));
    assert.equal(failed[0].reason, "threshold");
    assert.equal(failed[0].aborted, true);

    const savedPath = checkpointPath(root, highState.data.sessionId);
    const checkpoint = validateCheckpoint(JSON.parse(readFileSync(savedPath, "utf8")));
    assert.equal(checkpoint.sessionId, highState.data.sessionId);
    assert.equal(checkpoint.compactions, 5);
    assert.equal(checkpoint.reason, "threshold");
    assert.equal(checkpoint.usage.tokens, 190_400);
    assert.equal(checkpoint.usage.contextWindow, 272_000);
    assert.match(checkpoint.summary, /automatic threshold compaction 5/);
    assert.match(checkpoint.lastUserMessage, /automatic threshold turn 6/);

    await rpc.stop();
    assert.equal(rpc.stderr.includes("sk-"), false);
  },
);
