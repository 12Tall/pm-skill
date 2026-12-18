import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { platform as hostPlatform, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import { scanJavaScriptLexical } from "./js-lexical.js";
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
  // 只收短分支名：refs/…、heads/…、HEAD、@会被git解析成别的引用，绕过“不推默认分支”的字符串比较。
  if (branch === "HEAD" || branch === "@" || /^(?:refs|heads|remotes|tags)\//u.test(branch)) {
    invalid("分支名须为短名，不接受完整引用名、HEAD或@");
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
    // 仅供测试固定本机平台；默认取process.platform。
    ...(dependencies.processPlatform === undefined ? {} : { processPlatform: dependencies.processPlatform }),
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
    const hasTestFile = Object.hasOwn(feature, "testFile");
    const hasTestName = Object.hasOwn(feature, "testName");
    if (hasTestFile !== hasTestName || (hasTestFile
      && (typeof feature.testFile !== "string" || feature.testFile.trim() === ""
        || typeof feature.testName !== "string" || feature.testName.trim() === ""))) {
      invalid("能力清单的testFile与testName须成对提供非空字符串");
    }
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

function skipDecision(skips, features, platform, testFile) {
  const details = skips.map((skip) => {
    const feature = features.find((candidate) => typeof skip?.reason === "string"
      && candidate.pattern.test(skip.reason)
      && (candidate.testFile === undefined
        || (candidate.testFile === testFile && candidate.testName === skip.name)));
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

function classifyFile(record, features, platform, testFile) {
  if (!record) return { status: "not-executed" };
  // 用例名（旧证据没有passNames等时为undefined，关闭时不接受跳过）。
  const names = { skipNames: (Array.isArray(record.skip) ? record.skip : []).map((skip) => String(skip?.name ?? "")) };
  for (const key of ["passNames", "failNames", "todoNames"]) {
    if (Array.isArray(record[key])) names[key] = record[key].map(String);
  }
  if (Number(record.fail) > 0) return { status: "failed", fail: Number(record.fail), ...names };
  if (Array.isArray(record.skip) && record.skip.length > 0) {
    return { ...skipDecision(record.skip, features, platform, testFile), pass: Number(record.pass) || 0, ...names };
  }
  if (Number(record.pass) >= 1) return { status: "passed", pass: Number(record.pass), ...names };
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
        results[test][node] = classifyFile(evidence.get(node)?.[test], features, platform, test);
      }
    }
    const acceptable = new Set(["passed", "skipped-allowed"]);
    const verified = tests.every((test) => NODE_VERSIONS.every((node) => acceptable.has(results[test][node].status)));
    return { verified, status: verified ? "verified" : "pending-verification", os: options.os, tests: results, url: view.url };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const CLOSE_OS = new Set(["ubuntu", "windows", "macos"]);
const JS_FILE = /\.(?:[cm]?js|jsx)$/iu;
const PROSE_FILE = /\.(?:md|markdown|txt|rst|adoc|html?)$/iu;
const SHA_PATTERN = /^[0-9a-f]{40}$/u;

function requiredText(value, name) {
  if (typeof value !== "string" || value.trim() === "") invalid(`${name}需要一个值`);
  return value.trim();
}

function positiveRevision(value) {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(number) || number < 1) invalid("--expected-revision须为正整数");
  return number;
}

function exactSha(value, name) {
  if (!SHA_PATTERN.test(String(value ?? ""))) invalid(`${name}须为40位小写SHA`);
  return String(value);
}

function oneTest(value) {
  const tests = parseTests(value);
  if (tests.length !== 1) invalid("--test只允许一个用例路径");
  return tests[0];
}

function desktopOs(value, name = "--platform") {
  if (!CLOSE_OS.has(value)) invalid(`${name}只允许ubuntu、windows、macos`);
  return value;
}

function reviewById(store, id) {
  const review = store.reviews().find((item) => item.id === id);
  if (!review) throw failure("NOT_FOUND", "review was not found");
  return review;
}

function applyReview(store, expectedRevision, actor, reason, change) {
  return store.apply({
    expectedRevision: positiveRevision(expectedRevision),
    actor: requiredText(actor, "--actor"),
    reason,
    changes: [change],
  });
}

export function attributePlatformFailure(store, options) {
  const test = oneTest(options.test);
  const platform = desktopOs(options.platform);
  const constraintIds = Array.isArray(options.constraintIds) ? options.constraintIds : [];
  const applied = applyReview(
    store,
    options.expectedRevision,
    options.actor,
    "记录跨平台失败归因",
    {
      op: "review.add",
      id: requiredText(options.id, "--id"),
      nodeId: requiredText(options.node, "--node"),
      test,
      assertion: requiredText(options.assertion, "--assertion"),
      classification: requiredText(options.classification, "--classification"),
      decision: requiredText(options.decision, "--decision"),
      platform,
      failureSha: exactSha(options.failureSha, "--failure-sha"),
      evidence: options.runUrl === undefined ? "" : requiredText(options.runUrl, "--run-url"),
      constraintIds,
    },
  );
  return { ...applied, review: reviewById(store, options.id) };
}

const NAME_KEYS = ["passNames", "failNames", "skipNames", "todoNames"];

function hasNames(row) {
  return NAME_KEYS.every((key) => Array.isArray(row?.[key]));
}

function countOf(list, name) {
  return list.filter((item) => item === name).length;
}

// 有跳过时，失败运行里每个失败的用例名须在两次运行中都唯一（否则无法区分），且在修复运行中通过；
// 被跳过的用例（按名计数）不得多于失败运行。这样无论跳过怎样引起，失败用例被跳过都会被发现。
function failedCasesRan(row, before, failing) {
  if (!hasNames(row) || !hasNames(before) || failing.length === 0) return false;
  const all = (value) => NAME_KEYS.flatMap((key) => value[key]);
  const now = all(row);
  const then = all(before);
  const failedStillRun = failing.every((name) => countOf(then, name) === 1
    && countOf(now, name) === 1 && row.passNames.includes(name));
  const noNewSkips = row.skipNames.every((name) => countOf(row.skipNames, name) <= countOf(before.skipNames, name));
  return failedStillRun && noNewSkips;
}

// 原平台须实际跑过。有失败运行的用例名时：passed或只有允许的跳过且有通过，并且失败用例确实运行并通过
// （见failedCasesRan，也能发现被删除、改名或标todo）；没有用例名时只接受严格passed。
// 失败用例名取两个Node版本的并集：只在一个版本失败的用例，在另一版本也须运行并通过。
function failingNames(failureRows) {
  return [...new Set(NODE_VERSIONS.flatMap((node) => failureRows.get(node)?.failNames ?? []))];
}

function strictlyPassed(result, test, expectedOs, failureRows = null) {
  const failing = failureRows === null ? [] : failingNames(failureRows);
  return result?.verified === true && result.os === expectedOs && NODE_VERSIONS.every((node) => {
    const row = result.tests?.[test]?.[node];
    if (failureRows === null) return row?.status === "passed";
    const ran = row?.status === "passed" || (row?.status === "skipped-allowed" && Number(row.pass) > 0);
    const before = failureRows.get(node);
    return ran && before !== undefined && failedCasesRan(row, before, failing);
  });
}

// 从审查证据中的失败运行链接取同一平台、失败SHA的逐Node结果；取不到返回null。
function failureRunRows(options, dependencies, review) {
  const found = /\/actions\/runs\/([1-9][0-9]{0,19})(?=$|[/?#\s；])/u.exec(review.evidence ?? "");
  if (!found) return null;
  const result = remoteVerification(options, dependencies, review, found[1], review.platform, review.failureSha);
  if (result?.os !== review.platform || !result.tests?.[review.test]) return null;
  const rows = new Map();
  for (const node of NODE_VERSIONS) {
    const row = result.tests[review.test][node];
    if (!row || row.status === "not-executed") return null;
    rows.set(node, row);
  }
  return rows;
}

function localOs(platform = hostPlatform()) {
  if (platform === "linux") return "ubuntu";
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return null;
}

function gitResult(execute, project, args) {
  const result = execute("git", ["-C", project, ...args], {
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: false, windowsHide: true,
  });
  if (result?.error?.code === "ENOENT") throw failure("COMMAND_MISSING", "缺少命令：git");
  if (result?.error) throw failure("COMMAND_FAILED", `git执行失败：${result.error.message}`);
  return result;
}

function addedLines(diff) {
  const rows = [];
  let file = null;
  let line = 0;
  for (const text of String(diff ?? "").split(/\r?\n/u)) {
    if (text.startsWith("+++ b/")) {
      file = text.slice(6);
      continue;
    }
    const header = /^@@ -(?:\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(text);
    if (header) {
      line = Number(header[1]);
      continue;
    }
    if (text.startsWith("+") && !text.startsWith("+++")) {
      rows.push({ file, line, text: text.slice(1) });
      line += 1;
    } else if (!text.startsWith("-")) {
      line += 1;
    }
  }
  return rows;
}

function safeProjectPath(project, value, name) {
  const full = resolve(project, value);
  const path = relative(project, full);
  if (path === "" || path === ".." || path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
    || isAbsolute(path)) invalid(`${name}须位于项目内`);
  return path.split("\\").join("/");
}

function showFile(execute, project, sha, path) {
  const result = gitResult(execute, project, ["show", `${sha}:${path}`]);
  if (result.status !== 0) return null;
  return String(result.stdout ?? "");
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).toSorted().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function parseJson(text) {
  if (text === null) return { ok: true, value: undefined };
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false, value: undefined }; }
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// before是否覆盖after：数组只可变少（每个元素被覆盖），对象键集合须相同且逐键覆盖，标量须相等。
function covers(before, after) {
  if (Array.isArray(after)) {
    return Array.isArray(before) && after.every((item) => before.some((old) => covers(old, item)));
  }
  if (plainObject(after)) {
    if (!plainObject(before)) return false;
    const keys = Object.keys(after).toSorted();
    const oldKeys = Object.keys(before).toSorted();
    return keys.length === oldKeys.length && keys.every((key, index) => key === oldKeys[index] && covers(before[key], after[key]));
  }
  return canonicalJson(before) === canonicalJson(after);
}

// 列出after相对before新增或放宽的位置：数组元素按内容（不按下标），删除或缩小已有条目不算新增。
function widenedEntries(before, after, path = "$", output = []) {
  if (Array.isArray(after)) {
    for (const item of after) {
      if (!(Array.isArray(before) && before.some((old) => covers(old, item)))) output.push(`${path}[]`);
    }
  } else if (plainObject(after)) {
    for (const key of Object.keys(after).toSorted()) {
      const child = `${path}.${JSON.stringify(key)}`;
      // 已有键逐层比较；新键无论值是什么（含空对象、空数组）都算新增。
      if (plainObject(before) && Object.hasOwn(before, key)) widenedEntries(before[key], after[key], child, output);
      else output.push(child);
    }
  } else if (canonicalJson(before) !== canonicalJson(after)) {
    output.push(path);
  }
  return output;
}

function forbiddenChanges(options, execute, project, review, fixSha, { skipLines = true } = {}) {
  const reasons = [];
  const failureSha = exactSha(review.failureSha, "审查failureSha");
  // 固定前缀与颜色，免得用户配置（diff.noprefix、color.diff等）让解析失效。
  const diffResult = gitResult(execute, project, [
    "-c", "color.ui=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv",
    "--src-prefix=a/", "--dst-prefix=b/", "--unified=0", `${failureSha}..${fixSha}`,
  ]);
  if (diffResult.status !== 0) throw failure("COMMAND_FAILED", "无法读取失败到修复的差异");
  const codeLines = new Map();
  const codeText = (row) => {
    if (!JS_FILE.test(row.file ?? "")) return row.text;
    if (!codeLines.has(row.file)) {
      const source = showFile(execute, project, fixSha, row.file);
      codeLines.set(row.file, source === null ? null : scanJavaScriptLexical(source).code.split(/\r?\n/u));
    }
    return codeLines.get(row.file)?.[row.line - 1] ?? row.text;
  };
  for (const raw of addedLines(diffResult.stdout)) {
    if (raw.file === null || PROSE_FILE.test(raw.file)) continue;
    const row = { ...raw, text: codeText(raw) };
    // 该测试文件里新增或改动任何skip/todo（含整文件、条件跳过、t.skip()）都拒绝。
    // 有用例名证明时不需要（名单已证明失败用例运行并通过）；否则作为兜底。
    if (skipLines && row.file === review.test && /\b(?:skip|todo)\b/u.test(row.text)) {
      reasons.push(`${row.file}:${row.line} 新增跳过或todo`);
    }
    if (/\b(?:retry\s*\(|retries\s*:)/u.test(row.text)) {
      reasons.push(`${row.file}:${row.line} 新增重试包装`);
    }
  }

  const baselineValues = options.baselineFiles?.length > 0
    ? options.baselineFiles
    : ["test/fixtures/ci-known-failures.json"];
  for (const value of baselineValues) {
    const path = safeProjectPath(project, value, "--baseline-file");
    // 修复前基线无法解析时视为空：修复后的全部条目都算新增；修复后不存在则无新增，无法解析则拒绝。
    const before = parseJson(showFile(execute, project, failureSha, path));
    const after = parseJson(showFile(execute, project, fixSha, path));
    if (!after.ok) {
      reasons.push(`${path} 修复后基线无法解析`);
      continue;
    }
    if (after.value === undefined) continue;
    if (widenedEntries(before.ok ? before.value : undefined, after.value).length > 0) {
      reasons.push(`${path} 新增已知失败条目`);
    }
  }
  return [...new Set(reasons)];
}

function remoteVerification(options, dependencies, review, run, os, sha = options.fixSha) {
  const result = (dependencies.resultPlatformCheck ?? resultPlatformCheck)({
    project: options.project,
    run,
    sha,
    os,
    tests: review.test,
    capabilities: options.capabilities,
  }, dependencies);
  return result;
}

function localRegression(options, dependencies, review, execute, project) {
  const os = localOs(dependencies.platform?.());
  if (os === null) return { passed: false, reason: "本机平台不受支持" };
  if (os === review.platform) return { passed: false, reason: "本机回归平台与原失败平台相同" };
  const head = gitResult(execute, project, ["rev-parse", "HEAD"]);
  if (head.status !== 0 || String(head.stdout ?? "").trim() !== options.fixSha) {
    return { passed: false, reason: "当前检出HEAD不等于修复SHA" };
  }
  // 已跟踪文件有未提交改动时，结果不代表修复SHA。
  const status = gitResult(execute, project, ["status", "--porcelain=v1", "--untracked-files=no"]);
  if (status.status !== 0) throw failure("COMMAND_FAILED", "无法读取工作树状态");
  if (String(status.stdout ?? "").trim() !== "") {
    return { passed: false, reason: "工作树有未提交改动，本机回归不代表修复SHA" };
  }
  const result = execute(process.execPath, ["--test", review.test], {
    cwd: project,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  if (result?.error?.code === "ENOENT") throw failure("COMMAND_MISSING", `缺少命令：${process.execPath}`);
  if (result?.error) throw failure("COMMAND_FAILED", `本机回归执行失败：${result.error.message}`);
  return {
    passed: result?.status === 0,
    reason: result?.status === 0 ? null : `本机回归退出码为${result?.status ?? "未知"}`,
    os,
    evidence: `${process.execPath} --test ${review.test}；退出码${result?.status ?? "未知"}`,
  };
}

export function closePlatformFailure(store, options, dependencies = {}) {
  const execute = dependencies.execute ?? defaultExecute;
  const project = resolve(options.project);
  const review = reviewById(store, requiredText(options.id, "--id"));
  if (review.state !== "open") throw failure("INVALID_STATE", "review is already resolved");
  if (review.platform === null || !CLOSE_OS.has(review.platform)) {
    throw failure("INVALID_STATE", "review platform is invalid");
  }
  oneTest(review.test);
  const fixSha = exactSha(options.fixSha, "--fix-sha");
  const reasons = [];
  const fix = remoteVerification({ ...options, project, fixSha }, dependencies, review, options.fixRun, review.platform);
  // 取失败运行的用例名；出错或旧证据没有名单时按“无名单”处理（更严格），不抛错。
  let failureRows = null;
  try {
    failureRows = failureRunRows({ ...options, project, fixSha }, dependencies, review);
  } catch {
    failureRows = null;
  }
  const named = failureRows !== null && NODE_VERSIONS.every((node) => hasNames(failureRows.get(node)))
    && failingNames(failureRows).length > 0;
  if (!named && NODE_VERSIONS.some((node) => fix?.tests?.[review.test]?.[node]?.status === "skipped-allowed")) {
    reasons.push("原平台有跳过，但取不到失败运行的用例名，无法证明失败用例仍在运行");
  }
  if (!strictlyPassed(fix, review.test, review.platform, named ? failureRows : null)) {
    reasons.push("原平台复测未证明失败用例在两个Node版本实际运行并通过");
  }

  let regression = null;
  if (options.regressionRun !== undefined) {
    const regressionOs = desktopOs(options.regressionOs, "--regression-os");
    if (regressionOs === review.platform) reasons.push("回归平台须不同于原失败平台");
    else {
      regression = remoteVerification(
        { ...options, project, fixSha }, dependencies, review, options.regressionRun, regressionOs,
      );
      if (!strictlyPassed(regression, review.test, regressionOs)) reasons.push("另一平台回归未在两个Node版本通过");
    }
  } else if (options.regressionLocal === true) {
    regression = localRegression({ ...options, project, fixSha }, dependencies, review, execute, project);
    if (!regression.passed) reasons.push(regression.reason);
  } else {
    reasons.push("缺少另一受支持平台回归");
  }

  reasons.push(...forbiddenChanges(options, execute, project, review, fixSha, { skipLines: !named }));
  if (reasons.length > 0) return { closed: false, reasons: [...new Set(reasons)] };

  const nodeResults = (result) => NODE_VERSIONS.map((node) => {
    const row = result.tests?.[review.test]?.[node];
    return `${node} ${row?.status}${row?.status === "skipped-allowed" ? `（通过${Number(row.pass) || 0}）` : ""}`;
  }).join("、");
  const regressionEvidence = options.regressionRun !== undefined
    ? [
      `回归平台：${options.regressionOs}`,
      `回归运行：${regression.url ?? `ID ${options.regressionRun}`}`,
      `回归结果：${nodeResults(regression)}`,
    ].join("；")
    : [`回归平台：${regression.os}（本机）`, `本机回归：${regression.evidence}`].join("；");
  const evidence = [
    `失败SHA：${review.failureSha}`,
    `修复SHA：${fixSha}`,
    `原平台：${review.platform}`,
    `用例：${review.test}`,
    `失败运行：${review.evidence || "未提供"}`,
    `fix运行：${fix.url ?? `ID ${options.fixRun}`}`,
    `fix结果：${nodeResults(fix)}`,
    regressionEvidence,
  ].join("；");
  const applied = applyReview(
    store,
    options.expectedRevision,
    options.actor,
    "关闭跨平台失败审查",
    { op: "review.update", id: review.id, patch: { state: "resolved", fixSha, evidence } },
  );
  return { closed: true, ...applied, review: reviewById(store, review.id) };
}

// 供platform-target.js复用的同一套推送与远端读取规则（不另写一份）。
export const internals = Object.freeze({
  failure,
  invalid,
  defaultExecute,
  run,
  git,
  currentBranch,
  defaultBranch,
  dispatchedRun,
  validateBranch,
  validateWorkflow,
  ghJson,
  carryOver,
});
