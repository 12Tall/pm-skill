process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { requestDigest, runAdvisor } from "../src/advisor.js";
import { run } from "../src/headless-cli.js";
import { markAgentPromptIndex, runWorker } from "../src/headless.js";

const MAX = 4 * 1024 * 1024;
const root = fileURLToPath(new URL("..", import.meta.url));
const cli = fileURLToPath(new URL("../src/headless-cli.js", import.meta.url));

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "pm-stdout-cap-acceptance-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function command(cwd, source, timeoutSeconds = 10) {
  return {
    command: [process.execPath, "-e", source],
    cwd,
    timeoutSeconds,
  };
}

function runCli(args, timeout = 30_000) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function oneJsonLine(text) {
  const lines = text.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, text);
  return JSON.parse(lines[0]);
}

function assertCapFields(value, bytes, truncated) {
  assert.equal(value.stdoutBytes, bytes);
  assert.equal(value.stdoutTruncated, truncated);
  assert.equal(Number.isSafeInteger(value.stdoutBytes), true);
  assert.equal(typeof value.stdoutTruncated, "boolean");
}

function jobsDocument(cwd, name, source) {
  return {
    jobs: [
      {
        name,
        command: [process.execPath, "-e", source],
        cwd,
        timeoutSeconds: 10,
      },
    ],
  };
}

test("runWorker preserves command stdout through MAX and reports empty agent output", async (t) => {
  const cwd = temporaryDirectory(t);
  const empty = markAgentPromptIndex(command(cwd, ""), -1);
  const emptyResult = await runWorker(empty);
  assert.equal(emptyResult.ok, false);
  assert.equal(emptyResult.reason, "empty_output");
  assert.equal(emptyResult.text, "");
  assertCapFields(emptyResult, 0, false);

  const exact = await runWorker(command(cwd, `process.stdout.write(Buffer.alloc(${MAX}, 97))`));
  assert.equal(exact.ok, true);
  assert.equal(Buffer.byteLength(exact.text), MAX);
  assert.equal(exact.text, "a".repeat(MAX));
  assertCapFields(exact, MAX, false);
});

test("runWorker retains the byte tail, repairs a split UTF-8 start, keeps stderr bounded, and logs full stdout", async (t) => {
  const cwd = temporaryDirectory(t);
  const log = join(cwd, "full.log");
  const source = [
    `process.stdout.write(Buffer.from("x€"))`,
    `process.stdout.write(Buffer.alloc(${MAX - 2}, 97))`,
    `process.stderr.write("s".repeat(5000))`,
  ].join(";");
  const result = await runWorker(command(cwd, source), { logFile: log });
  assert.equal(result.ok, true);
  assertCapFields(result, MAX + 2, true);
  assert.equal(Buffer.byteLength(result.text), MAX - 2);
  assert.equal(result.text, "a".repeat(MAX - 2));
  assert.equal(result.text.includes("�"), false);
  assert.equal(result.stderr, "s".repeat(4000));
  const full = readFileSync(log);
  assert.equal(full.length, MAX + 2);
  assert.equal(full.subarray(0, 4).equals(Buffer.from("x€")), true);
});

test("public run CLI returns cap metadata and writes only retained text", (t) => {
  const directory = temporaryDirectory(t);
  const cwd = join(directory, "work");
  const out = join(directory, "run.txt");
  writeFileSync(join(directory, "placeholder"), "");
  const mkdir = spawnSync(process.execPath, ["-e", `require("fs").mkdirSync(${JSON.stringify(cwd)})`]);
  assert.equal(mkdir.status, 0);
  const result = runCli([
    "run", "--cwd", cwd, "--out", out, "--",
    process.execPath, "-e",
    `process.stdout.write("z");process.stdout.write(Buffer.alloc(${MAX}, 98))`,
  ]);
  assert.equal(result.status, 0, result.stderr);
  const payload = oneJsonLine(result.stdout);
  assertCapFields(payload, MAX + 1, true);
  assert.equal(readFileSync(out, "utf8"), "b".repeat(MAX));
  assert.equal(Object.hasOwn(payload, "text"), false);
});

test("jobs CLI persists cap metadata in its stream and results.jsonl and writes retained NAME.txt", (t) => {
  const directory = temporaryDirectory(t);
  const cwd = join(directory, "work");
  const jobs = join(directory, "jobs.json");
  const outDir = join(directory, "jobs-out");
  spawnSync(process.execPath, ["-e", `require("fs").mkdirSync(${JSON.stringify(cwd)})`]);
  writeFileSync(
    jobs,
    `${JSON.stringify(jobsDocument(cwd, "large", `process.stdout.write(Buffer.alloc(${5 * 1024 * 1024}, 99))`))}\n`,
  );
  const result = runCli(["jobs", "--file", jobs, "--out-dir", outDir]);
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split("\n").map(JSON.parse);
  assert.equal(lines.length, 2);
  assertCapFields(lines[0], 5 * 1024 * 1024, true);
  const persisted = oneJsonLine(readFileSync(join(outDir, "results.jsonl"), "utf8"));
  assertCapFields(persisted, 5 * 1024 * 1024, true);
  assert.equal(readFileSync(join(outDir, "round-1", "large.txt"), "utf8"), "c".repeat(MAX));
});

test("queue CLI stores cap metadata, writes retained output, and accepts an old result without the fields", (t) => {
  const directory = temporaryDirectory(t);
  const cwd = join(directory, "work");
  const jobs = join(directory, "queue-jobs.json");
  const queue = join(directory, "queue");
  spawnSync(process.execPath, ["-e", `require("fs").mkdirSync(${JSON.stringify(cwd)})`]);
  writeFileSync(
    jobs,
    `${JSON.stringify(jobsDocument(cwd, "queued", `process.stdout.write("q");process.stdout.write(Buffer.alloc(${MAX}, 100))`))}\n`,
  );
  const started = runCli([
    "queue", "start", "--dir", queue, "--file", jobs, "--exit-when-idle",
  ]);
  assert.equal(started.status, 0, started.stderr);
  const statePath = join(queue, "state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.jobs.length, 1);
  assertCapFields(state.jobs[0].result, MAX + 1, true);
  assert.equal(readFileSync(join(queue, "out", "queued-1.txt"), "utf8"), "d".repeat(MAX));

  delete state.jobs[0].result.stdoutBytes;
  delete state.jobs[0].result.stdoutTruncated;
  writeFileSync(statePath, JSON.stringify(state));
  const status = runCli(["queue", "status", "--dir", queue]);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(oneJsonLine(status.stdout).jobs[0].state, "done");
});

test("pi preset worker and public run result do not gain command-only fields", async (t) => {
  const cwd = temporaryDirectory(t);
  const eventSource = [
    `const lines=[`,
    `{"type":"agent_start"},`,
    `{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"answer"}],"stopReason":"stop","provider":"p","model":"m","usage":{}}},`,
    `{"type":"agent_settled","aborted":false}`,
    `]; for (const line of lines) console.log(JSON.stringify(line));`,
  ].join("");
  const task = {
    cli: "pi",
    model: "p/m",
    mode: "read-only",
    cwd,
    prompt: "synthetic",
    timeoutSeconds: 10,
    sandbox: "none",
  };
  const worker = await runWorker(task, {
    launch: () => ({ command: process.execPath, args: ["-e", eventSource] }),
  });
  assert.equal(worker.ok, true);
  assert.equal(worker.text, "answer");
  assert.equal(Object.hasOwn(worker, "stdoutBytes"), false);
  assert.equal(Object.hasOwn(worker, "stdoutTruncated"), false);

  const prompt = join(cwd, "prompt.txt");
  const out = join(tmpdir(), `pm-pi-shape-${process.pid}-${Date.now()}.txt`);
  writeFileSync(prompt, "synthetic");
  t.after(() => rmSync(out, { force: true }));
  const outcome = await run(
    ["run", "--cwd", cwd, "--out", out, "--model", "p/m", "--mode", "read-only", "--sandbox", "none", "--prompt-file", prompt],
    { runWorker: async () => worker },
  );
  assert.equal(outcome.exitCode, 0);
  assert.equal(Object.hasOwn(outcome.result, "stdoutBytes"), false);
  assert.equal(Object.hasOwn(outcome.result, "stdoutTruncated"), false);
});

test("advisor rejects an otherwise valid successful result when worker stdout was truncated", async () => {
  const request = {
    contract: "pm.advisor-request",
    version: 1,
    role: "planner",
    taskId: "T-081-acceptance",
    model: "synthetic-model",
    maxBudgetUsd: 1,
    goal: "Synthetic acceptance only.",
    criteria: [],
    files: [],
  };
  const advice = {
    contract: "pm.advisor-advice",
    version: 1,
    role: request.role,
    taskId: request.taskId,
    digest: requestDigest(request),
    summary: "valid",
    items: [],
    unknowns: [],
  };
  const text = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: JSON.stringify(advice),
  });
  await assert.rejects(
    runAdvisor(request, {
      runWorker: async () => ({
        ok: true,
        reason: null,
        text,
        stdoutBytes: MAX + 1,
        stdoutTruncated: true,
        durationMs: 1,
      }),
    }),
    (error) => error?.code === "INVALID_OUTPUT",
  );
});

test("contract documentation describes command truncation fields and advisor invalidation", () => {
  const headless = readFileSync(join(root, "docs", "headless.md"), "utf8");
  const advisor = readFileSync(join(root, "docs", "claude-advisor.md"), "utf8");
  assert.match(headless, /stdoutBytes/u);
  assert.match(headless, /stdoutTruncated/u);
  assert.match(headless, /4\s*MiB/u);
  assert.match(headless, /日志|log file|logfile/iu);
  assert.match(advisor, /截断|truncat/iu);
  assert.match(advisor, /无效|invalid/iu);
});
