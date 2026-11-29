import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { prepareSqliteCli } from "../src/sqlite-cli.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const runtimeCliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const projectCliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const seedPath = fileURLToPath(new URL("../scripts/seed-project.js", import.meta.url));
const runtimeConfigPath = fileURLToPath(
  new URL("../config/runtime.example.json", import.meta.url),
);
const sqliteMessage =
  "SQLite is an experimental feature and might change at any time";
const warningVariables = [
  "NODE_OPTIONS",
  "NODE_NO_WARNINGS",
  "NODE_REDIRECT_WARNINGS",
  "NODE_PENDING_DEPRECATION",
];

function cleanEnvironment() {
  const env = { ...process.env };
  for (const name of warningVariables) delete env[name];
  return env;
}

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    env: cleanEnvironment(),
    timeout: 20000,
  });
}

function temporaryDirectory(t, prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function parseSingleJsonLine(text) {
  assert.match(text, /^[^\r\n]+\n$/);
  return JSON.parse(text);
}

function assertSuccess(result) {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  return parseSingleJsonLine(result.stdout);
}

function assertFailure(result, code) {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr);
  assert.equal(payload.error.code, code);
  return payload;
}

test("prepareSqliteCli filters only the exact native warning and restores after success", () => {
  const nativeEmitWarning = process.emitWarning;
  const calls = [];
  function observedEmitWarning(...args) {
    calls.push({ receiver: this, args });
  }
  const options = Object.create(null);
  Object.defineProperty(options, "type", {
    get() {
      throw new Error("warning options must not be inspected");
    },
  });
  const errorWarning = new Error(sqliteMessage);
  const constructor = function customWarningConstructor() {};
  const marker = {};

  process.emitWarning = observedEmitWarning;
  try {
    const result = prepareSqliteCli(() => {
      assert.notEqual(process.emitWarning, observedEmitWarning);
      process.emitWarning(
        sqliteMessage,
        "ExperimentalWarning",
        undefined,
        undefined,
      );
      process.emitWarning("different message", "ExperimentalWarning", undefined, undefined);
      process.emitWarning(sqliteMessage, "DifferentWarning", undefined, undefined);
      process.emitWarning(sqliteMessage, "ExperimentalWarning", "CUSTOM_CODE", undefined);
      process.emitWarning(sqliteMessage, "ExperimentalWarning", undefined, constructor);
      process.emitWarning(sqliteMessage, "ExperimentalWarning");
      process.emitWarning(errorWarning);
      process.emitWarning(sqliteMessage, options);
      return marker;
    });

    assert.equal(result, marker);
    assert.equal(process.emitWarning, observedEmitWarning);
    assert.equal(calls.length, 7);
    assert.ok(calls.every(({ receiver }) => receiver === process));
    assert.deepEqual(calls[0].args, [
      "different message",
      "ExperimentalWarning",
      undefined,
      undefined,
    ]);
    assert.equal(calls[4].args.length, 2);
    assert.equal(calls[5].args[0], errorWarning);
    assert.equal(calls[6].args[1], options);

    process.emitWarning(
      sqliteMessage,
      "ExperimentalWarning",
      undefined,
      undefined,
    );
    assert.equal(calls.length, 8);
  } finally {
    process.emitWarning = nativeEmitWarning;
  }
});

test("prepareSqliteCli propagates loader failures and restores the exact function", () => {
  const nativeEmitWarning = process.emitWarning;
  const calls = [];
  const failure = new Error("loader failed");
  function observedEmitWarning(...args) {
    calls.push(args);
  }

  process.emitWarning = observedEmitWarning;
  try {
    assert.throws(
      () =>
        prepareSqliteCli(() => {
          process.emitWarning(
            sqliteMessage,
            "ExperimentalWarning",
            undefined,
            undefined,
          );
          throw failure;
        }),
      (error) => error === failure,
    );
    assert.equal(process.emitWarning, observedEmitWarning);
    assert.deepEqual(calls, []);

    process.emitWarning(
      sqliteMessage,
      "ExperimentalWarning",
      undefined,
      undefined,
    );
    assert.equal(calls.length, 1);
  } finally {
    process.emitWarning = nativeEmitWarning;
  }
});

test("help and prevalidation do not load SQLite or create databases", (t) => {
  const directory = temporaryDirectory(t, "pm-node-help-中文 空格-");
  const runtimeDb = join(directory, "runtime.sqlite");

  assertSuccess(run(runtimeCliPath, ["--help"]));
  assertSuccess(run(projectCliPath, ["--help"]));
  assertFailure(
    run(runtimeCliPath, [
      "propose",
      "--db",
      runtimeDb,
      "--config",
      join(directory, "missing.json"),
    ]),
    "INVALID_ARGUMENT",
  );
  assertFailure(
    run(projectCliPath, [
      "apply",
      "--project",
      directory,
      "--file",
      join(directory, "missing.json"),
    ]),
    "INVALID_ARGUMENT",
  );
  assertFailure(run(seedPath, []), "INVALID_ARGUMENT");

  assert.equal(existsSync(runtimeDb), false);
  assert.equal(existsSync(join(directory, ".pm")), false);
});

test("both CLIs and seed preserve one-line JSON success and error framing", (t) => {
  const directory = temporaryDirectory(t, "pm-node-json-中文 空格-");
  const runtimeDb = join(directory, "runtime.sqlite");
  const project = join(directory, "project");
  const seedProject = join(directory, "seed project");
  mkdirSync(project);
  mkdirSync(seedProject);

  const proposed = assertSuccess(
    run(runtimeCliPath, [
      "propose",
      "--db",
      runtimeDb,
      "--config",
      runtimeConfigPath,
    ]),
  );
  assert.equal(proposed.state, "pending");
  assertFailure(
    run(runtimeCliPath, [
      "check",
      "--db",
      runtimeDb,
      "--host",
      "pi",
      "--revision",
      "1",
    ]),
    "NOT_CONFIRMED",
  );

  const initialized = assertSuccess(
    run(projectCliPath, [
      "init",
      "--project",
      project,
      "--name",
      "Compatibility",
      "--objective",
      "Keep JSON framing",
    ]),
  );
  assert.equal(initialized.revision, 1);
  assertFailure(
    run(projectCliPath, [
      "init",
      "--project",
      project,
      "--name",
      "Compatibility",
      "--objective",
      "Do not overwrite",
    ]),
    "ALREADY_INITIALIZED",
  );

  const seeded = assertSuccess(run(seedPath, ["--project", seedProject]));
  assert.equal(seeded.project.revision, 2);
  assertFailure(
    run(seedPath, ["--project", seedProject]),
    "ALREADY_INITIALIZED",
  );
});
