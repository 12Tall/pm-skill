import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const runtimeCliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const projectCliPath = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const seedPath = fileURLToPath(
  new URL("../scripts/seed-project.js", import.meta.url),
);
const runtimeExamplePath = fileURLToPath(
  new URL("../config/runtime.example.json", import.meta.url),
);
const exactWarning =
  "SQLite is an experimental feature and might change at any time";
const warningEnvironmentKeys = [
  "NODE_OPTIONS",
  "NODE_NO_WARNINGS",
  "NODE_REDIRECT_WARNINGS",
  "NODE_PENDING_DEPRECATION",
];
const temporaryDirectories = new Set();

after(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

function freshDirectory(prefix = "pm-node-兼容 空格-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.add(directory);
  return directory;
}

function cleanEnvironment(overrides = {}) {
  const env = { ...process.env };
  for (const key of warningEnvironmentKeys) delete env[key];
  return { ...env, ...overrides };
}

function runNode(entry, args = [], options = {}) {
  return spawnSync(process.execPath, [...(options.nodeArgs ?? []), entry, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 20000,
    env: cleanEnvironment(options.env),
  });
}

function runModule(source, options = {}) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 20000,
    env: cleanEnvironment(options.env),
  });
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1, text);
  return JSON.parse(trimmed);
}

function assertSuccess(result) {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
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
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function warningCount(text) {
  return text.split(exactWarning).length - 1;
}

function makeAssignmentProbe(directory) {
  const marker = join(directory, "sqlite-loader-assigned.txt");
  const preload = join(directory, "emit-warning-assignment-probe.mjs");
  writeFileSync(
    preload,
    `import { writeFileSync } from "node:fs";\n` +
      `let current = process.emitWarning;\n` +
      `Object.defineProperty(process, "emitWarning", {\n` +
      `  configurable: true, enumerable: true,\n` +
      `  get() { return current; },\n` +
      `  set(value) {\n` +
      `    writeFileSync(process.env.PM_SQLITE_LOAD_MARKER, "assigned\\n", { flag: "a" });\n` +
      `    current = value;\n` +
      `  },\n` +
      `});\n`,
  );
  return { marker, preload: pathToFileURL(preload).href };
}

function runWithoutSqlitePreparation(entry, args, projectPath, probe) {
  rmSync(probe.marker, { force: true });
  const result = runNode(entry, args, {
    nodeArgs: ["--import", probe.preload],
    env: { PM_SQLITE_LOAD_MARKER: probe.marker },
  });
  assert.equal(
    existsSync(probe.marker),
    false,
    `SQLite preparation ran before validation for ${entry} ${args.join(" ")}`,
  );
  if (projectPath !== null) {
    assert.equal(existsSync(join(projectPath, ".pm")), false);
  }
  return result;
}

function makePostResponseWarningProbe(directory) {
  const marker = join(directory, "post-response-warning-events.jsonl");
  const preload = join(directory, "post-response-warning.mjs");
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";\n` +
      `const marker = process.env.PM_POST_RESPONSE_MARKER;\n` +
      `const expected = process.env.PM_POST_RESPONSE_EXPECTED;\n` +
      `const knownMessage = ${JSON.stringify(exactWarning)};\n` +
      `const originalEmitWarning = process.emitWarning;\n` +
      `let currentEmitWarning = originalEmitWarning;\n` +
      `let assignmentCount = 0;\n` +
      `let triggerCount = 0;\n` +
      `const record = (event) => appendFileSync(marker, JSON.stringify(event) + "\\n");\n` +
      `Object.defineProperty(process, "emitWarning", {\n` +
      `  configurable: true, enumerable: true,\n` +
      `  get() { return currentEmitWarning; },\n` +
      `  set(value) {\n` +
      `    assignmentCount += 1;\n` +
      `    currentEmitWarning = value;\n` +
      `    record({ event: "emit-warning-assigned", assignmentCount, restored: value === originalEmitWarning });\n` +
      `  },\n` +
      `});\n` +
      `record({ event: "preload-installed" });\n` +
      `function matchingResponse(stream, text) {\n` +
      `  if (stream === "stdout" && expected === "pending-success") {\n` +
      `    try { return JSON.parse(text.trim()).state === "pending"; } catch { return false; }\n` +
      `  }\n` +
      `  if (stream === "stderr" && expected === "not-confirmed") {\n` +
      `    try { return JSON.parse(text.trim()).error?.code === "NOT_CONFIRMED"; } catch { return false; }\n` +
      `  }\n` +
      `  return false;\n` +
      `}\n` +
      `function wrapWrite(stream, target) {\n` +
      `  const originalWrite = target.write;\n` +
      `  target.write = function postResponseWrite(...args) {\n` +
      `    const result = Reflect.apply(originalWrite, this, args);\n` +
      `    const text = Buffer.isBuffer(args[0]) ? args[0].toString("utf8") : String(args[0]);\n` +
      `    if (triggerCount === 0 && matchingResponse(stream, text)) {\n` +
      `      triggerCount += 1;\n` +
      `      record({\n` +
      `        event: "response-written", stream, expected, assignmentCount,\n` +
      `        helperRestored: currentEmitWarning === originalEmitWarning,\n` +
      `      });\n` +
      `      const warningArguments = [knownMessage, "ExperimentalWarning", undefined, undefined];\n` +
      `      record({\n` +
      `        event: "warning-call", argumentCount: warningArguments.length,\n` +
      `        message: warningArguments[0], type: warningArguments[1],\n` +
      `        codeIsUndefined: warningArguments[2] === undefined,\n` +
      `        constructorIsUndefined: warningArguments[3] === undefined,\n` +
      `      });\n` +
      `      process.emitWarning(...warningArguments);\n` +
      `      record({ event: "warning-triggered", triggerCount });\n` +
      `    }\n` +
      `    return result;\n` +
      `  };\n` +
      `}\n` +
      `wrapWrite("stdout", process.stdout);\n` +
      `wrapWrite("stderr", process.stderr);\n` +
      `process.on("exit", () => record({\n` +
      `  event: "process-exit", triggerCount, assignmentCount,\n` +
      `  helperRestored: currentEmitWarning === originalEmitWarning,\n` +
      `}));\n`,
  );
  return { marker, preload: pathToFileURL(preload).href };
}

function readPostResponseEvents(marker) {
  assert.equal(existsSync(marker), true, "the preload marker must exist");
  return readFileSync(marker, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function assertPostResponseEvents(marker, stream, expected) {
  const events = readPostResponseEvents(marker);
  assert.deepEqual(
    events.map((event) => event.event),
    [
      "preload-installed",
      "emit-warning-assigned",
      "emit-warning-assigned",
      "response-written",
      "warning-call",
      "warning-triggered",
      "process-exit",
    ],
  );
  assert.deepEqual(
    events.slice(1, 3).map(({ assignmentCount, restored }) => ({
      assignmentCount,
      restored,
    })),
    [
      { assignmentCount: 1, restored: false },
      { assignmentCount: 2, restored: true },
    ],
  );
  assert.deepEqual(events[3], {
    event: "response-written",
    stream,
    expected,
    assignmentCount: 2,
    helperRestored: true,
  });
  assert.deepEqual(events[4], {
    event: "warning-call",
    argumentCount: 4,
    message: exactWarning,
    type: "ExperimentalWarning",
    codeIsUndefined: true,
    constructorIsUndefined: true,
  });
  assert.deepEqual(events[5], {
    event: "warning-triggered",
    triggerCount: 1,
  });
  assert.deepEqual(events[6], {
    event: "process-exit",
    triggerCount: 1,
    assignmentCount: 2,
    helperRestored: true,
  });
}

test("prepareSqliteCli filters only the exact four-argument SQLite warning during the synchronous loader window", async () => {
  const { prepareSqliteCli } = await import("../src/sqlite-cli.js");
  const nativeEmitWarning = process.emitWarning;
  const forwarded = [];
  const forwardedReturn = { forwarded: true };
  const fakeEmitWarning = (...args) => {
    forwarded.push(args);
    return forwardedReturn;
  };
  const loaderResult = { loaded: true };
  const customCtor = function CustomWarningConstructor() {};

  process.emitWarning = fakeEmitWarning;
  try {
    const result = prepareSqliteCli(() => {
      assert.notStrictEqual(process.emitWarning, fakeEmitWarning);
      assert.equal(
        process.emitWarning(
          exactWarning,
          "ExperimentalWarning",
          undefined,
          undefined,
        ),
        undefined,
      );
      assert.strictEqual(
        process.emitWarning(
          `${exactWarning}.`,
          "ExperimentalWarning",
          undefined,
          undefined,
        ),
        forwardedReturn,
      );
      assert.strictEqual(
        process.emitWarning(exactWarning, "Warning", undefined, undefined),
        forwardedReturn,
      );
      assert.strictEqual(
        process.emitWarning(
          exactWarning,
          "ExperimentalWarning",
          "SQLITE_CUSTOM",
          undefined,
        ),
        forwardedReturn,
      );
      assert.strictEqual(
        process.emitWarning(
          exactWarning,
          "ExperimentalWarning",
          undefined,
          customCtor,
        ),
        forwardedReturn,
      );
      assert.strictEqual(
        process.emitWarning(
          "another experimental feature",
          "ExperimentalWarning",
          undefined,
          undefined,
        ),
        forwardedReturn,
      );
      assert.strictEqual(
        process.emitWarning(new Error(exactWarning), "ExperimentalWarning"),
        forwardedReturn,
      );
      assert.strictEqual(
        process.emitWarning(exactWarning, { type: "ExperimentalWarning" }),
        forwardedReturn,
      );
      return loaderResult;
    });

    assert.strictEqual(result, loaderResult);
    assert.strictEqual(process.emitWarning, fakeEmitWarning);
    assert.equal(forwarded.length, 7);

    assert.strictEqual(
      process.emitWarning(
        exactWarning,
        "ExperimentalWarning",
        undefined,
        undefined,
      ),
      forwardedReturn,
    );
    assert.equal(forwarded.length, 8, "the same warning outside the window must pass");
  } finally {
    process.emitWarning = nativeEmitWarning;
  }
});

test("prepareSqliteCli returns the default node:sqlite module and restores emitWarning after success or failure", async () => {
  const { prepareSqliteCli } = await import("../src/sqlite-cli.js");
  const beforeDefaultLoad = process.emitWarning;
  const sqlite = prepareSqliteCli();
  assert.equal(typeof sqlite.DatabaseSync, "function");
  assert.strictEqual(process.emitWarning, beforeDefaultLoad);

  const nativeEmitWarning = process.emitWarning;
  const fakeEmitWarning = () => {};
  const loaderError = new Error("loader failed unchanged");
  process.emitWarning = fakeEmitWarning;
  try {
    assert.throws(
      () =>
        prepareSqliteCli(() => {
          assert.notStrictEqual(process.emitWarning, fakeEmitWarning);
          throw loaderError;
        }),
      (error) => error === loaderError,
    );
    assert.strictEqual(process.emitWarning, fakeEmitWarning);
  } finally {
    process.emitWarning = nativeEmitWarning;
  }
});

test("CLI help and argument or file prevalidation do not prepare SQLite or create a database", () => {
  const directory = freshDirectory();
  const probe = makeAssignmentProbe(directory);
  const runtimeDb = join(directory, "runtime must not exist.sqlite");
  const invalidConfig = join(directory, "invalid runtime config.json");
  const project = join(directory, "中文 未初始化 项目");
  const invalidBatch = join(directory, "invalid project batch.json");
  const seedProject = join(directory, "中文 seed 未初始化");
  mkdirSync(project);
  mkdirSync(seedProject);
  writeFileSync(invalidConfig, "{}");
  writeFileSync(invalidBatch, "{}");

  let result = runWithoutSqlitePreparation(
    runtimeCliPath,
    ["--help"],
    null,
    probe,
  );
  assertSuccess(result);

  result = runWithoutSqlitePreparation(
    runtimeCliPath,
    ["propose", "--db", runtimeDb, "--config", invalidConfig],
    null,
    probe,
  );
  assertFailure(result, "INVALID_CONFIG");
  assert.equal(existsSync(runtimeDb), false);

  result = runWithoutSqlitePreparation(
    projectCliPath,
    ["--help"],
    project,
    probe,
  );
  assertSuccess(result);

  result = runWithoutSqlitePreparation(
    projectCliPath,
    ["apply", "--project", project, "--file", invalidBatch],
    project,
    probe,
  );
  assertFailure(result, "INVALID_ARGUMENT");

  result = runWithoutSqlitePreparation(seedPath, [], seedProject, probe);
  assertFailure(result, "INVALID_ARGUMENT");
});

test("CLI and seed preserve strict one-line JSON protocols on success and failure in Chinese paths with spaces", () => {
  const directory = freshDirectory();
  const runtimeDb = join(directory, "运行 配置.sqlite");
  const runtimeConfig = join(directory, "运行 配置.json");
  const absentProject = join(directory, "中文 缺失项目");
  const project = join(directory, "中文 项目 空格");
  const seedProject = join(directory, "中文 Seed 项目");
  mkdirSync(absentProject);
  mkdirSync(project);
  mkdirSync(seedProject);
  writeFileSync(runtimeConfig, readFileSync(runtimeExamplePath, "utf8"));

  let result = runNode(runtimeCliPath, [
    "propose",
    "--db",
    runtimeDb,
    "--config",
    runtimeConfig,
  ]);
  assert.equal(assertSuccess(result).state, "pending");

  result = runNode(runtimeCliPath, [
    "check",
    "--db",
    runtimeDb,
    "--host",
    "pi",
    "--revision",
    "1",
  ]);
  assertFailure(result, "NOT_CONFIRMED");

  result = runNode(projectCliPath, ["info", "--project", absentProject]);
  assertFailure(result, "NOT_INITIALIZED");
  assert.equal(existsSync(join(absentProject, ".pm")), false);

  result = runNode(projectCliPath, [
    "init",
    "--project",
    project,
    "--name",
    "中文兼容项目",
    "--objective",
    "验证 Node CLI 输出",
  ]);
  assert.equal(assertSuccess(result).revision, 1);

  result = runNode(projectCliPath, ["info", "--project", project]);
  assert.equal(assertSuccess(result).name, "中文兼容项目");

  result = runNode(seedPath, ["--project", seedProject]);
  const seeded = assertSuccess(result);
  assert.equal(seeded.project.revision, 2);
  assert.equal(seeded.nextQuestion.id, "Q-003");

  result = runNode(seedPath, ["--project", seedProject]);
  assertFailure(result, "ALREADY_INITIALIZED");
});

test("an identical four-argument SQLite warning remains visible after successful and failed CLI responses", () => {
  const directory = freshDirectory();
  const runtimeDb = join(directory, "post-window.sqlite");
  const runtimeConfig = join(directory, "post-window.json");
  writeFileSync(runtimeConfig, readFileSync(runtimeExamplePath, "utf8"));

  const successProbe = makePostResponseWarningProbe(directory);
  let result = runNode(
    runtimeCliPath,
    ["propose", "--db", runtimeDb, "--config", runtimeConfig],
    {
      nodeArgs: ["--import", successProbe.preload],
      env: {
        PM_POST_RESPONSE_MARKER: successProbe.marker,
        PM_POST_RESPONSE_EXPECTED: "pending-success",
      },
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseSingleJsonLine(result.stdout).state, "pending");
  assert.equal(warningCount(result.stderr), 1, result.stderr);
  assert.match(result.stderr, /ExperimentalWarning/);
  assertPostResponseEvents(successProbe.marker, "stdout", "pending-success");

  const failureDirectory = freshDirectory();
  const failureProbe = makePostResponseWarningProbe(failureDirectory);
  result = runNode(
    runtimeCliPath,
    ["check", "--db", runtimeDb, "--host", "pi", "--revision", "1"],
    {
      nodeArgs: ["--import", failureProbe.preload],
      env: {
        PM_POST_RESPONSE_MARKER: failureProbe.marker,
        PM_POST_RESPONSE_EXPECTED: "not-confirmed",
      },
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const [failureJsonLine] = result.stderr.split("\n");
  const failurePayload = JSON.parse(failureJsonLine);
  assert.equal(failurePayload.error.code, "NOT_CONFIRMED");
  assert.equal(typeof failurePayload.error.message, "string");
  assert.equal(warningCount(result.stderr), 1, result.stderr);
  assert.match(result.stderr, /ExperimentalWarning/);
  assertPostResponseEvents(failureProbe.marker, "stderr", "not-confirmed");
});

test("direct library API warning behavior matches native node:sqlite instead of being silenced by CLI handling", () => {
  const native = runModule(`
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(":memory:");
    db.exec("SELECT 1");
    db.close();
    console.log(JSON.stringify({ ok: true }));
  `);
  assert.equal(native.error, undefined);
  assert.equal(native.status, 0, native.stderr);
  assert.deepEqual(parseSingleJsonLine(native.stdout), { ok: true });

  const storeUrl = new URL("../src/store.js", import.meta.url).href;
  const direct = runModule(`
    import { RuntimeStore } from ${JSON.stringify(storeUrl)};
    const store = new RuntimeStore(":memory:");
    console.log(JSON.stringify({ empty: store.get() === null }));
    store.close();
  `);
  assert.equal(direct.error, undefined);
  assert.equal(direct.status, 0, direct.stderr);
  assert.deepEqual(parseSingleJsonLine(direct.stdout), { empty: true });

  const nativeCount = warningCount(native.stderr);
  const directCount = warningCount(direct.stderr);
  assert.equal(directCount, nativeCount, `native=${native.stderr}\ndirect=${direct.stderr}`);
  assert.ok(nativeCount === 0 || nativeCount === 1);
});
