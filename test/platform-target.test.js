import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runPlatformCheckCli } from "../src/platform-check-cli.js";
import { listTargets, readTargetConfig, requestTargets, resultTarget } from "../src/platform-target.js";
import { requestPlatformCheck } from "../src/platform-check.js";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const TARGETS = {
  "windows-x64": { os: "windows", arch: "x64", workflow: "windows-target.yml", artifact: "windows-x64-report", report: "pm-platform-report.json" },
  "linux-aarch64": { os: "linux", arch: "aarch64", workflow: "aarch64-target.yml", artifact: "linux-aarch64-report", report: "pm-platform-report.json", inputs: { mode: "user" } },
};

function project(t, targets = TARGETS) {
  const directory = mkdtempSync(join(tmpdir(), "platform-target-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, ".github"));
  writeFileSync(join(directory, ".github", "pm-platform-targets.json"), JSON.stringify({ version: 1, targets }));
  return directory;
}

function ok(stdout = "") {
  return { status: 0, stdout, stderr: "" };
}

// 记录全部调用；按命令文本返回预设结果。
function executor(routes) {
  const calls = [];
  const execute = (command, args, options) => {
    calls.push([command, ...args]);
    const text = [command, ...args].join(" ");
    for (const [pattern, reply] of routes) {
      if (text.includes(pattern)) return typeof reply === "function" ? reply(args, options) : reply;
    }
    return { status: 1, stdout: "", stderr: `unexpected: ${text}` };
  };
  return { execute, calls };
}

const BRANCH_ROUTES = [
  ["symbolic-ref --quiet --short HEAD", ok("platform/windows\n")],
  ["refs/remotes/origin/HEAD", ok("origin/master\n")],
  ["remote get-url origin", ok("https://github.com/owner/repo.git\n")],
  ["rev-parse --verify", ok(`${SHA}\n`)],
  ["push origin refs/heads/platform/windows:refs/heads/platform/windows", ok()],
];

function report(target, cases, sha = SHA) {
  return { format: "pm-platform-report/v1", target, sha, cases };
}

function download(body) {
  return (args) => {
    const directory = args[args.indexOf("-D") + 1];
    if (body !== undefined) writeFileSync(join(directory, "pm-platform-report.json"), typeof body === "string" ? body : JSON.stringify(body));
    return ok();
  };
}

function runView(view) {
  return ok(JSON.stringify({ headSha: SHA, status: "completed", conclusion: "success", url: "https://github.com/owner/repo/actions/runs/7", jobs: [], ...view }));
}

test("T1 配置校验：未知键、重名artifact、非法os与目录外路径都拒绝", (t) => {
  const bad = [
    { "x": { ...TARGETS["windows-x64"], extra: 1 } },
    { a: TARGETS["windows-x64"], b: { ...TARGETS["linux-aarch64"], artifact: "windows-x64-report" } },
    { a: { ...TARGETS["windows-x64"], os: "dos" } },
    { "Bad_Name": TARGETS["windows-x64"] },
    { a: { ...TARGETS["windows-x64"], workflow: "../x.yml" } },
    { a: { ...TARGETS["windows-x64"], inputs: { "bad key": "v" } } },
  ];
  for (const targets of bad) {
    assert.throws(() => readTargetConfig(project(t, targets)), { code: "INVALID_ARGUMENT" }, JSON.stringify(targets));
  }
  const directory = project(t);
  assert.throws(() => readTargetConfig(directory, "../outside.json"), /须位于项目内/u);
  assert.deepEqual(listTargets({ project: directory }).targets.map((row) => `${row.id}:${row.os}/${row.arch}`), [
    "windows-x64:windows/x64", "linux-aarch64:linux/aarch64",
  ]);
});

test("T2 未加--execute只列命令；all展开全部目标并带inputs", (t) => {
  const directory = project(t);
  const { execute, calls } = executor([]);
  const planned = requestTargets({ project: directory, targets: "all", branch: "platform/windows" }, { execute });
  assert.equal(planned.execute, false);
  assert.deepEqual(planned.commands, [
    "git push origin platform/windows",
    "gh workflow run windows-target.yml --ref platform/windows",
    "gh workflow run aarch64-target.yml --ref platform/windows -f mode=user",
  ]);
  assert.deepEqual(calls, []);
  assert.throws(() => requestTargets({ project: directory, targets: "macos-x64", branch: "b" }, { execute }), /未配置的目标/u);
});

test("T3 拒绝推送默认分支", (t) => {
  const directory = project(t);
  const { execute, calls } = executor([
    ["symbolic-ref --quiet --short HEAD", ok("master\n")],
    ["refs/remotes/origin/HEAD", ok("origin/master\n")],
  ]);
  assert.throws(() => requestTargets({ project: directory, targets: "all", execute: true }, { execute }), /不推默认分支/u);
  assert.equal(calls.some((call) => call.includes("push")), false);
});

test("T4 执行：先报告目标再推送一次，逐目标用-R触发，一个失败不影响其余", (t) => {
  const directory = project(t);
  const events = [];
  const { execute, calls } = executor([
    ...BRANCH_ROUTES,
    ["workflow run windows-target.yml", ok("https://github.com/owner/repo/actions/runs/11\n")],
    ["workflow run aarch64-target.yml", { status: 1, stdout: "", stderr: "HTTP 422: no workflow_dispatch" }],
  ]);
  const result = requestTargets({ project: directory, targets: "windows-x64,linux-aarch64", execute: true }, { execute, log: (event) => events.push(event) });
  assert.deepEqual(events, [{ event: "push-target", origin: "https://github.com/owner/repo.git", repo: "github.com/owner/repo", branch: "platform/windows", sha: SHA }]);
  assert.equal(calls.filter((call) => call.includes("push")).length, 1);
  const dispatches = calls.filter((call) => call[0] === "gh");
  assert.deepEqual(dispatches[0], ["gh", "workflow", "run", "windows-target.yml", "-R", "github.com/owner/repo", "--ref", "platform/windows"]);
  assert.deepEqual(dispatches[1], ["gh", "workflow", "run", "aarch64-target.yml", "-R", "github.com/owner/repo", "--ref", "platform/windows", "-f", "mode=user"]);
  assert.equal(result.runs[0].runId, 11);
  assert.match(result.runs[0].next, /target-result .*--target windows-x64 --run 11 --sha a{40} --wait/u);
  assert.equal(result.runs[1].runId, null);
  assert.match(result.runs[1].error, /422/u);
});

function resultFor(t, routes, options = {}, dependencies = {}) {
  const directory = project(t);
  const { execute, calls } = executor([["remote get-url origin", ok("git@github.com:owner/repo.git\n")], ...routes]);
  const output = resultTarget({ project: directory, target: "windows-x64", run: "7", sha: SHA, ...options }, { execute, ...dependencies });
  return { output, calls };
}

test("T5 全部passed且SHA、目标相符才verified；只下载该目标的artifact", (t) => {
  const { output, calls } = resultFor(t, [
    ["run view 7", runView({})],
    ["run download 7", download(report("windows-x64", [{ name: "a", status: "passed" }, { name: "b", status: "passed" }]))],
  ]);
  assert.equal(output.verified, true);
  assert.equal(output.status, "verified");
  assert.deepEqual(output.counts, { passed: 2, failed: 0, skipped: 0 });
  const fetched = calls.find((call) => call.includes("download"));
  assert.deepEqual(fetched.slice(0, 8), ["gh", "run", "download", "7", "-R", "github.com/owner/repo", "-n", "windows-x64-report"]);
});

test("T6 用例失败、跳过、报告SHA或目标不符、缺报告都不算通过", (t) => {
  const cases = [
    [[{ name: "a", status: "failed" }], "failed"],
    [[{ name: "a", status: "skipped", reason: "no runner" }], "pending-verification"],
  ];
  for (const [rows, status] of cases) {
    const { output } = resultFor(t, [["run view 7", runView({})], ["run download 7", download(report("windows-x64", rows))]]);
    assert.equal(output.verified, false);
    assert.equal(output.status, status);
  }
  const invalidReports = [
    report("windows-x64", [{ name: "a", status: "passed" }], OTHER),
    report("linux-aarch64", [{ name: "a", status: "passed" }]),
    report("windows-x64", []),
    report("windows-x64", [{ name: "a", status: "passed" }, { name: "a", status: "passed" }]),
    "{not json",
  ];
  for (const body of invalidReports) {
    const { output } = resultFor(t, [["run view 7", runView({})], ["run download 7", download(body)]]);
    assert.equal(output.status, "invalid-report", JSON.stringify(body));
  }
  const missing = resultFor(t, [["run view 7", runView({})], ["run download 7", { status: 1, stdout: "", stderr: "no artifact" }]]);
  assert.equal(missing.output.status, "missing-report");
});

test("T7 运行失败：无报告时报failed并给出失败步骤与日志命令；报告全过也不算通过", (t) => {
  const jobs = [{ name: "native", conclusion: "failure", steps: [{ name: "Verify", conclusion: "failure" }] }];
  const noReport = resultFor(t, [["run view 7", runView({ conclusion: "failure", jobs })], ["run download 7", { status: 1, stdout: "", stderr: "" }]]);
  assert.equal(noReport.output.status, "failed");
  assert.deepEqual(noReport.output.carryOver, [{ job: "native", conclusion: "failure" }, { job: "native", step: "Verify", conclusion: "failure" }]);
  assert.equal(noReport.output.log, "gh run view 7 -R github.com/owner/repo --log-failed");
  const passedReport = resultFor(t, [
    ["run view 7", runView({ conclusion: "failure", jobs })],
    ["run download 7", download(report("windows-x64", [{ name: "a", status: "passed" }]))],
  ]);
  assert.equal(passedReport.output.verified, false);
  assert.equal(passedReport.output.status, "failed");
});

test("T8 SHA不符立即返回不等待；取消与未完成不下载证据", (t) => {
  let slept = 0;
  const mismatch = resultFor(t, [["run view 7", runView({ headSha: OTHER, status: "in_progress" })]], { wait: true }, { sleep: () => { slept += 1; } });
  assert.equal(mismatch.output.status, "sha-mismatch");
  assert.equal(slept, 0);
  const cancelled = resultFor(t, [["run view 7", runView({ conclusion: "cancelled" })]]);
  assert.equal(cancelled.output.status, "cancelled");
  assert.equal(cancelled.calls.some((call) => call.includes("download")), false);
  const running = resultFor(t, [["run view 7", runView({ status: "in_progress", conclusion: null })]]);
  assert.equal(running.output.status, "incomplete");
  assert.equal(running.output.reason, "未完成");
});

test("T9 --wait按间隔轮询到完成；超时报incomplete", (t) => {
  let clock = 0;
  let views = 0;
  const sleeps = [];
  const dependencies = { now: () => clock, sleep: (ms) => { sleeps.push(ms); clock += ms; } };
  const finished = resultFor(t, [
    ["run view 7", () => { views += 1; return runView(views < 3 ? { status: "in_progress", conclusion: null } : {}); }],
    ["run download 7", download(report("windows-x64", [{ name: "a", status: "passed" }]))],
  ], { wait: true, interval: "10", timeout: "100" }, dependencies);
  assert.equal(finished.output.status, "verified");
  assert.deepEqual(sleeps, [10000, 10000]);

  clock = 0;
  sleeps.length = 0;
  const timedOut = resultFor(t, [["run view 7", runView({ status: "queued", conclusion: null })]], { wait: true, interval: "30", timeout: "45" }, dependencies);
  assert.equal(timedOut.output.status, "incomplete");
  assert.equal(timedOut.output.reason, "等待超时，运行未完成");
  assert.deepEqual(sleeps, [30000, 15000]);
  assert.throws(() => resultFor(t, [], { interval: "1" }), /--interval/u);
});

test("T10 CLI：targets列出配置，target-result校验必填与参数", async (t) => {
  const directory = project(t);
  const listed = await runPlatformCheckCli(["targets", "--project", directory]);
  assert.equal(listed.output.config, ".github/pm-platform-targets.json");
  await assert.rejects(runPlatformCheckCli(["target-result", "--project", directory, "--target", "windows-x64", "--run", "7"]), /--sha需要一个值/u);
  await assert.rejects(runPlatformCheckCli(["target-request", "--project", directory, "--os", "windows"]), /未知参数/u);
  await assert.rejects(runPlatformCheckCli(["__proto__", "--project", directory]), /未知命令/u);
});

test("T11 完整引用名、HEAD与@不能绕过默认分支保护；推送用明确的源与目标引用", (t) => {
  const directory = project(t);
  for (const branch of ["refs/heads/master", "HEAD", "@", "heads/master", "refs/remotes/origin/master"]) {
    const { execute, calls } = executor(BRANCH_ROUTES);
    assert.throws(() => requestTargets({ project: directory, targets: "all", branch, execute: true }, { execute }), { code: "INVALID_ARGUMENT" }, branch);
    assert.equal(calls.some((call) => call.includes("push")), false, branch);
  }
  const { execute, calls } = executor([...BRANCH_ROUTES, ["workflow run", ok("https://github.com/owner/repo/actions/runs/3\n")]]);
  requestTargets({ project: directory, targets: "windows-x64", execute: true }, { execute });
  const push = calls.find((call) => call.includes("push"));
  assert.deepEqual(push.slice(-3), ["push", "origin", "refs/heads/platform/windows:refs/heads/platform/windows"]);
  const resolved = calls.find((call) => call.includes("rev-parse"));
  assert.equal(resolved.at(-1), "refs/heads/platform/windows^{commit}");  // 原Node定向档共用同一分支校验，同样拒绝。
  for (const branch of ["refs/heads/master", "HEAD", "@"]) {
    const original = executor(BRANCH_ROUTES);
    assert.throws(() => requestPlatformCheck({ project: directory, os: "windows", tests: "test/a.test.js", branch, execute: true }, { execute: original.execute }), { code: "INVALID_ARGUMENT" }, branch);
    assert.equal(original.calls.some((call) => call.includes("push")), false, branch);
  }
});

test("T12 --config经符号链接指向项目外时拒绝", (t) => {
  const directory = project(t);
  const outside = mkdtempSync(join(tmpdir(), "platform-target-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "targets.json"), JSON.stringify({ version: 1, targets: TARGETS }));
  symlinkSync(join(outside, "targets.json"), join(directory, "linked.json"));
  assert.throws(() => readTargetConfig(directory, "linked.json"), /须位于项目内/u);
});

test("T13 --wait的每次查询带剩余时间作进程超时；查询超时报incomplete", (t) => {
  let clock = 0;
  const timeouts = [];
  const { output } = resultFor(t, [["run view 7", (_args, options) => {
    timeouts.push(options.timeout);
    clock += 20000;
    return timeouts.length < 2 ? runView({ status: "in_progress", conclusion: null }) : { status: null, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) };
  }]], { wait: true, interval: "5", timeout: "30" }, { now: () => clock, sleep: (ms) => { clock += ms; } });
  assert.equal(output.status, "incomplete");
  assert.equal(output.reason, "等待超时，运行未完成");
  assert.deepEqual(timeouts, [30000, 5000]);
});

test("T14 运行成功但有失败用例时也附carryOver与日志命令", (t) => {
  const { output } = resultFor(t, [
    ["run view 7", runView({})],
    ["run download 7", download(report("windows-x64", [{ name: "a", status: "failed" }]))],
  ]);
  assert.equal(output.status, "failed");
  assert.deepEqual(output.carryOver, []);
  assert.equal(output.log, "gh run view 7 -R github.com/owner/repo --log-failed");
});

test("T15 查询超时不超过剩余预算；睡眠耗尽预算后不再查询", (t) => {
  let clock = 0;
  const timeouts = [];
  const dependencies = { now: () => clock, sleep: (ms) => { clock += ms; } };
  const short = resultFor(t, [["run view 7", (_args, options) => { timeouts.push(options.timeout); return runView({ status: "queued", conclusion: null }); }]],
    { wait: true, interval: "5", timeout: "1" }, dependencies);
  assert.equal(short.output.status, "incomplete");
  assert.deepEqual(timeouts, [1000]);
  assert.equal(short.calls.filter((call) => call.includes("view")).length, 1);
});
