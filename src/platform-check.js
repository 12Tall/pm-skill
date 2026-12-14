import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { analyzePlatformRisk, parsePlatforms, readPlatformRiskConfig } from "./platform-risk.js";

const DESKTOP_OS = new Set(["ubuntu", "windows", "macos"]);
const RESULT_OS = new Set([...DESKTOP_OS, "android"]);
const NODE_VERSIONS = ["22.13.0", "26.13.1"];
const TEST_PATTERN = /^test\/[A-Za-z0-9._/-]+\.test\.js$/u;
const PLATFORM_NAME = { ubuntu: "linux", windows: "windows", macos: "macos" };
const RUNNER_NAME = { ubuntu: "ubuntu-24.04", windows: "windows-latest", macos: "macos-latest" };

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  throw failure("INVALID_ARGUMENT", message);
}

export function parseTests(value) {
  // 数组与字符串走同一校验（数量1–50、路径格式）；空集合不能进入判定。
  if (Array.isArray(value)) {
    if (value.some((item) => typeof item !== "string")) invalid("用例必须是字符串");
    value = value.join(" ");
  }
  if (typeof value !== "string") invalid("--tests需要一个值");
  const tests = value.trim() === "" ? [] : value.trim().split(/\s+/u);
  if (tests.length < 1 || tests.length > 50) invalid("用例数量必须为1至50");
  for (const test of tests) {
    if (!TEST_PATTERN.test(test) || test.includes("..")) invalid(`无效用例：${test}`);
  }
  return [...new Set(tests)];
}

function defaultExecute(command, args, options) {
  return spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
    windowsHide: true,
    ...options,
  });
}

function run(execute, command, args, options, message) {
  const result = execute(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
    windowsHide: true,
    ...options,
  });
  if (result?.error?.code === "ENOENT") throw failure("COMMAND_MISSING", `缺少命令：${command}`);
  if (result?.error) throw failure("COMMAND_FAILED", `${message}：${result.error.message}`);
  if (result?.status !== 0) {
    const detail = String(result?.stderr ?? "").trim();
    throw failure("COMMAND_FAILED", detail || message);
  }
  return String(result.stdout ?? "").trim();
}

function git(execute, project, args, message) {
  return run(execute, "git", ["-C", project, ...args], {}, message);
}

function currentBranch(execute, project) {
  const result = execute("git", ["-C", project, "symbolic-ref", "--quiet", "--short", "HEAD"], {
    encoding: "utf8", shell: false, windowsHide: true,
  });
  if (result?.error?.code === "ENOENT") throw failure("COMMAND_MISSING", "缺少命令：git");
  if (result?.status === 1) return null;
  if (result?.error || result?.status !== 0) throw failure("COMMAND_FAILED", "无法读取当前分支");
  return String(result.stdout ?? "").trim();
}

function defaultBranch(execute, project) {
  const remote = execute("git", ["-C", project, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], {
    encoding: "utf8", shell: false, windowsHide: true,
  });
  if (!remote?.error && remote?.status === 0) {
    const value = String(remote.stdout ?? "").trim();
    return value.startsWith("origin/") ? value.slice("origin/".length) : value;
  }
  // 本地没有origin/HEAD时直接问origin（不经gh，避免GH_REPO等指向别的仓库）；
  // 仍不知道就返回null，由调用方拒绝（不按main/master猜测）。
  const listed = execute("git", ["-C", project, "ls-remote", "--symref", "origin", "HEAD"], {
    encoding: "utf8", shell: false, windowsHide: true,
  });
  if (!listed?.error && listed?.status === 0) {
    for (const line of String(listed.stdout ?? "").split(/\r?\n/u)) {
      const found = /^ref: refs\/heads\/(\S+)\tHEAD$/u.exec(line);
      if (found) return found[1];
    }
  }
  return null;
}

// 把origin地址解析为gh -R可用的HOST/OWNER/REPO；无法解析返回null（调用方拒绝）。
export function parseOriginRepo(origin) {
  const value = String(origin ?? "").trim();
  const patterns = [
    /^https?:\/\/(?:[^@/\s]+@)?([A-Za-z0-9.-]+)(?::\d+)?\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/u,
    /^ssh:\/\/(?:[^@/\s]+@)?([A-Za-z0-9.-]+)(?::\d+)?\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/u,
    /^(?:[^@/\s:]+@)?([A-Za-z0-9.-]+):([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/u,
  ];
  for (const pattern of patterns) {
    const found = pattern.exec(value);
    if (!found) continue;
    const [, host, owner, name] = found;
    if ([owner, name].some((part) => part === "." || part === ".." || part.startsWith("-"))) return null;
    return `${host.toLowerCase()}/${owner}/${name}`;
  }
  return null;
}

// 从gh workflow run的输出中取本次运行；链接须属于同一仓库（大小写不敏感）。
function dispatchedRun(output, repo) {
  const pattern = /https:\/\/([A-Za-z0-9.-]+)\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/actions\/runs\/(\d+)/gu;
  for (const found of output.matchAll(pattern)) {
    if (`${found[1]}/${found[2]}/${found[3]}`.toLowerCase() === repo.toLowerCase()) {
      // 安全整数内返回数字；更大的ID原样保留字符串，避免精度丢失后查询到别的运行。
      const id = Number(found[4]);
      return { runId: Number.isSafeInteger(id) ? id : found[4], url: found[0] };
    }
  }
  return null;
}

function validateBranch(branch) {
  if (typeof branch !== "string" || branch === "" || branch.startsWith("-")
    || /[\s\u0000-\u001f~^:?*[\\]/u.test(branch) || branch.includes("..")
    || branch.includes("@{") || branch.includes("//") || branch.startsWith("/")
    || branch.endsWith("/") || branch.endsWith(".") || branch.endsWith(".lock")) {
    invalid("无效分支名");
  }
  return branch;
}

function validateWorkflow(workflow) {
  if (typeof workflow !== "string" || !/^[A-Za-z0-9._/-]+$/u.test(workflow)
    || workflow.includes("..") || workflow.startsWith("-") || workflow.startsWith("/")) {
    invalid("无效工作流名");
  }
  return workflow;
}

function commandRows(branch, os, tests, workflow) {
  validateBranch(branch);
  validateWorkflow(workflow);
  const joined = tests.join(" ");
  const push = ["git", "push", "origin", branch];
  const dispatch = [
    "gh", "workflow", "run", workflow,
    "--ref", branch,
    "-f", "tier=targeted",
    "-f", `targeted_os=${os}`,
    "-f", `targeted_tests=${joined}`,
  ];
  return {
    push,
    dispatch,
    display: [
      `git push origin ${branch}`,
      `gh workflow run ${workflow} --ref ${branch} -f tier=targeted -f targeted_os=${os} -f targeted_tests="${joined}"`,
    ],
  };
}

export function planPlatformCheck(options, dependencies = {}) {
  const execute = dependencies.execute ?? defaultExecute;
  const project = resolve(options.project);
  const config = readPlatformRiskConfig(options.configFile ?? null, { cwd: project });
  const risk = analyzePlatformRisk({
    project,
    base: options.base,
    platforms: Array.isArray(options.platforms) ? options.platforms : parsePlatforms(options.platforms),
    config,
  });
  const branch = currentBranch(execute, project);
  const main = defaultBranch(execute, project);
  const byPlatform = {};
  for (const [platform, row] of Object.entries(risk.byPlatform)) {
    if (row.status !== "needs-remote") {
      byPlatform[platform] = row;
      continue;
    }
    const os = platform === "linux" ? "ubuntu" : platform;
    if (main === null) {
      byPlatform[platform] = { ...row, status: "blocked", reason: "无法确定默认分支，拒绝推送" };
      continue;
    }
    if (branch === null || branch === main) {
      byPlatform[platform] = { ...row, status: "blocked", reason: "定向测试需在任务分支" };
      continue;
    }
    const commands = commandRows(branch, os, row.tests, options.workflow ?? "ci-matrix.yml");
    byPlatform[platform] = { ...row, branch, commands: commands.display };
  }
  return { ...risk, branch, defaultBranch: main, byPlatform };
}

function requestMetadata(options, execute, project) {
  const selected = options.branch ?? currentBranch(execute, project);
  if (selected === null) throw failure("INVALID_STATE", "定向测试需在任务分支");
  const branch = validateBranch(selected);
  const main = defaultBranch(execute, project);
  if (main === null) throw failure("INVALID_STATE", "无法确定默认分支，拒绝推送");
  if (branch === main) throw failure("INVALID_STATE", "定向测试需在任务分支");
  return { branch, main };
}

function ghJson(execute, args, options, message) {
  const text = run(execute, "gh", args, options, message);
  try {
    return JSON.parse(text || "null");
  } catch {
    throw failure("INVALID_RESPONSE", `${message}：返回的JSON无效`);
  }
}

export function requestPlatformCheck(options, dependencies = {}) {
  if (!DESKTOP_OS.has(options.os)) invalid("--os只允许ubuntu、windows、macos");
  const tests = parseTests(options.tests);
  const project = resolve(options.project);
  const workflow = options.workflow ?? "ci-matrix.yml";
  const execute = dependencies.execute ?? defaultExecute;
  if (!options.execute && options.branch !== undefined) {
    const commands = commandRows(options.branch, options.os, tests, workflow);
    return { execute: false, branch: options.branch, os: options.os, tests, commands: commands.display };
  }
  const { branch } = requestMetadata(options, execute, project);
  const commands = commandRows(branch, options.os, tests, workflow);
  if (!options.execute) return { execute: false, branch, os: options.os, tests, commands: commands.display };

  const origin = git(execute, project, ["remote", "get-url", "origin"], "无法读取origin地址");
  const repo = parseOriginRepo(origin);
  if (repo === null) throw failure("INVALID_STATE", "无法从origin解析仓库，拒绝推送");
  const sha = git(execute, project, ["rev-parse", "--verify", "--end-of-options", `${branch}^{commit}`], "无法读取分支提交");
  // 远端写入前先报告目标（origin、仓库、分支、提交），推送失败时也已可见。
  dependencies.log?.({ event: "push-target", origin, repo, branch, sha });
  run(execute, "git", ["-C", project, ...commands.push.slice(1)], {}, "推送任务分支失败");
  // gh用-R绑定origin的仓库（不受GH_REPO等影响）；本次运行只认gh返回的运行链接，不从列表猜测。
  const dispatched = execute("gh", [...commands.dispatch.slice(1, 4), "-R", repo, ...commands.dispatch.slice(4)], {
    cwd: project, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: false, windowsHide: true,
  });
  if (dispatched?.error?.code === "ENOENT") throw failure("COMMAND_MISSING", "缺少命令：gh");
  if (dispatched?.error || dispatched?.status !== 0) {
    const detail = String(dispatched?.stderr ?? "").trim();
    throw failure("COMMAND_FAILED", detail || "触发GitHub Actions失败；请确认gh已登录");
  }
  const found = dispatchedRun(`${dispatched.stdout ?? ""}\n${dispatched.stderr ?? ""}`, repo);
  return {
    branch, sha, origin, repo, os: options.os, tests,
    runId: found?.runId ?? null,
    url: found?.url ?? null,
    ...(found ? {} : { reason: "gh未返回本次运行链接，无法确认是哪次运行；请在Actions页面核对后用result --run" }),
  };
}

function readCapabilities(file) {
  if (file === undefined || file === null) return [];
  const path = isAbsolute(file) ? file : resolve(file);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    invalid(`无法读取能力清单：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed?.features)) invalid("能力清单必须包含features数组");
  return parsed.features.map((feature) => {
    if (typeof feature?.id !== "string" || typeof feature.description !== "string"
      || typeof feature.skipReason !== "string" || feature.platforms === null
      || typeof feature.platforms !== "object") invalid("能力清单条目无效");
    let pattern;
    try { pattern = new RegExp(feature.skipReason, "u"); } catch { invalid(`无效skipReason：${feature.id}`); }
    return { ...feature, pattern };
  });
}

function artifactFiles(root, output = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) artifactFiles(path, output);
    else if (entry.isFile() && entry.name === "files.json") output.push(path);
  }
  return output;
}

function artifactNode(path, os) {
  const runner = RUNNER_NAME[os];
  const parts = path.split(/[\\/]/u);
  const directory = parts.find((part) => part.startsWith(`triage-${runner}-node-`));
  return directory?.slice(`triage-${runner}-node-`.length) ?? null;
}

function skipDecision(skips, features, platform) {
  const details = skips.map((skip) => {
    const feature = features.find((candidate) => candidate.pattern.test(skip.reason));
    if (feature && feature.platforms?.[platform] === "unsupported") {
      return { ...skip, status: "skipped-allowed", feature: { id: feature.id, description: feature.description } };
    }
    return { ...skip, status: "pending-verification" };
  });
  return {
    status: details.every((item) => item.status === "skipped-allowed")
      ? "skipped-allowed"
      : "pending-verification",
    skips: details,
  };
}

function classifyFile(record, features, platform) {
  if (!record) return { status: "not-executed" };
  if (Number(record.fail) > 0) return { status: "failed", fail: Number(record.fail) };
  if (Array.isArray(record.skip) && record.skip.length > 0) return skipDecision(record.skip, features, platform);
  if (Number(record.pass) >= 1) return { status: "passed", pass: Number(record.pass) };
  return { status: "not-executed" };
}

function carryOver(jobs) {
  const rows = [];
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (job?.conclusion === "failure") rows.push({ job: job.name, conclusion: job.conclusion });
    for (const step of Array.isArray(job?.steps) ? job.steps : []) {
      if (step?.conclusion === "failure") rows.push({ job: job.name, step: step.name, conclusion: step.conclusion });
    }
  }
  return rows;
}

export function resultPlatformCheck(options, dependencies = {}) {
  if (!RESULT_OS.has(options.os)) invalid("--os只允许ubuntu、windows、macos、android");
  const tests = parseTests(options.tests);
  if (options.os === "android") return { verified: false, status: "unverified-no-runner", os: "android", tests };
  if (!/^[1-9][0-9]{0,19}$/u.test(String(options.run ?? ""))) invalid("--run须为运行ID（正整数）");
  const execute = dependencies.execute ?? defaultExecute;
  const project = resolve(options.project);
  const repo = parseOriginRepo(git(execute, project, ["remote", "get-url", "origin"], "无法读取origin地址"));
  if (repo === null) throw failure("INVALID_STATE", "无法从origin解析仓库");
  const view = ghJson(execute, [
    "run", "view", String(options.run), "-R", repo, "--json", "headSha,status,conclusion,url,jobs",
  ], { cwd: project }, "读取工作流运行失败；请确认gh已安装并登录");
  if (view.headSha !== options.sha) {
    return { verified: false, status: "sha-mismatch", reason: "证据SHA不符", expectedSha: options.sha, actualSha: view.headSha, url: view.url };
  }
  if (view.status !== "completed") {
    return { verified: false, status: "incomplete", reason: "未完成", url: view.url };
  }
  if (view.conclusion === "cancelled") {
    return { verified: false, status: "cancelled", reason: "已取消", carryOver: carryOver(view.jobs), url: view.url };
  }

  const directory = mkdtempSync(join(tmpdir(), "platform-check-"));
  try {
    run(execute, "gh", ["run", "download", String(options.run), "-R", repo, "-D", directory], { cwd: project }, "下载工作流证据失败；请确认gh已登录");
    const evidence = new Map();
    for (const file of artifactFiles(directory)) {
      const node = artifactNode(file, options.os);
      if (!NODE_VERSIONS.includes(node)) continue;
      let parsed;
      try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch { throw failure("INVALID_EVIDENCE", `无法读取证据：${file}`); }
      evidence.set(node, parsed?.files ?? {});
    }
    const features = readCapabilities(options.capabilities);
    const platform = PLATFORM_NAME[options.os];
    const results = {};
    for (const test of tests) {
      results[test] = {};
      for (const node of NODE_VERSIONS) {
        results[test][node] = classifyFile(evidence.get(node)?.[test], features, platform);
      }
    }
    const acceptable = new Set(["passed", "skipped-allowed"]);
    const verified = tests.every((test) => NODE_VERSIONS.every((node) => acceptable.has(results[test][node].status)));
    return { verified, status: verified ? "verified" : "pending-verification", os: options.os, tests: results, url: view.url };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
