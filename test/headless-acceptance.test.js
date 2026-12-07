import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  buildSandboxArgv,
  buildWorkerArgv,
  createEventReader,
  runWorker,
  validateTask,
} from "../src/headless.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const headlessCli = fileURLToPath(
  new URL("../src/headless-cli.js", import.meta.url),
);

function temporaryDirectory(t, prefix = "pm-headless-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function baseTask(cwd, overrides = {}) {
  return {
    cli: "pi",
    model: "provider/model",
    mode: "read-only",
    cwd,
    prompt: "Perform the bounded test task.",
    timeoutSeconds: 5,
    ...overrides,
  };
}

function assistantEvent({
  provider = "provider",
  model = "model",
  stopReason = "stop",
  text = "answer",
  errorMessage,
  usage = {},
} = {}) {
  const message = {
    role: "assistant",
    provider,
    model,
    stopReason,
    content: [{ type: "text", text }],
    usage,
  };
  if (errorMessage !== undefined) message.errorMessage = errorMessage;
  return { type: "message_end", message };
}

function jsonl(events, { finalLf = true } = {}) {
  const text = events.map((event) => JSON.stringify(event)).join("\n");
  return Buffer.from(`${text}${finalLf ? "\n" : ""}`);
}

function writeEmitter(directory) {
  const script = join(directory, "emit.mjs");
  writeFileSync(
    script,
    `
      const payload = Buffer.from(process.argv[2], "base64");
      const stderr = Buffer.from(process.argv[3], "base64");
      const exitCode = Number(process.argv[4]);
      const chunks = JSON.parse(Buffer.from(process.argv[5], "base64").toString("utf8"));
      let offset = 0;
      for (const length of chunks) {
        const next = Math.min(payload.length, offset + length);
        process.stdout.write(payload.subarray(offset, next));
        offset = next;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (offset < payload.length) process.stdout.write(payload.subarray(offset));
      if (stderr.length > 0) process.stderr.write(stderr);
      process.exitCode = exitCode;
    `,
  );
  return script;
}

function payloadLaunch(script, payload, options = {}) {
  const stderr = options.stderr ?? Buffer.alloc(0);
  const chunks = options.chunks ?? [];
  return (observed = null) => ({ task, argv }) => {
    if (observed) {
      observed.task = task;
      observed.argv = argv;
    }
    return {
      command: process.execPath,
      args: [
        script,
        payload.toString("base64"),
        Buffer.from(stderr).toString("base64"),
        String(options.exitCode ?? 0),
        Buffer.from(JSON.stringify(chunks)).toString("base64"),
      ],
      env: { ...process.env },
    };
  };
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function runNode(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 15000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function executableNodeScript(path, source) {
  writeFileSync(path, `#!${process.execPath}\n${source}`);
  chmodSync(path, 0o755);
}

async function waitUntil(predicate, timeoutMs, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      try {
        const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(" ");
        if (fields[2] === "Z") return false;
      } catch {}
    }
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

test("validateTask is closed, normalizes cwd, enforces UTF-8 limits, and buildWorkerArgv is fixed", (t) => {
  const directory = temporaryDirectory(t);
  const cwd = join(directory, "work");
  const alias = join(directory, "alias");
  mkdirSync(cwd);
  symlinkSync(cwd, alias, "dir");

  const input = {
    cli: "pi",
    model: "Provider_1/model.id-2",
    mode: "read-only",
    cwd: alias,
    prompt: "  preserve prompt whitespace  ",
  };
  const checked = validateTask(input);
  assert.notEqual(checked, input);
  assert.deepEqual(checked, {
    ...input,
    cwd: realpathSync(cwd),
    timeoutSeconds: 1800,
  });
  input.prompt = "mutated";
  assert.equal(checked.prompt, "  preserve prompt whitespace  ");

  assert.deepEqual(buildWorkerArgv(checked), [
    "--mode",
    "json",
    "--model",
    "Provider_1/model.id-2",
    "--tools",
    "read,grep,find,ls",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-mcp",
    "--no-approve",
    "--",
    "  preserve prompt whitespace  ",
  ]);
  assert.deepEqual(
    buildWorkerArgv(validateTask(baseTask(cwd, { mode: "write" }))),
    [
      "--mode",
      "json",
      "--model",
      "provider/model",
      "--tools",
      "read,grep,find,ls,bash,edit,write",
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-mcp",
      "--no-approve",
      "--",
      "Perform the bounded test task.",
    ],
  );

  const exactUtf8 = "😀".repeat(25000);
  assert.equal(
    Buffer.byteLength(validateTask(baseTask(cwd, { prompt: exactUtf8 })).prompt),
    100000,
  );

  const invalidCases = [
    { ...baseTask(cwd), extra: true },
    { ...baseTask(cwd), cli: "other" },
    { ...baseTask(cwd), model: "missing-slash" },
    { ...baseTask(cwd), model: "/missing" },
    { ...baseTask(cwd), mode: "unsafe" },
    { ...baseTask(cwd), cwd: "relative" },
    { ...baseTask(cwd), prompt: "   " },
    { ...baseTask(cwd), prompt: "nul\0byte" },
    { ...baseTask(cwd), prompt: `${exactUtf8}x` },
    { ...baseTask(cwd), timeoutSeconds: 0 },
    { ...baseTask(cwd), timeoutSeconds: 7201 },
    { ...baseTask(cwd), timeoutSeconds: 1.5 },
  ];
  for (const value of invalidCases) {
    const expected = value.cli === "other" ? "UNSUPPORTED_CLI" : "INVALID_ARGUMENT";
    assert.throws(() => validateTask(value), expectCode(expected));
  }
});

test("buildSandboxArgv orders isolation, overlays, writable cwd, .git re-bind, cleared env, and command exactly", (t) => {
  const directory = temporaryDirectory(t);
  const cwd = join(directory, "tree");
  const home = join(directory, "home");
  const nodeRoot = join(directory, "node-root");
  const agentDir = join(directory, "agent");
  const gitDir = join(directory, "common-git");
  for (const path of [cwd, home, nodeRoot, agentDir, gitDir]) mkdirSync(path);
  mkdirSync(join(cwd, ".git"));
  mkdirSync(join(agentDir, "sessions"));

  const command = ["/fake/pi", "--mode", "json"];
  const argv = buildSandboxArgv({
    mode: "write",
    cwd,
    command,
    home,
    nodeRoot,
    agentDir,
    gitDir,
    network: false,
  });
  assert.deepEqual(argv, [
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-net",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run/user",
    "--tmpfs",
    "/home",
    "--tmpfs",
    home,
    "--ro-bind",
    nodeRoot,
    nodeRoot,
    "--overlay-src",
    agentDir,
    "--tmp-overlay",
    agentDir,
    "--tmpfs",
    join(agentDir, "sessions"),
    "--ro-bind",
    gitDir,
    gitDir,
    "--bind",
    cwd,
    cwd,
    "--ro-bind",
    join(cwd, ".git"),
    join(cwd, ".git"),
    "--chdir",
    cwd,
    "--clearenv",
    "--setenv",
    "HOME",
    home,
    "--setenv",
    "PATH",
    `${join(nodeRoot, "bin")}:${join(agentDir, "bin")}:/usr/bin:/bin`,
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "GIT_OPTIONAL_LOCKS",
    "0",
    "--",
    ...command,
  ]);

  const writableIndex = argv.indexOf("--bind");
  const gitRebindIndex = argv.lastIndexOf("--ro-bind");
  assert.ok(gitRebindIndex > writableIndex, ".git must be rebound after writable cwd");
  const clearIndex = argv.indexOf("--clearenv");
  const commandIndex = argv.indexOf("--", clearIndex);
  const envKeys = [];
  for (let index = clearIndex + 1; index < commandIndex; index += 3) {
    assert.equal(argv[index], "--setenv");
    envKeys.push(argv[index + 1]);
  }
  assert.deepEqual(envKeys, ["HOME", "PATH", "LANG", "GIT_OPTIONAL_LOCKS"]);

  const readOnly = buildSandboxArgv({
    mode: "read-only",
    cwd,
    command,
    home: "/home/tester",
    nodeRoot,
    agentDir: null,
    gitDir: null,
    network: true,
  });
  assert.equal(readOnly.includes("--unshare-net"), false);
  assert.equal(readOnly.includes("--overlay-src"), false);
  const cwdMount = readOnly.findIndex(
    (value, index) =>
      value === "--ro-bind" && readOnly[index + 1] === cwd && readOnly[index + 2] === cwd,
  );
  assert.ok(cwdMount >= 0);
});

test("buildSandboxArgv masks .pm only at existing or enclosing mount points and in the required order", (t) => {
  const directory = temporaryDirectory(t);
  const command = ["/fake/node", "worker.js"];

  const absentCwd = join(directory, "absent", "tree");
  const absentHome = join(directory, "absent", "home");
  const absentNodeRoot = join(directory, "absent", "node-root");
  for (const path of [absentCwd, absentHome, absentNodeRoot]) {
    mkdirSync(path, { recursive: true });
  }
  const absentPm = join(absentCwd, ".pm");
  const absentArgv = buildSandboxArgv({
    mode: "read-only",
    cwd: absentCwd,
    command,
    home: absentHome,
    nodeRoot: absentNodeRoot,
    agentDir: null,
    gitDir: null,
    network: false,
  });
  assert.equal(
    absentArgv.some(
      (value, index) => value === "--tmpfs" && absentArgv[index + 1] === absentPm,
    ),
    false,
    "an absent cwd/.pm must not gain a mount point",
  );

  const presentCwd = join(directory, "present", "tree");
  const presentHome = join(directory, "present", "home");
  const presentNodeRoot = join(directory, "present", "node-root");
  const presentGit = join(presentCwd, ".git");
  const presentPm = join(presentCwd, ".pm");
  for (const path of [
    presentCwd,
    presentHome,
    presentNodeRoot,
    presentGit,
    presentPm,
  ]) {
    mkdirSync(path, { recursive: true });
  }
  const presentArgv = buildSandboxArgv({
    mode: "write",
    cwd: presentCwd,
    command,
    home: presentHome,
    nodeRoot: presentNodeRoot,
    agentDir: null,
    gitDir: null,
    network: false,
  });
  const gitRebindIndex = presentArgv.findIndex(
    (value, index) =>
      value === "--ro-bind" &&
      presentArgv[index + 1] === presentGit &&
      presentArgv[index + 2] === presentGit,
  );
  const presentPmMaskIndex = presentArgv.findIndex(
    (value, index) => value === "--tmpfs" && presentArgv[index + 1] === presentPm,
  );
  assert.ok(gitRebindIndex >= 0);
  assert.ok(
    presentPmMaskIndex > gitRebindIndex,
    "an existing cwd/.pm must be masked after the .git re-bind",
  );

  const outerPm = join(directory, "enclosing", ".pm");
  const innerPm = join(outerPm, "runs", ".pm");
  const enclosedCwd = join(innerPm, "cycle", "tree");
  const enclosedHome = join(directory, "enclosed-home");
  const enclosedNodeRoot = join(directory, "enclosed-node-root");
  for (const path of [enclosedCwd, enclosedHome, enclosedNodeRoot]) {
    mkdirSync(path, { recursive: true });
  }
  const enclosedArgv = buildSandboxArgv({
    mode: "read-only",
    cwd: enclosedCwd,
    command,
    home: enclosedHome,
    nodeRoot: enclosedNodeRoot,
    agentDir: null,
    gitDir: null,
    network: false,
  });
  const outerPmMaskIndex = enclosedArgv.findIndex(
    (value, index) => value === "--tmpfs" && enclosedArgv[index + 1] === outerPm,
  );
  const innerPmMaskIndex = enclosedArgv.findIndex(
    (value, index) => value === "--tmpfs" && enclosedArgv[index + 1] === innerPm,
  );
  const nodeRootBindIndex = enclosedArgv.findIndex(
    (value, index) =>
      value === "--ro-bind" &&
      enclosedArgv[index + 1] === enclosedNodeRoot &&
      enclosedArgv[index + 2] === enclosedNodeRoot,
  );
  assert.ok(outerPmMaskIndex >= 0, "the outermost enclosing .pm must be masked");
  assert.equal(innerPmMaskIndex, -1, "a nested .pm must not replace the outermost mask");
  assert.ok(
    outerPmMaskIndex < nodeRootBindIndex,
    "the enclosing .pm mask must precede the nodeRoot binding",
  );
});

test("createEventReader uses LF framing, preserves Unicode separators and split UTF-8, and aggregates authoritative assistant events", () => {
  const reader = createEventReader();
  const first = assistantEvent({
    text: "old\u2028text",
    usage: {
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      cost: { total: 0.25 },
    },
  });
  const second = assistantEvent({
    text: "final 😀 text\u2029tail",
    usage: {
      input: 10,
      output: 20,
      cacheRead: 30,
      cacheWrite: 40,
      cost: { total: 1.5 },
    },
  });
  const bytes = Buffer.concat([
    Buffer.from(`${JSON.stringify({ type: "agent_start" })}\r\n`),
    Buffer.from(`${JSON.stringify(first)}\n`),
    Buffer.from(`${JSON.stringify({ type: "agent_settled", aborted: false })}\n`),
    Buffer.from(`${JSON.stringify({ type: "agent_start" })}\n`),
    Buffer.from("not-json\n"),
    Buffer.from(JSON.stringify(second)),
    Buffer.from(`\n${JSON.stringify({ type: "agent_settled", aborted: false })}`),
  ]);
  const emoji = Buffer.from("😀");
  const emojiIndex = bytes.indexOf(emoji);
  assert.ok(emojiIndex > 0);
  reader.push(bytes.subarray(0, emojiIndex + 1));
  reader.push(bytes.subarray(emojiIndex + 1, emojiIndex + 3));
  reader.push(bytes.subarray(emojiIndex + 3));

  const result = reader.end();
  assert.equal(result.settled, true);
  assert.equal(result.aborted, false);
  assert.equal(result.stopReason, "stop");
  assert.equal(result.provider, "provider");
  assert.equal(result.model, "model");
  assert.equal(result.text, "final 😀 text\u2029tail");
  assert.deepEqual(result.usage, {
    input: 11,
    output: 22,
    cacheRead: 33,
    cacheWrite: 44,
    cost: 1.75,
  });
  assert.equal(result.malformedLines, 1);
  assert.equal(Number.isInteger(result.turns), true);
});

test("runWorker accepts only a fully successful terminal event, writes raw logs 0600, bounds stderr, and removes signal listeners", async (t) => {
  const directory = temporaryDirectory(t);
  const cwd = join(directory, "cwd");
  mkdirSync(cwd);
  const script = writeEmitter(directory);
  const payload = jsonl([
    { type: "agent_start" },
    assistantEvent({
      text: "accepted output",
      usage: {
        input: 7,
        output: 8,
        cacheRead: 9,
        cacheWrite: 10,
        cost: { total: 0.75 },
      },
    }),
    { type: "agent_settled", aborted: false },
  ]);
  const logFile = join(directory, "worker.jsonl");
  const observed = {};
  const stderr = Buffer.from(`${"x".repeat(5000)}tail`);
  const before = {
    SIGINT: process.listenerCount("SIGINT"),
    SIGTERM: process.listenerCount("SIGTERM"),
  };
  const task = baseTask(cwd);
  const result = await runWorker(task, {
    launch: payloadLaunch(script, payload, { stderr })(observed),
    logFile,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reason, null);
  assert.equal(result.text, "accepted output");
  assert.equal(result.model, "provider/model");
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.deepEqual(result.usage, {
    input: 7,
    output: 8,
    cacheRead: 9,
    cacheWrite: 10,
    cost: 0.75,
  });
  assert.ok(result.stderr.length <= 4000);
  assert.ok(result.stderr.endsWith("tail"));
  assert.deepEqual(observed.argv, buildWorkerArgv(validateTask(task)));
  assert.equal(observed.task.model, task.model);
  assert.deepEqual(readFileSync(logFile), payload);
  assert.equal(statSync(logFile).mode & 0o777, 0o600);
  assert.deepEqual(
    {
      SIGINT: process.listenerCount("SIGINT"),
      SIGTERM: process.listenerCount("SIGTERM"),
    },
    before,
  );
});

test("runWorker rejects exit-zero model errors, wrong models, malformed output, and spawn failures with stable reasons", async (t) => {
  const directory = temporaryDirectory(t);
  const cwd = join(directory, "cwd");
  mkdirSync(cwd);
  const script = writeEmitter(directory);
  const task = baseTask(cwd);

  const modelError = await runWorker(task, {
    launch: payloadLaunch(
      script,
      jsonl([
        assistantEvent({
          provider: "other",
          model: "wrong",
          stopReason: "error",
          text: "",
          errorMessage: "provider failed",
        }),
        { type: "agent_settled", aborted: false },
      ]),
    )(),
  });
  assert.equal(modelError.exitCode, 0);
  assert.equal(modelError.ok, false);
  assert.equal(modelError.reason, "model_error");

  const wrongModel = await runWorker(task, {
    launch: payloadLaunch(
      script,
      jsonl([
        assistantEvent({ provider: "provider", model: "different", text: "text" }),
        { type: "agent_settled", aborted: false },
      ]),
    )(),
  });
  assert.equal(wrongModel.ok, false);
  assert.equal(wrongModel.reason, "wrong_model");
  assert.equal(wrongModel.model, "provider/different");

  const malformed = await runWorker(task, {
    launch: payloadLaunch(script, Buffer.from("not-json\n"))(),
  });
  assert.equal(malformed.reason, "malformed_output");

  const nonzero = await runWorker(task, {
    launch: payloadLaunch(script, Buffer.from("not-json\n"), { exitCode: 9 })(),
  });
  assert.equal(nonzero.reason, "exit_nonzero");

  const missing = await runWorker(task, {
    launch: () => ({
      command: join(directory, "does-not-exist"),
      args: [],
      env: { ...process.env },
    }),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "spawn_failed");
});

test(
  "runWorker timeout terminates the entire process group, including a SIGTERM-resistant grandchild",
  { timeout: 10000 },
  async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX process-group signalling is required by this contract");
      return;
    }
    const directory = temporaryDirectory(t);
    const cwd = join(directory, "cwd");
    mkdirSync(cwd);
    const grandchildScript = join(directory, "grandchild.mjs");
    const parentScript = join(directory, "parent.mjs");
    const readyFile = join(directory, "grandchild-ready");
    const pidFile = join(directory, "pids.json");
    writeFileSync(
      grandchildScript,
      `
        import { writeFileSync } from "node:fs";
        writeFileSync(process.argv[2], String(process.pid));
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 1000);
      `,
    );
    writeFileSync(
      parentScript,
      `
        import { spawn } from "node:child_process";
        import { existsSync, writeFileSync } from "node:fs";
        const child = spawn(process.execPath, [process.argv[2], process.argv[3]], {
          stdio: "ignore",
        });
        process.on("SIGTERM", () => {});
        const deadline = Date.now() + 2000;
        while (!existsSync(process.argv[3]) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        writeFileSync(process.argv[4], JSON.stringify({ parent: process.pid, grandchild: child.pid }));
        setInterval(() => {}, 1000);
      `,
    );

    const result = await runWorker(baseTask(cwd, { timeoutSeconds: 1 }), {
      launch: () => ({
        command: process.execPath,
        args: [parentScript, grandchildScript, readyFile, pidFile],
        env: { ...process.env },
      }),
      killGraceMs: 100,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "timeout");
    assert.equal(existsSync(pidFile), true);
    const pids = JSON.parse(readFileSync(pidFile, "utf8"));
    t.after(() => {
      for (const pid of [pids.parent, pids.grandchild]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    });
    assert.equal(
      await waitUntil(
        () => !processExists(pids.parent) && !processExists(pids.grandchild),
        3000,
      ),
      true,
      "the worker and grandchild must both be gone after the bounded grace period",
    );
  },
);

test("default launch refuses a missing sandbox and never falls back to the available pi executable", async (t) => {
  const directory = temporaryDirectory(t);
  const cwd = join(directory, "cwd");
  const bin = join(directory, "bin");
  const home = join(directory, "home");
  const marker = join(directory, "pi-ran");
  mkdirSync(cwd);
  mkdirSync(bin);
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  executableNodeScript(
    join(bin, "pi"),
    `const { writeFileSync } = require("node:fs"); writeFileSync(${JSON.stringify(marker)}, "ran");`,
  );

  const previousPath = process.env.PATH;
  const previousHome = process.env.HOME;
  process.env.PATH = bin;
  process.env.HOME = home;
  try {
    await assert.rejects(runWorker(baseTask(cwd)), expectCode("SANDBOX_UNAVAILABLE"));
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
  assert.equal(existsSync(marker), false);
});

test("headless CLI enforces strict arguments and output placement, writes 0600 on success, and uses exit 2 for worker failure", (t) => {
  const directory = temporaryDirectory(t);
  const cwd = join(directory, "project");
  const bin = join(directory, "bin");
  const home = join(directory, "home");
  const promptFile = join(directory, "prompt.txt");
  const outFile = join(directory, "answer.txt");
  const failedOut = join(directory, "failed.txt");
  const invocationLog = join(directory, "bwrap-argv.json");
  const failureMode = join(directory, "model-error-mode");
  const directPiMarker = join(directory, "direct-pi-ran");
  mkdirSync(cwd);
  mkdirSync(bin);
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(promptFile, "CLI prompt");

  executableNodeScript(
    join(bin, "pi"),
    `const { writeFileSync } = require("node:fs"); writeFileSync(${JSON.stringify(directPiMarker)}, "ran"); process.exit(99);`,
  );
  executableNodeScript(
    join(bin, "bwrap"),
    `
      const { appendFileSync, existsSync } = require("node:fs");
      const argv = process.argv.slice(2);
      appendFileSync(${JSON.stringify(invocationLog)}, JSON.stringify(argv) + "\\n");
      const modelIndex = argv.lastIndexOf("--model");
      const requested = argv[modelIndex + 1];
      const slash = requested.indexOf("/");
      const provider = requested.slice(0, slash);
      const model = requested.slice(slash + 1);
      const failed = existsSync(${JSON.stringify(failureMode)});
      const event = {
        type: "message_end",
        message: {
          role: "assistant",
          provider,
          model,
          stopReason: failed ? "error" : "stop",
          errorMessage: failed ? "synthetic model failure" : undefined,
          content: [{ type: "text", text: failed ? "" : "CLI output" }],
          usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
        },
      };
      process.stdout.write(JSON.stringify(event) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
    `,
  );
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
  };
  const common = [
    "run",
    "--model",
    "provider/model",
    "--mode",
    "read-only",
    "--cwd",
    cwd,
    "--prompt-file",
    promptFile,
  ];

  const help = runNode(headlessCli, ["--help"], { env });
  assert.equal(help.status, 0, help.stderr);

  const invalidInvocations = [
    [...common, "--out", outFile, "--model", "provider/model"],
    [...common, "--out"],
    [...common, "--out", outFile, "--unknown", "value"],
  ];
  for (const args of invalidInvocations) {
    const invalid = runNode(headlessCli, args, { env });
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.equal(parseSingleJsonLine(invalid.stderr).error.code, "INVALID_ARGUMENT");
  }

  const inside = runNode(
    headlessCli,
    [...common, "--out", join(cwd, "inside.txt")],
    { env },
  );
  assert.equal(inside.status, 1);
  assert.equal(existsSync(join(cwd, "inside.txt")), false);

  const success = runNode(headlessCli, [...common, "--out", outFile], { env });
  assert.equal(success.status, 0, success.stderr);
  const successPayload = parseSingleJsonLine(success.stdout);
  assert.equal(successPayload.ok, true);
  assert.equal(Object.hasOwn(successPayload, "text"), false);
  assert.equal(successPayload.out, outFile);
  assert.equal(readFileSync(outFile, "utf8"), "CLI output");
  assert.equal(statSync(outFile).mode & 0o777, 0o600);
  assert.equal(existsSync(directPiMarker), false);

  const existing = runNode(headlessCli, [...common, "--out", outFile], { env });
  assert.equal(existing.status, 1);
  assert.equal(readFileSync(outFile, "utf8"), "CLI output");

  writeFileSync(failureMode, "fail");
  const failed = runNode(headlessCli, [...common, "--out", failedOut], {
    env,
  });
  assert.equal(failed.status, 2, failed.stderr);
  const failedPayload = parseSingleJsonLine(failed.stdout);
  assert.equal(failedPayload.ok, false);
  assert.equal(failedPayload.reason, "model_error");
  assert.equal(Object.hasOwn(failedPayload, "text"), false);
  assert.equal(existsSync(failedOut), false);

  const invocations = readFileSync(invocationLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(invocations.length >= 2);
  for (const argv of invocations) {
    assert.ok(argv.includes("--clearenv"));
    assert.ok(argv.includes("--new-session"));
  }
});
