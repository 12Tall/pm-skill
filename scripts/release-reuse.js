#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const WORKFLOW_PATH = ".github/workflows/ci-matrix.yml";
const REQUIRED_JOBS = [
  "ubuntu-24.04 / Node 22.13.0",
  "ubuntu-24.04 / Node 26.13.1",
  "windows-latest / Node 22.13.0",
  "windows-latest / Node 26.13.1",
];

function runTime(run) {
  const value = run?.run_started_at ?? run?.created_at ?? "";
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? Number.NEGATIVE_INFINITY : timestamp;
}

function jobsFor(jobsByRun, runId) {
  const value = jobsByRun?.[String(runId)] ?? jobsByRun?.[runId];
  return Array.isArray(value) ? value : value?.jobs;
}

function rejectReason(run, { sha, repository, jobsByRun }) {
  if (run?.head_sha !== sha) return "提交SHA不匹配";
  if (run?.path !== WORKFLOW_PATH) return "工作流路径不匹配";
  if (run?.event !== "workflow_dispatch") return "触发事件不是workflow_dispatch";
  if (run?.status !== "completed") return "运行尚未完成";
  if (run?.conclusion !== "success") return "运行结论不是success";
  if (run?.head_repository?.full_name !== repository) return "来源仓库不匹配";
  if (run?.repository?.full_name !== repository) return "运行仓库不匹配";

  const jobs = jobsFor(jobsByRun, run.id);
  if (!Array.isArray(jobs)) return "未找到运行任务";
  for (const name of REQUIRED_JOBS) {
    const job = jobs.find((entry) => entry?.name === name);
    if (job === undefined) return `缺少标准任务：${name}`;
    if (job.conclusion !== "success") return `标准任务未成功：${name}`;
  }
  return null;
}

export function findVerifiedRun({ sha, repository, runs, jobsByRun }) {
  if (!Array.isArray(runs) || runs.length === 0) {
    return { verified: false, runId: null, url: "", reason: "未找到" };
  }

  const accepted = [];
  let firstReason = "未找到";
  for (const run of runs) {
    const reason = rejectReason(run, { sha, repository, jobsByRun });
    if (reason === null) accepted.push(run);
    else if (firstReason === "未找到") firstReason = reason;
  }
  if (accepted.length === 0) {
    return { verified: false, runId: null, url: "", reason: firstReason };
  }

  accepted.sort((left, right) => runTime(right) - runTime(left));
  const selected = accepted[0];
  return {
    verified: true,
    runId: selected.id,
    url: typeof selected.html_url === "string" ? selected.html_url : "",
    reason: "已找到同一提交的全绿standard运行",
  };
}

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function parseArguments(argv) {
  const values = new Map();
  const allowed = new Set(["--repo", "--sha", "--input"]);
  for (let index = 0; index < argv.length; index += 2) {
    const option = argv[index];
    const value = argv[index + 1];
    if (!allowed.has(option)) invalid(`未知参数：${option ?? ""}`);
    if (value === undefined || value.startsWith("--")) invalid(`${option}需要值`);
    if (values.has(option)) invalid(`${option}只能提供一次`);
    values.set(option, value);
  }
  if (!values.has("--repo")) invalid("缺少--repo");
  if (!values.has("--sha")) invalid("缺少--sha");
  const repository = values.get("--repo");
  const sha = values.get("--sha");
  if (!/^[^/\s]+\/[^/\s]+$/u.test(repository)) invalid("--repo须为OWNER/REPO");
  if (!/^[0-9a-f]{40}$/u.test(sha)) invalid("--sha须为40位小写十六进制");
  return { repository, sha, input: values.get("--input") };
}

class SafeFailure extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function normalizeInput(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new SafeFailure("输入JSON无效");
  }
  const runs = Array.isArray(value.runs) ? value.runs : value.runs?.workflow_runs;
  if (!Array.isArray(runs)) throw new SafeFailure("输入JSON无效");
  if (value.jobs === null || typeof value.jobs !== "object" || Array.isArray(value.jobs)) {
    throw new SafeFailure("输入JSON无效");
  }
  const jobsByRun = {};
  for (const [runId, jobs] of Object.entries(value.jobs)) {
    const normalized = Array.isArray(jobs) ? jobs : jobs?.jobs;
    if (!Array.isArray(normalized)) throw new SafeFailure("输入JSON无效");
    jobsByRun[runId] = normalized;
  }
  return { runs, jobsByRun };
}

function timeoutMilliseconds(value) {
  if (!/^[1-9][0-9]*$/u.test(value ?? "")) return 60_000;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed <= 300_000 ? parsed : 60_000;
}

// 解析 Link 头（RFC 8288）：逐条取 <URI> 与参数，参数顺序任意、值可带引号；只认 rel 含 next 的同源链接。
function nextPage(link, currentUrl, apiOrigin) {
  if (typeof link !== "string") return null;
  const entry = /[\s,]*<([^>]*)>((?:\s*;\s*[^;,=\s]+(?:\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^;,\s]*))?)*)\s*(?:,|$)/guy;
  for (let match = entry.exec(link); match !== null && match[0] !== ""; match = entry.exec(link)) {
    let relations = [];
    for (const parameter of match[2].matchAll(/;\s*([^;,=\s]+)(?:\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;,\s]*)))?/gu)) {
      if (parameter[1].toLowerCase() !== "rel") continue;
      relations = (parameter[2] ?? parameter[3] ?? "").toLowerCase().split(/\s+/u);
      break;
    }
    if (!relations.includes("next")) continue;
    try {
      const url = new URL(match[1], currentUrl);
      return url.origin === apiOrigin ? url.href : null;
    } catch {
      return null;
    }
  }
  return null;
}

async function fetchJson(url, { token, signal, deadline }) {
  if (Date.now() >= deadline) throw new SafeFailure("查询超时");
  try {
    const response = await fetch(url, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      signal,
    });
    if (!response.ok) throw new SafeFailure(`GitHub API返回HTTP ${response.status}`);
    const text = await response.text();
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      throw new SafeFailure("GitHub API响应不是有效JSON");
    }
    return { value, link: response.headers.get("link") };
  } catch (error) {
    if (signal.aborted || Date.now() >= deadline) throw new SafeFailure("查询超时");
    if (error instanceof SafeFailure) throw error;
    throw new SafeFailure("网络错误");
  }
}

async function fetchPages({ initialUrl, token, signal, deadline, apiOrigin, field }) {
  const values = [];
  let url = initialUrl;
  for (let page = 0; page < 10 && url !== null; page += 1) {
    const response = await fetchJson(url, { token, signal, deadline });
    const pageValues = response.value?.[field];
    if (!Array.isArray(pageValues)) throw new SafeFailure("GitHub API响应无效");
    values.push(...pageValues);
    url = nextPage(response.link, url, apiOrigin);
  }
  return values;
}

async function loadFromApi({ repository, sha }) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) throw new SafeFailure("未提供GH_TOKEN或GITHUB_TOKEN");

  const timeout = timeoutMilliseconds(process.env.RELEASE_REUSE_TIMEOUT_MS);
  const deadline = Date.now() + timeout;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  timer.unref?.();
  try {
    const base = new URL(process.env.GITHUB_API_URL || "https://api.github.com");
    base.pathname = base.pathname.replace(/\/+$/u, "");
    base.search = "";
    base.hash = "";
    const apiBase = base.href.replace(/\/+$/u, "");
    const [owner, name] = repository.split("/").map(encodeURIComponent);
    const runsUrl = `${apiBase}/repos/${owner}/${name}/actions/workflows/ci-matrix.yml/runs?head_sha=${sha}&per_page=100`;
    const request = { token, signal: controller.signal, deadline, apiOrigin: base.origin };
    const runs = await fetchPages({ ...request, initialUrl: runsUrl, field: "workflow_runs" });

    const candidates = runs.filter((run) => (
      run?.head_sha === sha &&
      run?.path === WORKFLOW_PATH &&
      run?.event === "workflow_dispatch" &&
      run?.status === "completed" &&
      run?.conclusion === "success" &&
      run?.head_repository?.full_name === repository &&
      run?.repository?.full_name === repository
    ));
    const jobsByRun = {};
    await Promise.all(candidates.map(async (run) => {
      const jobsUrl = `${apiBase}/repos/${owner}/${name}/actions/runs/${run.id}/jobs?per_page=100`;
      jobsByRun[String(run.id)] = await fetchPages({
        ...request,
        initialUrl: jobsUrl,
        field: "jobs",
      });
    }));
    return { runs, jobsByRun };
  } catch (error) {
    if (controller.signal.aborted || Date.now() >= deadline) throw new SafeFailure("查询超时");
    if (error instanceof SafeFailure) throw error;
    throw new SafeFailure("网络错误");
  } finally {
    // 无论成功或失败都取消仍在进行的请求（如并发任务请求之一失败时），避免未完成连接拖住进程。
    controller.abort();
    clearTimeout(timer);
  }
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: { code: "INVALID_ARGUMENT", message: error.message } })}\n`);
    process.exitCode = 2;
    return;
  }

  try {
    let data;
    if (options.input) {
      let text;
      try {
        text = await readFile(options.input, "utf8");
      } catch {
        throw new SafeFailure("无法读取输入文件");
      }
      let value;
      try {
        value = JSON.parse(text);
      } catch {
        throw new SafeFailure("输入文件不是有效JSON");
      }
      data = normalizeInput(value);
    } else {
      data = await loadFromApi(options);
    }
    process.stdout.write(`${JSON.stringify(findVerifiedRun({
      sha: options.sha,
      repository: options.repository,
      runs: data.runs,
      jobsByRun: data.jobsByRun,
    }))}\n`);
  } catch (error) {
    const reason = error instanceof SafeFailure ? error.reason : "无法核对既有CI运行";
    process.stdout.write(`${JSON.stringify({ verified: false, runId: null, url: "", reason })}\n`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
