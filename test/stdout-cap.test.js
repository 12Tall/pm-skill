process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildRequest, runAdvisor } from "../src/advisor.js";
import { run as runCli } from "../src/headless-cli.js";
import { runJobs } from "../src/headless-jobs.js";
import { runQueue } from "../src/headless-queue.js";
import { runWorker } from "../src/headless.js";

const MAX = 4 * 1024 * 1024;

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "pm-stdout-cap-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function command(cwd, source) {
  return { command: [process.execPath, "-e", source], cwd, timeoutSeconds: 20 };
}

function workerResult(overrides = {}) {
  return {
    ok: true,
    reason: null,
    text: "tail",
    stderr: "",
    exitCode: 0,
    signal: null,
    durationMs: 1,
    model: null,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 0,
    stdoutBytes: MAX + 7,
    stdoutTruncated: true,
    ...overrides,
  };
}

test("runWorker reports exact stdout byte counts at and above the cap", async (t) => {
  const cwd = temporaryDirectory(t);
  const exact = await runWorker(command(cwd, `process.stdout.write(Buffer.alloc(${MAX}, 97))`));
  assert.equal(exact.stdoutBytes, MAX);
  assert.equal(exact.stdoutTruncated, false);
  assert.equal(Buffer.byteLength(exact.text), MAX);

  const over = await runWorker(command(cwd, `process.stdout.write(Buffer.alloc(${MAX + 1}, 98))`));
  assert.equal(over.stdoutBytes, MAX + 1);
  assert.equal(over.stdoutTruncated, true);
  assert.equal(Buffer.byteLength(over.text), MAX);
  assert.equal(over.text[0], "b");
});

test("runWorker keeps a UTF-8-safe tail and writes complete stdout to the log", async (t) => {
  const cwd = temporaryDirectory(t);
  const utf8 = await runWorker(command(
    cwd,
    `process.stdout.write(Buffer.concat([Buffer.from('🙂'), Buffer.alloc(${MAX - 3}, 120)]))`,
  ));
  assert.equal(utf8.stdoutBytes, MAX + 1);
  assert.equal(utf8.stdoutTruncated, true);
  assert.equal(utf8.text, "x".repeat(MAX - 3));
  assert.equal(utf8.text.includes("�"), false);

  const logFile = join(cwd, "full.log");
  const logged = await runWorker(
    command(cwd, `process.stdout.write(Buffer.alloc(${MAX + 1024}, 122))`),
    { logFile },
  );
  assert.equal(logged.stdoutBytes, MAX + 1024);
  assert.equal(Buffer.byteLength(logged.text), MAX);
  assert.equal(statSync(logFile).size, MAX + 1024);
  assert.equal(readFileSync(logFile).subarray(0, 1).toString(), "z");
});

test("public run, jobs, and queue records preserve command stdout metadata", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  mkdirSync(cwd);

  const out = join(base, "run.txt");
  const runOutcome = await runCli([
    "run", "--cwd", cwd, "--out", out, "--",
    process.execPath, "-e", "process.stdout.write('ok')",
  ]);
  assert.equal(runOutcome.result.stdoutBytes, 2);
  assert.equal(runOutcome.result.stdoutTruncated, false);
  assert.equal(readFileSync(out, "utf8"), "ok");

  const jobsOut = join(base, "jobs-out");
  await runJobs(
    { jobs: [{ name: "job", command: [process.execPath, "-e", ""], cwd }] },
    { outDir: jobsOut },
    { runWorker: async () => workerResult() },
  );
  const jobsRecord = JSON.parse(readFileSync(join(jobsOut, "results.jsonl"), "utf8"));
  assert.equal(jobsRecord.stdoutBytes, MAX + 7);
  assert.equal(jobsRecord.stdoutTruncated, true);
  assert.equal(readFileSync(join(jobsOut, "round-1", "job.txt"), "utf8"), "tail");

  const queueDir = join(base, "queue");
  await runQueue(
    {
      dir: queueDir,
      jobs: { jobs: [{ name: "queued", command: [process.execPath, "-e", ""], cwd, writes: [] }] },
      exitWhenIdle: true,
    },
    { runWorker: async () => workerResult() },
  );
  const state = JSON.parse(readFileSync(join(queueDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].result.stdoutBytes, MAX + 7);
  assert.equal(state.jobs[0].result.stdoutTruncated, true);
  assert.equal(readFileSync(state.jobs[0].out, "utf8"), "tail");
});

test("jobs and queue command failures before launch persist zero stdout metadata", async (t) => {
  const base = temporaryDirectory(t);
  const cwd = join(base, "work");
  mkdirSync(cwd);
  const jobs = {
    jobs: [{
      name: "unreadable",
      command: [process.execPath, "-e", ""],
      cwd,
      promptFile: join(base, "missing.txt"),
    }],
  };

  const jobsOut = join(base, "jobs-failure");
  await runJobs(jobs, { outDir: jobsOut });
  const jobsRecord = JSON.parse(readFileSync(join(jobsOut, "results.jsonl"), "utf8"));
  assert.equal(jobsRecord.reason, "prompt_unreadable");
  assert.equal(jobsRecord.stdoutBytes, 0);
  assert.equal(jobsRecord.stdoutTruncated, false);

  const queueDir = join(base, "queue-failure");
  await runQueue({ dir: queueDir, jobs, exitWhenIdle: true });
  const state = JSON.parse(readFileSync(join(queueDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].result.reason, "prompt_unreadable");
  assert.equal(state.jobs[0].result.stdoutBytes, 0);
  assert.equal(state.jobs[0].result.stdoutTruncated, false);
});

test("pi runWorker results do not gain command stdout metadata", async (t) => {
  const cwd = temporaryDirectory(t);
  const records = [
    { type: "agent_start" },
    {
      type: "message_end",
      message: {
        role: "assistant",
        provider: "fake",
        model: "model",
        stopReason: "stop",
        content: [{ type: "text", text: "answer" }],
        usage: {},
      },
    },
    { type: "agent_settled", aborted: false },
  ];
  const result = await runWorker(
    {
      cli: "pi",
      model: "fake/model",
      mode: "read-only",
      cwd,
      prompt: "test",
      timeoutSeconds: 10,
      sandbox: "none",
    },
    {
      launch: () => ({
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify(records.map(JSON.stringify).join("\n") + "\n")})`],
      }),
    },
  );
  assert.equal(result.ok, true);
  assert.equal(Object.hasOwn(result, "stdoutBytes"), false);
  assert.equal(Object.hasOwn(result, "stdoutTruncated"), false);
});

test("advisor rejects a successful but truncated command result", async (t) => {
  const directory = temporaryDirectory(t);
  const request = buildRequest({
    directory,
    request: {
      contract: "pm.advisor-request",
      version: 1,
      role: "reviewer",
      taskId: "T-081",
      model: "claude-test[1]",
      maxBudgetUsd: 1,
      goal: "Review",
      criteria: ["Output is valid"],
      files: [],
    },
  });
  await assert.rejects(
    runAdvisor(request, {
      runWorker: async () => workerResult({ text: "not parsed" }),
    }),
    (error) => error?.code === "INVALID_OUTPUT",
  );
});
