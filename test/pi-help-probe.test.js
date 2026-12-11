import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  declaredOptions,
  probePiOptions,
  requiredPiOptions,
} from "../src/pi-help.js";
import { runWorker } from "../src/headless.js";

// P6/P7 start a fake pi through headless dispatch, which is Linux-only by design (see docs/ci-matrix.md).
const DISPATCH_WINDOWS_SKIP = process.platform === "win32"
  ? "headless dispatch is not supported on Windows; a shebang fake pi cannot start there"
  : false;

const FULL_HELP = [
  "--mode",
  "--model",
  "--thinking",
  "--tools",
  "--no-session",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-mcp",
  "--no-approve",
].map((option) => `  ${option}  description`).join("\n");

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "pm-pi-help-probe-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function executable(directory, name = "pi") {
  const path = join(directory, name);
  writeFileSync(path, `#!${process.execPath}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function task(cwd) {
  return {
    cli: "pi",
    model: "fake/model",
    mode: "read-only",
    cwd,
    prompt: "inspect",
    timeoutSeconds: 5,
    sandbox: "none",
  };
}

test("P1 declaredOptions ignores flags that appear only in descriptions", () => {
  const options = declaredOptions([
    "  --mode <value>  description mentions --no-mcp",
    "  -h, --help  show help and --no-approve examples",
    "description only: --no-skills",
  ].join("\n"));
  assert.deepEqual([...options], ["--mode", "-h", "--help"]);
});

test("P2 requiredPiOptions stops before the prompt and removes duplicates", () => {
  assert.deepEqual(
    requiredPiOptions([
      "--mode", "json", "--model", "fake/model", "--mode", "--", "prompt --no-mcp",
    ]),
    ["--mode", "--model"],
  );
});

test("P3 probePiOptions reports missing safety options in required order", (t) => {
  const pi = executable(temporaryDirectory(t));
  const result = probePiOptions(pi, ["--mode", "--no-mcp", "--no-approve"], {
    spawnSyncImpl: () => ({
      error: undefined,
      status: 0,
      signal: null,
      stdout: "  --mode  mode\n",
      stderr: "",
    }),
  });
  assert.deepEqual(result, {
    ok: false,
    missing: ["--no-mcp", "--no-approve"],
    detail: "installed pi lacks options: --no-mcp, --no-approve",
  });
});

test("P4 probePiOptions reports nonzero exit and ENOENT as help failures", async (t) => {
  const directory = temporaryDirectory(t);
  const exitPi = executable(directory, "exit-pi");
  const exited = probePiOptions(exitPi, ["--mode"], {
    spawnSyncImpl: () => ({
      error: undefined,
      status: 1,
      signal: null,
      stdout: "",
      stderr: "bad help",
    }),
  });
  assert.equal(exited.ok, false);
  assert.deepEqual(exited.missing, ["--mode"]);
  assert.match(exited.detail, /^pi --help failed/u);

  const throwPi = executable(directory, "throw-pi");
  const thrown = probePiOptions(throwPi, ["--model"], {
    spawnSyncImpl: () => {
      const error = new Error("spawn ENOENT");
      error.code = "ENOENT";
      throw error;
    },
  });
  assert.equal(thrown.ok, false);
  assert.deepEqual(thrown.missing, ["--model"]);
  assert.match(thrown.detail, /^pi --help failed/u);
});

test("P5 successful probes are cached and failed probes are not", (t) => {
  const directory = temporaryDirectory(t);
  const successfulPi = executable(directory, "successful-pi");
  let successfulCalls = 0;
  const successfulSpawn = () => {
    successfulCalls += 1;
    return { error: undefined, status: 0, signal: null, stdout: FULL_HELP, stderr: "" };
  };
  assert.deepEqual(
    probePiOptions(successfulPi, ["--mode"], { spawnSyncImpl: successfulSpawn }),
    { ok: true },
  );
  assert.deepEqual(
    probePiOptions(successfulPi, ["--mode"], { spawnSyncImpl: successfulSpawn }),
    { ok: true },
  );
  assert.equal(successfulCalls, 1);

  const failingPi = executable(directory, "failing-pi");
  let failingCalls = 0;
  const failingSpawn = () => {
    failingCalls += 1;
    return { error: undefined, status: 1, signal: null, stdout: "", stderr: "bad" };
  };
  assert.equal(probePiOptions(failingPi, ["--mode"], { spawnSyncImpl: failingSpawn }).ok, false);
  assert.equal(probePiOptions(failingPi, ["--mode"], { spawnSyncImpl: failingSpawn }).ok, false);
  assert.equal(failingCalls, 2);
});

test("P6 runWorker rejects unsupported pi before task mode starts", { skip: DISPATCH_WINDOWS_SKIP }, async (t) => {
  const directory = temporaryDirectory(t);
  const bin = join(directory, "bin");
  const marker = join(directory, "task-ran");
  mkdirSync(bin);
  const pi = join(bin, "pi");
  writeFileSync(
    pi,
    `#!${process.execPath}\n` +
      `const { writeFileSync } = require("node:fs");\n` +
      `if (process.argv[2] === "--help") { process.stdout.write(${JSON.stringify(FULL_HELP.split("\n").slice(0, -1).join("\n"))}); process.exit(0); }\n` +
      `writeFileSync(${JSON.stringify(marker)}, "ran");\n`,
    { mode: 0o755 },
  );
  chmodSync(pi, 0o755);

  const previousPath = process.env.PATH;
  process.env.PATH = bin;
  try {
    await assert.rejects(
      runWorker(task(directory)),
      (error) => error?.code === "PI_UNSUPPORTED" && /--no-approve/u.test(error.message),
    );
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
  assert.equal(existsSync(marker), false);
});

test("P7 runWorker starts a pi that declares every required option", { skip: DISPATCH_WINDOWS_SKIP }, async (t) => {
  const directory = temporaryDirectory(t);
  const bin = join(directory, "bin");
  mkdirSync(bin);
  const pi = join(bin, "pi");
  writeFileSync(
    pi,
    `#!${process.execPath}\n` +
      `if (process.argv[2] === "--help") { process.stdout.write(${JSON.stringify(FULL_HELP)}); process.exit(0); }\n` +
      `for (const event of [` +
      `{ type: "agent_start" },` +
      `{ type: "message_end", message: { role: "assistant", provider: "fake", model: "model", stopReason: "stop", content: [{ type: "text", text: "success" }], usage: {} } },` +
      `{ type: "agent_settled", aborted: false }` +
      `]) process.stdout.write(JSON.stringify(event) + "\\n");\n`,
    { mode: 0o755 },
  );
  chmodSync(pi, 0o755);

  const previousPath = process.env.PATH;
  process.env.PATH = bin;
  try {
    const result = await runWorker(task(directory));
    assert.equal(result.ok, true);
    assert.equal(result.text, "success");
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});
