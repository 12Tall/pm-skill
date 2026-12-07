import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import {
  buildSandboxArgv,
  buildWorkerArgv,
  createEventReader,
  runWorker,
  validateTask,
} from "../src/headless.js";
import { run as runCli } from "../src/headless-cli.js";

function temporaryDirectory(t, prefix = "pm-headless-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function expectCode(code) {
  return (error) => error?.code === code;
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

function sandboxNodeRoot() {
  return dirname(dirname(realpathSync(process.execPath)));
}

function runSandbox(bwrap, options, env = process.env) {
  return spawnSync(bwrap, buildSandboxArgv(options), {
    cwd: options.cwd,
    env,
    encoding: "utf8",
    timeout: 10000,
    maxBuffer: 1024 * 1024,
  });
}

function directorySnapshot(root) {
  const entries = [];
  function visit(directory, prefix) {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        entries.push(`d:${relative}:${stat.mode & 0o777}`);
        visit(path, relative);
      } else if (stat.isFile()) {
        entries.push(
          `f:${relative}:${stat.mode & 0o777}:${readFileSync(path).toString("base64")}`,
        );
      } else {
        entries.push(`o:${relative}:${stat.mode & 0o777}`);
      }
    }
  }
  visit(root, "");
  return entries;
}

function assistantEvent({
  provider = "fake",
  model = "model",
  text = "ok",
  stopReason = "stop",
  usage = {},
} = {}) {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      provider,
      model,
      stopReason,
      content: [{ type: "text", text }],
      usage: {
        input: usage.input ?? 0,
        output: usage.output ?? 0,
        cacheRead: usage.cacheRead ?? 0,
        cacheWrite: usage.cacheWrite ?? 0,
        cost: { total: usage.cost ?? 0 },
      },
    },
  };
}

function fakeCli(t) {
  const directory = temporaryDirectory(t, "pm-fake-cli-");
  const script = join(directory, "fake-cli.mjs");
  writeFileSync(
    script,
    `
      const records = JSON.parse(process.env.FAKE_RECORDS || '[]');
      const split = Number(process.env.FAKE_SPLIT || 0);
      const bytes = Buffer.from(records.map((record) => typeof record === 'string' ? record : JSON.stringify(record)).join('\\n') + '\\n');
      if (split > 0 && split < bytes.length) {
        process.stdout.write(bytes.subarray(0, split));
        setTimeout(() => process.stdout.write(bytes.subarray(split)), 5);
      } else {
        process.stdout.write(bytes);
      }
      if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR);
      process.exitCode = Number(process.env.FAKE_EXIT || 0);
    `,
    { mode: 0o700 },
  );
  return script;
}

function launchFake(script, records, overrides = {}) {
  return ({ argv }) => {
    assert.deepEqual(argv.slice(0, 2), ["--mode", "json"]);
    return {
      command: process.execPath,
      args: [script],
      env: {
        ...process.env,
        FAKE_RECORDS: JSON.stringify(records),
        ...overrides,
      },
    };
  };
}

function validTask(cwd, overrides = {}) {
  return {
    cli: "pi",
    model: "fake/model",
    mode: "read-only",
    cwd,
    prompt: "Inspect safely",
    timeoutSeconds: 10,
    ...overrides,
  };
}

test("validateTask is closed, normalizes cwd, and enforces CLI and prompt limits", (t) => {
  const directory = temporaryDirectory(t);
  const link = join(directory, "link");
  writeFileSync(join(directory, "marker"), "x");
  symlinkSync(directory, link);

  const checked = validateTask(validTask(link));
  assert.equal(checked.cwd, directory);
  assert.notEqual(checked, validTask(link));
  assert.throws(() => validateTask({ ...validTask(directory), extra: true }), expectCode("INVALID_ARGUMENT"));
  assert.throws(() => validateTask({ ...validTask(directory), cli: "other" }), expectCode("UNSUPPORTED_CLI"));
  assert.throws(() => validateTask({ ...validTask(directory), prompt: " \n " }), expectCode("INVALID_ARGUMENT"));
  assert.throws(() => validateTask({ ...validTask(directory), prompt: "x\0y" }), expectCode("INVALID_ARGUMENT"));
  assert.throws(() => validateTask({ ...validTask(directory), timeoutSeconds: 7201 }), expectCode("INVALID_ARGUMENT"));
});

test("buildWorkerArgv has the exact fixed order and mode-specific tools", (t) => {
  const directory = temporaryDirectory(t);
  assert.deepEqual(buildWorkerArgv(validTask(directory)), [
    "--mode",
    "json",
    "--model",
    "fake/model",
    "--tools",
    "read,grep,find,ls",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-mcp",
    "--no-approve",
    "--",
    "Inspect safely",
  ]);
  assert.equal(
    buildWorkerArgv(validTask(directory, { mode: "write" }))[5],
    "read,grep,find,ls,bash,edit,write",
  );
});

test("buildSandboxArgv conditionally masks metadata in the required mount order", (t) => {
  const directory = temporaryDirectory(t);
  mkdirSync(join(directory, ".pm"));
  writeFileSync(join(directory, ".git"), "gitdir: /git/worktrees/demo\n");
  const argv = buildSandboxArgv({
    mode: "write",
    cwd: directory,
    command: ["pi", "--mode", "json"],
    home: "/home/tester",
    nodeRoot: "/opt/node",
    agentDir: "/home/tester/.pi/agent",
    gitDir: "/git",
    network: false,
  });
  assert.deepEqual(argv.slice(0, 5), [
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-net",
  ]);
  const worktreeBind = argv.indexOf(directory);
  assert.equal(argv[worktreeBind - 1], "--bind");
  const gitFileBind = argv.lastIndexOf(join(directory, ".git"));
  assert.equal(argv[gitFileBind - 2], "--ro-bind");
  const metadataMask = argv.lastIndexOf(join(directory, ".pm"));
  assert.equal(argv[metadataMask - 1], "--tmpfs");
  assert.ok(gitFileBind > worktreeBind);
  assert.ok(metadataMask > gitFileBind);
  assert.deepEqual(argv.slice(-4), ["--", "pi", "--mode", "json"]);
  assert.equal(
    argv[argv.indexOf("PATH") + 1],
    "/opt/node/bin:/home/tester/.pi/agent/bin:/usr/bin:/bin",
  );

  const withoutMetadata = join(directory, "without-metadata");
  mkdirSync(withoutMetadata);
  const absent = buildSandboxArgv({
    mode: "read-only",
    cwd: withoutMetadata,
    command: ["/bin/true"],
    home: "/home/tester",
    nodeRoot: "/opt/node",
    agentDir: null,
    gitDir: null,
    network: true,
  });
  assert.equal(absent.includes(join(withoutMetadata, ".pm")), false);

  const outerMetadata = join(directory, "outer", ".pm");
  const nestedTree = join(outerMetadata, "evolve", "run", "tree");
  mkdirSync(nestedTree, { recursive: true });
  const nested = buildSandboxArgv({
    mode: "write",
    cwd: nestedTree,
    command: ["/bin/true"],
    home: "/home/tester",
    nodeRoot: "/opt/node",
    agentDir: null,
    gitDir: null,
    network: false,
  });
  const outerMask = nested.indexOf(outerMetadata);
  const nodeBind = nested.indexOf("/opt/node");
  assert.equal(nested[outerMask - 1], "--tmpfs");
  assert.ok(outerMask < nodeBind);
});

test("live bubblewrap enforces read-only and metadata boundaries without host residue", { timeout: 30000 }, (t) => {
  const bwrap = findExecutable("bwrap");
  const parent = temporaryDirectory(t, "pm-headless-live-");
  const plain = join(parent, "plain");
  mkdirSync(plain);
  const common = {
    home: "/home/t026-worker",
    nodeRoot: sandboxNodeRoot(),
    agentDir: null,
    gitDir: null,
    network: false,
  };
  if (bwrap === null) {
    t.skip("bubblewrap probe failed: executable unavailable");
    return;
  }
  const probe = runSandbox(bwrap, {
    ...common,
    mode: "read-only",
    cwd: plain,
    command: ["/bin/true"],
  });
  if (probe.status !== 0 || probe.error) {
    t.skip(`bubblewrap probe failed with status ${String(probe.status)}`);
    return;
  }

  const plainScript = join(plain, "probe.mjs");
  writeFileSync(join(plain, "visible.txt"), "visible\n");
  writeFileSync(
    plainScript,
    [
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      'if (process.env.T026_HOST_SECRET !== undefined) throw new Error("environment leaked");',
      'if (existsSync(".pm")) throw new Error("missing metadata directory was created");',
      'if (readFileSync("visible.txt", "utf8") !== "visible\\n") throw new Error("read failed");',
      "let blocked = false;",
      'try { writeFileSync("forbidden.txt", "x"); } catch { blocked = true; }',
      'if (!blocked) throw new Error("read-only write succeeded");',
      'process.stdout.write("plain-ok");',
      "",
    ].join("\n"),
  );
  const plainBefore = directorySnapshot(plain);
  const plainRun = runSandbox(
    bwrap,
    {
      ...common,
      mode: "read-only",
      cwd: plain,
      command: [process.execPath, plainScript],
    },
    { ...process.env, T026_HOST_SECRET: "must-not-enter" },
  );
  assert.equal(plainRun.status, 0, plainRun.stderr);
  assert.equal(plainRun.stdout, "plain-ok");
  assert.deepEqual(directorySnapshot(plain), plainBefore);
  assert.equal(existsSync(join(plain, ".pm")), false);
  assert.equal(existsSync(join(plain, "forbidden.txt")), false);

  const outerProject = join(parent, "outer-project");
  const outerMetadata = join(outerProject, ".pm");
  const nested = join(outerMetadata, "evolve", "run", "tree");
  mkdirSync(nested, { recursive: true });
  const outerSecret = join(outerMetadata, "host-only.txt");
  writeFileSync(outerSecret, "host only\n");
  const nestedScript = join(nested, "probe.mjs");
  writeFileSync(
    nestedScript,
    [
      'import { existsSync } from "node:fs";',
      `if (existsSync(${JSON.stringify(outerSecret)})) throw new Error("outer metadata visible");`,
      'process.stdout.write("nested-ok");',
      "",
    ].join("\n"),
  );
  const outerBefore = directorySnapshot(outerProject);
  const nestedRun = runSandbox(bwrap, {
    ...common,
    mode: "read-only",
    cwd: nested,
    command: [process.execPath, nestedScript],
  });
  assert.equal(nestedRun.status, 0, nestedRun.stderr);
  assert.equal(nestedRun.stdout, "nested-ok");
  assert.deepEqual(directorySnapshot(outerProject), outerBefore);
  assert.equal(readFileSync(outerSecret, "utf8"), "host only\n");

  const guarded = join(parent, "guarded");
  mkdirSync(join(guarded, ".pm"), { recursive: true });
  mkdirSync(join(guarded, ".git"), { recursive: true });
  writeFileSync(join(guarded, ".pm", "host.txt"), "host metadata\n");
  writeFileSync(join(guarded, ".git", "host.txt"), "host git\n");
  const guardedScript = join(guarded, "probe.mjs");
  writeFileSync(
    guardedScript,
    [
      'import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";',
      'if (process.env.T026_HOST_SECRET !== undefined) throw new Error("environment leaked");',
      'if (existsSync(".pm/host.txt")) throw new Error("host metadata visible");',
      'writeFileSync(".pm/ephemeral.txt", "sandbox only");',
      "let gitWriteBlocked = false;",
      'try { writeFileSync(".git/host.txt", "changed"); } catch { gitWriteBlocked = true; }',
      'if (!gitWriteBlocked) throw new Error("git metadata was writable");',
      "let gitReplaceBlocked = false;",
      'try { renameSync(".git", ".git-replaced"); mkdirSync(".git"); } catch { gitReplaceBlocked = true; }',
      'if (!gitReplaceBlocked) throw new Error("git metadata was replaceable");',
      'process.stdout.write("guarded-ok");',
      "",
    ].join("\n"),
  );
  const guardedBefore = directorySnapshot(guarded);
  const guardedRun = runSandbox(
    bwrap,
    {
      ...common,
      mode: "write",
      cwd: guarded,
      command: [process.execPath, guardedScript],
    },
    { ...process.env, T026_HOST_SECRET: "must-not-enter" },
  );
  assert.equal(guardedRun.status, 0, guardedRun.stderr);
  assert.equal(guardedRun.stdout, "guarded-ok");
  assert.deepEqual(directorySnapshot(guarded), guardedBefore);
  assert.equal(readFileSync(join(guarded, ".pm", "host.txt"), "utf8"), "host metadata\n");
  assert.equal(existsSync(join(guarded, ".pm", "ephemeral.txt")), false);
  assert.equal(readFileSync(join(guarded, ".git", "host.txt"), "utf8"), "host git\n");
  assert.equal(existsSync(join(guarded, ".git-replaced")), false);
});

test("createEventReader uses LF framing, preserves Unicode separators, and sums assistant usage", () => {
  const reader = createEventReader();
  const first = assistantEvent({
    text: "first",
    usage: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5, cost: 0.25 },
  });
  const final = assistantEvent({ text: "A\u2028B\u2029🙂", usage: { input: 7, output: 11 } });
  const stream = [
    JSON.stringify({ type: "agent_start" }),
    JSON.stringify(first),
    JSON.stringify(final),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\r\n") + "\r\n";
  const bytes = Buffer.from(stream);
  const emoji = bytes.indexOf(Buffer.from("🙂"));
  reader.push(bytes.subarray(0, emoji + 1));
  reader.push(bytes.subarray(emoji + 1));
  assert.deepEqual(reader.end(), {
    settled: true,
    aborted: false,
    stopReason: "stop",
    provider: "fake",
    model: "model",
    text: "A\u2028B\u2029🙂",
    errorMessage: null,
    turns: 2,
    usage: { input: 9, output: 14, cacheRead: 4, cacheWrite: 5, cost: 0.25 },
    malformedLines: 0,
  });
});

test("agent_start after agent_settled makes the stream unsettled again", () => {
  const reader = createEventReader();
  reader.push(
    Buffer.from(
      `${JSON.stringify({ type: "agent_settled", aborted: true })}\n${JSON.stringify({ type: "agent_start" })}\n`,
    ),
  );
  const result = reader.end();
  assert.equal(result.settled, false);
  assert.equal(result.aborted, false);
});

test("runWorker accepts a valid fake CLI stream, writes a private byte-for-byte log, and tails stderr", async (t) => {
  const directory = temporaryDirectory(t);
  const script = fakeCli(t);
  const logFile = join(directory, "events.jsonl");
  const records = [
    { type: "agent_start" },
    assistantEvent({ text: "final output", usage: { input: 3, output: 4, cost: 0.5 } }),
    { type: "agent_settled", aborted: false },
  ];
  const expected = `${records.map(JSON.stringify).join("\n")}\n`;
  const result = await runWorker(validTask(directory), {
    launch: launchFake(script, records, { FAKE_SPLIT: "7", FAKE_STDERR: "x".repeat(4100) }),
    logFile,
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, null);
  assert.equal(result.text, "final output");
  assert.equal(result.model, "fake/model");
  assert.equal(result.stderr.length, 4000);
  assert.equal(readFileSync(logFile, "utf8"), expected);
  assert.equal(lstatSync(logFile).mode & 0o777, 0o600);
});

test("runWorker applies failure priority without trusting exit zero", async (t) => {
  const directory = temporaryDirectory(t);
  const script = fakeCli(t);
  const base = [{ type: "agent_start" }, assistantEvent(), { type: "agent_settled", aborted: false }];

  const malformed = await runWorker(validTask(directory), {
    launch: launchFake(script, [...base, "not-json"]),
  });
  assert.equal(malformed.reason, "malformed_output");

  const modelError = await runWorker(validTask(directory), {
    launch: launchFake(script, [
      { type: "agent_start" },
      assistantEvent({ stopReason: "error" }),
      { type: "agent_settled", aborted: false },
    ]),
  });
  assert.equal(modelError.reason, "model_error");

  const wrongModel = await runWorker(validTask(directory), {
    launch: launchFake(script, [
      { type: "agent_start" },
      assistantEvent({ model: "other" }),
      { type: "agent_settled", aborted: false },
    ]),
  });
  assert.equal(wrongModel.reason, "wrong_model");

  const nonzero = await runWorker(validTask(directory), {
    launch: launchFake(script, base, { FAKE_EXIT: "3" }),
  });
  assert.equal(nonzero.reason, "exit_nonzero");
});

test("runWorker reports asynchronous spawn failure", async (t) => {
  const directory = temporaryDirectory(t);
  const result = await runWorker(validTask(directory), {
    launch: () => ({ command: join(directory, "missing-command"), args: [] }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "spawn_failed");
});

test("headless CLI writes only successful output outside cwd and refuses replacement", async (t) => {
  const parent = temporaryDirectory(t);
  const cwd = join(parent, "work");
  const prompt = join(parent, "prompt.txt");
  const out = join(parent, "answer.txt");
  const script = fakeCli(t);
  mkdirSync(cwd);
  writeFileSync(prompt, "Do the task");
  const records = [
    { type: "agent_start" },
    assistantEvent({ text: "answer" }),
    { type: "agent_settled", aborted: false },
  ];
  const worker = (task, options) =>
    runWorker(task, { ...options, launch: launchFake(script, records) });
  const outcome = await runCli(
    [
      "run",
      "--model",
      "fake/model",
      "--mode",
      "read-only",
      "--cwd",
      cwd,
      "--prompt-file",
      prompt,
      "--out",
      out,
    ],
    { runWorker: worker },
  );
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.result.out, out);
  assert.equal(Object.hasOwn(outcome.result, "text"), false);
  assert.equal(readFileSync(out, "utf8"), "answer");
  await assert.rejects(
    runCli(
      [
        "run",
        "--model",
        "fake/model",
        "--mode",
        "read-only",
        "--cwd",
        cwd,
        "--prompt-file",
        prompt,
        "--out",
        out,
      ],
      { runWorker: worker },
    ),
    expectCode("INVALID_ARGUMENT"),
  );
});
