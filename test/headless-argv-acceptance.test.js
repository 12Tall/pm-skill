process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  buildSandboxArgv,
  runWorker,
  validateTask,
} from "../src/headless.js";

const headlessCli = fileURLToPath(
  new URL("../src/headless-cli.js", import.meta.url),
);

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "pm-headless-argv-acceptance-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function captureError(operation) {
  try {
    operation();
    return null;
  } catch (error) {
    return error;
  }
}

function malformedArgvCases(values) {
  let accessorCalls = 0;
  const accessor = [...values];
  Object.defineProperty(accessor, "0", {
    configurable: true,
    enumerable: true,
    get() {
      accessorCalls += 1;
      return values[0];
    },
  });

  const sparse = [...values];
  delete sparse[0];

  const extra = [...values];
  extra.note = "extra";

  const hiddenExtra = [...values];
  Object.defineProperty(hiddenExtra, "note", { value: "extra" });

  const symbol = [...values];
  symbol[Symbol("extra")] = "extra";

  const nonString = [...values];
  nonString[nonString.length - 1] = 7;

  return [
    { label: "accessor index", argv: accessor, getterCalls: () => accessorCalls },
    { label: "sparse", argv: sparse, getterCalls: () => 0 },
    { label: "extra string key", argv: extra, getterCalls: () => 0 },
    { label: "hidden extra string key", argv: hiddenExtra, getterCalls: () => 0 },
    { label: "Symbol key", argv: symbol, getterCalls: () => 0 },
    { label: "non-string element", argv: nonString, getterCalls: () => 0 },
  ];
}

function assertInvalidArgv(operation, expectedMessage, entry) {
  const error = captureError(operation);
  assert.equal(
    entry.getterCalls(),
    0,
    `${entry.label}: an argv accessor must not be invoked`,
  );
  assert.equal(error?.code, "INVALID_ARGUMENT", `${entry.label}: error code`);
  assert.equal(error?.message, expectedMessage, `${entry.label}: error message`);
}

function observedArgv(values) {
  const reads = new Map(values.map((_, index) => [String(index), 0]));
  function record(property) {
    if (typeof property === "string" && reads.has(property)) {
      reads.set(property, reads.get(property) + 1);
    }
  }
  const argv = new Proxy([...values], {
    get(target, property, receiver) {
      record(property);
      return Reflect.get(target, property, receiver);
    },
    getOwnPropertyDescriptor(target, property) {
      record(property);
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
  });
  return {
    argv,
    assertReadAtMostOnce(label) {
      for (const [index, count] of reads) {
        assert.ok(
          count <= 1,
          `${label}: argv[${index}] was observably read ${count} times`,
        );
      }
    },
  };
}

function customTask(cwd) {
  return {
    command: [process.execPath, "-e", ""],
    cwd,
    timeoutSeconds: 5,
  };
}

test("validateTask rejects malformed command argv with stable errors and no accessor calls", (t) => {
  const cwd = temporaryDirectory(t);
  const values = [process.execPath, "worker.mjs"];
  for (const entry of malformedArgvCases(values)) {
    assertInvalidArgv(
      () => validateTask({ command: entry.argv, cwd }),
      "task.command must be a non-empty argv array",
      entry,
    );
  }
});

test("validateTask copies valid command argv without repeated observable element reads", (t) => {
  const cwd = temporaryDirectory(t);
  const values = [process.execPath, "worker.mjs", "plain argument"];
  const observed = observedArgv(values);

  const checked = validateTask({ command: observed.argv, cwd });

  assert.deepEqual(checked.command, values);
  assert.notEqual(checked.command, observed.argv);
  observed.assertReadAtMostOnce("validateTask");
});

test("buildSandboxArgv enforces the same strict command-array contract", (t) => {
  const root = temporaryDirectory(t);
  const cwd = join(root, "work");
  const home = join(root, "home");
  const nodeRoot = join(root, "node");
  for (const directory of [cwd, home, nodeRoot]) mkdirSync(directory);
  const base = {
    mode: "read-only",
    cwd,
    home,
    nodeRoot,
    agentDir: null,
    gitDir: null,
    network: false,
  };
  const values = [process.execPath, "worker.mjs"];

  for (const entry of malformedArgvCases(values)) {
    assertInvalidArgv(
      () => buildSandboxArgv({ ...base, command: entry.argv }),
      "sandbox command must be a non-empty argv array",
      entry,
    );
  }

  const observed = observedArgv(values);
  const argv = buildSandboxArgv({ ...base, command: observed.argv });
  assert.deepEqual(argv.slice(argv.lastIndexOf("--") + 1), values);
  observed.assertReadAtMostOnce("buildSandboxArgv");
});

test("runWorker reports malformed launch args without invoking argv accessors", async (t) => {
  const cwd = temporaryDirectory(t);
  const values = ["-e", ""];

  for (const entry of malformedArgvCases(values)) {
    const result = await runWorker(customTask(cwd), {
      launch: () => ({
        command: process.execPath,
        args: entry.argv,
        env: { PATH: process.env.PATH ?? "", HOME: cwd },
      }),
    });
    assert.equal(result.ok, false, `${entry.label}: worker result`);
    assert.equal(result.reason, "spawn_failed", `${entry.label}: worker reason`);
    assert.equal(result.exitCode, null, `${entry.label}: exit code`);
    assert.equal(result.signal, null, `${entry.label}: signal`);
    assert.equal(
      entry.getterCalls(),
      0,
      `${entry.label}: a launch-args accessor must not be invoked`,
    );
  }
});

test("runWorker consumes each valid launch arg no more than once before spawning", async (t) => {
  const cwd = temporaryDirectory(t);
  const values = ["-e", "process.stdout.write('ok')"];
  const observed = observedArgv(values);

  const result = await runWorker(customTask(cwd), {
    launch: () => ({
      command: process.execPath,
      args: observed.argv,
      env: { PATH: process.env.PATH ?? "", HOME: cwd },
    }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.text, "ok");
  observed.assertReadAtMostOnce("runWorker launch args");
});

test("headless CLI preserves valid command argv and keeps the missing-command error stable", (t) => {
  const root = temporaryDirectory(t);
  const cwd = join(root, "work");
  const script = join(root, "echo-argv.mjs");
  const out = join(root, "result.txt");
  const missingOut = join(root, "missing.txt");
  mkdirSync(cwd);
  writeFileSync(
    script,
    "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
  );
  const workerArgs = ["space value", "--literal", "", "semi;not-a-shell"];
  const environment = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    LANG: "C.UTF-8",
    // A replaced env drops the file-level opt-out; HOME does not redirect state on Windows.
    PM_SKILL_USAGE_LOG: "0",
  };

  const success = spawnSync(
    process.execPath,
    [
      headlessCli,
      "run",
      "--cwd",
      cwd,
      "--out",
      out,
      "--",
      process.execPath,
      script,
      ...workerArgs,
    ],
    {
      cwd: root,
      env: environment,
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    },
  );

  assert.equal(success.error, undefined);
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stderr, "");
  const publicResult = JSON.parse(success.stdout.trim());
  assert.equal(publicResult.ok, true);
  assert.equal(publicResult.out, out);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), workerArgs);
  assertPosixMode(statSync(out).mode, 0o600);

  const missing = spawnSync(
    process.execPath,
    [headlessCli, "run", "--cwd", cwd, "--out", missingOut, "--"],
    {
      cwd: root,
      env: environment,
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    },
  );

  assert.equal(missing.error, undefined);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.deepEqual(JSON.parse(missing.stderr), {
    error: { code: "INVALID_ARGUMENT", message: "command is missing" },
  });
  assert.equal(existsSync(missingOut), false);
});
