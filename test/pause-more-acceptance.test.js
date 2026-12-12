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
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const headlessCli = fileURLToPath(
  new URL("../src/headless-cli.js", import.meta.url),
);
const projectCli = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const runtimeCli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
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
const KINDS = [
  "understand",
  "design",
  "plan",
  "write",
  "test",
  "review",
  "conclude",
  "confirm",
];

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
  return path;
}

function jsonLines(text) {
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function singleJsonLine(text, label = "output") {
  const lines = jsonLines(text);
  assert.equal(lines.length, 1, `${label}: ${text}`);
  return lines[0];
}

function commandEnvironment(extra = {}, omitted = []) {
  const env = { ...process.env, ...extra };
  for (const name of omitted) delete env[name];
  return env;
}

function runScript(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: commandEnvironment(options.env),
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function runCli(args, options = {}) {
  return runScript(headlessCli, args, options);
}

function assertCliSuccess(result, label = "CLI") {
  assert.equal(result.error, undefined, `${label}: ${result.error?.message ?? ""}`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.signal, null, `${label} was signalled`);
  assert.equal(result.stderr, "", `${label} wrote stderr`);
  return singleJsonLine(result.stdout, `${label} stdout`);
}

function errorPayload(result, expectedCode, label = "CLI") {
  assert.equal(result.status, 1, `${label}: ${result.stderr || result.error?.message}`);
  assert.equal(result.signal, null, `${label} was signalled`);
  assert.equal(result.stdout, "", `${label} wrote stdout`);
  const payload = singleJsonLine(result.stderr, `${label} stderr`);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.equal(payload.error.code, expectedCode, result.stderr);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message.trim(), "");
  return payload.error;
}

function processSnapshot() {
  if (process.platform !== "linux" || !existsSync("/proc")) return [];
  const entries = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const text = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = text.lastIndexOf(")");
      if (close === -1) continue;
      const fields = text.slice(close + 2).trim().split(/\s+/);
      let cwd = null;
      try {
        cwd = readlinkSync(`/proc/${pid}/cwd`);
      } catch {}
      let cmdline = "";
      try {
        cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll(
          "\0",
          " ",
        );
      } catch {}
      entries.push({
        pid,
        state: fields[0],
        ppid: Number(fields[1]),
        pgrp: Number(fields[2]),
        sid: Number(fields[3]),
        startTime: fields[19],
        cwd,
        cmdline,
      });
    } catch {
      // Processes can disappear during a /proc scan.
    }
  }
  return entries;
}

function readProcessInfo(pid) {
  return processSnapshot().find((entry) => entry.pid === pid) ?? null;
}

function pathWithin(root, candidate) {
  if (candidate === null) return false;
  const relation = relative(root, candidate);
  return relation === "" || (!relation.startsWith("..") && relation !== "..");
}

function matchingProcesses(root) {
  return processSnapshot().filter(
    (entry) =>
      entry.pid !== process.pid &&
      (entry.cmdline.includes(root) || pathWithin(root, entry.cwd)),
  );
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

function signalTracked(record, signal) {
  const child = record.child;
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  try {
    child.kill(signal);
  } catch {}
}

async function forceCleanup(fixture) {
  for (const release of fixture.releases) {
    try {
      writeFileSync(release, "release\n");
    } catch {}
  }
  await delay(80);

  for (let pass = 0; pass < 4; pass += 1) {
    const signal = pass === 0 ? "SIGTERM" : "SIGKILL";
    for (const entry of matchingProcesses(fixture.root)) {
      signalPid(entry.pid, "SIGCONT");
    }
    for (const record of fixture.children) signalTracked(record, "SIGCONT");
    for (const entry of matchingProcesses(fixture.root)) {
      signalPid(entry.pid, signal);
    }
    for (const record of fixture.children) signalTracked(record, signal);
    await delay(80);
    if (
      matchingProcesses(fixture.root).length === 0 &&
      [...fixture.children].every(
        (record) =>
          record.child.exitCode !== null || record.child.signalCode !== null,
      )
    ) {
      break;
    }
  }

  await Promise.race([
    Promise.allSettled([...fixture.children].map((record) => record.result)),
    delay(1500),
  ]);
}

function createFixture(t, prefix = "pm-pause-more-acceptance-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const fixture = {
    root,
    children: new Set(),
    releases: new Set(),
  };
  t.after(async () => {
    await forceCleanup(fixture);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return fixture;
}

function trackChild(fixture, child, capture = null) {
  let spawnError = null;
  child.once("error", (error) => {
    spawnError = error;
  });
  const result = new Promise((resolve) => {
    child.once("close", (status, signal) => {
      resolve({
        status,
        signal,
        stdout: capture?.stdout() ?? "",
        stderr: capture?.stderr() ?? "",
        error: spawnError,
      });
    });
  });
  const record = { child, result };
  fixture.children.add(record);
  return record;
}

function spawnCli(fixture, args, options = {}) {
  const child = spawn(process.execPath, [headlessCli, ...args], {
    cwd: repositoryRoot,
    env: commandEnvironment(options.env, options.omitEnv),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const record = trackChild(fixture, child, {
    stdout: () => stdout,
    stderr: () => stderr,
  });
  record.stdout = () => stdout;
  record.stderr = () => stderr;
  const timer = setTimeout(() => {
    signalTracked(record, "SIGCONT");
    signalTracked(record, "SIGKILL");
  }, options.timeout ?? 30_000);
  timer.unref?.();
  record.result.finally(() => clearTimeout(timer));
  return record;
}

function spawnProgram(fixture, script, args, options = {}) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: commandEnvironment(options.env),
    detached: true,
    stdio: options.stdio ?? "ignore",
  });
  return trackChild(fixture, child);
}

function registerRelease(fixture, path) {
  fixture.releases.add(path);
  return path;
}

function release(path) {
  writeFileSync(path, "release\n");
}

async function waitFor(observe, options = {}) {
  const deadline = Date.now() + (options.timeout ?? 8000);
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = observe();
      if (value !== null && value !== undefined && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    if (
      options.runner &&
      (options.runner.child.exitCode !== null ||
        options.runner.child.signalCode !== null)
    ) {
      const outcome = await options.runner.result;
      throw new Error(
        `runner exited before ${options.description ?? "observation"}: ` +
          `status=${String(outcome.status)} signal=${String(outcome.signal)} ` +
          `stderr=${outcome.stderr}`,
      );
    }
    await delay(options.interval ?? 20);
  }
  if (lastError !== null) throw lastError;
  throw new Error(`timed out waiting for ${options.description ?? "observation"}`);
}

function queueStatus(queueDir, options = {}) {
  const result = runCli(["queue", "status", "--dir", queueDir], options);
  return assertCliSuccess(result, "queue status");
}

function statusJob(status, name) {
  const job = status.jobs.find((entry) => entry.name === name);
  assert.ok(job, `missing queue status for ${name}`);
  return job;
}

async function waitForJobState(
  queueDir,
  name,
  expected,
  runner,
  options = {},
) {
  return waitFor(
    () => {
      const status = queueStatus(queueDir, options);
      return statusJob(status, name).state === expected ? status : null;
    },
    {
      runner,
      timeout: options.timeout ?? 8000,
      description: `${name} to enter ${expected}`,
    },
  );
}

function queueAction(queueDir, action, name, options = {}) {
  return runCli(
    ["queue", action, "--dir", queueDir, "--job", name],
    options,
  );
}

function assertPausedAt(job) {
  assert.equal(job.state, "running");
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

function readState(queueDir) {
  return JSON.parse(readFileSync(join(queueDir, "state.json"), "utf8"));
}

function startQueue(fixture, queueDir, jobsFile, options = {}) {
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
    options,
  );
}

function identityPath(work, name, role) {
  return join(work, `${name}.${role}.identity.json`);
}

function heartbeatPath(work, name, role) {
  return join(work, `${name}.${role}.heartbeat`);
}

function releasePath(work, name) {
  return join(work, `${name}.release`);
}

function heartbeatSize(work, name, role) {
  const path = heartbeatPath(work, name, role);
  return existsSync(path) ? statSync(path).size : 0;
}

function readIdentity(work, name, role) {
  return JSON.parse(readFileSync(identityPath(work, name, role), "utf8"));
}

async function waitForRoles(work, name, roles, runner, timeout = 10_000) {
  return waitFor(
    () => {
      const identities = new Map();
      for (const role of roles) {
        const path = identityPath(work, name, role);
        if (!existsSync(path) || heartbeatSize(work, name, role) === 0) {
          return null;
        }
        identities.set(role, readIdentity(work, name, role));
      }
      return identities;
    },
    {
      runner,
      timeout,
      description: `${name} roles ${roles.join(", ")} to become ready`,
    },
  );
}

function liveRole(work, name, role) {
  const identity = readIdentity(work, name, role);
  const live = readProcessInfo(identity.pid);
  assert.ok(live, `${name}:${role} is not running`);
  assert.equal(live.startTime, identity.startTime, `${name}:${role} PID was reused`);
  return live;
}

function isDescendant(pid, ancestorPid) {
  const snapshot = new Map(processSnapshot().map((entry) => [entry.pid, entry]));
  let current = snapshot.get(pid) ?? null;
  const seen = new Set();
  while (current !== null && !seen.has(current.pid)) {
    if (current.pid === ancestorPid) return true;
    seen.add(current.pid);
    current = snapshot.get(current.ppid) ?? null;
  }
  return false;
}

function heartbeatSnapshot(work, name, roles) {
  return new Map(roles.map((role) => [role, heartbeatSize(work, name, role)]));
}

async function assertHeartbeatsFrozen(work, name, baseline, milliseconds = 250) {
  await delay(milliseconds);
  for (const [role, size] of baseline) {
    assert.equal(
      heartbeatSize(work, name, role),
      size,
      `${name}:${role} continued while paused`,
    );
  }
}

async function waitForHeartbeatAdvance(
  work,
  name,
  baseline,
  runner = null,
  timeout = 8000,
) {
  return waitFor(
    () =>
      [...baseline].every(
        ([role, size]) => heartbeatSize(work, name, role) > size,
      )
        ? true
        : null,
    {
      runner,
      timeout,
      description: `${name} heartbeats to advance`,
    },
  );
}

async function waitForPidsGone(pids, timeout = 8000) {
  await waitFor(
    () =>
      pids.every((pid) => readProcessInfo(pid) === null) ? true : null,
    { timeout, description: `processes ${pids.join(", ")} to exit` },
  );
}

function installProcessPrograms(work) {
  mkdirSync(work, { recursive: true });
  const actor = join(work, "pause-actor.mjs");
  const bridge = join(work, "pause-bridge.mjs");
  const task = join(work, "pause-task.mjs");
  const agent = join(work, "pause-agent.mjs");
  const ending = join(work, "pause-ending.mjs");
  const adversary = join(work, "pause-adversary.mjs");
  const pi = join(work, "pi");

  const esmIdentity = [
    "function identity() {",
    "  const text = readFileSync('/proc/self/stat', 'utf8');",
    "  const close = text.lastIndexOf(')');",
    "  const fields = text.slice(close + 2).trim().split(/\\s+/);",
    "  return { pid: process.pid, ppid: Number(fields[1]), pgrp: Number(fields[2]), sid: Number(fields[3]), startTime: fields[19] };",
    "}",
  ];

  writeFileSync(
    actor,
    [
      'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      ...esmIdentity,
      "const [work, name, role, release] = process.argv.slice(2);",
      "writeFileSync(join(work, `${name}.${role}.identity.json`), JSON.stringify(identity()) + '\\n');",
      "const heartbeat = join(work, `${name}.${role}.heartbeat`);",
      "let sequence = 0;",
      "const timer = setInterval(() => appendFileSync(heartbeat, `${++sequence}\\n`), 20);",
      "while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 10));",
      "clearInterval(timer);",
      "appendFileSync(heartbeat, `end:${++sequence}\\n`);",
      "writeFileSync(join(work, `${name}.${role}.done`), 'done\\n');",
      "",
    ].join("\n"),
  );

  writeFileSync(
    bridge,
    [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const [actor, work, name, role, release, detachedText] = process.argv.slice(2);",
      "const child = spawn(process.execPath, [actor, work, name, role, release], { detached: detachedText === 'true', stdio: 'ignore' });",
      "child.unref();",
      "writeFileSync(join(work, `${name}.${role}.spawned.json`), JSON.stringify({ bridge: process.pid, child: child.pid }) + '\\n');",
      "",
    ].join("\n"),
  );

  writeFileSync(
    task,
    [
      'import { spawn } from "node:child_process";',
      'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      ...esmIdentity,
      `const actor = ${JSON.stringify(actor)};`,
      `const bridge = ${JSON.stringify(bridge)};`,
      "const [work, name] = process.argv.slice(2);",
      "const release = join(work, `${name}.release`);",
      "const role = 'root';",
      "writeFileSync(join(work, `${name}.${role}.identity.json`), JSON.stringify(identity()) + '\\n');",
      "const heartbeat = join(work, `${name}.${role}.heartbeat`);",
      "let sequence = 0;",
      "const timer = setInterval(() => appendFileSync(heartbeat, `${++sequence}\\n`), 20);",
      "const direct = spawn(process.execPath, [actor, work, name, 'direct', release], { stdio: 'ignore' });",
      "direct.unref();",
      "async function launchBridge(childRole, detached) {",
      "  const child = spawn(process.execPath, [bridge, actor, work, name, childRole, release, String(detached)], { stdio: 'ignore' });",
      "  await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });",
      "}",
      "await launchBridge('orphan', false);",
      "await launchBridge('daemon', true);",
      "const readyDeadline = Date.now() + 8000;",
      "for (const childRole of ['direct', 'orphan', 'daemon']) {",
      "  const path = join(work, `${name}.${childRole}.identity.json`);",
      "  while (!existsSync(path) && Date.now() < readyDeadline) await new Promise((resolve) => setTimeout(resolve, 10));",
      "  if (!existsSync(path)) throw new Error(`role did not start: ${childRole}`);",
      "}",
      "writeFileSync(join(work, `${name}.ready`), 'ready\\n');",
      "while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 10));",
      "const doneDeadline = Date.now() + 8000;",
      "for (const childRole of ['direct', 'orphan', 'daemon']) {",
      "  const path = join(work, `${name}.${childRole}.done`);",
      "  while (!existsSync(path) && Date.now() < doneDeadline) await new Promise((resolve) => setTimeout(resolve, 10));",
      "}",
      "clearInterval(timer);",
      "appendFileSync(heartbeat, `end:${++sequence}\\n`);",
      "process.stdout.write(`output:${name}\\n`);",
      "",
    ].join("\n"),
  );

  writeFileSync(
    agent,
    [
      'import { spawn } from "node:child_process";',
      'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      ...esmIdentity,
      `const task = ${JSON.stringify(task)};`,
      "const [name] = process.argv.slice(2);",
      "const work = process.cwd();",
      "const role = 'agent';",
      "writeFileSync(join(work, `${name}.${role}.identity.json`), JSON.stringify(identity()) + '\\n');",
      "const heartbeat = join(work, `${name}.${role}.heartbeat`);",
      "let sequence = 0;",
      "const timer = setInterval(() => appendFileSync(heartbeat, `${++sequence}\\n`), 20);",
      "const child = spawn(process.execPath, [task, work, name], { stdio: 'ignore' });",
      "const result = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });",
      "clearInterval(timer);",
      "if (result.code !== 0 || result.signal !== null) process.exit(2);",
      "process.stdout.write(`agent:${name}\\n`);",
      "",
    ].join("\n"),
  );

  writeFileSync(
    ending,
    [
      'import { spawn } from "node:child_process";',
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      ...esmIdentity,
      `const actor = ${JSON.stringify(actor)};`,
      "const [work, name] = process.argv.slice(2);",
      "const release = join(work, `${name}.release`);",
      "writeFileSync(join(work, `${name}.ending-root.identity.json`), JSON.stringify(identity()) + '\\n');",
      "writeFileSync(join(work, `${name}.ending-root.heartbeat`), 'started\\n');",
      "const child = spawn(process.execPath, [actor, work, name, 'ending-child', release], { stdio: ['ignore', 'inherit', 'inherit'] });",
      "child.unref();",
      "const childIdentity = join(work, `${name}.ending-child.identity.json`);",
      "const deadline = Date.now() + 5000;",
      "while (!existsSync(childIdentity) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));",
      "writeFileSync(join(work, `${name}.ending-ready`), 'ready\\n');",
      "",
    ].join("\n"),
  );

  writeFileSync(
    adversary,
    [
      'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      ...esmIdentity,
      "const [work, name, targetText] = process.argv.slice(2);",
      "const target = Number(targetText);",
      "const role = 'adversary';",
      "writeFileSync(join(work, `${name}.${role}.identity.json`), JSON.stringify(identity()) + '\\n');",
      "const heartbeat = join(work, `${name}.${role}.heartbeat`);",
      "let sequence = 0;",
      "const timer = setInterval(() => appendFileSync(heartbeat, `${++sequence}\\n`), 20);",
      "let active = true;",
      "process.on('SIGTERM', () => { active = false; clearInterval(timer); process.exit(0); });",
      "function continueTarget() {",
      "  if (!active) return;",
      "  try { process.kill(target, 'SIGCONT'); } catch {}",
      "  setTimeout(continueTarget, 0);",
      "}",
      "continueTarget();",
      "",
    ].join("\n"),
  );

  writeFileSync(
    pi,
    [
      `#!${process.execPath}`,
      'const { spawn } = require("node:child_process");',
      'const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");',
      'const { join } = require("node:path");',
      `const task = ${JSON.stringify(task)};`,
      "function identity() {",
      "  const text = readFileSync('/proc/self/stat', 'utf8');",
      "  const close = text.lastIndexOf(')');",
      "  const fields = text.slice(close + 2).trim().split(/\\s+/);",
      "  return { pid: process.pid, ppid: Number(fields[1]), pgrp: Number(fields[2]), sid: Number(fields[3]), startTime: fields[19] };",
      "}",
      "const args = process.argv.slice(2);",
      "if (args[0] === '--help') { process.stdout.write('  --mode  description\\n  --model  description\\n  --thinking  description\\n  --tools  description\\n  --no-session  description\\n  --no-extensions  description\\n  --no-skills  description\\n  --no-prompt-templates  description\\n  --no-mcp  description\\n  --no-approve  description\\n'); process.exit(0); }",
      "const separator = args.lastIndexOf('--');",
      "const name = separator >= 0 ? args[separator + 1] : 'pi-job';",
      "const modelIndex = args.indexOf('--model');",
      "const selected = modelIndex >= 0 ? args[modelIndex + 1] : 'fake/model';",
      "const slash = selected.indexOf('/');",
      "const provider = slash >= 0 ? selected.slice(0, slash) : 'fake';",
      "const model = slash >= 0 ? selected.slice(slash + 1) : 'model';",
      "const work = process.cwd();",
      "writeFileSync(join(work, `${name}.pi.identity.json`), JSON.stringify(identity()) + '\\n');",
      "const heartbeat = join(work, `${name}.pi.heartbeat`);",
      "let sequence = 0;",
      "const timer = setInterval(() => appendFileSync(heartbeat, `${++sequence}\\n`), 20);",
      "const child = spawn(process.execPath, [task, work, name], { stdio: 'ignore' });",
      "child.once('close', (code, signal) => {",
      "  clearInterval(timer);",
      "  if (code !== 0 || signal !== null) { process.exitCode = 2; return; }",
      "  const records = [",
      "    { type: 'agent_start' },",
      "    { type: 'message_end', message: { role: 'assistant', provider, model, stopReason: 'stop', content: [{ type: 'text', text: `pi:${name}` }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } },",
      "    { type: 'agent_settled', aborted: false },",
      "  ];",
      "  process.stdout.write(records.map(JSON.stringify).join('\\n') + '\\n');",
      "});",
      "",
    ].join("\n"),
  );
  chmodSync(pi, 0o755);

  return { actor, bridge, task, agent, ending, adversary, pi };
}

function installBasicPi(work) {
  mkdirSync(work, { recursive: true });
  const pi = join(work, "pi");
  writeFileSync(
    pi,
    [
      `#!${process.execPath}`,
      'const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");',
      'const { join } = require("node:path");',
      "function identity() {",
      "  const text = readFileSync('/proc/self/stat', 'utf8');",
      "  const close = text.lastIndexOf(')');",
      "  const fields = text.slice(close + 2).trim().split(/\\s+/);",
      "  return { pid: process.pid, ppid: Number(fields[1]), pgrp: Number(fields[2]), sid: Number(fields[3]), startTime: fields[19] };",
      "}",
      "const args = process.argv.slice(2);",
      "if (args[0] === '--help') { process.stdout.write('  --mode  description\\n  --model  description\\n  --thinking  description\\n  --tools  description\\n  --no-session  description\\n  --no-extensions  description\\n  --no-skills  description\\n  --no-prompt-templates  description\\n  --no-mcp  description\\n  --no-approve  description\\n'); process.exit(0); }",
      "const separator = args.lastIndexOf('--');",
      "const name = separator >= 0 ? args[separator + 1] : 'basic';",
      "const work = process.cwd();",
      "const release = join(work, `${name}.release`);",
      "writeFileSync(join(work, `${name}.basic.identity.json`), JSON.stringify(identity()) + '\\n');",
      "const heartbeat = join(work, `${name}.basic.heartbeat`);",
      "let sequence = 0;",
      "const timer = setInterval(() => appendFileSync(heartbeat, `${++sequence}\\n`), 20);",
      "(async () => {",
      "  while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 10));",
      "  clearInterval(timer);",
      "  for (const record of [",
      "    { type: 'agent_start' },",
      "    { type: 'message_end', message: { role: 'assistant', provider: 'fake', model: 'model', stopReason: 'stop', content: [{ type: 'text', text: `basic:${name}` }], usage: {} } },",
      "    { type: 'agent_settled', aborted: false },",
      "  ]) process.stdout.write(JSON.stringify(record) + '\\n');",
      "})().catch((error) => { process.stderr.write(String(error)); process.exitCode = 1; });",
      "",
    ].join("\n"),
  );
  chmodSync(pi, 0o755);
  return pi;
}

function commandJob(work, task, name, options = {}) {
  return {
    name,
    command: [process.execPath, task, work, name],
    cwd: work,
    timeoutSeconds: options.timeoutSeconds ?? 0,
    writes: options.writes ?? [`${name}.scope`],
  };
}

function piJob(work, name, sandbox, options = {}) {
  return {
    name,
    cli: "pi",
    model: "fake/model",
    mode: "write",
    sandbox,
    cwd: work,
    prompt: name,
    timeoutSeconds: options.timeoutSeconds ?? 0,
    writes: options.writes ?? [`${name}.scope`],
  };
}

function fixtureEnvironment(work, extra = {}) {
  return {
    PATH: `${work}${delimiter}${process.env.PATH ?? ""}`,
    ...extra,
  };
}

function taskModel(overrides = {}) {
  return {
    via: "pi",
    provider: "synthetic-provider",
    model: "synthetic-model",
    effort: "low",
    ...overrides,
  };
}

function setupAgentProject(fixture, work, agentScript) {
  const project = join(fixture.root, "agent-project");
  mkdirSync(project);
  const initialized = runScript(projectCli, [
    "init",
    "--project",
    project,
    "--name",
    "Synthetic pause-more agent project",
    "--objective",
    "Exercise queue pause without network or model calls",
  ]);
  assertCliSuccess(initialized, "project init");

  const taskModels = Object.fromEntries(KINDS.map((kind) => [kind, taskModel()]));
  taskModels.write = taskModel({
    via: "agent",
    agent: "synthetic-agent",
  });
  const config = {
    schemaVersion: 3,
    hosts: ["pi"],
    compaction: { threshold: 0.7, capability: "unknown" },
    agents: {
      "synthetic-agent": {
        commands: {
          write: [process.execPath, agentScript, "{prompt}"],
        },
      },
    },
    taskModels,
    evolution: null,
  };
  const configFile = writeJson(join(fixture.root, "agent-runtime.json"), config);
  const db = join(project, ".pm", "project.sqlite");
  const proposed = assertCliSuccess(
    runScript(runtimeCli, ["propose", "--db", db, "--config", configFile]),
    "runtime propose",
  );
  assertCliSuccess(
    runScript(runtimeCli, [
      "confirm",
      "--db",
      db,
      "--revision",
      String(proposed.revision),
      "--by",
      "synthetic-acceptance-user",
      "--evidence",
      "explicit synthetic confirmation for pause-more acceptance",
    ]),
    "runtime confirm",
  );
  assert.equal(pathWithin(fixture.root, project), true);
  assert.equal(pathWithin(fixture.root, work), true);
  return project;
}

function findExecutable(name) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

let cachedBwrapAvailability;
function bwrapAvailability() {
  if (cachedBwrapAvailability !== undefined) return cachedBwrapAvailability;
  if (process.platform !== "linux") {
    cachedBwrapAvailability = {
      ok: false,
      reason: `pi+bwrap pause requires Linux; current platform is ${process.platform}`,
    };
    return cachedBwrapAvailability;
  }
  if (findExecutable("bwrap") === null) {
    cachedBwrapAvailability = {
      ok: false,
      reason: "bubblewrap unavailable: bwrap was not found in PATH",
    };
    return cachedBwrapAvailability;
  }

  const root = mkdtempSync(join(tmpdir(), "pm-pause-more-bwrap-probe-"));
  try {
    const work = join(root, "work");
    const home = join(root, "home");
    const out = join(root, "out.txt");
    const prompt = join(root, "prompt.txt");
    mkdirSync(work);
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    const pi = join(work, "pi");
    writeFileSync(
      pi,
      [
        `#!${process.execPath}`,
        "if (process.argv[2] === '--help') { process.stdout.write('  --mode  description\\n  --model  description\\n  --thinking  description\\n  --tools  description\\n  --no-session  description\\n  --no-extensions  description\\n  --no-skills  description\\n  --no-prompt-templates  description\\n  --no-mcp  description\\n  --no-approve  description\\n'); process.exit(0); }",
        "for (const record of [",
        "  { type: 'agent_start' },",
        "  { type: 'message_end', message: { role: 'assistant', provider: 'fake', model: 'model', stopReason: 'stop', content: [{ type: 'text', text: 'probe' }], usage: {} } },",
        "  { type: 'agent_settled', aborted: false },",
        "]) process.stdout.write(JSON.stringify(record) + '\\n');",
        "",
      ].join("\n"),
    );
    chmodSync(pi, 0o755);
    writeFileSync(prompt, "synthetic probe\n");
    const result = runCli(
      [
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
        env: fixtureEnvironment(work, { HOME: home }),
        timeout: 10_000,
      },
    );
    if (result.status !== 0 || result.error) {
      const detail = (result.stderr || result.error?.message || "unknown error")
        .trim()
        .split("\n")[0];
      cachedBwrapAvailability = {
        ok: false,
        reason: `bubblewrap probe failed: ${detail}`,
      };
      return cachedBwrapAvailability;
    }
    cachedBwrapAvailability = { ok: true };
    return cachedBwrapAvailability;
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

test("queue help expands running pause beyond pi+bwrap while run and jobs expose no pause control", () => {
  const top = assertCliSuccess(runCli(["--help"]), "headless help");
  const queueSpecific = runCli(["queue", "--help"]);
  const queueText = [
    JSON.stringify(top.commands?.queue ?? ""),
    ...(queueSpecific.status === 0 ? [queueSpecific.stdout] : []),
  ].join("\n");
  assert.match(queueText, /hold/i);
  assert.match(queueText, /resume/i);
  assert.match(queueText, /running|pause|paused/i);
  assert.match(queueText, /linux/i);
  assert.doesNotMatch(queueText, /pi\s*\+\s*bwrap\s+only/i);

  const runText = JSON.stringify(top.commands?.run ?? "");
  const jobsText = JSON.stringify(top.commands?.jobs ?? "");
  assert.doesNotMatch(runText, /hold|resume|pause/i);
  assert.doesNotMatch(jobsText, /hold|resume|pause/i);
});

test("a never-paused command keeps the legacy output, status, and state-file shapes", (t) => {
  const fixture = createFixture(t, "pm-pause-more-compat-");
  const work = join(fixture.root, "work");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  mkdirSync(work);
  writeJson(jobsFile, {
    jobs: [
      {
        name: "unchanged",
        command: [process.execPath, "-e", 'process.stdout.write("unchanged-output")'],
        cwd: work,
        timeoutSeconds: 0,
        writes: [],
      },
    ],
  });

  const result = runCli([
    "queue",
    "start",
    "--dir",
    queueDir,
    "--file",
    jobsFile,
    "--exit-when-idle",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");

  const status = queueStatus(queueDir);
  assert.deepEqual(Object.keys(status).sort(), [
    "dir",
    "jobs",
    "needsDecision",
    "runner",
  ]);
  const job = statusJob(status, "unchanged");
  assert.deepEqual(Object.keys(job).sort(), [...OLD_STATUS_JOB_KEYS].sort());
  assert.equal(job.state, "done");
  assert.equal(readFileSync(job.out, "utf8"), "unchanged-output");

  const state = readState(queueDir);
  assert.deepEqual(Object.keys(state).sort(), [
    "contract",
    "createdAt",
    "jobs",
    "nextBatch",
    "nextSequence",
    "updatedAt",
    "version",
  ]);
  assert.deepEqual(Object.keys(state.jobs[0]).sort(), [
    "after",
    "attempts",
    "batch",
    "conflicts",
    "finishedAt",
    "holds",
    "name",
    "out",
    "reason",
    "result",
    "sequence",
    "startedAt",
    "state",
    "task",
    "writes",
  ]);
  assert.deepEqual(Object.keys(state.jobs[0].task).sort(), [
    "command",
    "cwd",
    "timeoutSeconds",
  ]);
  assert.deepEqual(Object.keys(state.jobs[0].result).sort(), [
    "durationMs",
    "exitCode",
    "model",
    "ok",
    "reason",
    "signal",
    "stdoutBytes",
    "stdoutTruncated",
    "turns",
    "usage",
  ]);
  assertNoPausedAtDeep(state);
});

test("Linux pi+bwrap running pause remains available", { timeout: 25_000 }, async (t) => {
  const availability = bwrapAvailability();
  if (!availability.ok) {
    t.skip(availability.reason);
    return;
  }
  const fixture = createFixture(t, "pm-pause-more-bwrap-");
  const work = join(fixture.root, "work");
  const home = join(fixture.root, "home");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  installBasicPi(work);
  const releaseFile = registerRelease(fixture, releasePath(work, "bwrap"));
  writeJson(jobsFile, { jobs: [piJob(work, "bwrap", "bwrap")] });
  const env = fixtureEnvironment(work, { HOME: home });
  const runner = startQueue(fixture, queueDir, jobsFile, {
    env,
    timeout: 22_000,
  });

  await waitForRoles(work, "bwrap", ["basic"], runner);
  assertCliSuccess(queueAction(queueDir, "hold", "bwrap", { env }), "bwrap hold");
  const paused = statusJob(queueStatus(queueDir, { env }), "bwrap");
  assertPausedAt(paused);
  const frozen = heartbeatSize(work, "bwrap", "basic");
  await delay(250);
  assert.equal(heartbeatSize(work, "bwrap", "basic"), frozen);

  assertCliSuccess(
    queueAction(queueDir, "resume", "bwrap", { env }),
    "bwrap resume",
  );
  await waitForHeartbeatAdvance(
    work,
    "bwrap",
    new Map([["basic", frozen]]),
    runner,
  );
  release(releaseFile);
  const outcome = await runner.result;
  assert.equal(outcome.status, 0, outcome.stderr);
  assert.equal(statusJob(queueStatus(queueDir, { env }), "bwrap").state, "done");
});

test("pi sandbox none freezes descendants and same-session orphans but not detached daemons, other jobs, or user processes", { timeout: 35_000 }, async (t) => {
  if (process.platform !== "linux") {
    t.skip(`requires Linux /proc; current platform is ${process.platform}`);
    return;
  }
  const fixture = createFixture(t, "pm-pause-more-none-scope-");
  const work = join(fixture.root, "work");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  const programs = installProcessPrograms(work);
  const piRelease = registerRelease(fixture, releasePath(work, "pi-none"));
  const otherRelease = registerRelease(fixture, releasePath(work, "other-job"));
  const outsiderRelease = registerRelease(
    fixture,
    releasePath(work, "outside-user"),
  );
  const outsider = spawnProgram(
    fixture,
    programs.actor,
    [work, "outside-user", "user", outsiderRelease],
    { cwd: work },
  );
  writeJson(jobsFile, {
    jobs: [
      piJob(work, "pi-none", "none", { writes: ["pi-none.scope"] }),
      commandJob(work, programs.task, "other-job", {
        writes: ["other-job.scope"],
      }),
    ],
  });
  const env = fixtureEnvironment(work);
  const runner = startQueue(fixture, queueDir, jobsFile, {
    env,
    concurrency: 2,
    timeout: 30_000,
  });

  const included = ["pi", "root", "direct", "orphan"];
  await waitForRoles(work, "pi-none", [...included, "daemon"], runner, 12_000);
  await waitForRoles(work, "other-job", ["root", "direct", "orphan", "daemon"], runner, 12_000);
  await waitForRoles(work, "outside-user", ["user"], null, 8000);

  const pi = liveRole(work, "pi-none", "pi");
  assert.equal(pi.sid, pi.pid, "queue did not launch the task in a new session");
  for (const role of ["root", "direct", "orphan"]) {
    assert.equal(liveRole(work, "pi-none", role).sid, pi.sid, role);
  }
  const orphan = liveRole(work, "pi-none", "orphan");
  assert.equal(
    isDescendant(orphan.pid, pi.pid),
    false,
    "same-session orphan was still a descendant",
  );
  assert.notEqual(liveRole(work, "pi-none", "daemon").sid, pi.sid);
  assert.notEqual(liveRole(work, "other-job", "root").sid, pi.sid);
  assert.notEqual(liveRole(work, "outside-user", "user").sid, pi.sid);

  assertCliSuccess(
    queueAction(queueDir, "hold", "pi-none", { env }),
    "sandbox-none hold",
  );
  const paused = statusJob(queueStatus(queueDir, { env }), "pi-none");
  assertPausedAt(paused);
  const frozen = heartbeatSnapshot(work, "pi-none", included);
  const daemonBefore = heartbeatSize(work, "pi-none", "daemon");
  const otherBefore = heartbeatSize(work, "other-job", "root");
  const outsiderBefore = heartbeatSize(work, "outside-user", "user");
  await assertHeartbeatsFrozen(work, "pi-none", frozen, 300);
  assert.ok(heartbeatSize(work, "pi-none", "daemon") > daemonBefore);
  assert.ok(heartbeatSize(work, "other-job", "root") > otherBefore);
  assert.ok(heartbeatSize(work, "outside-user", "user") > outsiderBefore);
  assert.equal(runner.child.exitCode, null, "queue runner was frozen");

  assertCliSuccess(
    queueAction(queueDir, "resume", "pi-none", { env }),
    "sandbox-none resume",
  );
  assertNoPausedAt(statusJob(queueStatus(queueDir, { env }), "pi-none"));
  await waitForHeartbeatAdvance(work, "pi-none", frozen, runner);

  release(piRelease);
  release(otherRelease);
  release(outsiderRelease);
  const outcome = await runner.result;
  assert.equal(outcome.status, 0, outcome.stderr);
  const final = queueStatus(queueDir, { env });
  assert.equal(statusJob(final, "pi-none").state, "done");
  assert.equal(statusJob(final, "other-job").state, "done");
  await outsider.result;
});

test("an explicit command task can be paused and resumed by session", { timeout: 25_000 }, async (t) => {
  if (process.platform !== "linux") {
    t.skip(`requires Linux /proc; current platform is ${process.platform}`);
    return;
  }
  const fixture = createFixture(t, "pm-pause-more-command-");
  const work = join(fixture.root, "work");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  const programs = installProcessPrograms(work);
  const releaseFile = registerRelease(fixture, releasePath(work, "command"));
  writeJson(jobsFile, {
    jobs: [commandJob(work, programs.task, "command")],
  });
  const runner = startQueue(fixture, queueDir, jobsFile, { timeout: 22_000 });
  const included = ["root", "direct", "orphan"];
  await waitForRoles(work, "command", [...included, "daemon"], runner, 12_000);
  const root = liveRole(work, "command", "root");
  assert.equal(root.sid, root.pid);
  for (const role of ["direct", "orphan"]) {
    assert.equal(liveRole(work, "command", role).sid, root.sid);
  }
  assert.notEqual(liveRole(work, "command", "daemon").sid, root.sid);

  assertCliSuccess(queueAction(queueDir, "hold", "command"), "command hold");
  const frozen = heartbeatSnapshot(work, "command", included);
  const daemonBefore = heartbeatSize(work, "command", "daemon");
  await assertHeartbeatsFrozen(work, "command", frozen);
  assert.ok(heartbeatSize(work, "command", "daemon") > daemonBefore);

  assertCliSuccess(
    queueAction(queueDir, "resume", "command"),
    "command resume",
  );
  await waitForHeartbeatAdvance(work, "command", frozen, runner);
  release(releaseFile);
  const outcome = await runner.result;
  assert.equal(outcome.status, 0, outcome.stderr);
  const final = statusJob(queueStatus(queueDir), "command");
  assert.equal(final.state, "done");
  assert.equal(readFileSync(final.out, "utf8"), "output:command\n");
});

test("a configured agent queue task can be paused without a model call", { timeout: 35_000 }, async (t) => {
  if (process.platform !== "linux") {
    t.skip(`requires Linux /proc; current platform is ${process.platform}`);
    return;
  }
  const fixture = createFixture(t, "pm-pause-more-agent-");
  const work = join(fixture.root, "work");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  const programs = installProcessPrograms(work);
  const project = setupAgentProject(fixture, work, programs.agent);
  const releaseFile = registerRelease(fixture, releasePath(work, "agent-job"));
  writeJson(jobsFile, {
    jobs: [
      {
        name: "agent-job",
        kind: "write",
        project,
        mode: "write",
        cwd: work,
        prompt: "agent-job",
        timeoutSeconds: 0,
        writes: ["agent.scope"],
      },
    ],
  });
  const runner = startQueue(fixture, queueDir, jobsFile, { timeout: 30_000 });
  const included = ["agent", "root", "direct", "orphan"];
  await waitForRoles(work, "agent-job", [...included, "daemon"], runner, 12_000);
  const running = statusJob(queueStatus(queueDir), "agent-job");
  assert.equal(running.kind, "write");
  assert.equal(running.agent, "synthetic-agent");
  assert.equal(running.effort, null);

  assertCliSuccess(
    queueAction(queueDir, "hold", "agent-job"),
    "agent hold",
  );
  const frozen = heartbeatSnapshot(work, "agent-job", included);
  const daemonBefore = heartbeatSize(work, "agent-job", "daemon");
  await assertHeartbeatsFrozen(work, "agent-job", frozen);
  assert.ok(heartbeatSize(work, "agent-job", "daemon") > daemonBefore);

  assertCliSuccess(
    queueAction(queueDir, "resume", "agent-job"),
    "agent resume",
  );
  await waitForHeartbeatAdvance(work, "agent-job", frozen, runner);
  release(releaseFile);
  const outcome = await runner.result;
  assert.equal(outcome.status, 0, outcome.stderr);
  const final = statusJob(queueStatus(queueDir), "agent-job");
  assert.equal(final.state, "done");
  assert.equal(final.agent, "synthetic-agent");
  assert.equal(readFileSync(final.out, "utf8"), "agent:agent-job\n");
});

test("a running job without live control returns CANNOT_PAUSE while queued hold/resume remains unchanged", { timeout: 30_000 }, async (t) => {
  if (process.platform !== "linux") {
    t.skip(`requires Linux timing fixture; current platform is ${process.platform}`);
    return;
  }
  const fixture = createFixture(t, "pm-pause-more-starting-");
  const work = join(fixture.root, "work");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  const slowImport = join(fixture.root, "slow-worker-import.mjs");
  const programs = installProcessPrograms(work);
  const firstRelease = registerRelease(fixture, releasePath(work, "starting"));
  const secondRelease = registerRelease(fixture, releasePath(work, "queued"));
  writeFileSync(
    slowImport,
    "if (process.execArgv.includes('--eval')) await new Promise((resolve) => setTimeout(resolve, 3000));\n",
  );
  writeJson(jobsFile, {
    jobs: [
      commandJob(work, programs.task, "starting", { writes: ["starting.scope"] }),
      commandJob(work, programs.task, "queued", { writes: ["queued.scope"] }),
    ],
  });
  const runner = startQueue(fixture, queueDir, jobsFile, {
    env: { NODE_OPTIONS: `--import=${pathToFileURL(slowImport).href}` },
    timeout: 27_000,
  });

  await waitFor(
    () => {
      const status = queueStatus(queueDir);
      return statusJob(status, "starting").state === "running" &&
        statusJob(status, "queued").state === "queued"
        ? status
        : null;
    },
    { runner, timeout: 6000, description: "running state before worker control" },
  );
  const startingError = errorPayload(
    queueAction(queueDir, "hold", "starting"),
    "CANNOT_PAUSE",
    "starting hold",
  );
  assert.match(startingError.message, /start|ending|control/i);
  assert.equal(statusJob(queueStatus(queueDir), "starting").state, "running");

  assertCliSuccess(queueAction(queueDir, "hold", "queued"), "queued hold");
  assert.equal(statusJob(queueStatus(queueDir), "queued").state, "held");
  assertCliSuccess(
    queueAction(queueDir, "resume", "queued"),
    "queued resume",
  );
  assert.equal(statusJob(queueStatus(queueDir), "queued").state, "queued");

  await waitForRoles(work, "starting", ["root", "direct", "orphan", "daemon"], runner, 12_000);
  release(firstRelease);
  await waitForRoles(work, "queued", ["root", "direct", "orphan", "daemon"], runner, 12_000);
  release(secondRelease);
  const outcome = await runner.result;
  assert.equal(outcome.status, 0, outcome.stderr);
});

test("a surviving same-session process remains pausable after the task root exits", { timeout: 20_000 }, async (t) => {
  if (process.platform !== "linux") {
    t.skip(`requires Linux /proc; current platform is ${process.platform}`);
    return;
  }
  const fixture = createFixture(t, "pm-pause-more-ending-");
  const work = join(fixture.root, "work");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  const programs = installProcessPrograms(work);
  const releaseFile = registerRelease(fixture, releasePath(work, "ending"));
  writeJson(jobsFile, {
    jobs: [
      {
        name: "ending",
        command: [process.execPath, programs.ending, work, "ending"],
        cwd: work,
        timeoutSeconds: 0,
        writes: ["ending.scope"],
      },
    ],
  });
  const runner = startQueue(fixture, queueDir, jobsFile, { timeout: 17_000 });
  await waitForRoles(work, "ending", ["ending-root", "ending-child"], runner);
  const rootPid = readIdentity(work, "ending", "ending-root").pid;
  await waitFor(
    () =>
      readProcessInfo(rootPid) === null &&
      statusJob(queueStatus(queueDir), "ending").state === "running"
        ? true
        : null,
    { runner, description: "task root to exit while its session remains live" },
  );
  const child = liveRole(work, "ending", "ending-child");
  assert.equal(child.sid, rootPid);

  assertCliSuccess(queueAction(queueDir, "hold", "ending"), "ending hold");
  assertPausedAt(statusJob(queueStatus(queueDir), "ending"));
  assert.equal(liveRole(work, "ending", "ending-child").state, "T");
  const frozen = heartbeatSize(work, "ending", "ending-child");
  await assertHeartbeatsFrozen(
    work,
    "ending",
    new Map([["ending-child", frozen]]),
  );

  assertCliSuccess(
    queueAction(queueDir, "resume", "ending"),
    "ending resume",
  );
  assertNoPausedAt(statusJob(queueStatus(queueDir), "ending"));
  await waitForHeartbeatAdvance(
    work,
    "ending",
    new Map([["ending-child", frozen]]),
    runner,
  );
  release(releaseFile);
  const outcome = await runner.result;
  assert.equal(outcome.status, 0, outcome.stderr);
  assert.equal(statusJob(queueStatus(queueDir), "ending").state, "done");
});

test("an incomplete freeze times out near three seconds and resumes every process stopped by the attempt", { timeout: 25_000 }, async (t) => {
  if (process.platform !== "linux") {
    t.skip(`requires Linux signals; current platform is ${process.platform}`);
    return;
  }
  const fixture = createFixture(t, "pm-pause-more-rollback-");
  const work = join(fixture.root, "work");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  const programs = installProcessPrograms(work);
  const releaseFile = registerRelease(fixture, releasePath(work, "rollback"));
  writeJson(jobsFile, {
    jobs: [commandJob(work, programs.task, "rollback")],
  });
  const runner = startQueue(fixture, queueDir, jobsFile, { timeout: 22_000 });
  const included = ["root", "direct", "orphan"];
  await waitForRoles(work, "rollback", [...included, "daemon"], runner, 12_000);
  const target = liveRole(work, "rollback", "direct").pid;
  const adversary = spawnProgram(
    fixture,
    programs.adversary,
    [work, "rollback", String(target)],
    { cwd: work },
  );
  await waitForRoles(work, "rollback", ["adversary"], null);
  const adversaryBefore = heartbeatSize(work, "rollback", "adversary");

  const started = Date.now();
  const error = errorPayload(
    queueAction(queueDir, "hold", "rollback", { timeout: 10_000 }),
    "CANNOT_PAUSE",
    "incomplete hold",
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 2500, `freeze failed too early after ${elapsed}ms`);
  assert.ok(elapsed < 8000, `freeze exceeded its bound: ${elapsed}ms`);
  assert.match(error.message, /freeze|frozen|second|complete|pause/i);
  assertNoPausedAt(statusJob(queueStatus(queueDir), "rollback"));
  assert.ok(
    heartbeatSize(work, "rollback", "adversary") > adversaryBefore,
    "unrelated SIGCONT process was stopped",
  );

  signalTracked(adversary, "SIGTERM");
  await adversary.result;
  const afterFailure = heartbeatSnapshot(work, "rollback", included);
  await waitForHeartbeatAdvance(work, "rollback", afterFailure, runner);
  release(releaseFile);
  const outcome = await runner.result;
  assert.equal(outcome.status, 0, outcome.stderr);
});

test("paused wall time is excluded from timeout, then timeout terminates every formerly frozen in-session process", { timeout: 25_000 }, async (t) => {
  if (process.platform !== "linux") {
    t.skip(`requires Linux /proc; current platform is ${process.platform}`);
    return;
  }
  const fixture = createFixture(t, "pm-pause-more-timeout-");
  const work = join(fixture.root, "work");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  const programs = installProcessPrograms(work);
  const releaseFile = registerRelease(fixture, releasePath(work, "timed"));
  writeJson(jobsFile, {
    jobs: [
      commandJob(work, programs.task, "timed", { timeoutSeconds: 2 }),
    ],
  });
  const runner = startQueue(fixture, queueDir, jobsFile, { timeout: 20_000 });
  const included = ["root", "direct", "orphan"];
  await waitForRoles(work, "timed", [...included, "daemon"], runner, 12_000);
  const includedPids = included.map((role) => liveRole(work, "timed", role).pid);
  const daemon = liveRole(work, "timed", "daemon");

  assertCliSuccess(queueAction(queueDir, "hold", "timed"), "timed hold");
  const pauseStarted = Date.now();
  await delay(2300);
  assert.equal(runner.child.exitCode, null, "timeout elapsed during pause");
  assertPausedAt(statusJob(queueStatus(queueDir), "timed"));
  assertCliSuccess(
    queueAction(queueDir, "resume", "timed"),
    "timed resume",
  );

  const outcome = await runner.result;
  assert.equal(outcome.status, 2, outcome.stderr);
  const final = statusJob(queueStatus(queueDir), "timed");
  assert.equal(final.state, "failed");
  assert.equal(final.reason, "timeout");
  assertNoPausedAt(final);
  const stored = readState(queueDir).jobs.find((job) => job.name === "timed");
  assert.ok(stored.result.durationMs >= Date.now() - pauseStarted - 500);
  await waitForPidsGone(includedPids);

  const daemonBefore = heartbeatSize(work, "timed", "daemon");
  assert.equal(readProcessInfo(daemon.pid)?.startTime, daemon.startTime);
  await delay(150);
  assert.ok(heartbeatSize(work, "timed", "daemon") > daemonBefore);
  release(releaseFile);
  await waitForPidsGone([daemon.pid]);
});

test("the second Ctrl-C resumes and terminates all frozen in-session processes without killing a detached daemon", { timeout: 25_000 }, async (t) => {
  if (process.platform !== "linux") {
    t.skip(`requires Linux signals; current platform is ${process.platform}`);
    return;
  }
  const fixture = createFixture(t, "pm-pause-more-double-signal-");
  const work = join(fixture.root, "work");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  const programs = installProcessPrograms(work);
  const releaseFile = registerRelease(fixture, releasePath(work, "double-signal"));
  writeJson(jobsFile, {
    jobs: [commandJob(work, programs.task, "double-signal")],
  });
  const runner = startQueue(fixture, queueDir, jobsFile, { timeout: 22_000 });
  const included = ["root", "direct", "orphan"];
  await waitForRoles(
    work,
    "double-signal",
    [...included, "daemon"],
    runner,
    12_000,
  );
  const includedPids = included.map(
    (role) => liveRole(work, "double-signal", role).pid,
  );
  const daemon = liveRole(work, "double-signal", "daemon");
  assertCliSuccess(
    queueAction(queueDir, "hold", "double-signal"),
    "double-signal hold",
  );

  assert.equal(runner.child.kill("SIGINT"), true);
  await waitFor(
    () =>
      runner.stderr().includes("double-signal") &&
      /resume/i.test(runner.stderr())
        ? true
        : null,
    { runner, description: "first Ctrl-C warning" },
  );
  assert.equal(runner.child.exitCode, null);
  const daemonBefore = heartbeatSize(work, "double-signal", "daemon");
  assert.equal(runner.child.kill("SIGINT"), true);
  const outcome = await runner.result;
  assert.equal(outcome.status, 2, outcome.stderr);
  assert.equal(
    runner
      .stderr()
      .split("\n")
      .filter((line) => line.includes("double-signal") && /resume/i.test(line))
      .length,
    1,
  );
  const final = statusJob(queueStatus(queueDir), "double-signal");
  assert.equal(final.state, "failed");
  assert.equal(final.reason, "stopped");
  assertNoPausedAt(final);
  await waitForPidsGone(includedPids);
  await delay(100);
  assert.equal(readProcessInfo(daemon.pid)?.startTime, daemon.startTime);
  assert.ok(heartbeatSize(work, "double-signal", "daemon") > daemonBefore);
  release(releaseFile);
  await waitForPidsGone([daemon.pid]);
});

test("a SIGKILLed queue runner is watched and all no-sandbox session processes resume before restart records interrupted", { timeout: 30_000 }, async (t) => {
  if (process.platform !== "linux") {
    t.skip(`requires Linux signals; current platform is ${process.platform}`);
    return;
  }
  const fixture = createFixture(t, "pm-pause-more-runner-kill-");
  const work = join(fixture.root, "work");
  const queueDir = join(fixture.root, "queue");
  const jobsFile = join(fixture.root, "jobs.json");
  const programs = installProcessPrograms(work);
  const releaseFile = registerRelease(fixture, releasePath(work, "runner-kill"));
  writeJson(jobsFile, {
    jobs: [commandJob(work, programs.task, "runner-kill")],
  });
  const runner = startQueue(fixture, queueDir, jobsFile, { timeout: 25_000 });
  const included = ["root", "direct", "orphan"];
  await waitForRoles(
    work,
    "runner-kill",
    [...included, "daemon"],
    runner,
    12_000,
  );
  assertCliSuccess(
    queueAction(queueDir, "hold", "runner-kill"),
    "runner-kill hold",
  );
  const frozen = heartbeatSnapshot(work, "runner-kill", included);
  assert.equal(runner.child.kill("SIGKILL"), true);
  const killed = await runner.result;
  assert.equal(killed.signal, "SIGKILL");

  await waitForHeartbeatAdvance(work, "runner-kill", frozen, null, 10_000);
  for (const role of included) {
    assert.notEqual(liveRole(work, "runner-kill", role).state, "T", role);
  }
  release(releaseFile);
  await waitFor(
    () =>
      matchingProcesses(work).length === 0 ? true : null,
    { timeout: 12_000, description: "orphaned worker and task processes to exit" },
  );

  const restarted = runCli(
    ["queue", "start", "--dir", queueDir, "--exit-when-idle"],
    { timeout: 12_000 },
  );
  assert.equal(restarted.status, 3, restarted.stderr);
  const final = statusJob(queueStatus(queueDir), "runner-kill");
  assert.equal(final.state, "interrupted");
  assertNoPausedAt(final);
});

test(
  "non-Linux running tasks return CANNOT_PAUSE and continue",
  {
    timeout: 20_000,
    skip:
      process.platform === "linux"
        ? "requires a non-Linux host to exercise the platform rejection"
        : false,
  },
  async (t) => {
    const fixture = createFixture(t, "pm-pause-more-non-linux-");
    const work = join(fixture.root, "work");
    const queueDir = join(fixture.root, "queue");
    const jobsFile = join(fixture.root, "jobs.json");
    const script = join(fixture.root, "portable-long-task.mjs");
    const ready = join(work, "ready");
    const heartbeat = join(work, "heartbeat");
    const releaseFile = registerRelease(fixture, join(work, "release"));
    mkdirSync(work);
    writeFileSync(
      script,
      [
        'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
        `const ready = ${JSON.stringify(ready)};`,
        `const heartbeat = ${JSON.stringify(heartbeat)};`,
        `const release = ${JSON.stringify(releaseFile)};`,
        "writeFileSync(ready, 'ready');",
        "const timer = setInterval(() => appendFileSync(heartbeat, '.'), 20);",
        "while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 10));",
        "clearInterval(timer);",
        "",
      ].join("\n"),
    );
    writeJson(jobsFile, {
      jobs: [
        {
          name: "portable",
          command: [process.execPath, script],
          cwd: work,
          timeoutSeconds: 0,
          writes: [],
        },
      ],
    });
    const runner = startQueue(fixture, queueDir, jobsFile, { timeout: 17_000 });
    await waitFor(
      () =>
        existsSync(ready) && existsSync(heartbeat) && statSync(heartbeat).size > 0
          ? true
          : null,
      { runner, description: "portable task readiness" },
    );
    const before = statSync(heartbeat).size;
    const error = errorPayload(
      queueAction(queueDir, "hold", "portable"),
      "CANNOT_PAUSE",
      "non-Linux hold",
    );
    assert.match(error.message, /linux|platform/i);
    await waitFor(
      () => statSync(heartbeat).size > before,
      { runner, description: "portable task to continue" },
    );
    release(releaseFile);
    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
  },
);
