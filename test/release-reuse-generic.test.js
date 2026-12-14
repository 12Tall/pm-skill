import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { findVerifiedRun } from "../src/release-reuse.js";

const execFileAsync = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const genericScript = join(root, "src", "release-reuse.js");
const templateCli = join(root, "src", "release-reuse-cli.js");
const repository = "owner/repo";
const sha = "a".repeat(40);

function run(overrides = {}) {
  return {
    id: 101,
    head_sha: sha,
    path: ".github/workflows/custom-ci.yml",
    event: "push",
    status: "completed",
    conclusion: "success",
    head_repository: { full_name: repository },
    repository: { full_name: repository },
    run_started_at: "2026-12-14T10:00:00Z",
    html_url: "https://example.invalid/actions/runs/101",
    ...overrides,
  };
}

async function cli(script, args, options = {}) {
  try {
    const result = await execFileAsync(process.execPath, [script, ...args], {
      cwd: options.cwd ?? root,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        ...options.env,
      },
      encoding: "utf8",
    });
    return { status: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return {
      status: error.code,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
    };
  }
}

async function temporaryProject(prefix = "release-reuse-generic-") {
  return mkdtemp(join(tmpdir(), prefix));
}

async function inputFile(directory, value) {
  const path = join(directory, "input.json");
  await writeFile(path, JSON.stringify(value));
  return path;
}

async function withServer(handler, callback) {
  const server = createServer(handler);
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  try {
    return await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolvePromise) => server.close(() => resolvePromise()));
  }
}

function verify({ runs = [run()], jobs = [], requiredJobs = [], event = "push" } = {}) {
  return findVerifiedRun({
    sha,
    repository,
    runs,
    jobsByRun: { 101: jobs },
    workflow: "custom-ci.yml",
    requiredJobs,
    event,
  });
}

function parseSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

test("V1 自定义workflow、requiredJobs与event决定采纳", () => {
  const jobs = [
    { name: "linux", conclusion: "success" },
    { name: "windows", conclusion: "success" },
  ];
  assert.equal(verify({ jobs, requiredJobs: ["linux", "windows"] }).verified, true);
  assert.match(verify({ jobs, requiredJobs: ["missing"] }).reason, /缺少/u);
  assert.match(verify({ jobs, requiredJobs: ["linux"], event: "workflow_dispatch" }).reason, /事件/u);
  assert.match(verify({ jobs, requiredJobs: ["linux"], runs: [run({ path: ".github/workflows/other.yml" })] }).reason, /路径/u);
});

test("V2 requiredJobs为空时须至少一个任务且全部success", () => {
  assert.equal(verify({ jobs: [{ name: "one", conclusion: "success" }] }).verified, true);
  for (const jobs of [
    [],
    [{ name: "one", conclusion: "skipped" }],
    [{ name: "one", conclusion: "failure" }],
    [{ name: "one", conclusion: "success" }, { name: "two", conclusion: "failure" }],
  ]) {
    assert.equal(verify({ jobs }).verified, false);
  }
});

test("V3 CLI拒绝非法jobs-json并退出2", async () => {
  const invalid = [
    "{}",
    JSON.stringify(["safe", "${{ unsafe }}"]),
    JSON.stringify(["line\nbreak"]),
    JSON.stringify(["x".repeat(201)]),
  ];
  for (const jobs of invalid) {
    const result = await cli(genericScript, [
      "--repo", repository,
      "--sha", sha,
      "--workflow", "ci.yml",
      "--jobs-json", jobs,
      "--input", "/not-used",
    ]);
    assert.equal(result.status, 2, `${jobs}: ${result.stdout} ${result.stderr}`);
    assert.equal(JSON.parse(result.stdout).error.code, "INVALID_ARGUMENT");
    assert.equal(result.stderr, "");
  }
});

test("V4 API路径编码工作流文件名", async () => {
  const requests = [];
  await withServer((request, response) => {
    requests.push(request.url);
    response.setHeader("content-type", "application/json");
    if (request.url.startsWith(`/repos/owner/repo/actions/workflows/${encodeURIComponent("custom-ci.yml")}/runs?head_sha=${sha}`)) {
      response.end(JSON.stringify({ workflow_runs: [run()] }));
      return;
    }
    if (request.url === "/repos/owner/repo/actions/runs/101/jobs?per_page=100") {
      response.end(JSON.stringify({ jobs: [{ name: "ok", conclusion: "success" }] }));
      return;
    }
    response.writeHead(404);
    response.end("{}");
  }, async (base) => {
    const result = await cli(genericScript, [
      "--repo", repository,
      "--sha", sha,
      "--workflow", "custom-ci.yml",
      "--event", "push",
    ], { env: { GH_TOKEN: "local", GITHUB_API_URL: base } });
    assert.equal(parseSuccess(result).verified, true);
  });
  assert.equal(requests[0].includes(encodeURIComponent("custom-ci.yml")), true);
});

test("V5 模板预览不写文件并报告三种状态", async () => {
  const project = await temporaryProject();
  const args = ["template", "--project", project, "--workflow", "ci.yml", "--job", "linux"];
  const absent = parseSuccess(await cli(templateCli, args));
  assert.deepEqual(absent.files.map(({ status }) => status), ["absent", "absent"]);
  assert.equal(absent.written, false);
  await assert.rejects(lstat(join(project, ".github")), (error) => error?.code === "ENOENT");

  parseSuccess(await cli(templateCli, [...args, "--write"]));
  const current = parseSuccess(await cli(templateCli, args));
  assert.deepEqual(current.files.map(({ status }) => status), ["current", "current"]);

  await writeFile(join(project, ".github", "workflows", "pm-skill-release-reuse.yml"), "different\n");
  const different = parseSuccess(await cli(templateCli, args));
  assert.deepEqual(different.files.map(({ status }) => status), ["current", "different"]);
});

test("V6 --write写两文件，脚本逐字节相同，再写保持current", async () => {
  const project = await temporaryProject();
  const args = ["template", "--project", project, "--workflow", "ci.yml", "--write"];
  const first = parseSuccess(await cli(templateCli, args));
  assert.equal(first.written, true);
  const source = await readFile(genericScript);
  const copied = await readFile(join(project, ".github", "pm-skill", "release-reuse.mjs"));
  assert.equal(copied.equals(source), true);
  assert.equal(first.files[0].sha256, sha256(source));

  const second = parseSuccess(await cli(templateCli, args));
  assert.equal(second.written, true);
  assert.deepEqual(second.files.map(({ status }) => status), ["current", "current"]);
});

test("V7 冲突时不写任何文件", async () => {
  const project = await temporaryProject();
  const workflowPath = join(project, ".github", "workflows", "pm-skill-release-reuse.yml");
  await mkdir(dirname(workflowPath), { recursive: true });
  await writeFile(workflowPath, "user workflow\n");
  const result = await cli(templateCli, [
    "template", "--project", project, "--workflow", "ci.yml", "--write",
  ]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(JSON.parse(result.stderr).error.code, "CONFLICT");
  await assert.rejects(
    lstat(join(project, ".github", "pm-skill", "release-reuse.mjs")),
    (error) => error?.code === "ENOENT",
  );
});

test("V8 .github为符号链接时拒绝", { skip: process.platform === "win32" && "Windows创建符号链接需要特权" }, async () => {
  const project = await temporaryProject();
  const elsewhere = await temporaryProject("release-reuse-link-");
  await symlink(elsewhere, join(project, ".github"), "dir");
  const result = await cli(templateCli, ["template", "--project", project, "--workflow", "ci.yml"]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(JSON.parse(result.stderr).error.code, "INVALID_ARGUMENT");
});

test("V9 YAML权限、固定action、环境变量与单引号转义正确", async () => {
  const project = await temporaryProject();
  parseSuccess(await cli(templateCli, [
    "template", "--project", project, "--workflow", "ci.yml", "--job", "team's test", "--write",
  ]));
  const yaml = await readFile(join(project, ".github", "workflows", "pm-skill-release-reuse.yml"), "utf8");
  assert.match(yaml, /^permissions: \{\}$/m);
  assert.match(yaml, /contents: read/u);
  assert.match(yaml, /actions: read/u);
  assert.match(yaml, /actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1/u);
  assert.match(yaml, /persist-credentials: false/u);
  assert.match(yaml, /JOBS: '\["team''s test"\]'/u);
  const runBlock = /\n\s+run: \|\n([\s\S]*)$/u.exec(yaml)?.[1] ?? "";
  assert.equal(runBlock.includes("${{"), false);
  assert.match(runBlock, /--sha "\$SHA"/u);
  assert.match(runBlock, /GITHUB_OUTPUT/u);
  assert.match(runBlock, /reused=false/u);
});

test("V10 复制出的通用脚本可独立运行input夹具", async () => {
  const directory = await temporaryProject();
  const standalone = join(directory, "release-reuse.js");
  await cp(genericScript, standalone);
  const fixture = await inputFile(directory, {
    runs: [run({ path: ".github/workflows/ci.yml", event: "workflow_dispatch" })],
    jobs: { 101: [{ name: "ok", conclusion: "success" }] },
  });
  const result = await cli(standalone, [
    "--repo", repository,
    "--sha", sha,
    "--workflow", "ci.yml",
    "--input", fixture,
  ], { cwd: directory });
  assert.equal(parseSuccess(result).verified, true);
});

test("V11 写入的脚本为.mjs，在type为commonjs的项目里也能运行，工作流调用同一路径", async () => {
  const project = await temporaryProject();
  await writeFile(join(project, "package.json"), "{\"type\":\"commonjs\"}\n");
  parseSuccess(await cli(templateCli, [
    "template", "--project", project, "--workflow", "ci.yml", "--write",
  ]));
  const vendored = join(project, ".github", "pm-skill", "release-reuse.mjs");
  assert.equal((await readFile(vendored)).equals(await readFile(genericScript)), true);
  const yaml = await readFile(join(project, ".github", "workflows", "pm-skill-release-reuse.yml"), "utf8");
  assert.match(yaml, /node \.github\/pm-skill\/release-reuse\.mjs /u);
  const fixture = await inputFile(project, {
    runs: [run({ path: ".github/workflows/ci.yml", event: "workflow_dispatch" })],
    jobs: { 101: [{ name: "ok", conclusion: "success" }] },
  });
  const result = await cli(vendored, [
    "--repo", repository,
    "--sha", sha,
    "--workflow", "ci.yml",
    "--input", fixture,
  ], { cwd: project });
  assert.equal(result.stderr, "");
  assert.equal(parseSuccess(result).verified, true);
});

// —— 第1轮审查（T-120）证实的缺陷 ——

test("V12 任务分页到10页仍有下一页时证据不完整，不采纳", async () => {
  await withServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url.startsWith(`/repos/owner/repo/actions/workflows/custom-ci.yml/runs?head_sha=${sha}`)) {
      response.end(JSON.stringify({ workflow_runs: [run()] }));
      return;
    }
    if (request.url.startsWith("/repos/owner/repo/actions/runs/101/jobs?per_page=100")) {
      const page = Number(new URL(request.url, "http://local").searchParams.get("page") ?? "1");
      response.setHeader("link", `</repos/owner/repo/actions/runs/101/jobs?per_page=100&page=${page + 1}>; rel="next"`);
      response.end(JSON.stringify({ jobs: [{ name: `ok-${page}`, conclusion: "success" }] }));
      return;
    }
    response.writeHead(404);
    response.end("{}");
  }, async (base) => {
    const result = await cli(genericScript, [
      "--repo", repository,
      "--sha", sha,
      "--workflow", "custom-ci.yml",
      "--event", "push",
    ], { env: { GH_TOKEN: "local", GITHUB_API_URL: base } });
    const payload = parseSuccess(result);
    assert.equal(payload.verified, false);
    assert.match(payload.reason, /分页/u);
  });
});

test("V13 下一页链接指向其它主机时证据不完整，不采纳", async () => {
  await withServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url.startsWith(`/repos/owner/repo/actions/workflows/custom-ci.yml/runs?head_sha=${sha}`)) {
      response.end(JSON.stringify({ workflow_runs: [run()] }));
      return;
    }
    if (request.url === "/repos/owner/repo/actions/runs/101/jobs?per_page=100") {
      response.setHeader("link", "<https://elsewhere.invalid/jobs?page=2>; rel=\"next\"");
      response.end(JSON.stringify({ jobs: [{ name: "ok", conclusion: "success" }] }));
      return;
    }
    response.writeHead(404);
    response.end("{}");
  }, async (base) => {
    const result = await cli(genericScript, [
      "--repo", repository,
      "--sha", sha,
      "--workflow", "custom-ci.yml",
      "--event", "push",
    ], { env: { GH_TOKEN: "local", GITHUB_API_URL: base } });
    const payload = parseSuccess(result);
    assert.equal(payload.verified, false);
    assert.match(payload.reason, /分页/u);
  });
});

test("V14 目标在写入时已出现：用link发布不覆盖，报CONFLICT且原文件不变", async () => {
  const { writeNewFile } = await import("../src/release-reuse-cli.js");
  const project = await temporaryProject();
  const target = join(project, "appeared.txt");
  await writeFile(target, "user content\n");
  await assert.rejects(writeNewFile(target, Buffer.from("template\n")), { code: "CONFLICT" });
  assert.equal(await readFile(target, "utf8"), "user content\n");
  const fresh = join(project, "fresh.txt");
  await writeNewFile(fresh, Buffer.from("template\n"));
  assert.equal(await readFile(fresh, "utf8"), "template\n");
});

test("V15 checkout失败也回退自测：checkout可继续、核对步骤输出reused=false、片段不因reuse失败而跳过测试", { skip: process.platform === "win32" && "复用作业固定在ubuntu-latest运行，Windows不执行其run块" }, async () => {
  const project = await temporaryProject();
  const preview = parseSuccess(await cli(templateCli, [
    "template", "--project", project, "--workflow", "ci.yml", "--write",
  ]));
  const yaml = await readFile(join(project, ".github", "workflows", "pm-skill-release-reuse.yml"), "utf8");
  assert.match(yaml, /actions\/checkout@[0-9a-f]{40}\n\s+continue-on-error: true\n/u);
  assert.match(preview.snippet, /if: \$\{\{ !cancelled\(\) && needs\.reuse\.outputs\.reused != 'true' \}\}/u);
  assert.equal(preview.snippet.includes("needs.reuse.result == 'success'"), false);

  // 模拟checkout失败：工作区没有复用脚本，直接执行run块。
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => line.trim() === "run: |");
  const indent = lines[start + 1].length - lines[start + 1].trimStart().length;
  const body = lines.slice(start + 1).map((line) => line.slice(indent)).join("\n");
  const workspace = await temporaryProject("release-reuse-run-");
  const output = join(workspace, "output.txt");
  const summary = join(workspace, "summary.txt");
  await writeFile(join(workspace, "run.sh"), body);
  const result = await new Promise((resolvePromise) => {
    execFile("bash", [join(workspace, "run.sh")], {
      cwd: workspace,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        SHA: sha,
        WORKFLOW: "ci.yml",
        EVENT: "workflow_dispatch",
        JOBS: "[]",
        GITHUB_REPOSITORY: repository,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
      encoding: "utf8",
    }, (error, stdout, stderr) => resolvePromise({ code: error?.code ?? 0, stdout, stderr }));
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await readFile(output, "utf8"), /^reused=false$/mu);
});
