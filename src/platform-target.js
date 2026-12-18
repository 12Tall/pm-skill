import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import { internals, parseOriginRepo } from "./platform-check.js";

const { failure, invalid, defaultExecute, run, git, currentBranch, defaultBranch, dispatchedRun,
  validateBranch, validateWorkflow, ghJson, carryOver } = internals;

// 项目自带的CI目标配置：目标=系统+架构+工作流+统一报告。与Node定向档（ci-matrix.yml）互不影响。
export const TARGET_CONFIG = ".github/pm-platform-targets.json";
export const REPORT_FORMAT = "pm-platform-report/v1";

const TARGET_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const TARGET_OS = new Set(["linux", "windows", "macos", "none"]);
const TARGET_ARCH = /^[a-z0-9_]+$/u;
const ARTIFACT = /^[A-Za-z0-9._-]+$/u;
const REPORT_FILE = /^[A-Za-z0-9._-]+\.json$/u;
const INPUT_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const CASE_STATUS = new Set(["passed", "failed", "skipped"]);
const SHA = /^[0-9a-f]{40}$/u;
const RUN_ID = /^[1-9][0-9]{0,19}$/u;
const MOST_TARGETS = 20;
const MOST_CASES = 10000;
const WAIT_DEFAULT = 3600;
const WAIT_MOST = 6 * 3600;
const INTERVAL_DEFAULT = 30;
const INTERVAL_LEAST = 5;

function outside(root, full) {
  const path = relative(root, full);
  return path === "" || path === ".." || path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
    || isAbsolute(path);
}

function insideProject(project, value, name) {
  const full = resolve(project, value);
  if (outside(project, full)) invalid(`${name}须位于项目内`);
  // 词法检查之外再按真实路径核对，免得项目内的符号链接指向项目外。
  let real = null;
  try { real = realpathSync(full); } catch { return full; }
  if (outside(realpathSync(project), real)) invalid(`${name}须位于项目内`);
  return real;
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkTarget(id, row) {
  if (!TARGET_ID.test(id) || id.length > 40) invalid(`无效目标名：${id}`);
  if (!plainObject(row)) invalid(`目标${id}必须是对象`);
  const known = new Set(["os", "arch", "workflow", "artifact", "report", "inputs"]);
  for (const key of Object.keys(row)) if (!known.has(key)) invalid(`目标${id}含未知键：${key}`);
  if (!TARGET_OS.has(row.os)) invalid(`目标${id}的os只允许linux、windows、macos、none`);
  if (typeof row.arch !== "string" || !TARGET_ARCH.test(row.arch)) invalid(`目标${id}的arch无效`);
  try {
    validateWorkflow(row.workflow);
  } catch {
    invalid(`目标${id}的workflow无效`);
  }
  if (typeof row.artifact !== "string" || !ARTIFACT.test(row.artifact)) invalid(`目标${id}的artifact无效`);
  if (typeof row.report !== "string" || !REPORT_FILE.test(row.report)) invalid(`目标${id}的report须为.json文件名`);
  const inputs = row.inputs ?? {};
  if (!plainObject(inputs)) invalid(`目标${id}的inputs必须是对象`);
  for (const [key, value] of Object.entries(inputs)) {
    if (!INPUT_KEY.test(key) || typeof value !== "string" || /[\u0000-\u001f]/u.test(value)) {
      invalid(`目标${id}的inputs.${key}无效`);
    }
  }
  return Object.freeze({
    id, os: row.os, arch: row.arch, workflow: row.workflow, artifact: row.artifact, report: row.report,
    inputs: Object.freeze({ ...inputs }),
  });
}

export function readTargetConfig(project, file = null) {
  const root = resolve(project);
  const path = insideProject(root, file ?? TARGET_CONFIG, "--config");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    invalid(`无法读取目标配置${relative(root, path)}：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!plainObject(parsed) || parsed.version !== 1) invalid("目标配置须为{version:1,targets:{...}}");
  if (!plainObject(parsed.targets)) invalid("目标配置缺少targets对象");
  const ids = Object.keys(parsed.targets);
  if (ids.length < 1 || ids.length > MOST_TARGETS) invalid(`目标数量必须为1至${MOST_TARGETS}`);
  const artifacts = new Set();
  const targets = {};
  for (const id of ids) {
    const target = checkTarget(id, parsed.targets[id]);
    // 同一次运行里报告按artifact名取，重名会读到别的目标。
    if (artifacts.has(target.artifact)) invalid(`artifact重名：${target.artifact}`);
    artifacts.add(target.artifact);
    targets[id] = target;
  }
  return { path: relative(root, path).split("\\").join("/"), targets };
}

function selectTargets(value, config) {
  if (typeof value !== "string" || value.trim() === "") invalid("--targets需要一个值");
  const all = Object.keys(config.targets);
  const names = value.trim() === "all" ? all : value.split(",").map((item) => item.trim()).filter(Boolean);
  if (names.length < 1) invalid("--targets需要一个值");
  for (const name of names) {
    if (!Object.hasOwn(config.targets, name)) invalid(`未配置的目标：${name}；可选：${all.join("、")}`);
  }
  return [...new Set(names)].map((name) => config.targets[name]);
}

function dispatchCommand(target, branch) {
  const inputs = Object.entries(target.inputs).flatMap(([key, value]) => ["-f", `${key}=${value}`]);
  return ["gh", "workflow", "run", target.workflow, "--ref", branch, ...inputs];
}

function display(command) {
  return command.map((part) => (/^[A-Za-z0-9._/=:@%+-]+$/u.test(part) ? part : JSON.stringify(part))).join(" ");
}

export function listTargets(options) {
  const config = readTargetConfig(options.project, options.configFile ?? null);
  return {
    config: config.path,
    targets: Object.values(config.targets).map(({ id, os, arch, workflow, artifact, report }) => ({
      id, os, arch, workflow, artifact, report,
    })),
  };
}

function branchFor(options, execute, project) {
  const selected = options.branch ?? currentBranch(execute, project);
  if (selected === null) throw failure("INVALID_STATE", "目标测试需在任务或平台分支");
  const branch = validateBranch(selected);
  const main = defaultBranch(execute, project);
  if (main === null) throw failure("INVALID_STATE", "无法确定默认分支，拒绝推送");
  if (branch === main) throw failure("INVALID_STATE", "目标测试需在任务或平台分支，不推默认分支");
  return branch;
}

function resultHint(target, runId, sha) {
  return `node src/platform-check-cli.js target-result --project ROOT --target ${target} --run ${runId ?? "ID"} --sha ${sha ?? "SHA"} --wait`;
}

export function requestTargets(options, dependencies = {}) {
  const project = resolve(options.project);
  const execute = dependencies.execute ?? defaultExecute;
  const config = readTargetConfig(project, options.configFile ?? null);
  const targets = selectTargets(options.targets, config);
  if (!options.execute && options.branch !== undefined) {
    const branch = validateBranch(options.branch);
    return {
      execute: false, branch,
      commands: [`git push origin ${branch}`, ...targets.map((target) => display(dispatchCommand(target, branch)))],
    };
  }
  const branch = branchFor(options, execute, project);
  const commands = targets.map((target) => dispatchCommand(target, branch));
  if (!options.execute) {
    return { execute: false, branch, commands: [`git push origin ${branch}`, ...commands.map(display)] };
  }

  const origin = git(execute, project, ["remote", "get-url", "origin"], "无法读取origin地址");
  const repo = parseOriginRepo(origin);
  if (repo === null) throw failure("INVALID_STATE", "无法从origin解析仓库，拒绝推送");
  const ref = `refs/heads/${branch}`;
  const sha = git(execute, project, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], "无法读取分支提交");
  dependencies.log?.({ event: "push-target", origin, repo, branch, sha });
  run(execute, "git", ["-C", project, "push", "origin", `${ref}:${ref}`], {}, "推送分支失败");
  // 各目标分别触发、互不取消；一个失败不影响其余，逐目标报告。
  const runs = targets.map((target, index) => {
    const command = commands[index];
    const dispatched = execute("gh", [...command.slice(1, 4), "-R", repo, ...command.slice(4)], {
      cwd: project, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: false, windowsHide: true,
    });
    if (dispatched?.error?.code === "ENOENT") throw failure("COMMAND_MISSING", "缺少命令：gh");
    if (dispatched?.error || dispatched?.status !== 0) {
      const detail = String(dispatched?.stderr ?? "").trim();
      return { target: target.id, runId: null, url: null, error: detail || "触发GitHub Actions失败；请确认gh已登录" };
    }
    const found = dispatchedRun(`${dispatched.stdout ?? ""}\n${dispatched.stderr ?? ""}`, repo);
    return {
      target: target.id,
      runId: found?.runId ?? null,
      url: found?.url ?? null,
      next: resultHint(target.id, found?.runId, sha),
      ...(found ? {} : { reason: "gh未返回本次运行链接，无法确认是哪次运行；请在Actions页面核对后用target-result --run" }),
    };
  });
  return { execute: true, branch, sha, origin, repo, runs };
}

function seconds(value, fallback, least, most, name) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < least || number > most) invalid(`${name}须为${least}至${most}的整数秒`);
  return number;
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function checkReport(report, target, sha) {
  if (!plainObject(report) || report.format !== REPORT_FORMAT) return `报告format须为${REPORT_FORMAT}`;
  if (report.target !== target.id) return `报告目标为${String(report.target)}，不是${target.id}`;
  if (report.sha !== sha) return "报告SHA与请求SHA不符";
  if (!Array.isArray(report.cases) || report.cases.length < 1 || report.cases.length > MOST_CASES) {
    return `报告cases须为1至${MOST_CASES}项`;
  }
  const names = new Set();
  for (const row of report.cases) {
    if (!plainObject(row) || typeof row.name !== "string" || row.name === "" || !CASE_STATUS.has(row.status)) {
      return "报告用例须含name与status（passed、failed、skipped）";
    }
    if (names.has(row.name)) return `报告用例重名：${row.name}`;
    names.add(row.name);
  }
  return null;
}

function readReport(execute, project, repo, runId, target) {
  const directory = mkdtempSync(join(tmpdir(), "platform-target-"));
  try {
    const downloaded = execute("gh", ["run", "download", String(runId), "-R", repo, "-n", target.artifact, "-D", directory], {
      cwd: project, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: false, windowsHide: true,
    });
    if (downloaded?.error?.code === "ENOENT") throw failure("COMMAND_MISSING", "缺少命令：gh");
    if (downloaded?.error || downloaded?.status !== 0) return { missing: true };
    const path = join(directory, target.report);
    let size;
    try { size = statSync(path).size; } catch { return { missing: true }; }
    if (size > 16 * 1024 * 1024) return { invalid: "报告超过16 MiB" };
    try {
      return { report: JSON.parse(readFileSync(path, "utf8")) };
    } catch {
      return { invalid: "报告不是有效JSON" };
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function resultTarget(options, dependencies = {}) {
  const project = resolve(options.project);
  const execute = dependencies.execute ?? defaultExecute;
  const sleep = dependencies.sleep ?? sleepSync;
  const now = dependencies.now ?? Date.now;
  const config = readTargetConfig(project, options.configFile ?? null);
  if (typeof options.target !== "string" || !Object.hasOwn(config.targets, options.target)) {
    invalid(`未配置的目标：${String(options.target ?? "")}`);
  }
  const target = config.targets[options.target];
  if (!RUN_ID.test(String(options.run ?? ""))) invalid("--run须为运行ID（正整数）");
  if (!SHA.test(String(options.sha ?? ""))) invalid("--sha须为40位小写SHA");
  const timeout = seconds(options.timeout, WAIT_DEFAULT, 1, WAIT_MOST, "--timeout");
  const interval = seconds(options.interval, INTERVAL_DEFAULT, INTERVAL_LEAST, WAIT_MOST, "--interval");
  const repo = parseOriginRepo(git(execute, project, ["remote", "get-url", "origin"], "无法读取origin地址"));
  if (repo === null) throw failure("INVALID_STATE", "无法从origin解析仓库");

  const base = { target: target.id, os: target.os, arch: target.arch, run: String(options.run), sha: options.sha };
  const deadline = now() + timeout * 1000;
  // 每次查询以剩余时间为进程超时（不设下限）；查询超时返回null，按未完成处理。
  const view = () => {
    const args = ["run", "view", String(options.run), "-R", repo, "--json", "headSha,status,conclusion,url,jobs"];
    const limit = Math.max(1, deadline - now());
    const result = execute("gh", args, {
      cwd: project, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: false, windowsHide: true, timeout: limit,
    });
    if (result?.error?.code === "ETIMEDOUT") return null;
    return ghJson(() => result, args, {}, "读取工作流运行失败；请确认gh已安装并登录");
  };
  let current = view();
  let spent = false;
  // 先核对SHA再等待：不是本次提交的运行不必等到结束。预算用尽即停，不再多查一次。
  while (options.wait === true && current !== null && current.headSha === options.sha && current.status !== "completed") {
    if (now() >= deadline) { spent = true; break; }
    sleep(Math.min(interval * 1000, deadline - now()));
    if (now() >= deadline) { spent = true; break; }
    current = view();
  }
  if (current === null || spent) {
    return { ...base, verified: false, status: "incomplete", reason: options.wait === true ? "等待超时，运行未完成" : "查询运行超时", url: current?.url ?? null };
  }
  const url = current.url ?? null;
  if (current.headSha !== options.sha) {
    return { ...base, verified: false, status: "sha-mismatch", reason: "运行SHA与请求SHA不符", actualSha: current.headSha ?? null, url };
  }
  if (current.status !== "completed") {
    return { ...base, verified: false, status: "incomplete", reason: options.wait === true ? "等待超时，运行未完成" : "未完成", url };
  }
  if (current.conclusion === "cancelled") {
    return { ...base, verified: false, status: "cancelled", reason: "已取消", carryOver: carryOver(current.jobs), url };
  }
  const logHint = `gh run view ${options.run} -R ${repo} --log-failed`;
  const jobFailed = current.conclusion !== "success";
  const read = readReport(execute, project, repo, options.run, target);
  if (read.missing || read.invalid) {
    return {
      ...base, verified: false,
      status: jobFailed ? "failed" : read.missing ? "missing-report" : "invalid-report",
      reason: jobFailed ? `运行结论为${current.conclusion}` : read.invalid ?? `运行成功但没有报告${target.artifact}/${target.report}`,
      carryOver: carryOver(current.jobs), url, ...(jobFailed ? { log: logHint } : {}),
    };
  }
  const problem = checkReport(read.report, target, options.sha);
  if (problem !== null) {
    return { ...base, verified: false, status: "invalid-report", reason: problem, carryOver: carryOver(current.jobs), url };
  }
  const cases = read.report.cases;
  const failed = cases.filter((row) => row.status === "failed").map((row) => row.name);
  const skipped = cases.filter((row) => row.status === "skipped")
    .map((row) => ({ name: row.name, reason: typeof row.reason === "string" ? row.reason : "" }));
  const counts = { passed: cases.length - failed.length - skipped.length, failed: failed.length, skipped: skipped.length };
  // 运行失败而报告全过也不算通过：报告之后的步骤（如上传其它证据）也是验收的一部分。
  const status = failed.length > 0 || jobFailed ? "failed" : skipped.length > 0 ? "pending-verification" : "verified";
  return {
    ...base,
    verified: status === "verified",
    status,
    counts,
    ...(failed.length > 0 ? { failed } : {}),
    ...(skipped.length > 0 ? { skipped } : {}),
    ...(jobFailed ? { reason: `运行结论为${current.conclusion}` } : {}),
    ...(status === "failed" ? { carryOver: carryOver(current.jobs), log: logHint } : {}),
    url,
  };
}
