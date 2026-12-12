process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const LINUX_ONLY_SKIP = process.platform === "linux" ? false : "needs Linux running-task freeze; non-Linux returns CANNOT_PAUSE by design (src/process-freeze.js)";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const headlessCli = fileURLToPath(
  new URL("../src/headless-cli.js", import.meta.url),
);
const OLD_STATUS_JOB_KEYS = [
  "after",
  "conflicts",
  "finishedAt",
  "name",
  "ok",
  "out",
  "reason",
  "startedAt",
  "state",
];

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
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

let liveSandboxProbe;
function liveSandboxAvailability() {
  if (liveSandboxProbe !== undefined) return liveSandboxProbe;
  if (process.platform !== "linux") {
    liveSandboxProbe = {
      ok: false,
      reason: `running-task pause requires Linux; current platform is ${process.platform}`,
    };
    return liveSandboxProbe;
  }
  const bwrap = findExecutable("bwrap");
  if (bwrap === null) {
    liveSandboxProbe = {
      ok: false,
      reason: "bubblewrap unavailable: no executable named bwrap was found in PATH",
    };
    return liveSandboxProbe;
  }
  const probeRoot = mkdtempSync(join(tmpdir(), "pm-queue-pause-bwrap-probe-"));
  try {
    const work = join(probeRoot, "work");
    const pi = join(work, "pi");
    const prompt = join(probeRoot, "prompt.txt");
    const out = join(probeRoot, "out.txt");
    mkdirSync(work);
    writeFileSync(
      pi,
      [
        `#!${process.execPath}`,
        "if (process.argv[2] === '--help') { process.stdout.write('  --mode  description\\n  --model  description\\n  --thinking  description\\n  --tools  description\\n  --no-session  description\\n  --no-extensions  description\\n  --no-skills  description\\n  --no-prompt-templates  description\\n  --no-mcp  description\\n  --no-approve  description\\n'); process.exit(0); }",
        "const records = [",
        "  { type: 'agent_start' },",
        "  { type: 'message_end', message: { role: 'assistant', provider: 'fake', model: 'model', stopReason: 'stop', content: [{ type: 'text', text: 'probe' }], usage: {} } },",
        "  { type: 'agent_settled', aborted: false },",
        "];",
        "process.stdout.write(records.map(JSON.stringify).join('\\n') + '\\n');",
        "",
      ].join("\n"),
    );
    chmodSync(pi, 0o755);
    writeFileSync(prompt, "synthetic bubblewrap probe\n");
    const probe = spawnSync(
      process.execPath,
      [
        headlessCli,
        "run",
        "--cwd",
        work,
        "--out",
        out,
        "--model",
        "fake/model",
        "--mode",
        "write",
        "--sandbox",
        "bwrap",
        "--prompt-file",
        prompt,
      ],
      {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          PATH: `${work}${delimiter}${process.env.PATH ?? ""}`,
        },
        encoding: "utf8",
        timeout: 8000,
      },
    );
    if (probe.status !== 0 || probe.error) {
      let detail = probe.stderr || probe.error?.message || "unknown probe error";
      try {
        const payload = JSON.parse(probe.stdout.trim().split("\n").at(-1));
        detail = payload.stderr || payload.reason || detail;
      } catch {}
      detail = detail.trim().split("\n")[0] || "unknown probe error";
      liveSandboxProbe = {
        ok: false,
        reason: `bubblewrap unavailable: headless sandbox probe failed (${detail})`,
      };
      return liveSandboxProbe;
    }
    liveSandboxProbe = { ok: true, bwrap };
    return liveSandboxProbe;
  } finally {
    rmSync(probeRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

function liveTest(name, options, callback) {
  test(name, options, async (t) => {
    const availability = liveSandboxAvailability();
    if (!availability.ok) {
      t.skip(availability.reason);
      return;
    }
    await callback(t);
  });
}

function processSnapshot() {
  if (process.platform !== "linux" || !existsSync("/proc")) return [];
  const snapshot = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = statText.lastIndexOf(")");
      if (close === -1) continue;
      const fields = statText.slice(close + 2).trim().split(/\s+/);
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll(
        "\0",
        " ",
      );
      snapshot.push({
        pid,
        state: fields[0],
        ppid: Number(fields[1]),
        pgrp: Number(fields[2]),
        startTime: fields[19],
        cmdline,
      });
    } catch {
      // The process may have exited between directory and file reads.
    }
  }
  return snapshot;
}

function matchingProcesses(needle) {
  return processSnapshot().filter(
    (entry) => entry.pid !== process.pid && entry.cmdline.includes(needle),
  );
}

function directChildren(pid) {
  return processSnapshot().filter((entry) => entry.ppid === pid);
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

async function cleanMatchingProcesses(needle) {
  for (let pass = 0; pass < 3; pass += 1) {
    const matches = matchingProcesses(needle);
    if (matches.length === 0) return;
    for (const entry of matches) signalPid(entry.pid, "SIGCONT");
    for (const entry of matches) signalPid(entry.pid, "SIGTERM");
    await delay(40);
    for (const entry of matchingProcesses(needle)) {
      signalPid(entry.pid, "SIGCONT");
      signalPid(entry.pid, "SIGKILL");
    }
    await delay(40);
  }
}

function createFixture(t, prefix = "pm-queue-pause-acceptance-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const running = new Set();
  t.after(async () => {
    for (const item of running) {
      if (item.child.exitCode === null && item.child.signalCode === null) {
        try {
          process.kill(-item.child.pid, "SIGCONT");
        } catch {}
        try {
          process.kill(-item.child.pid, "SIGKILL");
        } catch {
          try {
            item.child.kill("SIGKILL");
          } catch {}
        }
      }
    }
    await cleanMatchingProcesses(root);
    await Promise.allSettled([...running].map((item) => item.result));
    await cleanMatchingProcesses(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root, running };
}

function spawnCli(fixture, args, options = {}) {
  const child = spawn(process.execPath, [headlessCli, ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let spawnError = null;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let finish;
  const result = new Promise((resolve) => {
    finish = resolve;
  });
  let settled = false;
  const timeout = options.timeout ?? 30000;
  const timer = setTimeout(() => {
    if (settled) return;
    try {
      process.kill(-child.pid, "SIGCONT");
    } catch {}
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }, timeout);
  child.once("error", (error) => {
    spawnError = error;
  });
  child.once("close", (status, signal) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    finish({ status, signal, stdout, stderr, error: spawnError });
  });

  const tracked = {
    child,
    result,
    stdout: () => stdout,
    stderr: () => stderr,
  };
  fixture.running.add(tracked);
  result.finally(() => fixture.running.delete(tracked));
  return tracked;
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [headlessCli, ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 15000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function jsonLines(text) {
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function singleJsonLine(text) {
  const lines = jsonLines(text);
  assert.equal(lines.length, 1, text);
  return lines[0];
}

function errorPayload(result, expectedCode) {
  assert.equal(result.status, 1, result.stderr || result.error?.message);
  assert.equal(result.stdout, "");
  const payload = singleJsonLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.equal(payload.error.code, expectedCode);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message.trim(), "");
  return payload.error;
}

function assertCliSuccess(result) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function queueStatus(queueDir, options = {}) {
  const result = runCli(["queue", "status", "--dir", queueDir], options);
  assertCliSuccess(result);
  return singleJsonLine(result.stdout);
}

function statusJob(status, name) {
  const job = status.jobs.find((entry) => entry.name === name);
  assert.ok(job, `missing queue status for ${name}`);
  return job;
}

function assertOldStatusShape(job) {
  assert.deepEqual(Object.keys(job).sort(), OLD_STATUS_JOB_KEYS);
}

function assertPausedAt(job) {
  assert.equal(typeof job.pausedAt, "string");
  assert.equal(Number.isNaN(Date.parse(job.pausedAt)), false, job.pausedAt);
  assert.equal(job.pausedAt.endsWith("Z"), true, job.pausedAt);
}

function assertNoPausedAt(value) {
  assert.equal(Object.hasOwn(value, "pausedAt"), false, JSON.stringify(value));
}

function assertNoPausedAtDeep(value) {
  if (value === null || typeof value !== "object") return;
  assert.equal(Object.hasOwn(value, "pausedAt"), false, JSON.stringify(value));
  for (const child of Object.values(value)) assertNoPausedAtDeep(child);
}

async function waitFor(observe, options = {}) {
  const deadline = Date.now() + (options.timeout ?? 7000);
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = observe();
      if (value !== null && value !== undefined && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    if (
      options.running &&
      (options.running.child.exitCode !== null ||
        options.running.child.signalCode !== null)
    ) {
      const outcome = await options.running.result;
      throw new Error(
        `runner exited before ${options.description ?? "observation"}: status=${String(outcome.status)} signal=${String(outcome.signal)} stderr=${outcome.stderr}`,
      );
    }
    await delay(options.interval ?? 25);
  }
  if (lastError) throw lastError;
  throw new Error(`timed out waiting for ${options.description ?? "observation"}`);
}

async function waitForJobState(
  queueDir,
  name,
  expected,
  running,
  env,
  timeout = 7000,
) {
  return waitFor(
    () => {
      const status = queueStatus(queueDir, { env });
      return statusJob(status, name).state === expected ? status : null;
    },
    {
      running,
      timeout,
      description: `${name} to enter ${expected}`,
    },
  );
}

function readEvents(path) {
  if (!existsSync(path)) return [];
  const events = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A concurrent append can be observed before its final byte.
    }
  }
  return events;
}

function eventPath(work, name) {
  return join(work, `${name}.events.jsonl`);
}

function releasePath(work, name) {
  return join(work, `${name}.release`);
}

function releaseJob(work, name) {
  writeFileSync(releasePath(work, name), "release\n");
}

async function waitForReadyLabels(work, name, labels, running) {
  const path = eventPath(work, name);
  return waitFor(
    () => {
      const ready = readEvents(path).filter((entry) => entry.type === "ready");
      const byLabel = new Map(ready.map((entry) => [entry.label, entry]));
      return labels.every((label) => byLabel.has(label)) ? byLabel : null;
    },
    {
      running,
      timeout: 10000,
      description: `${name} process tree readiness`,
    },
  );
}

async function waitForEventGrowth(path, size, running, description) {
  return waitFor(
    () => (existsSync(path) && statSync(path).size > size ? statSync(path).size : null),
    { running, timeout: 7000, description },
  );
}

function heartbeatSequences(path, labels) {
  const sequences = new Map(labels.map((label) => [label, 0]));
  for (const event of readEvents(path)) {
    if (event.type !== "heartbeat" || !sequences.has(event.label)) continue;
    sequences.set(event.label, Math.max(sequences.get(event.label), event.sequence));
  }
  return sequences;
}

async function waitForHeartbeatAdvance(path, baseline, running, description) {
  return waitFor(
    () => {
      const current = heartbeatSequences(path, [...baseline.keys()]);
      return [...baseline].every(
        ([label, sequence]) => current.get(label) > sequence,
      )
        ? current
        : null;
    },
    { running, timeout: 7000, description },
  );
}

function installSyntheticPi(work) {
  mkdirSync(work, { recursive: true });
  const leaf = join(work, "pause-leaf.mjs");
  const branch = join(work, "pause-branch.mjs");
  const pi = join(work, "pi");

  const identitySource = [
    "function identity() {",
    "  const text = readFileSync('/proc/self/stat', 'utf8');",
    "  const close = text.lastIndexOf(')');",
    "  const fields = text.slice(close + 2).trim().split(/\\s+/);",
    "  return { pid: process.pid, ppid: Number(fields[1]), pgrp: Number(fields[2]), startTime: fields[19] };",
    "}",
  ];

  writeFileSync(
    leaf,
    [
      'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
      ...identitySource,
      "const [job, label] = process.argv.slice(2);",
      "const events = new URL('./' + job + '.events.jsonl', import.meta.url);",
      "const release = new URL('./' + job + '.release', import.meta.url);",
      "const record = (type, extra = {}) => appendFileSync(events, JSON.stringify({ type, label, at: Date.now(), ...identity(), ...extra }) + '\\n');",
      "record('ready');",
      "let sequence = 0;",
      "const timer = setInterval(() => record('heartbeat', { sequence: ++sequence }), 25);",
      "while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 15));",
      "clearInterval(timer);",
      "record('end');",
      "",
    ].join("\n"),
  );

  writeFileSync(
    branch,
    [
      'import { spawn } from "node:child_process";',
      'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
      'import { fileURLToPath } from "node:url";',
      ...identitySource,
      "const [job, label, leafLabel] = process.argv.slice(2);",
      "const events = new URL('./' + job + '.events.jsonl', import.meta.url);",
      "const release = new URL('./' + job + '.release', import.meta.url);",
      "const leaf = fileURLToPath(new URL('./pause-leaf.mjs', import.meta.url));",
      "const record = (type, extra = {}) => appendFileSync(events, JSON.stringify({ type, label, at: Date.now(), ...identity(), ...extra }) + '\\n');",
      "const child = spawn(process.execPath, [leaf, job, leafLabel], { detached: true, stdio: 'ignore' });",
      "const closed = new Promise((resolve) => child.once('close', resolve));",
      "record('ready', { child: child.pid });",
      "let sequence = 0;",
      "const timer = setInterval(() => record('heartbeat', { sequence: ++sequence }), 25);",
      "while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 15));",
      "await closed;",
      "clearInterval(timer);",
      "record('end');",
      "",
    ].join("\n"),
  );

  writeFileSync(
    pi,
    [
      `#!${process.execPath}`,
      'const { spawn } = require("node:child_process");',
      'const { appendFileSync, existsSync, readFileSync } = require("node:fs");',
      'const { join } = require("node:path");',
      ...identitySource,
      "const args = process.argv.slice(2);",
      "if (args[0] === '--help') { process.stdout.write('  --mode  description\\n  --model  description\\n  --thinking  description\\n  --tools  description\\n  --no-session  description\\n  --no-extensions  description\\n  --no-skills  description\\n  --no-prompt-templates  description\\n  --no-mcp  description\\n  --no-approve  description\\n'); process.exit(0); }",
      "const modelIndex = args.indexOf('--model');",
      "const selected = modelIndex >= 0 ? args[modelIndex + 1] : 'fake/model';",
      "const slash = selected.indexOf('/');",
      "const provider = slash >= 0 ? selected.slice(0, slash) : 'fake';",
      "const model = slash >= 0 ? selected.slice(slash + 1) : 'model';",
      "const separator = args.lastIndexOf('--');",
      "const job = separator >= 0 ? args[separator + 1] : 'synthetic';",
      "const cwd = process.cwd();",
      "const events = join(cwd, job + '.events.jsonl');",
      "const release = join(cwd, job + '.release');",
      "const record = (type, extra = {}) => appendFileSync(events, JSON.stringify({ type, label: job + ':pi', at: Date.now(), ...identity(), ...extra }) + '\\n');",
      "const closed = (child) => new Promise((resolve) => child.once('close', resolve));",
      "(async () => {",
      "  const same = spawn(process.execPath, [join(cwd, 'pause-leaf.mjs'), job, job + ':same-group'], { stdio: 'ignore' });",
      "  const detached = spawn(process.execPath, [join(cwd, 'pause-branch.mjs'), job, job + ':detached-parent', job + ':detached-leaf'], { detached: true, stdio: 'ignore' });",
      "  const children = [closed(same), closed(detached)];",
      "  record('ready', { same: same.pid, detached: detached.pid });",
      "  process.on('SIGCONT', () => record('signal', { signal: 'SIGCONT' }));",
      "  let sequence = 0;",
      "  const timer = setInterval(() => record('heartbeat', { sequence: ++sequence }), 25);",
      "  while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 15));",
      "  await Promise.all(children);",
      "  clearInterval(timer);",
      "  record('end');",
      "  const records = [",
      "    { type: 'agent_start' },",
      "    { type: 'message_end', message: { role: 'assistant', provider, model, stopReason: 'stop', content: [{ type: 'text', text: 'synthetic:' + job }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } },",
      "    { type: 'agent_settled', aborted: false },",
      "  ];",
      "  process.stdout.write(records.map(JSON.stringify).join('\\n') + '\\n');",
      "})().catch((error) => { process.stderr.write(String(error && error.stack || error)); process.exitCode = 1; });",
      "",
    ].join("\n"),
  );
  chmodSync(pi, 0o755);
  return pi;
}

function piJob(work, name, options = {}) {
  return {
    name,
    cli: "pi",
    model: "fake/model",
    mode: "write",
    sandbox: options.sandbox ?? "bwrap",
    cwd: work,
    prompt: name,
    timeoutSeconds: options.timeoutSeconds ?? 0,
    writes: options.writes ?? [`${name}.scope`],
  };
}

function commandJob(work, name, options = {}) {
  return {
    name,
    command: [
      process.execPath,
      join(work, "pause-leaf.mjs"),
      name,
      `${name}:command`,
    ],
    cwd: work,
    timeoutSeconds: options.timeoutSeconds ?? 0,
    writes: options.writes ?? [`${name}.scope`],
  };
}

function fixtureEnvironment(work) {
  return { PATH: `${work}${delimiter}${process.env.PATH ?? ""}` };
}

function startQueue(fixture, queueDir, jobsFile, env, options = {}) {
  return spawnCli(
    fixture,
    [
      "queue",
      "start",
      "--dir",
      queueDir,
      ...(jobsFile === null ? [] : ["--file", jobsFile]),
      "--concurrency",
      String(options.concurrency ?? 1),
      ...(options.exitWhenIdle === false ? [] : ["--exit-when-idle"]),
    ],
    { env, timeout: options.timeout ?? 30000 },
  );
}

function addJobs(queueDir, file, env) {
  const result = runCli(["queue", "add", "--dir", queueDir, "--file", file], {
    env,
  });
  assertCliSuccess(result);
  return singleJsonLine(result.stdout);
}

function queueAction(queueDir, action, job, env) {
  return runCli(["queue", action, "--dir", queueDir, "--job", job], { env });
}

function decide(queueDir, job, action, env) {
  return runCli(
    [
      "queue",
      "decide",
      "--dir",
      queueDir,
      "--job",
      job,
      "--action",
      action,
    ],
    { env },
  );
}

function assertReasonMentions(error, expressions) {
  for (const expression of expressions) {
    assert.match(error.message, expression, error.message);
  }
}

function readState(queueDir) {
  return JSON.parse(readFileSync(join(queueDir, "state.json"), "utf8"));
}

test("queue help documents the bounded running-task pause instead of claiming it is unavailable", () => {
  const result = runCli(["--help"]);
  assertCliSuccess(result);
  const payload = singleJsonLine(result.stdout);
  const queueSpecific = runCli(["queue", "--help"]);
  const queueHelp = [
    JSON.stringify(payload.commands?.queue ?? ""),
    ...(queueSpecific.status === 0 ? [queueSpecific.stdout] : []),
  ].join("\n");
  assert.match(queueHelp, /hold/i);
  assert.match(queueHelp, /resume/i);
  assert.match(queueHelp, /pause|paused|暂停/i);
  assert.match(queueHelp, /running|运行/i);
  assert.match(queueHelp, /linux/i);
  assert.match(queueHelp, /bwrap/i);
});

test("old queue state, never-paused status, run, and jobs retain their previous public shapes", (t) => {
  const fixture = createFixture(t, "pm-queue-pause-compat-");
  const oldQueue = join(fixture.root, "old-queue");
  mkdirSync(oldQueue, { mode: 0o700 });
  const oldState = {
    contract: "pm.task-queue",
    version: 1,
    createdAt: "2024-01-02T03:04:05.000Z",
    updatedAt: "2024-01-02T03:04:05.000Z",
    nextSequence: 1,
    nextBatch: 1,
    jobs: [],
  };
  const oldStateBytes = `${JSON.stringify(oldState)}\n`;
  writeFileSync(join(oldQueue, "state.json"), oldStateBytes, { mode: 0o600 });
  const oldStatus = queueStatus(oldQueue);
  assert.deepEqual(oldStatus, {
    dir: realpathSync(oldQueue),
    runner: { active: false },
    jobs: [],
    needsDecision: [],
  });
  assert.equal(readFileSync(join(oldQueue, "state.json"), "utf8"), oldStateBytes);

  const work = join(fixture.root, "work");
  const script = join(fixture.root, "legacy.mjs");
  const runOut = join(fixture.root, "run.txt");
  const jobsFile = join(fixture.root, "jobs.json");
  const jobsOut = join(fixture.root, "jobs-out");
  const queueDir = join(fixture.root, "never-paused-queue");
  mkdirSync(work);
  writeFileSync(script, 'process.stdout.write("legacy-output");\n');

  const run = runCli([
    "run",
    "--cwd",
    work,
    "--out",
    runOut,
    "--",
    process.execPath,
    script,
  ]);
  assertCliSuccess(run);
  const runPayload = singleJsonLine(run.stdout);
  assert.deepEqual(Object.keys(runPayload), [
    "ok",
    "reason",
    "stdoutBytes",
    "stdoutTruncated",
    "stderr",
    "exitCode",
    "signal",
    "durationMs",
    "model",
    "usage",
    "turns",
    "out",
  ]);
  assert.equal(readFileSync(runOut, "utf8"), "legacy-output");

  writeJson(jobsFile, {
    jobs: [
      {
        name: "legacy-job",
        command: [process.execPath, script],
        cwd: work,
        timeoutSeconds: 0,
      },
    ],
  });
  const jobs = runCli(["jobs", "--file", jobsFile, "--out-dir", jobsOut]);
  assertCliSuccess(jobs);
  const jobLines = jsonLines(jobs.stdout);
  assert.equal(jobLines.length, 2);
  assert.deepEqual(Object.keys(jobLines[0]), [
    "round",
    "name",
    "ok",
    "reason",
    "exitCode",
    "signal",
    "durationMs",
    "model",
    "stdoutBytes",
    "stdoutTruncated",
    "usage",
    "out",
  ]);
  assert.deepEqual(jobLines[1], {
    summary: { rounds: 1, completed: 1, failed: 0, stoppedBy: "repeat" },
  });

  const queued = runCli([
    "queue",
    "start",
    "--dir",
    queueDir,
    "--file",
    jobsFile,
    "--exit-when-idle",
  ]);
  assertCliSuccess(queued);
  const status = queueStatus(queueDir);
  const neverPaused = statusJob(status, "legacy-job");
  assertOldStatusShape(neverPaused);
  assert.equal(neverPaused.state, "done");
  assertNoPausedAtDeep(readState(queueDir));
});

test("queued hold/resume stays unchanged while sandbox none and command tasks pause independently", { skip: LINUX_ONLY_SKIP, timeout: 25000 }, async (t) => {
  const fixture = createFixture(t, "pm-queue-pause-rejections-");
  const work = join(fixture.root, "work");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  installSyntheticPi(work);
  const env = fixtureEnvironment(work);
  writeJson(jobsFile, {
    jobs: [
      piJob(work, "pi-none", { sandbox: "none", writes: ["pi-none.txt"] }),
      commandJob(work, "command", { writes: ["command.txt"] }),
      commandJob(work, "queued", { writes: ["queued.txt"] }),
    ],
  });
  releaseJob(work, "queued");

  const runner = startQueue(fixture, queueDir, jobsFile, env, {
    concurrency: 2,
    timeout: 22000,
  });
  await waitForReadyLabels(
    work,
    "pi-none",
    [
      "pi-none:pi",
      "pi-none:same-group",
      "pi-none:detached-parent",
      "pi-none:detached-leaf",
    ],
    runner,
  );
  await waitForReadyLabels(work, "command", ["command:command"], runner);
  await waitForJobState(queueDir, "queued", "queued", runner, env);

  const held = queueAction(queueDir, "hold", "queued", env);
  assertCliSuccess(held);
  assert.equal(statusJob(queueStatus(queueDir, { env }), "queued").state, "held");
  const resumed = queueAction(queueDir, "resume", "queued", env);
  assertCliSuccess(resumed);
  assert.equal(statusJob(queueStatus(queueDir, { env }), "queued").state, "queued");

  const piEvents = eventPath(work, "pi-none");
  const commandEvents = eventPath(work, "command");

  assertCliSuccess(queueAction(queueDir, "hold", "pi-none", env));
  assertCliSuccess(queueAction(queueDir, "hold", "command", env));
  let status = queueStatus(queueDir, { env });
  assertPausedAt(statusJob(status, "pi-none"));
  assertPausedAt(statusJob(status, "command"));
  const piSize = statSync(piEvents).size;
  const commandSize = statSync(commandEvents).size;
  await delay(250);
  assert.equal(statSync(piEvents).size, piSize);
  assert.equal(statSync(commandEvents).size, commandSize);

  assertCliSuccess(queueAction(queueDir, "resume", "pi-none", env));
  assertCliSuccess(queueAction(queueDir, "resume", "command", env));
  await waitForEventGrowth(piEvents, piSize, runner, "sandbox-none task progress");
  await waitForEventGrowth(
    commandEvents,
    commandSize,
    runner,
    "custom command task progress",
  );
  status = queueStatus(queueDir, { env });
  assertNoPausedAt(statusJob(status, "pi-none"));
  assertNoPausedAt(statusJob(status, "command"));

  releaseJob(work, "pi-none");
  releaseJob(work, "command");
  const outcome = await runner.result;
  assert.equal(outcome.status, 0, outcome.stderr);
  const final = queueStatus(queueDir, { env });
  for (const name of ["pi-none", "command", "queued"]) {
    assert.equal(statusJob(final, name).state, "done", name);
  }
});

liveTest(
  "a Linux pi+bwrap task freezes every descendant across process groups, keeps its slot and write scope, then resumes",
  { timeout: 35000 },
  async (t) => {
    const fixture = createFixture(t, "pm-queue-pause-live-");
    const work = join(fixture.root, "work");
    const queueDir = join(fixture.root, "queue");
    const initialFile = join(fixture.root, "initial.json");
    installSyntheticPi(work);
    writeFileSync(join(work, "shared.txt"), "shared\n");
    writeFileSync(join(work, "second.txt"), "second\n");
    const env = fixtureEnvironment(work);
    writeJson(initialFile, {
      jobs: [piJob(work, "pausable", { writes: ["shared.txt"] })],
    });

    const runner = startQueue(fixture, queueDir, initialFile, env, {
      concurrency: 1,
      timeout: 32000,
    });
    const processLabels = [
      "pausable:pi",
      "pausable:same-group",
      "pausable:detached-parent",
      "pausable:detached-leaf",
    ];
    const identities = await waitForReadyLabels(
      work,
      "pausable",
      processLabels,
      runner,
    );
    const events = eventPath(work, "pausable");
    const zeroSequences = new Map(processLabels.map((label) => [label, 0]));
    const prePauseSequences = await waitForHeartbeatAdvance(
      events,
      zeroSequences,
      runner,
      "every descendant to run before pause",
    );
    assert.equal(
      identities.get("pausable:pi").pgrp,
      identities.get("pausable:same-group").pgrp,
    );
    assert.notEqual(
      identities.get("pausable:pi").pgrp,
      identities.get("pausable:detached-parent").pgrp,
    );
    assert.notEqual(
      identities.get("pausable:pi").pgrp,
      identities.get("pausable:detached-leaf").pgrp,
    );

    let status = queueStatus(queueDir, { env });
    assertOldStatusShape(statusJob(status, "pausable"));
    assert.equal(statusJob(status, "pausable").state, "running");

    const runningConflictFile = join(fixture.root, "running-conflict.json");
    writeJson(runningConflictFile, {
      jobs: [piJob(work, "running-conflict", { writes: ["shared.txt"] })],
    });
    addJobs(queueDir, runningConflictFile, env);
    status = queueStatus(queueDir, { env });
    assert.equal(statusJob(status, "running-conflict").state, "needs_decision");
    const runningFirst = errorPayload(
      decide(queueDir, "running-conflict", "first", env),
      "CANNOT_PAUSE",
    );
    assert.match(runningFirst.message, /pausable|running/i);
    assertCliSuccess(decide(queueDir, "running-conflict", "drop", env));

    const held = queueAction(queueDir, "hold", "pausable", env);
    assertCliSuccess(held);
    status = queueStatus(queueDir, { env });
    const paused = statusJob(status, "pausable");
    assert.equal(paused.state, "running");
    assert.deepEqual(Object.keys(paused).sort(), [
      ...OLD_STATUS_JOB_KEYS,
      "pausedAt",
    ].sort());
    assertPausedAt(paused);
    const pausedAt = paused.pausedAt;
    const pausedState = readState(queueDir);
    assert.equal(pausedState.contract, "pm.task-queue");
    assert.equal(pausedState.version, 1);
    assert.equal(
      pausedState.jobs.find((job) => job.name === "pausable")?.pausedAt,
      pausedAt,
    );

    errorPayload(
      queueAction(queueDir, "hold", "pausable", env),
      "INVALID_STATE",
    );

    const frozenSize = statSync(events).size;
    await delay(250);
    assert.equal(statSync(events).size, frozenSize, "paused descendants kept running");
    const runnerProcess = processSnapshot().find(
      (entry) => entry.pid === runner.child.pid,
    );
    assert.ok(runnerProcess, "queue runner disappeared while a task was paused");
    assert.notEqual(runnerProcess.state, "T", "queue runner itself was frozen");
    for (const child of directChildren(runner.child.pid)) {
      assert.notEqual(child.state, "T", `queue monitor ${child.pid} was frozen`);
    }
    assert.equal(runner.child.exitCode, null, "paused work was treated as idle");

    const secondFile = join(fixture.root, "second.json");
    writeJson(secondFile, {
      jobs: [piJob(work, "second", { writes: ["second.txt"] })],
    });
    releaseJob(work, "second");
    addJobs(queueDir, secondFile, env);
    await delay(250);
    status = queueStatus(queueDir, { env });
    assert.equal(statusJob(status, "second").state, "queued");
    assert.equal(existsSync(eventPath(work, "second")), false);
    assert.equal(runner.child.exitCode, null, "paused work released its concurrency slot");

    const pausedConflictFile = join(fixture.root, "paused-conflict.json");
    writeJson(pausedConflictFile, {
      jobs: [piJob(work, "paused-conflict", { writes: ["shared.txt"] })],
    });
    addJobs(queueDir, pausedConflictFile, env);
    status = queueStatus(queueDir, { env });
    const conflict = statusJob(status, "paused-conflict");
    assert.equal(conflict.state, "needs_decision");
    assert.match(JSON.stringify(conflict.conflicts), /pausable/);
    const pausedFirst = errorPayload(
      decide(queueDir, "paused-conflict", "first", env),
      "CANNOT_PAUSE",
    );
    assert.match(pausedFirst.message, /pausable|paused|running/i);
    assertCliSuccess(decide(queueDir, "paused-conflict", "drop", env));

    const resumed = queueAction(queueDir, "resume", "pausable", env);
    assertCliSuccess(resumed);
    status = queueStatus(queueDir, { env });
    const resumedJob = statusJob(status, "pausable");
    assert.equal(resumedJob.state, "running");
    assertNoPausedAt(resumedJob);
    assert.notEqual(pausedAt, undefined);
    await waitForHeartbeatAdvance(
      events,
      prePauseSequences,
      runner,
      "every descendant to resume",
    );

    releaseJob(work, "pausable");
    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
    assert.equal(outcome.signal, null);
    status = queueStatus(queueDir, { env });
    for (const name of ["pausable", "second"]) {
      const job = statusJob(status, name);
      assert.equal(job.state, "done", name);
      assertOldStatusShape(job);
      assertNoPausedAt(job);
    }
    assertNoPausedAtDeep(readState(queueDir));
  },
);

liveTest(
  "paused wall time is excluded from timeoutSeconds but retained in durationMs",
  { timeout: 30000 },
  async (t) => {
    const fixture = createFixture(t, "pm-queue-pause-timeout-");
    const work = join(fixture.root, "work");
    const queueDir = join(fixture.root, "queue");
    const jobsFile = join(fixture.root, "jobs.json");
    installSyntheticPi(work);
    const env = fixtureEnvironment(work);
    writeJson(jobsFile, {
      jobs: [
        piJob(work, "timed", {
          timeoutSeconds: 2,
          writes: ["timed.txt"],
        }),
      ],
    });

    const runner = startQueue(fixture, queueDir, jobsFile, env, {
      timeout: 27000,
    });
    await waitForReadyLabels(
      work,
      "timed",
      ["timed:pi", "timed:same-group", "timed:detached-parent", "timed:detached-leaf"],
      runner,
    );
    assertCliSuccess(queueAction(queueDir, "hold", "timed", env));
    const pauseBegan = Date.now();
    await delay(2400);
    const pauseEnded = Date.now();
    assert.equal(runner.child.exitCode, null, "timeout elapsed while the task was paused");
    assertCliSuccess(queueAction(queueDir, "resume", "timed", env));
    releaseJob(work, "timed");

    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
    const status = queueStatus(queueDir, { env });
    assert.equal(statusJob(status, "timed").state, "done");
    assertNoPausedAt(statusJob(status, "timed"));
    const stored = readState(queueDir).jobs.find((job) => job.name === "timed");
    assert.ok(stored?.result);
    assert.equal(stored.result.ok, true);
    assert.equal(stored.result.reason, null);
    const pausedFor = pauseEnded - pauseBegan;
    assert.ok(
      stored.result.durationMs >= pausedFor - 100,
      `durationMs ${stored.result.durationMs} did not include pause ${pausedFor}`,
    );
    assert.ok(
      Date.parse(stored.finishedAt) - Date.parse(stored.startedAt) >= pausedFor - 100,
    );
  },
);

liveTest(
  "the first Ctrl-C warns exactly once and still accepts resume",
  { timeout: 25000 },
  async (t) => {
    const fixture = createFixture(t, "pm-queue-pause-first-signal-");
    const work = join(fixture.root, "work");
    const queueDir = join(fixture.root, "queue");
    const jobsFile = join(fixture.root, "jobs.json");
    installSyntheticPi(work);
    const env = fixtureEnvironment(work);
    writeJson(jobsFile, {
      jobs: [piJob(work, "signal-paused", { writes: ["signal.txt"] })],
    });
    const runner = startQueue(fixture, queueDir, jobsFile, env, {
      timeout: 22000,
    });
    await waitForReadyLabels(
      work,
      "signal-paused",
      [
        "signal-paused:pi",
        "signal-paused:same-group",
        "signal-paused:detached-parent",
        "signal-paused:detached-leaf",
      ],
      runner,
    );
    assertCliSuccess(queueAction(queueDir, "hold", "signal-paused", env));
    assert.equal(runner.child.kill("SIGINT"), true);
    const warning = await waitFor(
      () => {
        const line = runner
          .stderr()
          .split("\n")
          .find(
            (entry) =>
              entry.includes("signal-paused") && /resume/i.test(entry),
          );
        return line ?? null;
      },
      { running: runner, description: "the paused-task Ctrl-C warning" },
    );
    assert.match(warning, /ctrl-c|sigint|再按/i);
    await delay(150);
    assert.equal(
      runner
        .stderr()
        .split("\n")
        .filter(
          (entry) => entry.includes("signal-paused") && /resume/i.test(entry),
        ).length,
      1,
    );
    assert.equal(runner.child.exitCode, null);

    assertCliSuccess(queueAction(queueDir, "resume", "signal-paused", env));
    releaseJob(work, "signal-paused");
    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
    assert.equal(
      runner
        .stderr()
        .split("\n")
        .filter(
          (entry) => entry.includes("signal-paused") && /resume/i.test(entry),
        ).length,
      1,
    );
    const final = statusJob(queueStatus(queueDir, { env }), "signal-paused");
    assert.equal(final.state, "done");
    assertNoPausedAt(final);
  },
);

liveTest(
  "the second Ctrl-C terminates paused work as failed and leaves no frozen process",
  { timeout: 25000 },
  async (t) => {
    const fixture = createFixture(t, "pm-queue-pause-second-signal-");
    const work = join(fixture.root, "work");
    const queueDir = join(fixture.root, "queue");
    const jobsFile = join(fixture.root, "jobs.json");
    installSyntheticPi(work);
    const env = fixtureEnvironment(work);
    writeJson(jobsFile, {
      jobs: [piJob(work, "double-signal", { writes: ["double.txt"] })],
    });
    const runner = startQueue(fixture, queueDir, jobsFile, env, {
      timeout: 22000,
    });
    await waitForReadyLabels(
      work,
      "double-signal",
      [
        "double-signal:pi",
        "double-signal:same-group",
        "double-signal:detached-parent",
        "double-signal:detached-leaf",
      ],
      runner,
    );
    assertCliSuccess(queueAction(queueDir, "hold", "double-signal", env));
    assert.equal(runner.child.kill("SIGINT"), true);
    await waitFor(
      () =>
        runner.stderr().includes("double-signal") && /resume/i.test(runner.stderr()),
      { running: runner, description: "the first Ctrl-C warning" },
    );
    assert.equal(runner.child.kill("SIGINT"), true);
    const outcome = await runner.result;
    assert.equal(outcome.status, 2, outcome.stderr);
    assert.equal(outcome.signal, null);

    const final = statusJob(queueStatus(queueDir, { env }), "double-signal");
    assert.equal(final.state, "failed");
    assert.equal(final.ok, false);
    assertNoPausedAt(final);
    await waitFor(
      () => (matchingProcesses(work).length === 0 ? true : null),
      { timeout: 7000, description: "all stopped sandbox processes to terminate" },
    );
  },
);

liveTest(
  "a SIGKILLed queue runner is watched: the sandbox resumes and restart records interrupted without pausedAt",
  { timeout: 30000 },
  async (t) => {
    const fixture = createFixture(t, "pm-queue-pause-runner-kill-");
    const work = join(fixture.root, "work");
    const queueDir = join(fixture.root, "queue");
    const jobsFile = join(fixture.root, "jobs.json");
    installSyntheticPi(work);
    const env = fixtureEnvironment(work);
    writeJson(jobsFile, {
      jobs: [piJob(work, "orphaned-paused", { writes: ["orphaned.txt"] })],
    });
    const runner = startQueue(fixture, queueDir, jobsFile, env, {
      timeout: 26000,
    });
    await waitForReadyLabels(
      work,
      "orphaned-paused",
      [
        "orphaned-paused:pi",
        "orphaned-paused:same-group",
        "orphaned-paused:detached-parent",
        "orphaned-paused:detached-leaf",
      ],
      runner,
    );
    assertCliSuccess(queueAction(queueDir, "hold", "orphaned-paused", env));
    const events = eventPath(work, "orphaned-paused");
    const frozenSize = statSync(events).size;
    assert.equal(runner.child.kill("SIGKILL"), true);
    const killed = await runner.result;
    assert.equal(killed.signal, "SIGKILL");

    await waitForEventGrowth(
      events,
      frozenSize,
      null,
      "the sandbox watcher to resume a paused task",
    );
    releaseJob(work, "orphaned-paused");
    await waitFor(
      () => (matchingProcesses(work).length === 0 ? true : null),
      { timeout: 10000, description: "orphaned sandbox completion" },
    );

    const restarted = runCli(
      ["queue", "start", "--dir", queueDir, "--exit-when-idle"],
      { env, timeout: 12000 },
    );
    assert.notEqual(restarted.status, 1, restarted.stderr);
    const final = statusJob(queueStatus(queueDir, { env }), "orphaned-paused");
    assert.equal(final.state, "interrupted");
    assertNoPausedAt(final);
    assertNoPausedAt(readState(queueDir).jobs.find((job) => job.name === "orphaned-paused"));
  },
);

liveTest(
  "if a paused sandbox disappears, the queue records its normal terminal result and clears pausedAt",
  { timeout: 25000 },
  async (t) => {
    const fixture = createFixture(t, "pm-queue-pause-disappears-");
    const work = join(fixture.root, "work");
    const queueDir = join(fixture.root, "queue");
    const jobsFile = join(fixture.root, "jobs.json");
    installSyntheticPi(work);
    const env = fixtureEnvironment(work);
    writeJson(jobsFile, {
      jobs: [piJob(work, "vanishing", { writes: ["vanishing.txt"] })],
    });
    const runner = startQueue(fixture, queueDir, jobsFile, env, {
      timeout: 22000,
    });
    await waitForReadyLabels(
      work,
      "vanishing",
      [
        "vanishing:pi",
        "vanishing:same-group",
        "vanishing:detached-parent",
        "vanishing:detached-leaf",
      ],
      runner,
    );
    assertCliSuccess(queueAction(queueDir, "hold", "vanishing", env));
    const sandboxProcesses = matchingProcesses(work);
    assert.ok(sandboxProcesses.length > 0, "no sandbox process was observable");
    for (const entry of sandboxProcesses) signalPid(entry.pid, "SIGKILL");

    const outcome = await runner.result;
    assert.equal(outcome.status, 2, outcome.stderr);
    const final = statusJob(queueStatus(queueDir, { env }), "vanishing");
    assert.equal(final.state, "failed");
    assert.equal(final.ok, false);
    assert.equal(typeof final.finishedAt, "string");
    assertNoPausedAt(final);
    assertNoPausedAt(readState(queueDir).jobs.find((job) => job.name === "vanishing"));
    await waitFor(
      () => (matchingProcesses(work).length === 0 ? true : null),
      { timeout: 7000, description: "the vanished sandbox process tree to be gone" },
    );
  },
);
