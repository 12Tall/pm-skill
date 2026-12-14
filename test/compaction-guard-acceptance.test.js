import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import {
  delimiter,
  dirname,
  join,
  resolve,
} from "node:path";
import { StringDecoder } from "node:string_decoder";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "host compaction guards are not part of the Windows core scope");
import { piHelpProblem } from "./pi-help.js";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GUARD_PATH = join(ROOT, "hosts", "pi", "compaction-guard.js");
const ENTRY_PATH = join(ROOT, ".pi", "extensions", "compaction-guard.js");
const PROJECT_CLI = join(ROOT, "src", "project-cli.js");
const { default: registerCompactionGuard } = await import(pathToFileURL(GUARD_PATH));
const { default: projectCompactionGuard } = await import(pathToFileURL(ENTRY_PATH));
const {
  createCheckpoint,
  validateCheckpoint,
} = await import("../src/compaction-policy.js");
const { readSessionCheckpoint } = await import("../src/session-checkpoint.js");

const ISO_TIME = "2026-01-02T03:04:05.678Z";
const CHECKPOINT_STATE_ROOT = join(tmpdir(), `pm-pi-checkpoint-state-${process.pid}`);
process.env.PM_SKILL_STATE_DIR = CHECKPOINT_STATE_ROOT;

function temporaryDirectory(t, prefix = "pm-compaction-guard-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function cleanChildEnv(overrides = {}) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: join(tmpdir(), "pm-t029-isolated-home"),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TMPDIR: tmpdir(),
    ...overrides,
  };
}

function run(command, args, { cwd = ROOT, env = cleanChildEnv(), timeout = 20_000 } = {}) {
  return spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout,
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

function git(project, ...args) {
  return runOk("git", ["-C", project, ...args]);
}

function initializeGitProject(project, { ignored = true, commit = false } = {}) {
  mkdirSync(project, { recursive: true });
  runOk("git", ["init", "-q", project]);
  if (ignored) writeFileSync(join(project, ".gitignore"), ".pm/\n");
  else writeFileSync(join(project, ".gitignore"), "# deliberately does not ignore .pm\n");
  writeFileSync(join(project, "README.md"), "SYNTHETIC TEST ONLY\n");
  if (commit) {
    git(project, "config", "user.name", "Synthetic Acceptance");
    git(project, "config", "user.email", "synthetic@example.invalid");
    git(project, "add", ".gitignore", "README.md");
    git(project, "commit", "-q", "-m", "synthetic baseline");
  }
}

function initializeSyntheticPlan(project, name = "SYNTHETIC T-029 PROJECT") {
  const result = runOk(process.execPath, [
    PROJECT_CLI,
    "init",
    "--project",
    project,
    "--name",
    name,
    "--objective",
    "SYNTHETIC TEST ONLY compaction checkpoint plan brief",
  ]);
  return JSON.parse(result.stdout);
}

function compactionEntry(id, summary = `summary ${id}`, parentId = null) {
  return {
    type: "compaction",
    id,
    parentId,
    timestamp: ISO_TIME,
    summary,
    firstKeptEntryId: id,
    tokensBefore: 10_000,
  };
}

function userEntry(id, text, parentId = null) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: ISO_TIME,
    message: {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.parse(ISO_TIME),
    },
  };
}

function assistantEntry(id, text, parentId = null) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: ISO_TIME,
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      provider: "synthetic",
      model: "synthetic",
      usage: {},
      stopReason: "stop",
      timestamp: Date.parse(ISO_TIME),
    },
  };
}

function toolEntry(id, text, parentId = null) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: ISO_TIME,
    message: {
      role: "toolResult",
      toolCallId: `call-${id}`,
      toolName: "read",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: Date.parse(ISO_TIME),
    },
  };
}

function compactEvent(reason = "manual") {
  return {
    reason,
    willRetry: reason === "overflow",
    signal: new AbortController().signal,
    customInstructions: undefined,
    branchEntries: [],
    preparation: {
      messagesToSummarize: [],
      turnPrefixMessages: [],
      previousSummary: null,
      fileOps: { read: [], modified: [] },
      tokensBefore: 50_000,
      firstKeptEntryId: "kept-entry",
      settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
    },
  };
}

async function execWithoutShell(command, args, options = {}) {
  return new Promise((resolveResult) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: cleanChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    let killed = false;
    const timeoutMs = Number.isFinite(options.timeout) && options.timeout > 0
      ? options.timeout
      : 22_000;
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.once("error", (error) => {
      clearTimeout(timer);
      resolveResult({
        stdout: "",
        stderr: error.message,
        code: -1,
        killed,
        truncated: false,
      });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolveResult({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        code: code ?? (signal === "SIGTERM" ? 143 : 1),
        killed,
        truncated: false,
      });
    });
    if (options.signal) {
      const abort = () => {
        killed = true;
        child.kill("SIGTERM");
      };
      if (options.signal.aborted) abort();
      else options.signal.addEventListener("abort", abort, { once: true });
    }
  });
}

function createHarness({
  cwd,
  entries = [],
  branchEntries,
  sessionId = "session-guard-001",
  sessionFile,
  mode = "tui",
  hasUI = true,
  usage = { tokens: 70_000, contextWindow: 100_000, percent: 70 },
  getEntries,
} = {}) {
  const state = {
    cwd,
    entries,
    branchEntries: branchEntries ?? entries,
    sessionId,
    sessionFile: sessionFile ?? join(cwd, "synthetic-session.jsonl"),
    mode,
    hasUI,
    usage,
    getEntries,
  };
  const handlers = new Map();
  const commands = new Map();
  const calls = {
    appendEntries: [],
    sendMessages: [],
    notifications: [],
    statuses: [],
    getEntries: 0,
    getBranch: 0,
    forbidden: [],
  };
  let entryNumber = 0;
  const pi = {
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {
        const current = handlers.get(name) ?? [];
        handlers.set(name, current.filter((candidate) => candidate !== handler));
      };
    },
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    appendEntry(customType, data) {
      calls.appendEntries.push({ customType, data: structuredClone(data) });
      entryNumber += 1;
      state.entries.push({
        type: "custom",
        id: `custom-${entryNumber}`,
        parentId: null,
        timestamp: new Date().toISOString(),
        customType,
        data: structuredClone(data),
      });
    },
    sendMessage(message, options) {
      calls.sendMessages.push({
        message: structuredClone(message),
        options: options === undefined ? undefined : structuredClone(options),
      });
    },
    exec: execWithoutShell,
    setModel() {
      calls.forbidden.push("setModel");
      throw new Error("must not change model/global settings");
    },
    sendUserMessage() {
      calls.forbidden.push("sendUserMessage");
      throw new Error("restore must use sendMessage");
    },
  };
  const result = registerCompactionGuard(pi);
  assert.equal(result, undefined);

  function context(overrides = {}) {
    const ui = {
      notify(message, kind) {
        calls.notifications.push({ message: String(message), kind: kind ?? null });
      },
      setStatus(key, value) {
        calls.statuses.push({ key, value: value === undefined ? undefined : String(value) });
      },
      setWidget() {
        calls.forbidden.push("setWidget");
      },
    };
    return {
      cwd: state.cwd,
      mode: state.mode,
      hasUI: state.hasUI,
      ui,
      sessionManager: {
        getEntries() {
          calls.getEntries += 1;
          if (state.getEntries) return state.getEntries();
          return state.entries;
        },
        getBranch() {
          calls.getBranch += 1;
          return state.branchEntries;
        },
        getSessionId() {
          return state.sessionId;
        },
        getSessionFile() {
          return state.sessionFile;
        },
      },
      getContextUsage() {
        return state.usage;
      },
      newSession() {
        calls.forbidden.push("newSession");
        throw new Error("must not create a session automatically");
      },
      shutdown() {
        calls.forbidden.push("shutdown");
        throw new Error("must not stop running work");
      },
      ...overrides,
    };
  }

  async function emit(name, event = {}, overrides = {}) {
    let returned;
    for (const handler of handlers.get(name) ?? []) {
      const value = await handler(event, context(overrides));
      if (value !== undefined) returned = value;
    }
    return returned;
  }

  async function command(name, args = "", overrides = {}) {
    const definition = commands.get(name);
    assert.ok(definition, `missing /${name} command`);
    return definition.handler(args, context(overrides));
  }

  return { state, handlers, commands, calls, emit, command, context };
}

function checkpointPath(cwd, sessionId) {
  const hash = createHash("sha256").update(realpathSync.native(cwd)).digest("hex").slice(0, 32);
  return join(CHECKPOINT_STATE_ROOT, "checkpoints", hash, `${sessionId}.json`);
}

function readCheckpoint(path) {
  const value = JSON.parse(readFileSync(path, "utf8"));
  assert.doesNotThrow(() => validateCheckpoint(value));
  return value;
}

function writeCheckpointFile(project, value, { mtime = new Date(value.createdAt) } = {}) {
  const directory = join(project, ".pm", "checkpoints");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const path = join(directory, `${value.sessionId}.json`);
  writeFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  utimesSync(path, mtime, mtime);
  return path;
}

function limitEntries() {
  return Array.from({ length: 5 }, (_, index) => compactionEntry(`compact-${index + 1}`));
}

function limitReminderCount(calls) {
  return calls.notifications.filter(({ message }) => /new\s*session|新.{0,8}session/iu.test(message)).length;
}

test("both named extension paths export a factory and register the required commands and lifecycle handlers", () => {
  assert.equal(typeof registerCompactionGuard, "function");
  assert.equal(typeof projectCompactionGuard, "function");
  const root = mkdtempSync(join(tmpdir(), "pm-compaction-registration-"));
  try {
    const harness = createHarness({ cwd: root });
    assert.ok(harness.handlers.has("session_before_compact"));
    assert.ok(harness.handlers.has("session_compact"));
    assert.ok(harness.handlers.has("session_start"));
    assert.ok(harness.commands.has("pm-checkpoint"));
    assert.ok(harness.commands.has("pm-restore"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the host guard imports only the contracted core modules", () => {
  const source = readFileSync(GUARD_PATH, "utf8");
  const specifiers = [
    ...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)["']([^"']+)["']/gu),
  ].map((match) => match[1]);
  const allowed = new Set([
    "../../src/compaction-policy.js",
    "../../src/session-checkpoint.js",
    "../../src/mandatory-rules.js",
    "../../src/project-rules.js",
  ]);
  assert.ok(specifiers.includes("../../src/compaction-policy.js"));
  assert.ok(specifiers.includes("../../src/session-checkpoint.js"));
  assert.ok(specifiers.includes("../../src/mandatory-rules.js"));
  assert.ok(specifiers.includes("../../src/project-rules.js"));
  for (const specifier of specifiers) {
    assert.ok(allowed.has(specifier), `unexpected guard dependency: ${specifier}`);
  }
});

test("manual, threshold, and overflow attempts share one entry-derived count while failed and cancelled attempts add nothing", async (t) => {
  const project = temporaryDirectory(t);
  const entries = [
    compactionEntry("manual-1"),
    compactionEntry("threshold-1"),
    compactionEntry("overflow-1"),
    compactionEntry("manual-2"),
  ];
  const harness = createHarness({ cwd: project, entries });

  for (const reason of ["manual", "threshold", "overflow"]) {
    const result = await harness.emit("session_before_compact", compactEvent(reason));
    assert.equal(result?.cancel, undefined);
  }
  await harness.emit("session_compact_failed", {
    reason: "threshold",
    errorMessage: "synthetic provider failure",
    aborted: false,
    willRetry: false,
    fromExtension: false,
  });
  await harness.emit("session_compact_failed", {
    reason: "manual",
    aborted: true,
    willRetry: false,
    fromExtension: false,
  });
  assert.equal(entries.filter(({ type }) => type === "compaction").length, 4);
  assert.equal((await harness.emit("session_before_compact", compactEvent("manual")))?.cancel, undefined);

  const fifth = compactionEntry("threshold-2");
  entries.push(fifth);
  await harness.emit("session_compact", {
    compactionEntry: fifth,
    fromExtension: false,
    reason: "threshold",
    willRetry: false,
  });
  const denied = await harness.emit("session_before_compact", compactEvent("overflow"));
  assert.equal(denied?.cancel, true);
  assert.match(harness.calls.statuses.at(-1)?.value ?? "", /5\s*\/\s*5/);
});

test("the limit count includes compactions on branches abandoned by /tree", async (t) => {
  const project = temporaryDirectory(t);
  const activeBranch = [compactionEntry("active-1"), compactionEntry("active-2")];
  const allEntries = [
    ...activeBranch,
    { ...compactionEntry("left-1"), parentId: "branch-root" },
    { ...compactionEntry("left-2"), parentId: "left-1" },
    { ...compactionEntry("other-root"), parentId: null },
  ];
  const harness = createHarness({ cwd: project, entries: allEntries, branchEntries: activeBranch });
  const result = await harness.emit("session_before_compact", compactEvent("manual"));
  assert.equal(result?.cancel, true);
  assert.ok(harness.calls.getEntries > 0);
  assert.equal(harness.calls.getBranch, 0);
});

test("unreadable session entries deny compaction and explain that the count is unknown", async (t) => {
  const project = temporaryDirectory(t);
  const harness = createHarness({
    cwd: project,
    getEntries() {
      throw new Error("synthetic unreadable session entries");
    },
  });
  const result = await harness.emit("session_before_compact", compactEvent("manual"));
  assert.equal(result?.cancel, true);
  assert.match(
    harness.calls.notifications.map(({ message }) => message).join("\n"),
    /unknown|未知|无法读取|不可读/iu,
  );
});

test("reload, resume, and process restart preserve the same session count; /new starts at zero", async (t) => {
  const project = temporaryDirectory(t);
  const entries = limitEntries();
  const first = createHarness({ cwd: project, entries, sessionId: "same-session" });
  await first.emit("session_start", { reason: "reload" });
  assert.match(first.calls.statuses.at(-1)?.value ?? "", /5\s*\/\s*5/);
  assert.equal((await first.emit("session_before_compact", compactEvent()))?.cancel, true);
  assert.equal(limitReminderCount(first.calls), 1);

  const restarted = createHarness({ cwd: project, entries, sessionId: "same-session" });
  await restarted.emit("session_start", {
    reason: "resume",
    previousSessionFile: join(project, "previous.jsonl"),
  });
  assert.match(restarted.calls.statuses.at(-1)?.value ?? "", /5\s*\/\s*5/);
  assert.equal((await restarted.emit("session_before_compact", compactEvent()))?.cancel, true);
  assert.equal(limitReminderCount(restarted.calls), 0, "the same session must not pop again after restart/resume");

  const fresh = createHarness({ cwd: project, entries: [], sessionId: "new-session" });
  await fresh.emit("session_start", {
    reason: "new",
    previousSessionFile: join(project, "same-session.jsonl"),
  });
  assert.match(fresh.calls.statuses.at(-1)?.value ?? "", /0\s*\/\s*5/);
  assert.equal((await fresh.emit("session_before_compact", compactEvent()))?.cancel, undefined);
});

test("/fork and /clone both persist a copied-entry baseline once and then count only new compactions", async (t) => {
  const root = temporaryDirectory(t);
  for (const operation of ["fork", "clone"]) {
    const project = join(root, operation);
    mkdirSync(project);
    const copied = [compactionEntry(`${operation}-copied-1`), compactionEntry(`${operation}-copied-2`)];
    const sessionId = `${operation}-new-session`;
    const harness = createHarness({ cwd: project, entries: copied, sessionId });
    await harness.emit("session_start", {
      reason: "fork",
      previousSessionFile: join(project, `${operation}-parent.jsonl`),
    });
    assert.deepEqual(harness.calls.appendEntries, [{
      customType: "pm-compaction-baseline",
      data: { sessionId, baseline: 2 },
    }]);
    assert.equal((await harness.emit("session_before_compact", compactEvent()))?.cancel, undefined);

    copied.push(compactionEntry(`${operation}-new-1`));
    assert.equal((await harness.emit("session_before_compact", compactEvent()))?.cancel, undefined);
    await harness.emit("session_start", { reason: "reload" });
    assert.equal(harness.calls.appendEntries.length, 1, "reload must not append another baseline");
    assert.match(harness.calls.statuses.at(-1)?.value ?? "", /1\s*\/\s*5/);

    const restarted = createHarness({ cwd: project, entries: copied, sessionId });
    await restarted.emit("session_start", { reason: "resume" });
    assert.deepEqual(restarted.calls.appendEntries, [], "a persisted baseline must survive extension restart");
    assert.match(restarted.calls.statuses.at(-1)?.value ?? "", /1\s*\/\s*5/);
  }
});

test("the sixth attempt atomically writes a valid 0600 checkpoint in a 0700 directory with bounded, non-secret content", async (t) => {
  const root = temporaryDirectory(t);
  const project = join(root, "project with spaces");
  initializeGitProject(project, { ignored: true, commit: true });
  initializeSyntheticPlan(project, "SYNTHETIC T-029 PLAN NAME");

  const oldChat = "OLD_CHAT_SENTINEL_029";
  const assistantText = "ASSISTANT_CHAT_SENTINEL_029";
  const toolOutput = "TOOL_OUTPUT_SENTINEL_029";
  const fileContents = "FILE_CONTENT_SENTINEL_029";
  const environmentValue = "ENVIRONMENT_SENTINEL_029";
  const credentialValue = "CREDENTIAL_SENTINEL_029";
  const latestUser = "Latest bounded user request for checkpoint restore.";
  const latestSummary = "Latest bounded compaction summary.";
  const changedName = "changed-file-name-only.txt";
  writeFileSync(join(project, changedName), `${fileContents}\n`);

  const entries = [
    userEntry("old-user", oldChat),
    assistantEntry("assistant", assistantText, "old-user"),
    toolEntry("tool", toolOutput, "assistant"),
    compactionEntry("c1", "first summary"),
    compactionEntry("c2", "second summary"),
    compactionEntry("c3", "third summary"),
    compactionEntry("c4", "fourth summary"),
    compactionEntry("c5", latestSummary),
    userEntry("latest-user", latestUser, "c5"),
  ];
  const sessionId = "content-session-029";
  const sessionFile = join(root, "sessions", `${sessionId}.jsonl`);
  const harness = createHarness({ cwd: project, entries, sessionId, sessionFile });

  const previousEnvironment = process.env.PM_SYNTHETIC_ENV_SENTINEL_029;
  const previousCredential = process.env.PM_SYNTHETIC_CREDENTIAL_029;
  process.env.PM_SYNTHETIC_ENV_SENTINEL_029 = environmentValue;
  process.env.PM_SYNTHETIC_CREDENTIAL_029 = credentialValue;
  try {
    const result = await harness.emit("session_before_compact", compactEvent("manual"));
    assert.equal(result?.cancel, true);
  } finally {
    if (previousEnvironment === undefined) delete process.env.PM_SYNTHETIC_ENV_SENTINEL_029;
    else process.env.PM_SYNTHETIC_ENV_SENTINEL_029 = previousEnvironment;
    if (previousCredential === undefined) delete process.env.PM_SYNTHETIC_CREDENTIAL_029;
    else process.env.PM_SYNTHETIC_CREDENTIAL_029 = previousCredential;
  }

  const stored = await readSessionCheckpoint(project, sessionId);
  assert.equal(stored.location, "db");
  const checkpoint = stored.checkpoint;
  assert.equal(checkpoint.sessionId, sessionId);
  assert.equal(checkpoint.sessionFile, sessionFile);
  assert.equal(checkpoint.compactions, 5);
  assert.equal(checkpoint.reason, "manual");
  assert.deepEqual(checkpoint.usage, { tokens: 70_000, contextWindow: 100_000, percent: 70 });
  assert.equal(checkpoint.summary, latestSummary);
  assert.equal(checkpoint.lastUserMessage, latestUser);

  const branch = git(project, "branch", "--show-current").stdout.trim();
  const head = git(project, "rev-parse", "HEAD").stdout.trim();
  assert.match(JSON.stringify(checkpoint.git), new RegExp(branch));
  assert.match(JSON.stringify(checkpoint.git), new RegExp(head));
  assert.match(JSON.stringify(checkpoint.git), new RegExp(changedName));
  assert.match(JSON.stringify(checkpoint.plan), /SYNTHETIC T-029 PLAN NAME/);

  const serialized = JSON.stringify(checkpoint);
  for (const secret of [oldChat, assistantText, toolOutput, fileContents, environmentValue, credentialValue]) {
    assert.doesNotMatch(serialized, new RegExp(secret));
  }
  assert.equal(existsSync(join(project, ".pm", "checkpoints")), false);
  assert.equal(limitReminderCount(harness.calls), 1);
  assert.match(harness.calls.statuses.at(-1)?.value ?? "", /5\s*\/\s*5/);
  assert.deepEqual(harness.calls.forbidden, []);
});

test("repeated sixth attempts update one checkpoint, show one reminder per session, and keep the 5/5 status", async (t) => {
  const project = temporaryDirectory(t);
  const sessionId = "repeat-session-029";
  const harness = createHarness({ cwd: project, entries: limitEntries(), sessionId });

  assert.equal((await harness.emit("session_before_compact", compactEvent("manual")))?.cancel, true);
  const path = checkpointPath(project, sessionId);
  assert.equal(readCheckpoint(path).reason, "manual");
  harness.state.usage = { tokens: 80_000, contextWindow: 100_000, percent: 80 };
  assert.equal((await harness.emit("session_before_compact", compactEvent("threshold")))?.cancel, true);
  const updated = readCheckpoint(path);
  assert.equal(updated.reason, "threshold");
  assert.deepEqual(updated.usage, { tokens: 80_000, contextWindow: 100_000, percent: 80 });
  assert.deepEqual(readdirSync(dirname(path)), [`${sessionId}.json`]);
  assert.equal(limitReminderCount(harness.calls), 1);
  assert.match(harness.calls.statuses.at(-1)?.value ?? "", /5\s*\/\s*5/);
});

test("JSON and print modes cancel and save at the limit without showing a popup", async (t) => {
  const root = temporaryDirectory(t);
  for (const mode of ["json", "print"]) {
    const project = join(root, mode);
    mkdirSync(project);
    const sessionId = `${mode}-session-029`;
    const harness = createHarness({
      cwd: project,
      entries: limitEntries(),
      sessionId,
      mode,
      hasUI: false,
    });
    const result = await harness.emit("session_before_compact", compactEvent("manual"));
    assert.equal(result?.cancel, true);
    assert.equal(existsSync(checkpointPath(project, sessionId)), true);
    assert.deepEqual(harness.calls.notifications, []);
  }
});

test("an un-ignored .pm path is not created and the sixth compaction remains cancelled", async (t) => {
  const root = temporaryDirectory(t);
  const project = join(root, "unignored-project");
  initializeGitProject(project, { ignored: false, commit: true });
  const harness = createHarness({ cwd: project, entries: limitEntries(), sessionId: "unignored-session" });
  const result = await harness.emit("session_before_compact", compactEvent());
  assert.equal(result?.cancel, true);
  assert.equal(existsSync(join(project, ".pm")), false);
  assert.match(
    harness.calls.notifications.map(({ message }) => message).join("\n"),
    /ignore|忽略/iu,
  );
});

test("checkpoint write failures still cancel and explicitly say that the checkpoint was not saved", async (t) => {
  const project = temporaryDirectory(t);
  const sessionId = "save-failure-session";
  const target = checkpointPath(project, sessionId);
  mkdirSync(target, { recursive: true });
  const harness = createHarness({ cwd: project, entries: limitEntries(), sessionId });
  const result = await harness.emit("session_before_compact", compactEvent());
  assert.equal(result?.cancel, true);
  assert.equal(statSync(target).isDirectory(), true);
  assert.match(
    harness.calls.notifications.map(({ message }) => message).join("\n"),
    /现场未保存/,
  );
});

test("checkpoint-directory and checkpoint-file symlinks are refused for writes and reads", async (t) => {
  const root = temporaryDirectory(t);

  const directoryProject = join(root, "directory-link-project");
  const outsideDirectory = join(root, "outside-checkpoints");
  mkdirSync(join(directoryProject, ".pm"), { recursive: true });
  mkdirSync(outsideDirectory);
  symlinkSync(outsideDirectory, join(directoryProject, ".pm", "checkpoints"), "dir");
  const directoryHarness = createHarness({
    cwd: directoryProject,
    entries: limitEntries(),
    sessionId: "directory-link-session",
  });
  assert.equal((await directoryHarness.emit("session_before_compact", compactEvent()))?.cancel, true);
  assert.deepEqual(readdirSync(outsideDirectory), []);

  const fileProject = join(root, "file-link-project");
  const checkpoints = join(fileProject, ".pm", "checkpoints");
  mkdirSync(checkpoints, { recursive: true });
  const outsideFile = join(root, "outside-checkpoint.json");
  const outsideValue = createCheckpoint({
    sessionId: "other-session",
    sessionFile: "/synthetic/other.jsonl",
    createdAt: ISO_TIME,
    compactions: 3,
    reason: "manual",
    summary: "outside summary",
  });
  writeFileSync(outsideFile, `${JSON.stringify(outsideValue)}\n`);
  const before = readFileSync(outsideFile);
  const currentSession = "file-link-session";
  symlinkSync(outsideFile, join(checkpoints, `${currentSession}.json`));
  const writeHarness = createHarness({ cwd: fileProject, entries: limitEntries(), sessionId: currentSession });
  assert.equal((await writeHarness.emit("session_before_compact", compactEvent()))?.cancel, true);
  assert.deepEqual(readFileSync(outsideFile), before);

  rmSync(join(checkpoints, `${currentSession}.json`));
  symlinkSync(outsideFile, join(checkpoints, "other-session.json"));
  const restoreHarness = createHarness({ cwd: fileProject, entries: [], sessionId: currentSession });
  await restoreHarness.command("pm-restore");
  assert.deepEqual(restoreHarness.calls.sendMessages, []);
  assert.match(
    [
      ...directoryHarness.calls.notifications,
      ...writeHarness.calls.notifications,
      ...restoreHarness.calls.notifications,
    ].map(({ message }) => message).join("\n"),
    /symbolic|symlink|符号链接/iu,
  );
});

test("/pm-checkpoint saves at any count and displays the exact path", async (t) => {
  const project = temporaryDirectory(t);
  const sessionId = "command-checkpoint-session";
  const harness = createHarness({
    cwd: project,
    entries: [compactionEntry("one"), compactionEntry("two")],
    sessionId,
  });
  await harness.command("pm-checkpoint");
  const path = checkpointPath(project, sessionId);
  const checkpoint = readCheckpoint(path);
  assert.equal(checkpoint.compactions, 2);
  assert.match(
    harness.calls.notifications.map(({ message }) => message).join("\n"),
    new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
});

test("/pm-restore skips invalid and current-session checkpoints, injects the latest other valid one as historical non-instruction context, and does not trigger a turn", async (t) => {
  const project = temporaryDirectory(t);
  const currentSession = "restore-current-session";
  const chosen = createCheckpoint({
    sessionId: "restore-chosen-session",
    sessionFile: "/synthetic/chosen.jsonl",
    createdAt: "2026-01-03T00:00:00.000Z",
    compactions: 5,
    reason: "manual",
    summary: "CHOSEN_RESTORE_SUMMARY_029",
    lastUserMessage: "chosen latest user message",
  });
  const older = createCheckpoint({
    sessionId: "restore-older-session",
    sessionFile: "/synthetic/older.jsonl",
    createdAt: "2026-01-01T00:00:00.000Z",
    compactions: 4,
    reason: "manual",
    summary: "OLDER_RESTORE_SUMMARY_029",
  });
  const own = createCheckpoint({
    sessionId: currentSession,
    sessionFile: "/synthetic/current.jsonl",
    createdAt: "2026-01-04T00:00:00.000Z",
    compactions: 5,
    reason: "manual",
    summary: "OWN_RESTORE_SUMMARY_029",
  });
  writeCheckpointFile(project, older);
  writeCheckpointFile(project, chosen);
  writeCheckpointFile(project, own);
  const invalidPath = join(project, ".pm", "checkpoints", "invalid-newest.json");
  writeFileSync(invalidPath, "{not json\n", { mode: 0o600 });
  const newest = new Date("2026-01-05T00:00:00.000Z");
  utimesSync(invalidPath, newest, newest);

  const harness = createHarness({ cwd: project, entries: [], sessionId: currentSession });
  await harness.command("pm-restore");
  assert.equal(harness.calls.sendMessages.length, 1);
  const [{ message, options }] = harness.calls.sendMessages;
  const serialized = JSON.stringify(message);
  assert.match(serialized, /CHOSEN_RESTORE_SUMMARY_029/);
  assert.doesNotMatch(serialized, /OLDER_RESTORE_SUMMARY_029|OWN_RESTORE_SUMMARY_029/);
  assert.match(serialized, /historical|历史/iu);
  assert.match(serialized, /not.{0,12}instruction|不是.{0,8}指令|非指令|不构成.{0,8}指令/iu);
  assert.notEqual(options?.triggerTurn, true);
  assert.deepEqual(harness.calls.forbidden, []);
});

test("a new session with an available checkpoint only advertises /pm-restore and never auto-loads it", async (t) => {
  const root = temporaryDirectory(t);
  for (const reason of ["startup", "new"]) {
    const project = join(root, reason);
    mkdirSync(project);
    writeCheckpointFile(project, createCheckpoint({
      sessionId: `previous-${reason}-session`,
      sessionFile: `/synthetic/previous-${reason}.jsonl`,
      createdAt: ISO_TIME,
      compactions: 5,
      reason: "manual",
      summary: "available summary",
    }));
    const harness = createHarness({ cwd: project, entries: [], sessionId: `brand-new-${reason}-session` });
    await harness.emit("session_start", {
      reason,
      previousSessionFile: reason === "new" ? `/synthetic/previous-${reason}.jsonl` : undefined,
    });
    assert.deepEqual(harness.calls.sendMessages, []);
    assert.match(
      harness.calls.notifications.map(({ message }) => message).join("\n"),
      /\/pm-restore/,
    );
    assert.deepEqual(harness.calls.forbidden, []);
  }
});

test("git and project-brief subprocess inputs are not shell-interpreted", async (t) => {
  const root = temporaryDirectory(t);
  const marker = "PM_T029_INJECTION_MARKER";
  const project = join(root, `project;touch ${marker}`);
  initializeGitProject(project, { ignored: true, commit: true });
  initializeSyntheticPlan(project, "SYNTHETIC SHELL ARGUMENT PROJECT");
  const oldCwd = process.cwd();
  process.chdir(root);
  try {
    const harness = createHarness({ cwd: project, entries: limitEntries(), sessionId: "shell-args-session" });
    assert.equal((await harness.emit("session_before_compact", compactEvent()))?.cancel, true);
    assert.equal((await readSessionCheckpoint(project, "shell-args-session")).location, "db");
  } finally {
    process.chdir(oldCwd);
  }
  assert.equal(existsSync(join(root, marker)), false);
  assert.equal(existsSync(join(project, marker)), false);
});

test("a hung git child is bounded by a timeout and cannot make the compaction gate hang indefinitely", { timeout: 25_000 }, async (t) => {
  const root = temporaryDirectory(t);
  const project = join(root, "hung-git-project");
  const bin = join(root, "bin");
  const log = join(root, "git-argv.json");
  mkdirSync(project);
  mkdirSync(bin);
  const fakeGit = join(bin, "git");
  writeFileSync(fakeGit, `#!${process.execPath}\nconst { writeFileSync } = require("node:fs");\nwriteFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\nsetTimeout(() => {}, 120000);\n`);
  chmodSync(fakeGit, 0o755);

  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
  const started = Date.now();
  try {
    const harness = createHarness({ cwd: project, entries: limitEntries(), sessionId: "hung-git-session" });
    const result = await harness.emit("session_before_compact", compactEvent());
    assert.equal(result?.cancel, true);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
  assert.equal(existsSync(log), true, "the controlled fake git must have been invoked");
  assert.ok(Date.now() - started < 20_000, "git timeout must be bounded below the test deadline");
});

function findExecutable(name) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function startRpcProcess({ binary, args, cwd, env }) {
  const child = spawn(binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const decoder = new StringDecoder("utf8");
  const records = [];
  const pending = new Map();
  let buffer = "";
  let stderr = "";
  let sequence = 0;
  let parseError;
  let exited = false;

  function accept(record) {
    records.push(record);
    if (record.type === "response" && typeof record.id === "string") {
      const waiter = pending.get(record.id);
      if (waiter) {
        pending.delete(record.id);
        clearTimeout(waiter.timer);
        waiter.resolve(record);
      }
    }
  }

  child.stdout.on("data", (chunk) => {
    buffer += decoder.write(chunk);
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      let line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length === 0) continue;
      try {
        accept(JSON.parse(line));
      } catch (error) {
        parseError ??= error;
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
    if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024);
  });
  child.once("exit", (code, signal) => {
    exited = true;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(`pi exited before RPC response: code=${code} signal=${signal}\n${stderr}`));
    }
    pending.clear();
  });

  function request(command, timeoutMs = 30_000) {
    assert.equal(exited, false, "pi RPC process already exited");
    sequence += 1;
    const id = `request-${sequence}`;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        rejectRequest(new Error(`RPC timeout for ${command.type}\n${stderr}`));
      }, timeoutMs);
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
      child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    });
  }

  async function close(timeoutMs = 15_000) {
    if (exited) return;
    child.stdin.end();
    await Promise.race([
      new Promise((resolveExit) => child.once("exit", resolveExit)),
      new Promise((_, rejectClose) => setTimeout(() => rejectClose(new Error("pi RPC shutdown timeout")), timeoutMs)),
    ]);
  }

  return {
    child,
    records,
    request,
    close,
    get stderr() { return stderr; },
    get parseError() { return parseError; },
  };
}

async function startFakeOpenAiServer() {
  const requests = [];
  const server = createServer(async (request, response) => {
    let bytes = 0;
    for await (const chunk of request) bytes += chunk.length;
    requests.push({ method: request.method, url: request.url, bytes });
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    const number = requests.length;
    const id = `chatcmpl-synthetic-${number}`;
    const created = Math.floor(Date.now() / 1000);
    const model = "fake-compaction-model";
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const send = (value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
    send({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    });
    send({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{
        index: 0,
        delta: { content: `## Goal\nSYNTHETIC REAL PI COMPACTION ${number}` },
        finish_reason: null,
      }],
    });
    send({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10_000, completion_tokens: 20, total_tokens: 10_020 },
    });
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  return {
    server,
    requests,
    port: server.address().port,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

test("a real pi RPC process with a local fake provider completes five compactions and cancels the sixth before any sixth provider call", { timeout: 120_000 }, async (t) => {
  const piBinary = findExecutable("pi");
  assert.ok(piBinary, "pi executable is required for the real-process acceptance test");
  const piProblem = piHelpProblem(piBinary, ["-e", "--agent-dir", "--mode", "--model", "--no-approve", "--no-builtin-tools", "--no-context-files", "--no-extensions", "--no-mcp", "--no-prompt-templates", "--no-skills", "--no-themes", "--provider", "--session-dir", "--session-id"]);
  if (piProblem !== null) {
    t.skip(piProblem);
    return;
  }

  const root = temporaryDirectory(t, "pm-compaction-real-pi-");
  const project = join(root, "project");
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const sessionDir = join(root, "sessions");
  const extensionDir = join(root, "extensions");
  for (const path of [home, agentDir, sessionDir, extensionDir]) mkdirSync(path, { recursive: true });
  initializeGitProject(project, { ignored: true, commit: true });
  mkdirSync(join(project, ".pm"), { mode: 0o700 });
  chmodSync(join(project, ".pm"), 0o700);

  const fakeServer = await startFakeOpenAiServer();
  t.after(async () => {
    if (fakeServer.server.listening) await fakeServer.close();
  });
  const fakeProviderPath = join(extensionDir, "fake-provider.js");
  writeFileSync(fakeProviderPath, `
export default function registerFakeProvider(pi) {
  pi.registerProvider("pm-fake", {
    name: "PM synthetic local provider",
    baseUrl: "http://127.0.0.1:${fakeServer.port}/v1",
    apiKey: "local-synthetic-key",
    api: "openai-completions",
    models: [{
      id: "fake-compaction-model",
      name: "Fake Compaction Model",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096,
    }],
  });
}
`);

  const observerLog = join(root, "compaction-events.jsonl");
  const observerPath = join(extensionDir, "observer.js");
  writeFileSync(observerPath, `
import { appendFileSync } from "node:fs";
const log = ${JSON.stringify(observerLog)};
function record(type, event) {
  appendFileSync(log, JSON.stringify({
    type,
    reason: event.reason ?? null,
    aborted: event.aborted ?? null,
    errorMessage: event.errorMessage ?? null,
  }) + "\\n", { mode: 0o600 });
}
export default function observe(pi) {
  pi.on("session_before_compact", (event) => record("session_before_compact", event));
  pi.on("session_compact", (event) => record("session_compact", event));
  pi.on("session_compact_failed", (event) => record("session_compact_failed", event));
}
`);

  const sessionId = randomUUID();
  const rpc = startRpcProcess({
    binary: piBinary,
    args: [
      "--mode", "rpc",
      "--provider", "pm-fake",
      "--model", "fake-compaction-model",
      "--agent-dir", agentDir,
      "--session-dir", sessionDir,
      "--session-id", sessionId,
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-mcp",
      "--no-context-files",
      "--no-themes",
      "--no-builtin-tools",
      "--no-approve",
      "-e", fakeProviderPath,
      "-e", observerPath,
      "-e", GUARD_PATH,
    ],
    cwd: project,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TERM: "dumb",
      TMPDIR: root,
      PM_SKILL_STATE_DIR: CHECKPOINT_STATE_ROOT,
    },
  });
  t.after(() => {
    if (!rpc.child.killed) rpc.child.kill("SIGKILL");
  });

  try {
    const state = await rpc.request({ type: "get_state" });
    assert.equal(state.success, true, state.error);
    assert.equal(state.data.sessionId, sessionId);
    assert.equal(state.data.model.provider, "pm-fake");

    const largeOutputCommand = `node -e "process.stdout.write('x'.repeat(120000))"`;
    const compactionResponses = [];
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      for (let index = 0; index < 3; index += 1) {
        const bash = await rpc.request({
          type: "bash",
          command: largeOutputCommand,
          excludeFromContext: false,
        });
        assert.equal(bash.success, true, bash.error);
        assert.equal(bash.data.truncated, true);
      }
      compactionResponses.push(await rpc.request({ type: "compact" }, 45_000));
    }

    for (const response of compactionResponses.slice(0, 5)) {
      assert.equal(response.success, true, response.error);
    }
    assert.equal(compactionResponses[5].success, false);
    assert.match(compactionResponses[5].error ?? "", /cancel/iu);

    const entriesResponse = await rpc.request({ type: "get_entries" });
    assert.equal(entriesResponse.success, true, entriesResponse.error);
    const compactions = entriesResponse.data.entries.filter(({ type }) => type === "compaction");
    assert.equal(compactions.length, 5);
    assert.equal(fakeServer.requests.length, 5, "the denied sixth compaction must not call the provider");
    assert.equal(fakeServer.requests.every(({ url }) => url === "/v1/chat/completions"), true);

    const checkpoint = readCheckpoint(checkpointPath(project, sessionId));
    assert.equal(checkpoint.sessionId, sessionId);
    assert.equal(checkpoint.compactions, 5);
    assert.equal(checkpoint.reason, "manual");
    assert.equal(checkpoint.sessionFile, state.data.sessionFile);

    const observed = readFileSync(observerLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(observed.filter(({ type }) => type === "session_before_compact").length, 6);
    assert.equal(observed.filter(({ type }) => type === "session_compact").length, 5);
    const failed = observed.filter(({ type }) => type === "session_compact_failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].aborted, true);
    assert.equal(rpc.parseError, undefined);
  } finally {
    await rpc.close().catch(() => rpc.child.kill("SIGKILL"));
    if (fakeServer.server.listening) await fakeServer.close();
  }
});
