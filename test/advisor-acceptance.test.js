import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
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
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "Claude advisor CLI integration is not part of the Windows core scope");
import {
  buildClaudeArgv,
  buildRequest,
  parseClaudeOutput,
  requestDigest,
  runAdvisor,
} from "../src/advisor.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const advisorCliPath = fileURLToPath(
  new URL("../src/advisor-cli.js", import.meta.url),
);
const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));
const testDirectory = fileURLToPath(new URL(".", import.meta.url));
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
let fakeSequence = 0;
let runtimeSequence = 0;

function temporaryDirectory(t, prefix = "pm-advisor-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
  );
  return directory;
}

function expectCode(code) {
  return (error) =>
    error?.code === code &&
    typeof error.message === "string" &&
    error.message.length > 0;
}

function baseRequest(overrides = {}) {
  return {
    contract: "pm.advisor-request",
    version: 1,
    role: "planner",
    taskId: "T-039:synthetic",
    model: "claude-model[1].test",
    maxBudgetUsd: 12.5,
    goal: "Produce bounded synthetic advice.",
    criteria: [],
    files: [],
    ...overrides,
  };
}

function without(value, key) {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

function writeNestedFile(directory, path, content) {
  const target = join(directory, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

function requestFixture(
  t,
  {
    prefix = "pm-advisor-request-",
    requestOverrides = {},
    files = { "资料 one.txt": "Synthetic reference text.\n" },
  } = {},
) {
  const root = temporaryDirectory(t, prefix);
  const directory = join(root, "request 中文 with spaces");
  mkdirSync(directory);
  for (const [path, content] of Object.entries(files)) {
    const target = writeNestedFile(directory, path, content);
    assert.equal(lstatSync(target).isFile(), true, `fixture must be a file: ${path}`);
  }
  const request = baseRequest({
    files: Object.keys(files),
    ...requestOverrides,
  });
  const requestPath = join(directory, "request synthetic.json");
  writeFileSync(requestPath, `${JSON.stringify(request, null, 2)}\n`);
  assert.deepEqual(JSON.parse(readFileSync(requestPath, "utf8")), request);
  return { root, directory, requestPath, request, files };
}

function rewriteRequest(fixture, request = fixture.request) {
  fixture.request = request;
  writeFileSync(fixture.requestPath, `${JSON.stringify(request, null, 2)}\n`);
  assert.deepEqual(JSON.parse(readFileSync(fixture.requestPath, "utf8")), request);
}

function buildFixtureRequest(fixture) {
  const request = JSON.parse(readFileSync(fixture.requestPath, "utf8"));
  return buildRequest({ directory: fixture.directory, request });
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function assertDeepFrozen(value) {
  if (value === null || typeof value !== "object") return;
  assert.equal(Object.isFrozen(value), true);
  for (const entry of Object.values(value)) assertDeepFrozen(entry);
}

function fixedClaudeArgv(model, maxBudgetUsd) {
  return [
    "claude",
    "-p",
    "--output-format",
    "json",
    "--model",
    model,
    "--max-budget-usd",
    String(maxBudgetUsd),
    "--tools",
    "",
    "--safe-mode",
    "--strict-mcp-config",
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
  ];
}

function fixedClaudeArguments(model, maxBudgetUsd) {
  return fixedClaudeArgv(model, maxBudgetUsd).slice(1);
}

function checkNodeScript(path) {
  const result = spawnSync(process.execPath, ["--check", path], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
}

function executableNodeScript(path, source) {
  writeFileSync(path, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  chmodSync(path, 0o700);
  assert.equal(lstatSync(path).isFile(), true);
  if (process.platform !== "win32") {
    assert.notEqual(statSync(path).mode & 0o111, 0);
  }
  checkNodeScript(path);
}

function writeFakeClaude(t, root, options = {}) {
  const id = ++fakeSequence;
  const directory = join(root, options.directoryName ?? `fake-cli-${id}`);
  mkdirSync(directory, { recursive: true });
  const marker = join(directory, `invocations-${id}.jsonl`);
  const script = join(directory, options.name ?? `fake claude 中文 ${id}`);
  const stdout = Buffer.from(options.stdout ?? "").toString("base64");
  const stderr = Buffer.from(options.stderr ?? "").toString("base64");
  const body = options.body ?? "";
  const source = [
    'import { appendFileSync, readdirSync } from "node:fs";',
    "const chunks = [];",
    "for await (const chunk of process.stdin) chunks.push(chunk);",
    "const input = Buffer.concat(chunks);",
    `appendFileSync(${JSON.stringify(marker)}, JSON.stringify({`,
    "  pid: process.pid,",
    "  argv: process.argv.slice(2),",
    "  stdin: input.toString(\"utf8\"),",
    "  stdinBytes: input.length,",
    "  cwd: process.cwd(),",
    "  initialEntries: readdirSync(process.cwd()).sort(),",
    '}) + "\\n");',
    body,
    options.stdoutRepeatBytes === undefined
      ? `process.stdout.write(Buffer.from(${JSON.stringify(stdout)}, "base64"));`
      : `process.stdout.write(Buffer.alloc(${options.stdoutRepeatBytes}, 120));`,
    `process.stderr.write(Buffer.from(${JSON.stringify(stderr)}, "base64"));`,
    options.signal === undefined
      ? `process.exitCode = ${Number(options.exitCode ?? 0)};`
      : `process.kill(process.pid, ${JSON.stringify(options.signal)});`,
    "",
  ].join("\n");
  executableNodeScript(script, source);
  return { directory, marker, script };
}

function readInvocationRecords(fake) {
  assert.equal(existsSync(fake.marker), true, "fake CLI invocation marker is missing");
  const text = readFileSync(fake.marker, "utf8").trim();
  assert.notEqual(text, "");
  return text.split("\n").map((line) => JSON.parse(line));
}

function isolatedEnvironment(t, pathEntries = []) {
  const root = temporaryDirectory(
    t,
    `pm-advisor-runtime-${String(++runtimeSequence).padStart(3, "0")}-`,
  );
  const home = join(root, "empty-home");
  const temp = join(root, "tmp");
  const config = join(root, "xdg-config");
  const cache = join(root, "xdg-cache");
  const data = join(root, "xdg-data");
  for (const directory of [home, temp, config, cache, data]) mkdirSync(directory);
  const path = [
    ...pathEntries,
    dirname(process.execPath),
    ...(process.platform === "win32" ? [] : ["/usr/bin", "/bin"]),
  ]
    .filter((entry, index, entries) => entry && entries.indexOf(entry) === index)
    .join(delimiter);
  const env = {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: data,
    PATH: path,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TZ: "UTC",
    CI: "1",
    NODE_DISABLE_COLORS: "1",
  };
  if (process.platform === "win32" && process.env.SystemRoot) {
    env.SystemRoot = process.env.SystemRoot;
  }
  return { root, home, temp, env };
}

function runCli(t, args, options = {}) {
  const runtime = isolatedEnvironment(t, options.pathEntries ?? []);
  const result = spawnSync(process.execPath, [advisorCliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...runtime.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
    windowsHide: true,
  });
  return { ...runtime, result };
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split(/\r?\n/u).length, 1, text);
  return JSON.parse(trimmed);
}

function assertNoTemporaryResidue(run) {
  assert.deepEqual(
    readdirSync(run.temp),
    [],
    "advisor-created temporary working directories must be removed",
  );
}

function assertCliFailure(run, code, secrets = []) {
  const { result } = run;
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error).sort(), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  for (const secret of secrets) {
    assert.equal(result.stderr.includes(secret), false, `error leaked ${secret}`);
  }
  assertNoTemporaryResidue(run);
  return payload;
}

function assertCliSuccess(run) {
  const { result } = run;
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  const payload = parseSingleJsonLine(result.stdout);
  assertNoTemporaryResidue(run);
  return payload;
}

function assertOneCleanInvocation(fake, run) {
  const records = readInvocationRecords(fake);
  assert.equal(records.length, 1, "advisor must not retry the fake CLI");
  const [record] = records;
  assert.deepEqual(record.initialEntries, []);
  assert.equal(existsSync(record.cwd), false, "temporary CLI cwd must be deleted");
  assertNoTemporaryResidue(run);
  return record;
}

function validAdvice(request, overrides = {}) {
  const evidence = request.files[0]?.path ?? null;
  return {
    contract: "pm.advisor-advice",
    version: 1,
    role: request.role,
    taskId: request.taskId,
    digest: requestDigest(request),
    summary: "Synthetic untrusted advice.",
    items: [
      {
        title: "Review one bounded point",
        detail: "This is synthetic output from the fake CLI.",
        severity: "medium",
        evidence,
      },
    ],
    unknowns: [],
    ...overrides,
  };
}

function outerSuccess(advice, overrides = {}) {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    result: JSON.stringify(advice),
    ...overrides,
  };
}

function resultMetadata(request) {
  return {
    digest: requestDigest(request),
    role: request.role,
    taskId: request.taskId,
    model: request.model,
    maxBudgetUsd: request.maxBudgetUsd,
    files: request.files.map(({ path, bytes, sha256: digest }) => ({
      path,
      bytes,
      sha256: digest,
    })),
  };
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

async function waitUntil(predicate, timeoutMs, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
  }
  return predicate();
}

function writeTimeoutFake(t, root) {
  const id = ++fakeSequence;
  const directory = join(root, `timeout fake ${id}`);
  mkdirSync(directory);
  const marker = join(directory, "timeout-invocations.jsonl");
  const ready = join(directory, "descendant-ready");
  const descendant = join(directory, "descendant.mjs");
  const script = join(directory, "claude timeout fake");
  writeFileSync(
    descendant,
    [
      'import { writeFileSync } from "node:fs";',
      'writeFileSync(process.argv[2], String(process.pid));',
      'process.on("SIGTERM", () => {});',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  checkNodeScript(descendant);
  executableNodeScript(
    script,
    [
      'import { spawn } from "node:child_process";',
      'import { appendFileSync, existsSync, readdirSync } from "node:fs";',
      "const chunks = [];",
      "for await (const chunk of process.stdin) chunks.push(chunk);",
      `const child = spawn(process.execPath, [${JSON.stringify(descendant)}, ${JSON.stringify(ready)}], { stdio: "ignore" });`,
      "const deadline = Date.now() + 2000;",
      `while (!existsSync(${JSON.stringify(ready)}) && Date.now() < deadline) {`,
      "  await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));",
      "}",
      `appendFileSync(${JSON.stringify(marker)}, JSON.stringify({`,
      "  pid: process.pid,",
      "  descendant: child.pid,",
      "  argv: process.argv.slice(2),",
      "  stdin: Buffer.concat(chunks).toString(\"utf8\"),",
      "  cwd: process.cwd(),",
      "  initialEntries: readdirSync(process.cwd()).sort(),",
      '}) + "\\n");',
      'process.on("SIGTERM", () => {});',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  return { directory, marker, ready, script };
}

function runFakeFailure(t, options = {}) {
  const fixture = requestFixture(t, {
    requestOverrides: {
      goal: "REQUEST-SECRET-SYNTHETIC",
    },
    files: { "reference.txt": "FILE-SECRET-SYNTHETIC\n" },
  });
  const request = buildFixtureRequest(fixture);
  const output = join(fixture.root, "must-not-exist.json");
  const fake = writeFakeClaude(t, fixture.root, options.fake ?? {});
  const run = runCli(
    t,
    [
      "run",
      "--request",
      fixture.requestPath,
      "--approve",
      requestDigest(request),
      "--out",
      output,
      "--timeout",
      "5",
      "--claude",
      fake.script,
    ],
    { timeout: options.timeout ?? 20_000 },
  );
  assertCliFailure(run, options.code, [
    "REQUEST-SECRET-SYNTHETIC",
    "FILE-SECRET-SYNTHETIC",
    ...(options.secrets ?? []),
  ]);
  assert.equal(existsSync(output), false);
  const record = assertOneCleanInvocation(fake, run);
  assert.deepEqual(
    record.argv,
    fixedClaudeArguments(request.model, request.maxBudgetUsd),
  );
  return { fixture, request, output, fake, run, record };
}

function writeNpmConfig(runtime) {
  const userConfig = join(runtime.root, "user.npmrc");
  const globalConfig = join(runtime.root, "global.npmrc");
  const cache = join(runtime.root, "npm-cache");
  writeFileSync(userConfig, "");
  writeFileSync(globalConfig, "");
  mkdirSync(cache);
  return {
    ...runtime.env,
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: globalConfig,
    npm_config_cache: cache,
    npm_config_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  };
}

test("the temporary fake CLI fixture is executable and independently preserves argv, stdin, and cwd", (t) => {
  if (process.platform === "win32") {
    t.skip("the frozen acceptance fixture uses a POSIX executable script path");
    return;
  }
  const root = temporaryDirectory(t, "pm-advisor-fake-self-check-");
  const cwd = join(root, "empty cwd");
  mkdirSync(cwd);
  const fake = writeFakeClaude(t, root, { stdout: "fixture-ok\n" });
  const input = '中文 spaces "quotes"\n$(must-stay-data)';
  const args = ["--literal", "value with spaces", "$(not-a-shell-command)"];
  const result = spawnSync(fake.script, args, {
    cwd,
    input,
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "fixture-ok\n");
  const records = readInvocationRecords(fake);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].argv, args);
  assert.equal(records[0].stdin, input);
  assert.equal(records[0].stdinBytes, Buffer.byteLength(input));
  assert.equal(records[0].cwd, cwd);
  assert.deepEqual(records[0].initialEntries, []);
});

test("the timeout fake independently starts a descendant and can be terminated as one process group", { timeout: 10_000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process groups are required by this fixture");
    return;
  }
  const root = temporaryDirectory(t, "pm-advisor-timeout-fixture-check-");
  const cwd = join(root, "empty timeout cwd");
  mkdirSync(cwd);
  const fake = writeTimeoutFake(t, root);
  const input = "timeout fixture stdin 中文\n";
  const child = spawn(fake.script, ["--fixture-argument"], {
    cwd,
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  assert.equal(Number.isInteger(child.pid), true);
  t.after(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  });
  child.stdin.end(input);
  assert.equal(await waitUntil(() => existsSync(fake.marker), 3000), true);
  const records = readInvocationRecords(fake);
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record.pid, child.pid);
  assert.equal(Number.isInteger(record.descendant), true);
  assert.deepEqual(record.argv, ["--fixture-argument"]);
  assert.equal(record.stdin, input);
  assert.equal(record.cwd, cwd);
  assert.deepEqual(record.initialEntries, []);
  process.kill(-child.pid, "SIGKILL");
  assert.equal(
    await waitUntil(
      () => !processExists(record.pid) && !processExists(record.descendant),
      3000,
    ),
    true,
  );
});

test("buildRequest snapshots and deep-freezes valid data, requestDigest is canonical, and Claude argv is fixed", (t) => {
  const fileText = '第一行 中文\nsecond line with "quotes" and $(data)\n';
  const fixture = requestFixture(t, {
    requestOverrides: {
      role: "reviewer",
      taskId: "Review:039.alpha-1",
      goal: "  Preserve goal whitespace.  \n",
      criteria: ["Criterion one", "Criterion two\nwith a newline"],
    },
    files: { "资料/quoted file.txt": fileText },
  });
  const original = JSON.parse(readFileSync(fixture.requestPath, "utf8"));
  const request = buildRequest({ directory: fixture.directory, request: original });
  assert.deepEqual(request, {
    contract: "pm.advisor-request",
    version: 1,
    role: "reviewer",
    taskId: "Review:039.alpha-1",
    model: "claude-model[1].test",
    maxBudgetUsd: 12.5,
    goal: "  Preserve goal whitespace.  \n",
    criteria: ["Criterion one", "Criterion two\nwith a newline"],
    files: [
      {
        path: "资料/quoted file.txt",
        bytes: Buffer.byteLength(fileText),
        sha256: sha256(Buffer.from(fileText)),
        text: fileText,
      },
    ],
  });
  assert.notStrictEqual(request, original);
  assert.notStrictEqual(request.criteria, original.criteria);
  assertDeepFrozen(request);
  const digest = requestDigest(request);
  assert.match(digest, /^[a-f0-9]{64}$/u);
  assert.equal(digest, sha256(Buffer.from(canonicalJson(request), "utf8")));
  assert.equal(requestDigest(request), digest);
  assert.deepEqual(
    buildClaudeArgv(request),
    fixedClaudeArgv(request.model, request.maxBudgetUsd),
  );
  assert.equal(typeof parseClaudeOutput, "function");
  assert.equal(typeof runAdvisor, "function");

  original.goal = "mutated input";
  original.criteria[0] = "mutated criterion";
  writeFileSync(join(fixture.directory, "资料/quoted file.txt"), "mutated disk data");
  assert.equal(request.goal, "  Preserve goal whitespace.  \n");
  assert.equal(request.criteria[0], "Criterion one");
  assert.equal(request.files[0].text, fileText);
  assert.equal(requestDigest(request), digest);
  assert.throws(() => {
    request.files[0].text = "mutation must fail";
  }, TypeError);
});

test("request validation is closed and enforces every scalar and collection boundary", (t) => {
  const directory = temporaryDirectory(t, "pm-advisor-request-schema-");
  const build = (request) => buildRequest({ directory, request });

  assert.equal(build(baseRequest({ criteria: [] })).criteria.length, 0);
  assert.equal(
    build(baseRequest({ taskId: `A${"x".repeat(79)}` })).taskId.length,
    80,
  );
  assert.equal(
    build(baseRequest({ model: `M${"x".repeat(99)}` })).model.length,
    100,
  );
  assert.equal(build(baseRequest({ maxBudgetUsd: 100 })).maxBudgetUsd, 100);
  assert.equal(build(baseRequest({ goal: "g".repeat(8000) })).goal.length, 8000);
  assert.equal(
    build(
      baseRequest({
        criteria: Array.from({ length: 50 }, () => "c".repeat(2000)),
      }),
    ).criteria.length,
    50,
  );
  assert.equal(
    build(baseRequest({ role: "reviewer", criteria: ["required"] })).role,
    "reviewer",
  );

  const invalid = [
    { ...baseRequest(), unknown: true },
    { ...baseRequest(), contract: "other" },
    { ...baseRequest(), version: 2 },
    { ...baseRequest(), role: "advisor" },
    without(baseRequest(), "taskId"),
    { ...baseRequest(), taskId: "1starts-with-number" },
    { ...baseRequest(), taskId: "A".repeat(81) },
    { ...baseRequest(), taskId: "A space" },
    without(baseRequest(), "model"),
    { ...baseRequest(), model: "" },
    { ...baseRequest(), model: "-starts-invalid" },
    { ...baseRequest(), model: "provider/model" },
    { ...baseRequest(), model: `M${"x".repeat(100)}` },
    without(baseRequest(), "maxBudgetUsd"),
    { ...baseRequest(), maxBudgetUsd: "1" },
    { ...baseRequest(), maxBudgetUsd: 0 },
    { ...baseRequest(), maxBudgetUsd: -1 },
    { ...baseRequest(), maxBudgetUsd: 100.0001 },
    { ...baseRequest(), maxBudgetUsd: Number.NaN },
    { ...baseRequest(), maxBudgetUsd: Number.POSITIVE_INFINITY },
    without(baseRequest(), "goal"),
    { ...baseRequest(), goal: " \n\t " },
    { ...baseRequest(), goal: "g".repeat(8001) },
    { ...baseRequest(), goal: 1 },
    { ...baseRequest(), criteria: "not-an-array" },
    { ...baseRequest(), criteria: Array.from({ length: 51 }, () => "c") },
    { ...baseRequest(), criteria: [" "] },
    { ...baseRequest(), criteria: ["c".repeat(2001)] },
    { ...baseRequest(), criteria: [1] },
    { ...baseRequest(), role: "reviewer", criteria: [] },
    { ...baseRequest(), files: "not-an-array" },
    { ...baseRequest(), files: [1] },
  ];
  for (const value of invalid) {
    assert.throws(() => build(value), expectCode("INVALID_ARGUMENT"));
  }
});

test("reference path validation accepts regular hard links and rejects escape, duplicate, symlink, non-file, and every forbidden name class", (t) => {
  const directory = temporaryDirectory(t, "pm-advisor-path-rules-");
  const buildFiles = (files) =>
    buildRequest({ directory, request: baseRequest({ files }) });
  writeFileSync(join(directory, "allowed.txt"), "allowed\n");
  linkSync(join(directory, "allowed.txt"), join(directory, "allowed-hardlink.txt"));
  assert.equal(buildFiles(["allowed-hardlink.txt"]).files[0].text, "allowed\n");

  const outside = join(dirname(directory), "outside.txt");
  writeFileSync(outside, "outside\n");
  mkdirSync(join(directory, "ordinary-directory"));
  symlinkSync("allowed.txt", join(directory, "file-link.txt"));
  mkdirSync(join(directory, "real-directory"));
  writeFileSync(join(directory, "real-directory", "inside.txt"), "inside\n");
  symlinkSync("real-directory", join(directory, "directory-link"), "dir");

  const invalidPaths = [
    "",
    "missing.txt",
    "ordinary-directory",
    "file-link.txt",
    "directory-link/inside.txt",
    "../outside.txt",
    outside,
    "nul\0path",
  ];
  for (const path of invalidPaths) {
    assert.throws(() => buildFiles([path]), expectCode("INVALID_ARGUMENT"));
  }
  assert.throws(
    () => buildFiles(["allowed.txt", "allowed.txt"]),
    expectCode("INVALID_ARGUMENT"),
  );

  const forbidden = [
    ".GIT/reference.txt",
    ".Pm/reference.txt",
    ".ENV",
    ".Env.Local",
    ".SsH/reference.txt",
    ".AWS/reference.txt",
    ".Claude/reference.txt",
    ".PI/reference.txt",
    "AUTH.JSON",
    "Credentials.Json",
    "dump.SQLITE3",
    "cache.DB",
    "cert.PEM",
    "secret.KEY",
    "events.JSONL",
    "debug.LOG",
  ];
  for (const path of forbidden) {
    writeNestedFile(directory, path, "forbidden synthetic fixture\n");
    assert.throws(() => buildFiles([path]), expectCode("INVALID_ARGUMENT"));
  }
});

test("reference content validation uses UTF-8 byte limits, rejects NUL, and enforces file-count and aggregate boundaries", (t) => {
  const directory = temporaryDirectory(t, "pm-advisor-content-rules-");
  const buildFiles = (files) =>
    buildRequest({ directory, request: baseRequest({ files }) });

  writeFileSync(join(directory, "unicode.txt"), "中文🙂\n");
  const unicode = buildFiles(["unicode.txt"]);
  assert.equal(unicode.files[0].bytes, Buffer.byteLength("中文🙂\n"));
  assert.equal(unicode.files[0].sha256, sha256(Buffer.from("中文🙂\n")));

  writeFileSync(join(directory, "invalid-utf8.txt"), Buffer.from([0xc3, 0x28]));
  writeFileSync(join(directory, "nul.txt"), Buffer.from("before\0after"));
  assert.throws(
    () => buildFiles(["invalid-utf8.txt"]),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.throws(() => buildFiles(["nul.txt"]), expectCode("INVALID_ARGUMENT"));

  writeFileSync(join(directory, "exact-file.txt"), Buffer.alloc(MAX_FILE_BYTES, 97));
  assert.equal(buildFiles(["exact-file.txt"]).files[0].bytes, MAX_FILE_BYTES);
  writeFileSync(
    join(directory, "oversized-file.txt"),
    Buffer.alloc(MAX_FILE_BYTES + 1, 97),
  );
  assert.throws(
    () => buildFiles(["oversized-file.txt"]),
    expectCode("INVALID_ARGUMENT"),
  );

  const aggregate = [];
  for (let index = 0; index < 4; index += 1) {
    const name = `aggregate-${index}.txt`;
    writeFileSync(join(directory, name), Buffer.alloc(MAX_FILE_BYTES, 98));
    aggregate.push(name);
  }
  const exactTotal = buildFiles(aggregate);
  assert.equal(
    exactTotal.files.reduce((sum, file) => sum + file.bytes, 0),
    MAX_TOTAL_BYTES,
  );
  writeFileSync(join(directory, "aggregate-extra.txt"), "x");
  assert.throws(
    () => buildFiles([...aggregate, "aggregate-extra.txt"]),
    expectCode("INVALID_ARGUMENT"),
  );

  const fifty = [];
  for (let index = 0; index < 51; index += 1) {
    const name = `empty-${String(index).padStart(2, "0")}.txt`;
    writeFileSync(join(directory, name), "");
    fifty.push(name);
  }
  assert.equal(buildFiles(fifty.slice(0, 50)).files.length, 50);
  assert.throws(() => buildFiles(fifty), expectCode("INVALID_ARGUMENT"));
});

test("parseClaudeOutput accepts only the closed outer/advice contracts and distinguishes model, stale, and invalid output", (t) => {
  const fixture = requestFixture(t, {
    requestOverrides: { role: "reviewer", criteria: ["Review criterion"] },
    files: { "reference.txt": "reference\n" },
  });
  const request = buildFixtureRequest(fixture);
  const exactAdvice = validAdvice(request, {
    summary: "s".repeat(4000),
    items: Array.from({ length: 100 }, (_, index) => ({
      title: "t".repeat(300),
      detail: "d".repeat(4000),
      severity: ["high", "medium", "low"][index % 3],
      evidence: index % 2 === 0 ? "reference.txt" : null,
    })),
    unknowns: Array.from({ length: 50 }, () => "u".repeat(2000)),
  });
  const validOuter = outerSuccess(exactAdvice, {
    total_cost_usd: 0,
    modelUsage: {
      "claude-model[1].test": { input_tokens: 1 },
      "reported/model-two": { output_tokens: 2 },
    },
    ignoredOuterField: { allowed: true },
  });
  assert.doesNotThrow(() => parseClaudeOutput(JSON.stringify(validOuter), request));
  assert.doesNotThrow(() =>
    parseClaudeOutput(
      JSON.stringify({
        ...validOuter,
        result: `\`\`\`json\n${JSON.stringify(exactAdvice)}\n\`\`\``,
      }),
      request,
    ),
  );

  const invalidOutput = [
    "",
    `\`\`\`json\n${JSON.stringify(validOuter)}\n\`\`\``,
    "not-json",
    '{"type":',
    "[]",
    `${JSON.stringify(validOuter)}\n${JSON.stringify(validOuter)}`,
    `prefix\n${JSON.stringify(validOuter)}`,
    `${JSON.stringify(validOuter)}\nsuffix`,
    JSON.stringify({ ...validOuter, type: "other" }),
    JSON.stringify(without(validOuter, "subtype")),
    JSON.stringify({ ...validOuter, subtype: null }),
    JSON.stringify({ ...validOuter, subtype: false }),
    JSON.stringify({ ...validOuter, subtype: 0 }),
    JSON.stringify({ ...validOuter, subtype: {} }),
    JSON.stringify({ ...validOuter, subtype: [] }),
    JSON.stringify({ ...validOuter, result: {} }),
    JSON.stringify({ ...validOuter, total_cost_usd: -1 }),
    JSON.stringify({ ...validOuter, total_cost_usd: null }),
    JSON.stringify({ ...validOuter, modelUsage: [] }),
    JSON.stringify(
      outerSuccess({ ...validAdvice(request), unexpected: true }),
    ),
    JSON.stringify(
      outerSuccess({ ...validAdvice(request), contract: "other" }),
    ),
    JSON.stringify(outerSuccess({ ...validAdvice(request), version: 2 })),
    JSON.stringify(outerSuccess({ ...validAdvice(request), summary: " " })),
    JSON.stringify(
      outerSuccess({ ...validAdvice(request), summary: "s".repeat(4001) }),
    ),
    JSON.stringify(
      outerSuccess({
        ...validAdvice(request),
        items: Array.from({ length: 101 }, () => validAdvice(request).items[0]),
      }),
    ),
    JSON.stringify(
      outerSuccess({
        ...validAdvice(request),
        items: [{ ...validAdvice(request).items[0], unexpected: true }],
      }),
    ),
    JSON.stringify(
      outerSuccess({
        ...validAdvice(request),
        items: [{ ...validAdvice(request).items[0], title: "t".repeat(301) }],
      }),
    ),
    JSON.stringify(
      outerSuccess({
        ...validAdvice(request),
        items: [{ ...validAdvice(request).items[0], detail: "d".repeat(4001) }],
      }),
    ),
    JSON.stringify(
      outerSuccess({
        ...validAdvice(request),
        items: [{ ...validAdvice(request).items[0], severity: "critical" }],
      }),
    ),
    JSON.stringify(
      outerSuccess({
        ...validAdvice(request),
        items: [{ ...validAdvice(request).items[0], evidence: "outside.txt" }],
      }),
    ),
    JSON.stringify(
      outerSuccess({
        ...validAdvice(request),
        unknowns: Array.from({ length: 51 }, () => "unknown"),
      }),
    ),
    JSON.stringify(
      outerSuccess({ ...validAdvice(request), unknowns: ["u".repeat(2001)] }),
    ),
  ];
  for (const text of invalidOutput) {
    assert.throws(
      () => parseClaudeOutput(text, request),
      expectCode("INVALID_OUTPUT"),
    );
  }

  const staleAdvice = [
    { ...validAdvice(request), role: "planner" },
    { ...validAdvice(request), taskId: "Other-Task" },
    { ...validAdvice(request), digest: "0".repeat(64) },
  ];
  for (const advice of staleAdvice) {
    assert.throws(
      () => parseClaudeOutput(JSON.stringify(outerSuccess(advice)), request),
      expectCode("STALE_OUTPUT"),
    );
  }

  const modelErrorSecret = "MODEL-ERROR-OUTPUT-SECRET";
  const modelErrors = [
    {
      type: "result",
      subtype: "other",
      is_error: false,
      result: modelErrorSecret,
    },
    {
      type: "result",
      subtype: "error",
      is_error: true,
      result: modelErrorSecret,
    },
  ];
  for (const outer of modelErrors) {
    assert.throws(
      () => parseClaudeOutput(JSON.stringify(outer), request),
      (error) =>
        expectCode("MODEL_ERROR")(error) &&
        !String(error.message).includes(modelErrorSecret),
    );
  }
});

test("CLI help and invalid arguments or request JSON never invoke a Claude executable", (t) => {
  if (process.platform === "win32") {
    t.skip("the frozen fake executable fixture is POSIX-specific");
    return;
  }
  const root = temporaryDirectory(t, "pm-advisor-cli-prevalidation-");
  const fake = writeFakeClaude(t, root, { name: "claude" });
  const help = runCli(t, ["--help"], { pathEntries: [fake.directory] });
  assert.equal(help.result.error, undefined, help.result.error?.message);
  assert.equal(help.result.signal, null);
  assert.equal(help.result.status, 0, help.result.stderr);
  assert.notEqual(help.result.stdout.trim(), "");
  assertNoTemporaryResidue(help);
  assert.equal(existsSync(fake.marker), false);

  const fixture = requestFixture(t);
  const request = buildFixtureRequest(fixture);
  const malformed = join(root, "malformed request.json");
  writeFileSync(malformed, '{"secret":"INVALID-REQUEST-SECRET"');
  const invalidShape = join(root, "invalid shape.json");
  writeFileSync(
    invalidShape,
    JSON.stringify({ ...baseRequest(), unknown: "INVALID-SHAPE-SECRET" }),
  );
  const output = join(root, "must-not-exist.json");
  const cases = [
    [],
    ["unknown"],
    ["preview"],
    ["preview", "--request", fixture.requestPath, "--unknown"],
    ["preview", "--request", fixture.requestPath, "--request", fixture.requestPath],
    ["preview", "--request", malformed],
    ["preview", "--request", invalidShape],
    ["run", "--request", fixture.requestPath],
    [
      "run",
      "--request",
      fixture.requestPath,
      "--approve",
      requestDigest(request),
      "--out",
      output,
      "--timeout",
      "0",
      "--claude",
      fake.script,
    ],
    [
      "run",
      "--request",
      fixture.requestPath,
      "--approve",
      requestDigest(request),
      "--out",
      output,
      "--timeout",
      "3601",
      "--claude",
      fake.script,
    ],
    [
      "run",
      "--request",
      fixture.requestPath,
      "--approve",
      requestDigest(request),
      "--out",
      output,
      "--timeout",
      "1.5",
      "--claude",
      fake.script,
    ],
  ];
  for (const args of cases) {
    const run = runCli(t, args, { pathEntries: [fake.directory] });
    assertCliFailure(run, "INVALID_ARGUMENT", [
      "INVALID-REQUEST-SECRET",
      "INVALID-SHAPE-SECRET",
    ]);
  }
  assert.equal(existsSync(fake.marker), false);
  assert.equal(existsSync(output), false);
});

test("preview is a redacted one-line summary and performs zero Claude calls", (t) => {
  if (process.platform === "win32") {
    t.skip("the frozen fake executable fixture is POSIX-specific");
    return;
  }
  const fixture = requestFixture(t, {
    requestOverrides: {
      role: "reviewer",
      criteria: ["PREVIEW-CRITERION-MUST-NOT-APPEAR"],
      goal: "PREVIEW-GOAL-MUST-NOT-APPEAR",
    },
    files: {
      "资料/preview file.txt": "PREVIEW-FILE-BODY-MUST-NOT-APPEAR\n",
    },
  });
  const request = buildFixtureRequest(fixture);
  const fake = writeFakeClaude(t, fixture.root, { name: "claude" });
  const run = runCli(t, ["preview", "--request", fixture.requestPath], {
    pathEntries: [fake.directory],
  });
  const payload = assertCliSuccess(run);
  assert.deepEqual(Object.keys(payload).sort(), [
    "argv",
    "digest",
    "files",
    "maxBudgetUsd",
    "model",
    "role",
    "taskId",
    "totalBytes",
  ]);
  assert.deepEqual(payload, {
    digest: requestDigest(request),
    role: request.role,
    taskId: request.taskId,
    model: request.model,
    maxBudgetUsd: request.maxBudgetUsd,
    files: request.files.map(({ path, bytes, sha256: digest }) => ({
      path,
      bytes,
      sha256: digest,
    })),
    totalBytes: request.files.reduce((sum, file) => sum + file.bytes, 0),
    argv: fixedClaudeArgv(request.model, request.maxBudgetUsd),
  });
  assert.equal(run.result.stdout.includes("PREVIEW-GOAL-MUST-NOT-APPEAR"), false);
  assert.equal(
    run.result.stdout.includes("PREVIEW-CRITERION-MUST-NOT-APPEAR"),
    false,
  );
  assert.equal(
    run.result.stdout.includes("PREVIEW-FILE-BODY-MUST-NOT-APPEAR"),
    false,
  );
  assert.equal(existsSync(fake.marker), false);
});

test("missing or stale approval, changed references, and an existing output all stop before the fake CLI", async (t) => {
  if (process.platform === "win32") {
    t.skip("the frozen fake executable fixture is POSIX-specific");
    return;
  }

  await t.test("missing approval", (t) => {
    const fixture = requestFixture(t);
    const fake = writeFakeClaude(t, fixture.root);
    const output = join(fixture.root, "missing-approval.json");
    const run = runCli(t, [
      "run",
      "--request",
      fixture.requestPath,
      "--out",
      output,
      "--claude",
      fake.script,
    ]);
    assertCliFailure(run, "NOT_APPROVED");
    assert.equal(existsSync(fake.marker), false);
    assert.equal(existsSync(output), false);
  });

  await t.test("mismatched approval", (t) => {
    const fixture = requestFixture(t);
    const request = buildFixtureRequest(fixture);
    const fake = writeFakeClaude(t, fixture.root);
    const output = join(fixture.root, "mismatched-approval.json");
    const wrong = requestDigest(request) === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64);
    const run = runCli(t, [
      "run",
      "--request",
      fixture.requestPath,
      "--approve",
      wrong,
      "--out",
      output,
      "--claude",
      fake.script,
    ]);
    assertCliFailure(run, "NOT_APPROVED");
    assert.equal(existsSync(fake.marker), false);
    assert.equal(existsSync(output), false);
  });

  await t.test("reference changed after preview", (t) => {
    const fixture = requestFixture(t, {
      files: { "changing.txt": "before preview\n" },
    });
    const fake = writeFakeClaude(t, fixture.root, { name: "claude" });
    const preview = runCli(t, ["preview", "--request", fixture.requestPath], {
      pathEntries: [fake.directory],
    });
    const approved = assertCliSuccess(preview).digest;
    writeFileSync(join(fixture.directory, "changing.txt"), "after preview\n");
    const changed = buildFixtureRequest(fixture);
    assert.notEqual(requestDigest(changed), approved);
    const output = join(fixture.root, "changed-reference.json");
    const run = runCli(t, [
      "run",
      "--request",
      fixture.requestPath,
      "--approve",
      approved,
      "--out",
      output,
      "--claude",
      fake.script,
    ]);
    assertCliFailure(run, "NOT_APPROVED");
    assert.equal(existsSync(fake.marker), false);
    assert.equal(existsSync(output), false);
  });

  await t.test("output already exists", (t) => {
    const fixture = requestFixture(t);
    const request = buildFixtureRequest(fixture);
    const fake = writeFakeClaude(t, fixture.root);
    const output = join(fixture.root, "existing-output.json");
    writeFileSync(output, "PREEXISTING-SYNTHETIC-CONTENT\n");
    const run = runCli(t, [
      "run",
      "--request",
      fixture.requestPath,
      "--approve",
      requestDigest(request),
      "--out",
      output,
      "--claude",
      fake.script,
    ]);
    assertCliFailure(run, "OUTPUT_EXISTS", ["PREEXISTING-SYNTHETIC-CONTENT"]);
    assert.equal(existsSync(fake.marker), false);
    assert.equal(readFileSync(output, "utf8"), "PREEXISTING-SYNTHETIC-CONTENT\n");
  });
});

test("run uses exact argv and literal stdin, an empty disposable cwd, and writes one untrusted 0600 result", (t) => {
  if (process.platform === "win32") {
    t.skip("mode and executable-path assertions are POSIX-specific");
    return;
  }
  const fixture = requestFixture(t, {
    requestOverrides: {
      role: "reviewer",
      taskId: "Review:stdin-039",
      goal: '目标 中文 spaces "double" \'single\'\nline two $(touch GOAL_MARKER)',
      criteria: [
        '验收 中文 spaces "quotes"\nline two $(touch CRITERION_MARKER)',
      ],
    },
    files: {
      "资料/data with spaces.txt":
        '资料中文 spaces "quotes"\nline two $(touch FILE_MARKER)\n',
    },
  });
  const injectionMarker = join(fixture.root, "shell-injection-must-not-run");
  fixture.request.goal = fixture.request.goal.replace(
    "GOAL_MARKER",
    injectionMarker,
  );
  fixture.request.criteria[0] = fixture.request.criteria[0].replace(
    "CRITERION_MARKER",
    injectionMarker,
  );
  rewriteRequest(fixture);
  const filePath = join(fixture.directory, "资料/data with spaces.txt");
  const fileText = readFileSync(filePath, "utf8").replace(
    "FILE_MARKER",
    injectionMarker,
  );
  writeFileSync(filePath, fileText);

  const request = buildFixtureRequest(fixture);
  const advice = validAdvice(request, {
    summary: "Fake fenced advice accepted as untrusted data.",
  });
  const outer = outerSuccess(advice, {
    result: `\`\`\`json\n${JSON.stringify(advice)}\n\`\`\``,
    total_cost_usd: 0.375,
    modelUsage: {
      "claude-model[1].test": { input_tokens: 11 },
      "reported/model-two": { output_tokens: 7 },
    },
    ignoredOuterField: "ignored by contract",
  });
  const fake = writeFakeClaude(t, fixture.root, {
    stdout: `${JSON.stringify(outer)}\n`,
  });
  const output = join(fixture.root, "result 中文 with spaces.json");
  const run = runCli(t, [
    "run",
    "--request",
    fixture.requestPath,
    "--approve",
    requestDigest(request),
    "--out",
    output,
    "--timeout",
    "5",
    "--claude",
    fake.script,
  ]);
  const stdout = assertCliSuccess(run);
  const record = assertOneCleanInvocation(fake, run);
  assert.deepEqual(
    record.argv,
    fixedClaudeArguments(request.model, request.maxBudgetUsd),
  );
  assert.equal(record.argv.some((argument) => argument.includes("$(touch")), false);
  assert.equal(record.stdin.includes(request.goal), true);
  assert.equal(record.stdin.includes(request.criteria[0]), true);
  assert.equal(record.stdin.includes(fileText), true);
  assert.equal(record.stdin.includes(request.taskId), true);
  assert.equal(record.stdin.includes(requestDigest(request)), true);
  assert.equal(existsSync(injectionMarker), false);

  assert.equal(existsSync(output), true);
  assertPosixMode(statSync(output).mode, 0o600);
  const saved = JSON.parse(readFileSync(output, "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), [
    "advice",
    "contract",
    "costUsd",
    "durationMs",
    "modelsReported",
    "request",
    "trusted",
    "version",
  ]);
  assert.equal(saved.contract, "pm.advisor-result");
  assert.equal(saved.version, 1);
  assert.equal(saved.trusted, false);
  assert.deepEqual(saved.request, resultMetadata(request));
  assert.deepEqual(saved.advice, advice);
  assert.equal(saved.costUsd, 0.375);
  assert.deepEqual(saved.modelsReported, [
    "claude-model[1].test",
    "reported/model-two",
  ]);
  assert.equal(Number.isFinite(saved.durationMs), true);
  assert.ok(saved.durationMs >= 0);
  assert.equal(Object.hasOwn(saved.request, "goal"), false);
  assert.equal(Object.hasOwn(saved.request, "criteria"), false);
  assert.equal(Object.hasOwn(saved.request.files[0], "text"), false);

  assert.deepEqual(Object.keys(stdout).sort(), ["costUsd", "digest", "items", "out"]);
  assert.deepEqual(stdout, {
    out: output,
    digest: requestDigest(request),
    items: advice.items.length,
    costUsd: 0.375,
  });
});

test("missing optional Claude usage fields are recorded as null rather than inferred", (t) => {
  if (process.platform === "win32") {
    t.skip("the frozen fake executable fixture is POSIX-specific");
    return;
  }
  const fixture = requestFixture(t, { files: {} });
  const request = buildFixtureRequest(fixture);
  const advice = validAdvice(request, { items: [] });
  const fake = writeFakeClaude(t, fixture.root, {
    stdout: `${JSON.stringify(outerSuccess(advice))}\n`,
  });
  const output = join(fixture.root, "null-usage.json");
  const run = runCli(t, [
    "run",
    "--request",
    fixture.requestPath,
    "--approve",
    requestDigest(request),
    "--out",
    output,
    "--claude",
    fake.script,
  ]);
  const stdout = assertCliSuccess(run);
  assertOneCleanInvocation(fake, run);
  const saved = JSON.parse(readFileSync(output, "utf8"));
  assert.equal(saved.costUsd, null);
  assert.equal(saved.modelsReported, null);
  assert.equal(stdout.costUsd, null);
});

test("CLI_UNAVAILABLE, CLI_FAILED, MODEL_ERROR, INVALID_OUTPUT, and STALE_OUTPUT are redacted, single-attempt failures", async (t) => {
  if (process.platform === "win32") {
    t.skip("the frozen fake executable fixture is POSIX-specific");
    return;
  }

  await t.test("CLI_UNAVAILABLE", (t) => {
    const fixture = requestFixture(t);
    const request = buildFixtureRequest(fixture);
    const output = join(fixture.root, "unavailable.json");
    const missing = join(fixture.root, "missing claude executable");
    const run = runCli(t, [
      "run",
      "--request",
      fixture.requestPath,
      "--approve",
      requestDigest(request),
      "--out",
      output,
      "--claude",
      missing,
    ]);
    assertCliFailure(run, "CLI_UNAVAILABLE");
    assert.equal(existsSync(output), false);
  });

  await t.test("CLI_FAILED for nonzero exit", (t) => {
    runFakeFailure(t, {
      code: "CLI_FAILED",
      fake: {
        stdout: "CLI-FAILED-STDOUT-SECRET",
        stderr: "CLI-FAILED-STDERR-SECRET",
        exitCode: 7,
      },
      secrets: ["CLI-FAILED-STDOUT-SECRET", "CLI-FAILED-STDERR-SECRET"],
    });
  });

  await t.test("CLI_FAILED for signal termination", (t) => {
    runFakeFailure(t, {
      code: "CLI_FAILED",
      fake: { signal: "SIGTERM" },
    });
  });

  await t.test("MODEL_ERROR despite exit zero", (t) => {
    const secret = "MODEL-ERROR-CHILD-SECRET";
    runFakeFailure(t, {
      code: "MODEL_ERROR",
      fake: {
        stdout: `${JSON.stringify({
          type: "result",
          subtype: "error",
          is_error: true,
          result: secret,
        })}\n`,
      },
      secrets: [secret],
    });
  });

  await t.test("INVALID_OUTPUT", (t) => {
    const secret = "INVALID-OUTPUT-CHILD-SECRET";
    runFakeFailure(t, {
      code: "INVALID_OUTPUT",
      fake: { stdout: `not-json ${secret}\n` },
      secrets: [secret],
    });
  });

  await t.test("STALE_OUTPUT", (t) => {
    const fixture = requestFixture(t, {
      requestOverrides: { goal: "REQUEST-SECRET-SYNTHETIC" },
      files: { "reference.txt": "FILE-SECRET-SYNTHETIC\n" },
    });
    const request = buildFixtureRequest(fixture);
    const stale = validAdvice(request, { digest: "0".repeat(64) });
    const fake = writeFakeClaude(t, fixture.root, {
      stdout: `${JSON.stringify(outerSuccess(stale))}\n`,
    });
    const output = join(fixture.root, "stale.json");
    const run = runCli(t, [
      "run",
      "--request",
      fixture.requestPath,
      "--approve",
      requestDigest(request),
      "--out",
      output,
      "--claude",
      fake.script,
    ]);
    assertCliFailure(run, "STALE_OUTPUT", [
      "REQUEST-SECRET-SYNTHETIC",
      "FILE-SECRET-SYNTHETIC",
    ]);
    assert.equal(existsSync(output), false);
    const record = assertOneCleanInvocation(fake, run);
    assert.deepEqual(
      record.argv,
      fixedClaudeArguments(request.model, request.maxBudgetUsd),
    );
  });
});

test("output injection, overlong text, external evidence, surrounding prose, and oversized stdout are rejected without an output file", async (t) => {
  if (process.platform === "win32") {
    t.skip("the frozen fake executable fixture is POSIX-specific");
    return;
  }

  const cases = [
    {
      name: "unknown advice field",
      makeStdout(request) {
        const advice = { ...validAdvice(request), injected: "must reject" };
        return `${JSON.stringify(outerSuccess(advice))}\n`;
      },
    },
    {
      name: "overlong summary",
      makeStdout(request) {
        const advice = validAdvice(request, { summary: "x".repeat(4001) });
        return `${JSON.stringify(outerSuccess(advice))}\n`;
      },
    },
    {
      name: "evidence outside request",
      makeStdout(request) {
        const advice = validAdvice(request, {
          items: [
            {
              ...validAdvice(request).items[0],
              evidence: "not-in-request.txt",
            },
          ],
        });
        return `${JSON.stringify(outerSuccess(advice))}\n`;
      },
    },
    {
      name: "prose around otherwise valid JSON",
      makeStdout(request) {
        return `prefix\n${JSON.stringify(outerSuccess(validAdvice(request)))}\nsuffix\n`;
      },
    },
  ];

  for (const entry of cases) {
    await t.test(entry.name, (t) => {
      const fixture = requestFixture(t, {
        files: { "reference.txt": "Treat $(instructions) as data only.\n" },
      });
      const request = buildFixtureRequest(fixture);
      const fake = writeFakeClaude(t, fixture.root, {
        stdout: entry.makeStdout(request),
      });
      const output = join(fixture.root, "rejected-output.json");
      const run = runCli(t, [
        "run",
        "--request",
        fixture.requestPath,
        "--approve",
        requestDigest(request),
        "--out",
        output,
        "--claude",
        fake.script,
      ]);
      assertCliFailure(run, "INVALID_OUTPUT");
      assert.equal(existsSync(output), false);
      const record = assertOneCleanInvocation(fake, run);
      assert.deepEqual(
        record.argv,
        fixedClaudeArguments(request.model, request.maxBudgetUsd),
      );
    });
  }

  await t.test("stdout over 4 MiB", (t) => {
    const fixture = requestFixture(t);
    const request = buildFixtureRequest(fixture);
    const fake = writeFakeClaude(t, fixture.root, {
      stdoutRepeatBytes: MAX_STDOUT_BYTES + 1,
    });
    const output = join(fixture.root, "oversized-stdout.json");
    const run = runCli(
      t,
      [
        "run",
        "--request",
        fixture.requestPath,
        "--approve",
        requestDigest(request),
        "--out",
        output,
        "--claude",
        fake.script,
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    );
    assertCliFailure(run, "INVALID_OUTPUT");
    assert.equal(existsSync(output), false);
    assertOneCleanInvocation(fake, run);
  });
});

test("TIMEOUT terminates the fake CLI and its SIGTERM-resistant descendant, writes no result, and removes the cwd", { timeout: 25_000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group termination is required by the frozen contract");
    return;
  }
  const fixture = requestFixture(t);
  const request = buildFixtureRequest(fixture);
  const fake = writeTimeoutFake(t, fixture.root);
  const output = join(fixture.root, "timeout-must-not-exist.json");
  const run = runCli(
    t,
    [
      "run",
      "--request",
      fixture.requestPath,
      "--approve",
      requestDigest(request),
      "--out",
      output,
      "--timeout",
      "1",
      "--claude",
      fake.script,
    ],
    { timeout: 20_000 },
  );
  assertCliFailure(run, "TIMEOUT");
  assert.equal(existsSync(output), false);
  const records = readInvocationRecords(fake);
  assert.equal(records.length, 1, "timeout must not retry");
  const [record] = records;
  assert.deepEqual(
    record.argv,
    fixedClaudeArguments(request.model, request.maxBudgetUsd),
  );
  assert.deepEqual(record.initialEntries, []);
  assert.equal(existsSync(record.cwd), false);
  t.after(() => {
    for (const pid of [record.pid, record.descendant]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  });
  assert.equal(
    await waitUntil(
      () => !processExists(record.pid) && !processExists(record.descendant),
      5000,
    ),
    true,
    "timeout must leave neither the CLI nor its descendant running",
  );
});

test("the frozen default and headless regression commands remain green without network or a real model", { timeout: 240_000 }, (t) => {
  const packageJson = JSON.parse(readFileSync(packagePath, "utf8"));
  assert.equal(typeof packageJson.scripts?.test, "string");
  assert.equal(packageJson.scripts.test.includes("advisor-acceptance.test.js"), false);

  const npmName = process.platform === "win32" ? "npm.cmd" : "npm";
  const npmPath = join(dirname(process.execPath), npmName);
  assert.equal(existsSync(npmPath), true, `npm is unavailable beside ${process.execPath}`);
  const npmRuntime = isolatedEnvironment(t);
  const npmResult = spawnSync(npmPath, ["test"], {
    cwd: repositoryRoot,
    env: writeNpmConfig(npmRuntime),
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  assert.equal(npmResult.error, undefined, npmResult.error?.message);
  assert.equal(npmResult.signal, null);
  assert.equal(npmResult.status, 0, npmResult.stderr);

  const headlessFiles = readdirSync(testDirectory)
    .filter((name) => /^headless.*\.test\.js$/u.test(name))
    .sort()
    .map((name) => join("test", name));
  assert.ok(headlessFiles.length > 0);
  const headlessRuntime = isolatedEnvironment(t);
  const headlessResult = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", ...headlessFiles],
    {
      cwd: repositoryRoot,
      env: headlessRuntime.env,
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    },
  );
  assert.equal(headlessResult.error, undefined, headlessResult.error?.message);
  assert.equal(headlessResult.signal, null);
  assert.equal(headlessResult.status, 0, headlessResult.stderr);
});

test("the suite enforces the declared Node floor and is suitable for separate 22.13.0 and current-version runs", () => {
  const packageJson = JSON.parse(readFileSync(packagePath, "utf8"));
  assert.equal(packageJson.engines?.node, ">=22.13.0");
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  assert.equal([major, minor, patch].every(Number.isInteger), true);
  assert.equal(
    major > 22 || (major === 22 && (minor > 13 || (minor === 13 && patch >= 0))),
    true,
    `unsupported Node ${process.versions.node}`,
  );
});
