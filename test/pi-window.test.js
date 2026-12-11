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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "pi auto-compaction host integration is not part of the Windows core scope");
import {
  buildCompactionOverrides,
  reserveTokensFor,
} from "../hosts/pi/compaction-settings.js";

const CLI = fileURLToPath(
  new URL("../hosts/pi/compaction-settings.js", import.meta.url),
);
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function temporaryDirectory(t, prefix = "pm-pi-window-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function createFakePi(t, models, behavior = "success") {
  const root = temporaryDirectory(t, "pm-pi-window-fake ");
  const command = join(root, "fake pi");
  const log = join(root, "rpc-log.json");
  const source = `#!/usr/bin/env node
import { existsSync, readdirSync, writeFileSync, writeSync } from "node:fs";
const logPath = ${JSON.stringify(log)};
const behavior = ${JSON.stringify(behavior)};
const models = ${JSON.stringify(models)};
const record = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  initialEntries: readdirSync(process.cwd()),
  commands: [],
  stdinEnded: false,
};
function save() { writeFileSync(logPath, JSON.stringify(record)); }
if (behavior === "early-exit") {
  writeSync(1, "SYNTHETIC_RAW_PI_OUTPUT\\n");
  save();
  process.exit(0);
}
let pending = Buffer.alloc(0);
let answered = false;
process.stdin.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  const newline = pending.indexOf(10);
  if (newline < 0 || answered) return;
  answered = true;
  const line = pending.subarray(0, newline).toString("utf8");
  record.commands.push(JSON.parse(line));
  save();
  const command = record.commands[0];
  if (behavior === "malformed") {
    process.stdout.write("SYNTHETIC_RAW_PI_OUTPUT\\n");
  } else if (behavior === "non-object") {
    process.stdout.write("[]\\n");
  } else if (behavior === "failure") {
    process.stdout.write(JSON.stringify({
      id: command.id,
      type: "response",
      command: "get_available_models",
      success: false,
      error: "SYNTHETIC_RAW_PI_OUTPUT",
    }) + "\\n");
  } else if (behavior === "wrong-shape") {
    process.stdout.write(JSON.stringify({
      id: command.id,
      type: "response",
      command: "get_available_models",
      success: true,
      data: { models: {} },
    }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({
      id: command.id,
      type: "response",
      command: "get_available_models",
      success: true,
      data: { models },
    }) + "\\n");
  }
});
process.stdin.on("end", () => {
  record.stdinEnded = true;
  save();
  process.exit(0);
});
process.stdin.resume();
`;
  writeFileSync(command, source, { mode: 0o755 });
  chmodSync(command, 0o755);
  return { command, log };
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 40_000,
  });
}

function parsedSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function parsedError(result, code) {
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function model(provider, id, contextWindow) {
  return {
    provider,
    id,
    ...(contextWindow === undefined ? {} : { contextWindow }),
  };
}

test("module namespace exposes only the two contract functions", async () => {
  const namespace = await import("../hosts/pi/compaction-settings.js");
  assert.deepEqual(Object.keys(namespace), [
    "buildCompactionOverrides",
    "reserveTokensFor",
  ]);
});

test("reserveTokensFor uses the exact integer 70% boundary", () => {
  assert.equal(reserveTokensFor(272_000), 81_601);
  assert.equal(reserveTokensFor(500_000), 150_001);
  assert.equal(reserveTokensFor(1_000_000), 300_001);
  assert.equal(reserveTokensFor(1), 1);
  assert.equal(reserveTokensFor(Number.MAX_SAFE_INTEGER), 2_702_159_776_422_298);
  for (const value of [0, -1, 1.5, "100", null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => reserveTokensFor(value),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
});

test("buildCompactionOverrides sorts by Unicode code point and records default windows", () => {
  const built = buildCompactionOverrides([
    model("\u{10000}", "future", null),
    model("z", "zero", 0),
    model("\uE000", "bmp", 500_000),
    model("a", "missing"),
  ]);
  assert.deepEqual(
    built.models.map((entry) => entry.model),
    ["a/missing", "z/zero", "\uE000/bmp", "\u{10000}/future"],
  );
  assert.deepEqual(built.needsWindow, [
    "a/missing",
    "z/zero",
    "\u{10000}/future",
  ]);
  assert.deepEqual(built.models[0], {
    model: "a/missing",
    contextWindow: 1_000_000,
    triggerAt: 700_000,
    reserveTokens: 300_001,
    source: "default",
  });
  assert.deepEqual(
    built.settings.compaction.modelOverrides["\uE000/bmp"],
    { reserveTokens: 150_001 },
  );
});

test("buildCompactionOverrides rejects malformed windows, entries, accessors, and duplicates", () => {
  const cases = [
    null,
    {},
    [null],
    [{}],
    [model("a", "b", -1)],
    [model("a", "b", 1.5)],
    [model("a", "b", "100")],
    [model("a", "b", 100), model("a", "b", 200)],
  ];
  const accessor = model("a", "accessor", 100);
  Object.defineProperty(accessor, "contextWindow", {
    enumerable: true,
    get() {
      throw new Error("must not run");
    },
  });
  cases.push([accessor]);
  for (const value of cases) {
    assert.throws(
      () => buildCompactionOverrides(value),
      (error) => error?.code === "INVALID_MODEL_LIST",
    );
  }
});

test("CLI sends one RPC command with exact argv in a removed empty temporary cwd", (t) => {
  const fake = createFakePi(t, [
    model("z", "large", null),
    model("a", "small", 272_000),
  ]);
  const payload = parsedSuccess(runCli(["--pi", fake.command]));
  assert.equal(payload.written, null);
  assert.deepEqual(payload.models.map((entry) => entry.model), ["a/small", "z/large"]);

  const log = JSON.parse(readFileSync(fake.log, "utf8"));
  assert.deepEqual(log.argv, [
    "--mode",
    "rpc",
    "--no-session",
    "--no-extensions",
    "--no-skills",
  ]);
  assert.deepEqual(log.initialEntries, []);
  assert.equal(log.commands.length, 1);
  assert.deepEqual(Object.keys(log.commands[0]).sort(), ["id", "type"]);
  assert.equal(log.commands[0].type, "get_available_models");
  assert.equal(log.stdinEnded, true);
  assert.equal(existsSync(log.cwd), false);
});

test("CLI filters exact repeated --model options and reports duplicate or missing selections", (t) => {
  const fake = createFakePi(t, [
    model("z", "three", 1_000_000),
    model("a", "one", 272_000),
    model("b", "two", 500_000),
  ]);
  const payload = parsedSuccess(
    runCli([
      "--pi",
      fake.command,
      "--model",
      "z/three",
      "--model",
      "a/one",
    ]),
  );
  assert.deepEqual(payload.models.map((entry) => entry.model), ["a/one", "z/three"]);
  assert.deepEqual(Object.keys(payload.settings.compaction.modelOverrides), [
    "a/one",
    "z/three",
  ]);

  parsedError(
    runCli([
      "--pi",
      fake.command,
      "--model",
      "a/one",
      "--model",
      "a/one",
    ]),
    "INVALID_ARGUMENT",
  );
  parsedError(
    runCli(["--pi", fake.command, "--model", "missing/model"]),
    "MODEL_NOT_FOUND",
  );
});

test("CLI maps startup, early-exit, and invalid-response failures without leaking pi output", (t) => {
  parsedError(
    runCli(["--pi", join(temporaryDirectory(t), "missing-pi")]),
    "PI_UNAVAILABLE",
  );

  const early = createFakePi(t, [], "early-exit");
  const earlyPayload = parsedError(
    runCli(["--pi", early.command]),
    "PI_UNAVAILABLE",
  );
  assert.doesNotMatch(earlyPayload.error.message, /SYNTHETIC_RAW_PI_OUTPUT/);

  for (const behavior of ["malformed", "non-object", "failure", "wrong-shape"]) {
    const fake = createFakePi(t, [], behavior);
    const payload = parsedError(
      runCli(["--pi", fake.command]),
      "INVALID_MODEL_LIST",
    );
    assert.doesNotMatch(payload.error.message, /SYNTHETIC_RAW_PI_OUTPUT/);
  }
});

test("--write merges only selected reserve tokens and preserves mode and unrelated settings", (t) => {
  const project = temporaryDirectory(t, "pm-pi-window-project-");
  const piDirectory = join(project, ".pi");
  const settingsPath = join(piDirectory, "settings.json");
  mkdirSync(piDirectory);
  writeFileSync(
    settingsPath,
    `${JSON.stringify(
      {
        theme: "dark",
        compaction: {
          enabled: false,
          keepRecentTokens: 12_345,
          modelOverrides: {
            "a/one": {
              reserveTokens: 1,
              keepRecentTokens: 777,
              custom: true,
            },
            "other/model": { reserveTokens: 99 },
          },
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o640 },
  );
  chmodSync(settingsPath, 0o640);

  const fake = createFakePi(t, [
    model("a", "one", 272_000),
    model("b", "two", 500_000),
    model("c", "unselected", 1_000_000),
  ]);
  const payload = parsedSuccess(
    runCli([
      "--write",
      "--project",
      project,
      "--pi",
      fake.command,
      "--model",
      "b/two",
      "--model",
      "a/one",
    ]),
  );
  assert.equal(payload.written, settingsPath);
  assert.deepEqual(payload.models.map((entry) => entry.model), ["a/one", "b/two"]);

  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.equal(settings.theme, "dark");
  assert.equal(settings.compaction.enabled, false);
  assert.equal(settings.compaction.keepRecentTokens, 12_345);
  assert.deepEqual(settings.compaction.modelOverrides["a/one"], {
    reserveTokens: 81_601,
    keepRecentTokens: 777,
    custom: true,
  });
  assert.deepEqual(settings.compaction.modelOverrides["b/two"], {
    reserveTokens: 150_001,
  });
  assert.deepEqual(settings.compaction.modelOverrides["other/model"], {
    reserveTokens: 99,
  });
  assert.equal(Object.hasOwn(settings.compaction.modelOverrides, "c/unselected"), false);
  assert.equal(Object.hasOwn(settings.compaction, "enabled"), true);
  assertPosixMode(statSync(settingsPath).mode, 0o640);
  assert.match(readFileSync(settingsPath, "utf8"), /^\{\n  "theme"/);
  assert.match(readFileSync(settingsPath, "utf8"), /\n$/);
  assert.equal(
    readdirSync(piDirectory).some((name) => name.endsWith(".tmp")),
    false,
  );
});

test("--write creates settings without compaction.enabled and skips a byte-identical rewrite", async (t) => {
  const project = temporaryDirectory(t, "pm-pi-window-new-project-");
  const fake = createFakePi(t, [model("a", "one", 272_000)]);
  const args = ["--write", "--project", project, "--pi", fake.command];
  const first = parsedSuccess(runCli(args));
  const settingsPath = join(project, ".pi", "settings.json");
  assert.equal(first.written, settingsPath);
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.deepEqual(settings, {
    compaction: {
      modelOverrides: { "a/one": { reserveTokens: 81_601 } },
    },
  });
  assert.equal(Object.hasOwn(settings.compaction, "enabled"), false);

  const before = statSync(settingsPath);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  parsedSuccess(runCli(args));
  const after = statSync(settingsPath);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
});

test("--write refuses unsafe links and invalid settings without changing targets", (t) => {
  const fake = createFakePi(t, [model("a", "one", 272_000)]);

  const linkedProject = temporaryDirectory(t, "pm-pi-window-link-project-");
  const outsideDirectory = temporaryDirectory(t, "pm-pi-window-link-target-");
  symlinkSync(outsideDirectory, join(linkedProject, ".pi"), "dir");
  parsedError(
    runCli([
      "--write",
      "--project",
      linkedProject,
      "--pi",
      fake.command,
    ]),
    "UNSAFE_PATH",
  );
  assert.deepEqual(readdirSync(outsideDirectory), []);

  const linkedFileProject = temporaryDirectory(t, "pm-pi-window-file-link-");
  mkdirSync(join(linkedFileProject, ".pi"));
  const outsideFile = join(temporaryDirectory(t), "outside.json");
  writeFileSync(outsideFile, "unchanged\n");
  symlinkSync(outsideFile, join(linkedFileProject, ".pi", "settings.json"));
  parsedError(
    runCli([
      "--write",
      "--project",
      linkedFileProject,
      "--pi",
      fake.command,
    ]),
    "UNSAFE_PATH",
  );
  assert.equal(readFileSync(outsideFile, "utf8"), "unchanged\n");

  for (const value of [
    [],
    { compaction: null },
    { compaction: { modelOverrides: [] } },
    { compaction: { modelOverrides: { "other/model": 1 } } },
  ]) {
    const project = temporaryDirectory(t, "pm-pi-window-invalid-settings-");
    mkdirSync(join(project, ".pi"));
    const path = join(project, ".pi", "settings.json");
    const original = `${JSON.stringify(value)}\n`;
    writeFileSync(path, original);
    parsedError(
      runCli(["--write", "--project", project, "--pi", fake.command]),
      "INVALID_SETTINGS",
    );
    assert.equal(readFileSync(path, "utf8"), original);
    assert.equal(
      readdirSync(join(project, ".pi")).some((name) => name.endsWith(".tmp")),
      false,
    );
  }
});

test("CLI validates write/project pairing and project directories before starting pi", (t) => {
  const fake = createFakePi(t, []);
  parsedError(runCli(["--write", "--pi", fake.command]), "INVALID_ARGUMENT");
  parsedError(
    runCli(["--project", temporaryDirectory(t), "--pi", fake.command]),
    "INVALID_ARGUMENT",
  );
  parsedError(
    runCli([
      "--write",
      "--project",
      join(temporaryDirectory(t), "missing"),
      "--pi",
      fake.command,
    ]),
    "INVALID_ARGUMENT",
  );
  assert.equal(existsSync(fake.log), false);
});
