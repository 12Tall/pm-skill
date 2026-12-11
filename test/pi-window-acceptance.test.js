import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "pi auto-compaction host integration is not part of the Windows core scope");
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(ROOT, "hosts", "pi", "compaction-settings.js");
const RAW_PI_SENTINEL = "RAW_PI_OUTPUT_MUST_NOT_ESCAPE_072";
const MISSING = Symbol("missing contextWindow");
let fakeSequence = 0;
let targetModulePromise;

function targetModule() {
  targetModulePromise ??= import(pathToFileURL(CLI).href);
  return targetModulePromise;
}

function temporaryDirectory(t, prefix = "pm-pi-window-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function createRuntime(t, prefix = "pm-pi-window-runtime-") {
  const root = temporaryDirectory(t, prefix);
  const home = join(root, "home");
  const temp = join(root, "tmp");
  const bin = join(root, "bin");
  const config = join(root, "xdg-config");
  const cache = join(root, "xdg-cache");
  const data = join(root, "xdg-data");
  for (const path of [home, temp, bin, config, cache, data]) mkdirSync(path);

  const pathEntries = [
    bin,
    dirname(process.execPath),
    ...(process.platform === "win32" ? [] : ["/usr/bin", "/bin"]),
  ];
  const env = {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: data,
    PATH: pathEntries.join(delimiter),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TZ: "UTC",
    CI: "1",
    NODE_DISABLE_COLORS: "1",
  };
  for (const name of ["SystemRoot", "ComSpec", "PATHEXT"]) {
    if (process.platform === "win32" && process.env[name]) env[name] = process.env[name];
  }
  return { root, home, temp, bin, env };
}

function fakeModel(provider, id, contextWindow = MISSING) {
  const value = {
    id,
    name: `Synthetic ${provider}/${id}`,
    api: "synthetic-api",
    provider,
    baseUrl: "https://synthetic.invalid",
    reasoning: false,
    input: ["text"],
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  if (contextWindow !== MISSING) value.contextWindow = contextWindow;
  return value;
}

const FAKE_PI_SOURCE = String.raw`#!/usr/bin/env node
const { spawn } = require("node:child_process");
const {
  appendFileSync,
  readFileSync,
  readdirSync,
} = require("node:fs");
const { StringDecoder } = require("node:string_decoder");

const args = process.argv.slice(2);
if (args[0] === "--help") {
  process.stdout.write("  --mode  description\n  --model  description\n  --thinking  description\n  --tools  description\n  --no-session  description\n  --no-extensions  description\n  --no-skills  description\n  --no-prompt-templates  description\n  --no-mcp  description\n  --no-approve  description\n");
  process.exit(0);
}
const config = JSON.parse(readFileSync(process.env.PM_FAKE_PI_CONFIG, "utf8"));
const marker = process.env.PM_FAKE_PI_MARKER;
function log(value) {
  appendFileSync(marker, JSON.stringify({ at: Date.now(), ...value }) + "\n");
}
function stopForSignal(signal, code) {
  process.on(signal, () => {
    log({ event: "signal", signal });
    process.exit(code);
  });
}
stopForSignal("SIGTERM", 143);
stopForSignal("SIGHUP", 129);
stopForSignal("SIGINT", 130);
process.on("exit", (code) => log({ event: "exit", code }));

log({
  event: "start",
  pid: process.pid,
  argv: args,
  cwd: process.cwd(),
  initialEntries: readdirSync(process.cwd()).sort(),
});
if (config.stderr) process.stderr.write(config.stderr);

const selfExitMs = Number(config.selfExitMs || 2500);
const failsafe = setTimeout(() => {
  log({ event: "failsafe" });
  process.exit(88);
}, selfExitMs);

async function writeText(text) {
  if (!config.fragment) {
    process.stdout.write(text);
    return;
  }
  const bytes = Buffer.from(text);
  const widths = [1, 2, 3, 5, 8];
  let offset = 0;
  let index = 0;
  while (offset < bytes.length) {
    const end = Math.min(bytes.length, offset + widths[index % widths.length]);
    process.stdout.write(bytes.subarray(offset, end));
    offset = end;
    index += 1;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function writeRecord(value) {
  await writeText(JSON.stringify(value) + (config.crlf ? "\r\n" : "\n"));
}

async function respond(command) {
  const id = command && command.id;
  if (config.spawnHelper) {
    const helper = spawn(process.execPath, [
      "-e",
      "setTimeout(() => {}, 60000)",
    ], { stdio: "ignore" });
    helper.unref();
    log({ event: "helper", pid: helper.pid });
  }
  if (config.noise) {
    await writeRecord({
      id: String(id) + "-unrelated",
      type: "response",
      command: "get_available_models",
      success: true,
      data: {
        models: [{ provider: "ignored", id: "bad", contextWindow: -1 }],
      },
    });
    await writeRecord({ type: "diagnostic", message: "one\u2028json-record" });
  }

  switch (config.mode || "success") {
    case "success":
      await writeRecord({
        id,
        type: "response",
        command: "get_available_models",
        success: true,
        data: { models: config.models },
      });
      break;
    case "responseThenExitWithInheritedPipes": {
      const helper = spawn(process.execPath, [
        "-e",
        "setTimeout(() => {}, " + Number(config.pipeHolderMs || 60000) + ")",
      ], { stdio: ["ignore", "inherit", "inherit"] });
      helper.once("spawn", () => {
        log({ event: "helper", pid: helper.pid });
        const response = {
          id,
          type: "response",
          command: "get_available_models",
          success: true,
          data: { models: config.models },
        };
        process.stdout.write(JSON.stringify(response) + "\n", () => {
          clearTimeout(failsafe);
          process.exit(Number(config.exitCode || 23));
        });
      });
      break;
    }
    case "failedResponse":
      await writeRecord({
        id,
        type: "response",
        command: "get_available_models",
        success: false,
        error: config.raw || "synthetic RPC failure",
      });
      break;
    case "wrongCommand":
      await writeRecord({
        id,
        type: "response",
        command: "get_state",
        success: true,
        data: { models: config.models || [] },
      });
      break;
    case "missingData":
      await writeRecord({
        id,
        type: "response",
        command: "get_available_models",
        success: true,
      });
      break;
    case "modelsNotArray":
      await writeRecord({
        id,
        type: "response",
        command: "get_available_models",
        success: true,
        data: { models: { bad: true } },
      });
      break;
    case "nonObject":
      await writeText("[]\n");
      break;
    case "malformed":
      await writeText('{"type":"response","raw":' + (config.raw || "BROKEN") + "\n");
      break;
    case "noResponse":
      break;
    case "exitWithInheritedPipes": {
      const helper = spawn(process.execPath, [
        "-e",
        "setTimeout(() => {}, " + Number(config.pipeHolderMs || 60000) + ")",
      ], { stdio: ["ignore", "inherit", "inherit"] });
      helper.once("spawn", () => {
        log({ event: "helper", pid: helper.pid });
        clearTimeout(failsafe);
        process.exit(Number(config.exitCode || 23));
      });
      break;
    }
    default:
      throw new Error("unknown fake mode: " + config.mode);
  }
}

if (config.mode === "earlyExit") {
  clearTimeout(failsafe);
  if (config.stdout) process.stdout.write(config.stdout);
  process.exit(Number(config.exitCode || 23));
}

(async () => {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let handled = 0;
  for await (const chunk of process.stdin) {
    pending += decoder.write(chunk);
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/, "");
      pending = pending.slice(newline + 1);
      if (line.length > 0) {
        let command;
        try {
          command = JSON.parse(line);
          log({ event: "command", command });
        } catch (error) {
          log({ event: "invalid-command", line, message: error.message });
        }
        handled += 1;
        if (handled === 1 && command) await respond(command);
      }
      newline = pending.indexOf("\n");
    }
  }
  pending += decoder.end();
  if (pending.length > 0) log({ event: "trailing-input", text: pending });
  clearTimeout(failsafe);
  log({ event: "eof" });
  if (config.exitCodeAfterEof !== undefined) {
    process.exit(Number(config.exitCodeAfterEof));
  }
})().catch((error) => {
  clearTimeout(failsafe);
  log({ event: "fake-error", message: error.message });
  process.exitCode = 89;
});
`;

function createFakePi(runtime, config = {}, options = {}) {
  const id = ++fakeSequence;
  const command = options.command ?? join(runtime.bin, options.name ?? `fake-pi-${id}`);
  mkdirSync(dirname(command), { recursive: true });
  const configPath = join(runtime.root, `fake-pi-${id}.json`);
  const marker = join(runtime.root, `fake-pi-${id}.jsonl`);
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(command, FAKE_PI_SOURCE, { mode: 0o755 });
  chmodSync(command, 0o755);
  const checked = spawnSync(process.execPath, ["--check", command], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(checked.error, undefined, checked.error?.message);
  assert.equal(checked.signal, null, checked.stderr);
  assert.equal(checked.status, 0, checked.stderr);
  return {
    command,
    configPath,
    marker,
    env: {
      PM_FAKE_PI_CONFIG: configPath,
      PM_FAKE_PI_MARKER: marker,
    },
  };
}

function readMarker(marker) {
  if (!existsSync(marker)) return [];
  const text = readFileSync(marker, "utf8").trim();
  if (text.length === 0) return [];
  return text.split("\n").map((line) => JSON.parse(line));
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function cleanFakeProcesses(marker) {
  let records = readMarker(marker);
  const pids = [...new Set(
    records
      .filter((entry) =>
        (entry.event === "start" || entry.event === "helper") &&
        Number.isInteger(entry.pid))
      .map((entry) => entry.pid),
  )];
  const leakedPids = [];
  for (const pid of pids) {
    for (let attempt = 0; attempt < 25 && processAlive(pid); attempt += 1) sleep(10);
    if (!processAlive(pid)) continue;
    leakedPids.push(pid);
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // The process may have exited between the liveness check and signal.
    }
    for (let attempt = 0; attempt < 50 && processAlive(pid); attempt += 1) sleep(10);
    if (processAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Best effort after recording the contract violation.
      }
    }
  }
  records = readMarker(marker);
  return { records, leakedPids };
}

function runCli(runtime, args, options = {}) {
  const env = {
    ...runtime.env,
    ...(options.fake?.env ?? {}),
    ...(options.env ?? {}),
  };
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: options.cwd ?? ROOT,
    env,
    encoding: "utf8",
    timeout: options.timeout ?? 12_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const elapsedMs = Date.now() - startedAt;
  const fakeState = options.fake
    ? cleanFakeProcesses(options.fake.marker)
    : { records: [], leakedPids: [] };
  return { result, elapsedMs, fakeState };
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "", "expected one JSON line");
  assert.equal(trimmed.split(/\r?\n/u).length, 1, text);
  return JSON.parse(trimmed);
}

function assertProcessContract(run) {
  assert.deepEqual(run.fakeState.leakedPids, [], "the CLI left a fake pi process running");
  const starts = run.fakeState.records.filter((entry) => entry.event === "start");
  assert.ok(starts.length <= 1, "the CLI started pi more than once");
  for (const start of starts) {
    assert.deepEqual(start.argv, [
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      "--no-skills",
    ]);
    assert.deepEqual(start.initialEntries, []);
    assert.equal(existsSync(start.cwd), false, `temporary pi cwd remains: ${start.cwd}`);
  }
  const commands = run.fakeState.records.filter((entry) => entry.event === "command");
  assert.ok(commands.length <= 1, "the CLI sent more than one RPC command");
  for (const { command } of commands) {
    assert.deepEqual(Object.keys(command).sort(), ["id", "type"]);
    assert.equal(typeof command.id, "string");
    assert.notEqual(command.id, "");
    assert.equal(command.type, "get_available_models");
  }
}

function assertSuccess(run, secrets = []) {
  assertProcessContract(run);
  const { result } = run;
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  for (const secret of secrets) {
    assert.doesNotMatch(result.stdout, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  }
  return parseSingleJsonLine(result.stdout);
}

function assertFailure(run, code, secrets = []) {
  assertProcessContract(run);
  const { result } = run;
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const value = parseSingleJsonLine(result.stderr);
  assert.deepEqual(Object.keys(value), ["error"]);
  assert.deepEqual(Object.keys(value.error).sort(), ["code", "message"]);
  assert.equal(value.error.code, code);
  assert.equal(typeof value.error.message, "string");
  assert.notEqual(value.error.message, "");
  for (const secret of secrets) {
    assert.doesNotMatch(value.error.message, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  }
  return value.error;
}

function expectCode(code) {
  return (error) => {
    assert.equal(error?.code, code, String(error?.stack ?? error));
    assert.equal(typeof error.message, "string");
    assert.notEqual(error.message, "");
    return true;
  };
}

function verifyCases(cases, callback, label) {
  const failures = [];
  for (const entry of cases) {
    try {
      callback(entry);
    } catch (error) {
      const wrapped = new Error(`${entry.label}: ${error.message}`, { cause: error });
      wrapped.stack = `${wrapped.stack}\nCaused by: ${error.stack ?? error}`;
      failures.push(wrapped);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, label);
}

function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function codePointCompare(left, right) {
  const leftPoints = Array.from(left, (character) => character.codePointAt(0));
  const rightPoints = Array.from(right, (character) => character.codePointAt(0));
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    if (leftPoints[index] !== rightPoints[index]) return leftPoints[index] - rightPoints[index];
  }
  return leftPoints.length - rightPoints.length;
}

function calculated(window) {
  const value = BigInt(window);
  const triggerAt = (7n * value + 9n) / 10n;
  return {
    triggerAt: Number(triggerAt),
    reserveTokens: Number(value - triggerAt + 1n),
  };
}

function expectedPayload(models, selected = null, written = null) {
  const selectedSet = selected === null ? null : new Set(selected);
  const rows = models
    .map((entry) => {
      const model = `${entry.provider}/${entry.id}`;
      const usesDefault = !Object.hasOwn(entry, "contextWindow") || entry.contextWindow === null || entry.contextWindow === 0;
      const contextWindow = usesDefault ? 1_000_000 : entry.contextWindow;
      return {
        model,
        contextWindow,
        ...calculated(contextWindow),
        source: usesDefault ? "default" : "provider",
      };
    })
    .filter((entry) => selectedSet === null || selectedSet.has(entry.model))
    .sort((left, right) => codePointCompare(left.model, right.model));
  const modelOverrides = {};
  for (const row of rows) modelOverrides[row.model] = { reserveTokens: row.reserveTokens };
  return {
    threshold: 0.7,
    models: rows,
    needsWindow: rows.filter((row) => row.source === "default").map((row) => row.model),
    settings: { compaction: { modelOverrides } },
    written,
  };
}

function assertPayload(actual, expected) {
  assert.deepEqual(Object.keys(actual).sort(), [
    "models",
    "needsWindow",
    "settings",
    "threshold",
    "written",
  ]);
  for (const row of actual.models) {
    assert.deepEqual(Object.keys(row).sort(), [
      "contextWindow",
      "model",
      "reserveTokens",
      "source",
      "triggerAt",
    ]);
  }
  assert.deepEqual(actual, expected);
}

function assertFakeCompletedByEof(run) {
  const events = run.fakeState.records.map((entry) => entry.event);
  assert.ok(events.includes("eof"), `fake pi did not receive stdin EOF: ${events.join(", ")}`);
}

function settingsPath(project) {
  return join(project, ".pi", "settings.json");
}

function regexpEscape(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

test("reserveTokensFor uses exact integer arithmetic for all contracted examples and safe-integer edge cases", async () => {
  const { reserveTokensFor } = await targetModule();
  assert.equal(typeof reserveTokensFor, "function");
  for (const [window, triggerAt, reserveTokens] of [
    [1, 1, 1],
    [272_000, 190_400, 81_601],
    [500_000, 350_000, 150_001],
    [1_000_000, 700_000, 300_001],
    [Number.MAX_SAFE_INTEGER, 6_305_039_478_318_694, 2_702_159_776_422_298],
  ]) {
    assert.equal(reserveTokensFor(window), reserveTokens, `window ${window}`);
    assert.equal(window - reserveTokens + 1, triggerAt, `trigger ${window}`);
  }
});

test("reserveTokensFor rejects every non-positive or non-safe-integer argument", async () => {
  const { reserveTokensFor } = await targetModule();
  verifyCases([
    { label: "missing", args: [] },
    { label: "null", args: [null] },
    { label: "zero", args: [0] },
    { label: "negative", args: [-1] },
    { label: "fraction", args: [1.5] },
    { label: "string", args: ["1000000"] },
    { label: "NaN", args: [Number.NaN] },
    { label: "Infinity", args: [Number.POSITIVE_INFINITY] },
    { label: "unsafe", args: [Number.MAX_SAFE_INTEGER + 1] },
    { label: "bigint", args: [1n] },
  ], ({ args }) => {
    assert.throws(() => reserveTokensFor(...args), expectCode("INVALID_ARGUMENT"));
  }, "reserveTokensFor invalid-argument matrix");
});

test("buildCompactionOverrides is pure, sorts by Unicode code point, and handles provider/default windows", async () => {
  const { buildCompactionOverrides } = await targetModule();
  assert.equal(typeof buildCompactionOverrides, "function");
  const models = deepFreeze([
    fakeModel("zeta", "million", 1_000_000),
    fakeModel("alpha", "half", 500_000),
    fakeModel("alpha", "missing"),
    fakeModel("alpha", "null", null),
    fakeModel("alpha", "zero", 0),
    fakeModel("alpha", "custom-defaulted-by-pi", 128_000),
    fakeModel("p", "\u{10000}", 272_000),
    fakeModel("p", "\uE000", 272_000),
  ]);
  const before = JSON.stringify(models);
  const built = buildCompactionOverrides(models);
  const expected = expectedPayload(models);
  assert.deepEqual(
    {
      models: built.models,
      needsWindow: built.needsWindow,
      settings: built.settings,
    },
    {
      models: expected.models,
      needsWindow: expected.needsWindow,
      settings: expected.settings,
    },
  );
  assert.equal(JSON.stringify(models), before);
  assert.ok(
    built.models.findIndex((entry) => entry.model === "p/\uE000") <
      built.models.findIndex((entry) => entry.model === "p/\u{10000}"),
    "sorting must use Unicode code points rather than UTF-16 code units",
  );
});

test("buildCompactionOverrides rejects duplicate identities and invalid context windows as INVALID_MODEL_LIST", async () => {
  const { buildCompactionOverrides } = await targetModule();
  verifyCases([
    {
      label: "duplicate provider/id",
      models: [fakeModel("p", "same", 272_000), fakeModel("p", "same", 500_000)],
    },
    { label: "negative", models: [fakeModel("p", "bad", -1)] },
    { label: "fraction", models: [fakeModel("p", "bad", 1.5)] },
    { label: "string", models: [fakeModel("p", "bad", "1000000")] },
    { label: "boolean", models: [fakeModel("p", "bad", true)] },
    { label: "object", models: [fakeModel("p", "bad", {})] },
    { label: "unsafe", models: [fakeModel("p", "bad", Number.MAX_SAFE_INTEGER + 1)] },
  ], ({ models }) => {
    assert.throws(() => buildCompactionOverrides(models), expectCode("INVALID_MODEL_LIST"));
  }, "buildCompactionOverrides invalid-model matrix");
});

test("--help documents the complete public command without starting pi", (t) => {
  const runtime = createRuntime(t);
  const run = runCli(runtime, ["--help"]);
  const { result } = run;
  assertProcessContract(run);
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  for (const token of ["--pi", "--model", "--write", "--project"]) {
    assert.match(result.stdout, new RegExp(regexpEscape(token), "u"));
  }
  assert.deepEqual(readdirSync(runtime.temp), []);
});

test("CLI performs one isolated RPC exchange, correlates by id, cleans up, and emits the exact sorted payload", (t) => {
  const runtime = createRuntime(t);
  const agentDirectory = join(runtime.home, ".pi", "agent");
  mkdirSync(agentDirectory, { recursive: true });
  const protectedFiles = {
    "auth.json": `{"secret":"${RAW_PI_SENTINEL}-AUTH"}\n`,
    "models.json": `{"secret":"${RAW_PI_SENTINEL}-MODELS"}\n`,
    "settings.json": `{"secret":"${RAW_PI_SENTINEL}-SETTINGS"}\n`,
  };
  for (const [name, content] of Object.entries(protectedFiles)) {
    writeFileSync(join(agentDirectory, name), content);
  }

  const models = [
    fakeModel("zeta", "million", 1_000_000),
    fakeModel("alpha", "half", 500_000),
    fakeModel("alpha", "missing"),
    fakeModel("alpha", "null", null),
    fakeModel("alpha", "zero", 0),
    fakeModel("alpha", "custom-defaulted-by-pi", 128_000),
    fakeModel("p", "\u{10000}", 272_000),
    fakeModel("p", "\uE000", 272_000),
  ];

  let command;
  let shellMarker = null;
  if (process.platform === "win32") {
    command = join(runtime.bin, "fake pi acceptance");
  } else {
    const injectionDirectory = join(runtime.bin, "fake pi;touch${IFS}${HOME}");
    command = join(injectionDirectory, "PWNED;#");
    shellMarker = join(runtime.home, "PWNED");
  }
  const fake = createFakePi(runtime, {
    mode: "success",
    models,
    noise: true,
    fragment: true,
    crlf: true,
    stderr: `${RAW_PI_SENTINEL}\n`,
  }, { command });

  const run = runCli(runtime, ["--pi", fake.command], { fake });
  const payload = assertSuccess(run, [RAW_PI_SENTINEL]);
  assertPayload(payload, expectedPayload(models));
  assertFakeCompletedByEof(run);
  assert.equal(run.fakeState.records.filter((entry) => entry.event === "command").length, 1);
  if (shellMarker !== null) assert.equal(existsSync(shellMarker), false, "--pi was executed through a shell");
  for (const [name, content] of Object.entries(protectedFiles)) {
    assert.equal(readFileSync(join(agentDirectory, name), "utf8"), content);
  }
});

test("successful discovery terminates descendants started by the pi command", (t) => {
  const runtime = createRuntime(t);
  const fake = createFakePi(runtime, {
    mode: "success",
    models: [],
    spawnHelper: true,
  });
  const run = runCli(runtime, ["--pi", fake.command], { fake });
  const payload = assertSuccess(run);
  assertPayload(payload, expectedPayload([]));
  assert.equal(
    run.fakeState.records.filter((entry) => entry.event === "helper").length,
    1,
  );
});

test("a matching model response succeeds even if pi exits nonzero during shutdown", (t) => {
  const runtime = createRuntime(t);
  const models = [fakeModel("p", "answered", 272_000)];
  const fake = createFakePi(runtime, {
    mode: "success",
    models,
    exitCodeAfterEof: 7,
  });
  const run = runCli(runtime, ["--pi", fake.command], { fake });
  const payload = assertSuccess(run);
  assertPayload(payload, expectedPayload(models));
  assertFakeCompletedByEof(run);
});

test("a complete matching response wins when pi exits while a descendant keeps pipes open", (t) => {
  const runtime = createRuntime(t);
  const models = [fakeModel("p", "answered-before-exit", 272_000)];
  const fake = createFakePi(runtime, {
    mode: "responseThenExitWithInheritedPipes",
    models,
    pipeHolderMs: 60_000,
    exitCode: 29,
  });
  const run = runCli(runtime, ["--pi", fake.command], { fake });
  const payload = assertSuccess(run);
  assertPayload(payload, expectedPayload(models));
  assert.equal(
    run.fakeState.records.filter((entry) => entry.event === "helper").length,
    1,
  );
});

test("omitting --pi resolves the default pi command from PATH", (t) => {
  const runtime = createRuntime(t);
  const models = [fakeModel("provider", "default-command", 272_000)];
  const fake = createFakePi(runtime, { mode: "success", models }, {
    command: join(runtime.bin, process.platform === "win32" ? "pi.cmd" : "pi"),
  });
  const run = runCli(runtime, [], { fake });
  const payload = assertSuccess(run);
  assertPayload(payload, expectedPayload(models));
  assertFakeCompletedByEof(run);
});

test("repeated --model selects only distinct requested models and sorts independently of request order", (t) => {
  const runtime = createRuntime(t);
  const models = [
    fakeModel("p", "unselected", 272_000),
    fakeModel("z", "selected", 1_000_000),
    fakeModel("a", "selected", null),
  ];
  const fake = createFakePi(runtime, { mode: "success", models });
  const selected = ["z/selected", "a/selected"];
  const run = runCli(runtime, [
    "--pi",
    fake.command,
    "--model",
    selected[0],
    "--model",
    selected[1],
  ], { fake });
  const payload = assertSuccess(run);
  assertPayload(payload, expectedPayload(models, selected));
  assertFakeCompletedByEof(run);
});

test("duplicate and unavailable --model values use their distinct contracted errors", (t) => {
  const runtime = createRuntime(t);
  const models = [fakeModel("p", "one", 272_000)];

  const duplicateFake = createFakePi(runtime, { mode: "success", models });
  assertFailure(runCli(runtime, [
    "--pi",
    duplicateFake.command,
    "--model",
    "p/one",
    "--model",
    "p/one",
  ], { fake: duplicateFake }), "INVALID_ARGUMENT");

  const missingFake = createFakePi(runtime, { mode: "success", models });
  assertFailure(runCli(runtime, [
    "--pi",
    missingFake.command,
    "--model",
    "p/missing",
  ], { fake: missingFake }), "MODEL_NOT_FOUND");
});

test("duplicate models returned by pi invalidate the whole command", (t) => {
  const runtime = createRuntime(t);
  const fake = createFakePi(runtime, {
    mode: "success",
    models: [fakeModel("p", "same", 272_000), fakeModel("p", "same", 500_000)],
  });
  const run = runCli(runtime, ["--pi", fake.command, "--model", "p/same"], { fake });
  assertFailure(run, "INVALID_MODEL_LIST");
});

test("every non-positive-exception, non-integer, non-number, or unsafe contextWindow fails the whole CLI", (t) => {
  const runtime = createRuntime(t);
  verifyCases([
    { label: "negative", value: -1 },
    { label: "fraction", value: 1.5 },
    { label: "string", value: "1000000" },
    { label: "boolean", value: true },
    { label: "object", value: {} },
    { label: "array", value: [] },
    { label: "unsafe", value: Number.MAX_SAFE_INTEGER + 1 },
  ], ({ label, value }) => {
    const fake = createFakePi(runtime, {
      mode: "success",
      models: [fakeModel("p", label, value)],
    });
    assertFailure(runCli(runtime, ["--pi", fake.command], { fake }), "INVALID_MODEL_LIST");
  }, "CLI invalid contextWindow matrix");
});

test("failed or malformed corresponding RPC responses are INVALID_MODEL_LIST and never expose pi output", (t) => {
  const runtime = createRuntime(t);
  const cases = [
    { label: "failed response", config: { mode: "failedResponse", raw: RAW_PI_SENTINEL } },
    { label: "malformed JSON", config: { mode: "malformed", raw: RAW_PI_SENTINEL } },
    { label: "non-object JSON", config: { mode: "nonObject" } },
    { label: "wrong response command", config: { mode: "wrongCommand", models: [] } },
    { label: "missing response data", config: { mode: "missingData" } },
    { label: "models is not an array", config: { mode: "modelsNotArray" } },
    { label: "null model", config: { mode: "success", models: [null] } },
    { label: "missing provider", config: { mode: "success", models: [{ id: "x", contextWindow: 272_000 }] } },
    { label: "non-string id", config: { mode: "success", models: [{ provider: "p", id: 7, contextWindow: 272_000 }] } },
  ];
  verifyCases(cases, ({ config }) => {
    const fake = createFakePi(runtime, {
      ...config,
      stderr: `${RAW_PI_SENTINEL}\n`,
    });
    const run = runCli(runtime, ["--pi", fake.command], { fake });
    assertFailure(run, "INVALID_MODEL_LIST", [RAW_PI_SENTINEL]);
  }, "invalid RPC/model-list matrix");
});

test("spawn failure and exit before a corresponding response are PI_UNAVAILABLE with sanitized messages", (t) => {
  const runtime = createRuntime(t);
  const missing = join(runtime.bin, "does-not-exist");
  assertFailure(runCli(runtime, ["--pi", missing]), "PI_UNAVAILABLE");

  const fake = createFakePi(runtime, {
    mode: "earlyExit",
    stdout: `${RAW_PI_SENTINEL}-STDOUT\n`,
    stderr: `${RAW_PI_SENTINEL}-STDERR\n`,
    exitCode: 27,
  });
  assertFailure(
    runCli(runtime, ["--pi", fake.command], { fake }),
    "PI_UNAVAILABLE",
    [RAW_PI_SENTINEL],
  );
});

test("pi exit is authoritative when a descendant keeps stdout and stderr open", (t) => {
  const runtime = createRuntime(t);
  const fake = createFakePi(runtime, {
    mode: "exitWithInheritedPipes",
    pipeHolderMs: 60_000,
    stderr: `${RAW_PI_SENTINEL}\n`,
  });
  const run = runCli(runtime, ["--pi", fake.command], {
    fake,
    timeout: 40_000,
  });
  assertFailure(run, "PI_UNAVAILABLE", [RAW_PI_SENTINEL]);
  assert.ok(run.elapsedMs < 5_000, `CLI waited for inherited pipes after pi exited: ${run.elapsedMs}ms`);
});

test("a silent pi process times out at 30 seconds, is terminated, and reports PI_TIMEOUT", { timeout: 45_000 }, (t) => {
  const runtime = createRuntime(t);
  const fake = createFakePi(runtime, {
    mode: "noResponse",
    selfExitMs: 36_000,
    stderr: `${RAW_PI_SENTINEL}\n`,
  });
  const run = runCli(runtime, ["--pi", fake.command], {
    fake,
    timeout: 41_000,
  });
  assertFailure(run, "PI_TIMEOUT", [RAW_PI_SENTINEL]);
  assert.ok(run.elapsedMs >= 29_000, `timeout fired too early after ${run.elapsedMs}ms`);
  assert.ok(run.elapsedMs < 35_500, `CLI did not enforce its own 30-second deadline: ${run.elapsedMs}ms`);
});

test("argument parsing enforces option values, write/project pairing, and an existing project directory", (t) => {
  const runtime = createRuntime(t);
  const project = join(runtime.root, "project");
  const projectFile = join(runtime.root, "project-file");
  mkdirSync(project);
  writeFileSync(projectFile, "not a directory\n");
  const models = [fakeModel("p", "one", 272_000)];
  const cases = [
    { label: "write without project", args: ["--write"] },
    { label: "project without write", args: ["--project", project] },
    { label: "missing project value", args: ["--write", "--project"] },
    { label: "missing pi value", args: ["--pi"] },
    { label: "missing model value", args: ["--model"] },
    { label: "unknown option", args: ["--unknown"] },
    { label: "positional argument", args: ["unexpected"] },
    { label: "duplicate pi option", args: ["--pi", "one", "--pi", "two"] },
    { label: "missing project directory", args: ["--write", "--project", join(runtime.root, "missing")] },
    { label: "project is a file", args: ["--write", "--project", projectFile] },
  ];
  verifyCases(cases, ({ args }) => {
    const fake = createFakePi(runtime, { mode: "success", models });
    const withPi = args.includes("--pi") ? args : ["--pi", fake.command, ...args];
    assertFailure(runCli(runtime, withPi, { fake }), "INVALID_ARGUMENT");
  }, "CLI argument-validation matrix");
});

test("--write creates only project settings, uses canonical JSON, and reports an absolute path", (t) => {
  const runtime = createRuntime(t);
  const relativeProject = "合成 project with spaces";
  const project = join(runtime.root, relativeProject);
  mkdirSync(project);
  const models = [fakeModel("p", "new", 272_000), fakeModel("p", "default", null)];
  const fake = createFakePi(runtime, { mode: "success", models });
  const target = settingsPath(project);
  const run = runCli(runtime, [
    "--write",
    "--project",
    relativeProject,
    "--pi",
    fake.command,
  ], { cwd: runtime.root, fake });
  const payload = assertSuccess(run);
  const expected = expectedPayload(models, null, target);
  assertPayload(payload, expected);
  assert.equal(readFileSync(target, "utf8"), `${JSON.stringify(expected.settings, null, 2)}\n`);
  assert.deepEqual(readdirSync(join(project, ".pi")).sort(), ["settings.json"]);
  assert.equal(existsSync(join(project, ".pi", "models.json")), false);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(target, "utf8")).compaction, "enabled"), false);
  assertFakeCompletedByEof(run);
});

test("--write atomically merges selected overrides while preserving permissions and every unrelated setting", (t) => {
  const runtime = createRuntime(t);
  const project = join(runtime.root, "merge-project");
  const piDirectory = join(project, ".pi");
  mkdirSync(piDirectory, { recursive: true });
  const target = settingsPath(project);
  const original = {
    $schema: "https://synthetic.invalid/settings.schema.json",
    theme: "dark",
    compaction: {
      enabled: false,
      reserveTokens: 999,
      keepRecentTokens: 123,
      custom: "preserve",
      modelOverrides: {
        "p/a": { reserveTokens: 1, keepRecentTokens: 55, custom: "same-model" },
        "p/b": { reserveTokens: 2, keepRecentTokens: 66 },
      },
    },
    unrelated: { nested: true },
  };
  writeFileSync(target, `${JSON.stringify(original, null, 2)}\n`);
  chmodSync(target, 0o640);
  const before = statSync(target);

  const models = [
    fakeModel("p", "a", 500_000),
    fakeModel("p", "b", 1_000_000),
    fakeModel("p", "c", 272_000),
  ];
  const selected = ["p/c", "p/a"];
  const fake = createFakePi(runtime, { mode: "success", models });
  const run = runCli(runtime, [
    "--pi",
    fake.command,
    "--model",
    selected[0],
    "--model",
    selected[1],
    "--write",
    "--project",
    project,
  ], { fake });
  const payload = assertSuccess(run);
  assertPayload(payload, expectedPayload(models, selected, target));

  const expectedFile = structuredClone(original);
  expectedFile.compaction.modelOverrides["p/a"].reserveTokens = 150_001;
  expectedFile.compaction.modelOverrides["p/c"] = { reserveTokens: 81_601 };
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), expectedFile);
  assert.equal(readFileSync(target, "utf8").endsWith("\n"), true);
  assertPosixMode(statSync(target).mode, 0o640);
  if (process.platform !== "win32") {
    assert.notEqual(statSync(target).ino, before.ino, "changed settings were not replaced by rename");
  }
  assert.deepEqual(readdirSync(piDirectory).sort(), ["settings.json"]);
});

test("--write succeeds when hard links are unsupported", (t) => {
  const runtime = createRuntime(t);
  const project = join(runtime.root, "no-hard-links-project");
  const piDirectory = join(project, ".pi");
  mkdirSync(piDirectory, { recursive: true });
  const target = settingsPath(project);
  const original = {
    theme: "old",
    compaction: {
      modelOverrides: { "other/model": { reserveTokens: 7 } },
    },
  };
  writeFileSync(target, `${JSON.stringify(original, null, 2)}\n`);
  chmodSync(target, 0o640);

  const preload = join(runtime.root, "reject-hard-links.mjs");
  writeFileSync(preload, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
fs.promises.link = async () => {
  const error = new Error("synthetic hard-link failure");
  error.code = "EOPNOTSUPP";
  throw error;
};
syncBuiltinESMExports();
`);

  const models = [fakeModel("p", "a", 272_000)];
  const fake = createFakePi(runtime, { mode: "success", models });
  const run = runCli(runtime, [
    "--pi",
    fake.command,
    "--write",
    "--project",
    project,
  ], {
    fake,
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    },
  });
  const payload = assertSuccess(run);
  assertPayload(payload, expectedPayload(models, null, target));

  const expected = structuredClone(original);
  expected.compaction.modelOverrides["p/a"] = { reserveTokens: 81_601 };
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), expected);
  assertPosixMode(statSync(target).mode, 0o640);
  assert.deepEqual(readdirSync(piDirectory), ["settings.json"]);
});

test("a concurrent settings edit is rejected without overwriting unrelated changes", (t) => {
  const runtime = createRuntime(t);
  const project = join(runtime.root, "concurrent-edit-project");
  const piDirectory = join(project, ".pi");
  mkdirSync(piDirectory, { recursive: true });
  const target = settingsPath(project);
  writeFileSync(target, '{"theme":"old"}\n');

  const preload = join(runtime.root, "edit-settings-after-read.mjs");
  writeFileSync(preload, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
const target = resolve(process.env.PM_CONCURRENT_SETTINGS_TARGET);
const originalRead = fs.promises.readFile;
let edited = false;
fs.promises.readFile = async (...args) => {
  const value = await originalRead(...args);
  if (!edited && resolve(String(args[0])) === target) {
    edited = true;
    fs.writeFileSync(target, '{"theme":"new"}\\n');
  }
  return value;
};
syncBuiltinESMExports();
`);

  const fake = createFakePi(runtime, {
    mode: "success",
    models: [fakeModel("p", "a", 272_000)],
  });
  const run = runCli(runtime, [
    "--pi",
    fake.command,
    "--write",
    "--project",
    project,
  ], {
    fake,
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      PM_CONCURRENT_SETTINGS_TARGET: target,
    },
  });
  assertFailure(run, "INVALID_SETTINGS");
  assert.equal(readFileSync(target, "utf8"), '{"theme":"new"}\n');
  assert.deepEqual(readdirSync(piDirectory), ["settings.json"]);
});

test("invalid settings structures are INVALID_SETTINGS, byte-for-byte unchanged, and leave no temporary files", (t) => {
  const runtime = createRuntime(t);
  const cases = [
    { label: "invalid JSON", text: "{ not-json\n" },
    { label: "null root", text: "null\n" },
    { label: "array root", text: "[]\n" },
    { label: "null compaction", value: { compaction: null } },
    { label: "array compaction", value: { compaction: [] } },
    { label: "null modelOverrides", value: { compaction: { modelOverrides: null } } },
    { label: "array modelOverrides", value: { compaction: { modelOverrides: [] } } },
    {
      label: "selected model item is null",
      value: { compaction: { modelOverrides: { "p/a": null } } },
    },
    {
      label: "unselected model item is an array",
      value: { compaction: { modelOverrides: { "other/model": [] } } },
    },
  ];
  verifyCases(cases, ({ label, text, value }) => {
    const project = join(runtime.root, `invalid-${label}`);
    const piDirectory = join(project, ".pi");
    mkdirSync(piDirectory, { recursive: true });
    const target = settingsPath(project);
    const bytes = text ?? `${JSON.stringify(value, null, 2)}\n`;
    writeFileSync(target, bytes);
    chmodSync(target, 0o640);
    const fake = createFakePi(runtime, {
      mode: "success",
      models: [fakeModel("p", "a", 272_000)],
    });
    const run = runCli(runtime, [
      "--pi",
      fake.command,
      "--model",
      "p/a",
      "--write",
      "--project",
      project,
    ], { fake });
    assertFailure(run, "INVALID_SETTINGS");
    assert.equal(readFileSync(target, "utf8"), bytes);
    assertPosixMode(statSync(target).mode, 0o640);
    assert.deepEqual(readdirSync(piDirectory).sort(), ["settings.json"]);
  }, "invalid settings matrix");
});

test("symbolic .pi directories and settings files are UNSAFE_PATH and never modify their referents", (t) => {
  if (process.platform === "win32") {
    t.skip("unprivileged symbolic-link creation is not reliable on Windows");
    return;
  }
  const runtime = createRuntime(t);
  const models = [fakeModel("p", "a", 272_000)];

  const directoryProject = join(runtime.root, "directory-link-project");
  const outsideDirectory = join(runtime.root, "outside-pi");
  mkdirSync(directoryProject);
  mkdirSync(outsideDirectory);
  const outsideSettings = join(outsideDirectory, "settings.json");
  const outsideBytes = "{\"outside\":true}\n";
  writeFileSync(outsideSettings, outsideBytes);
  symlinkSync(outsideDirectory, join(directoryProject, ".pi"), "dir");
  const directoryFake = createFakePi(runtime, { mode: "success", models });
  assertFailure(runCli(runtime, [
    "--pi",
    directoryFake.command,
    "--write",
    "--project",
    directoryProject,
  ], { fake: directoryFake }), "UNSAFE_PATH");
  assert.equal(readFileSync(outsideSettings, "utf8"), outsideBytes);
  assert.deepEqual(readdirSync(outsideDirectory), ["settings.json"]);

  const fileProject = join(runtime.root, "file-link-project");
  mkdirSync(join(fileProject, ".pi"), { recursive: true });
  const outsideFile = join(runtime.root, "outside-settings.json");
  const outsideFileBytes = "{\"outsideFile\":true}\n";
  writeFileSync(outsideFile, outsideFileBytes);
  const linkedSettings = settingsPath(fileProject);
  symlinkSync(outsideFile, linkedSettings);
  const fileFake = createFakePi(runtime, { mode: "success", models });
  assertFailure(runCli(runtime, [
    "--pi",
    fileFake.command,
    "--write",
    "--project",
    fileProject,
  ], { fake: fileFake }), "UNSAFE_PATH");
  assert.equal(lstatSync(linkedSettings).isSymbolicLink(), true);
  assert.equal(readFileSync(outsideFile, "utf8"), outsideFileBytes);
  assert.deepEqual(readdirSync(join(fileProject, ".pi")), ["settings.json"]);
});

test("identical settings content is not rewritten", (t) => {
  const runtime = createRuntime(t);
  const project = join(runtime.root, "no-rewrite-project");
  mkdirSync(project);
  const models = [fakeModel("p", "a", 272_000)];

  const firstFake = createFakePi(runtime, { mode: "success", models });
  const first = runCli(runtime, [
    "--pi",
    firstFake.command,
    "--write",
    "--project",
    project,
  ], { fake: firstFake });
  assertSuccess(first);

  const target = settingsPath(project);
  chmodSync(target, 0o640);
  const fixed = new Date("2020-01-02T03:04:05.000Z");
  utimesSync(target, fixed, fixed);
  const before = statSync(target);
  const bytes = readFileSync(target);

  const secondFake = createFakePi(runtime, { mode: "success", models });
  const second = runCli(runtime, [
    "--pi",
    secondFake.command,
    "--write",
    "--project",
    project,
  ], { fake: secondFake });
  const payload = assertSuccess(second);
  assertPayload(payload, expectedPayload(models, null, target));
  const after = statSync(target);
  assert.deepEqual(readFileSync(target), bytes);
  assert.equal(after.mtimeMs, before.mtimeMs);
  if (process.platform !== "win32") assert.equal(after.ino, before.ino);
  assertPosixMode(after.mode, 0o640);
  assert.deepEqual(readdirSync(join(project, ".pi")), ["settings.json"]);
});

test("a failed final rename preserves the original settings and leaves no extra files", (t) => {
  const runtime = createRuntime(t);
  const project = join(runtime.root, "rename-failure-project");
  const piDirectory = join(project, ".pi");
  mkdirSync(piDirectory, { recursive: true });
  const target = settingsPath(project);
  const original = "{\n  \"keep\": true\n}\n";
  writeFileSync(target, original);
  chmodSync(target, 0o640);

  const preload = join(runtime.root, "fail-settings-rename.mjs");
  writeFileSync(preload, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
const target = resolve(process.env.PM_FAIL_RENAME_TARGET);
const originalRename = fs.rename;
const originalRenameSync = fs.renameSync;
const originalPromiseRename = fs.promises.rename;
function failure() {
  const error = new Error("synthetic settings rename failure");
  error.code = "EIO";
  return error;
}
function matches(source, destination) {
  return resolve(String(source)) === target || resolve(String(destination)) === target;
}
fs.rename = function rename(source, destination, callback) {
  if (!matches(source, destination)) return originalRename.call(this, source, destination, callback);
  queueMicrotask(() => callback(failure()));
};
fs.renameSync = function renameSync(source, destination) {
  if (!matches(source, destination)) return originalRenameSync.call(this, source, destination);
  throw failure();
};
fs.promises.rename = async function rename(source, destination) {
  if (!matches(source, destination)) return originalPromiseRename.call(this, source, destination);
  throw failure();
};
syncBuiltinESMExports();
`);

  const models = [fakeModel("p", "a", 272_000)];
  const fake = createFakePi(runtime, { mode: "success", models });
  const run = runCli(runtime, [
    "--pi",
    fake.command,
    "--write",
    "--project",
    project,
  ], {
    fake,
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      PM_FAIL_RENAME_TARGET: target,
    },
  });

  assertFailure(run, "INVALID_SETTINGS");
  assert.equal(readFileSync(target, "utf8"), original);
  assertPosixMode(statSync(target).mode, 0o640);
  assert.deepEqual(readdirSync(piDirectory), ["settings.json"]);
});

test("pi acquisition failure during --write preserves existing settings and leaves no temporary file", (t) => {
  const runtime = createRuntime(t);
  const project = join(runtime.root, "failed-write-project");
  const piDirectory = join(project, ".pi");
  mkdirSync(piDirectory, { recursive: true });
  const target = settingsPath(project);
  const original = "{\n  \"keep\": true\n}\n";
  writeFileSync(target, original);
  chmodSync(target, 0o640);
  const fake = createFakePi(runtime, {
    mode: "earlyExit",
    stdout: `${RAW_PI_SENTINEL}\n`,
    stderr: `${RAW_PI_SENTINEL}\n`,
  });
  const run = runCli(runtime, [
    "--pi",
    fake.command,
    "--write",
    "--project",
    project,
  ], { fake });
  assertFailure(run, "PI_UNAVAILABLE", [RAW_PI_SENTINEL]);
  assert.equal(readFileSync(target, "utf8"), original);
  assertPosixMode(statSync(target).mode, 0o640);
  assert.deepEqual(readdirSync(piDirectory), ["settings.json"]);
});
