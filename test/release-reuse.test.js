import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { findVerifiedRun } from "../scripts/release-reuse.js";

const execFileAsync = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const script = join(root, "scripts", "release-reuse.js");
const repository = "owner/repo";
const sha = "a".repeat(40);
const requiredNames = [
  "ubuntu-24.04 / Node 22.13.0",
  "ubuntu-24.04 / Node 26.13.1",
  "windows-latest / Node 22.13.0",
  "windows-latest / Node 26.13.1",
];

function successfulJobs() {
  return requiredNames.map((name) => ({ name, conclusion: "success" }));
}

function run(overrides = {}) {
  return {
    id: 101,
    head_sha: sha,
    path: ".github/workflows/ci-matrix.yml",
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    head_repository: { full_name: repository },
    repository: { full_name: repository },
    run_started_at: "2026-12-14T10:00:00Z",
    created_at: "2026-12-14T09:59:00Z",
    html_url: "https://example.invalid/actions/runs/101",
    ...overrides,
  };
}

function verify(runs, jobsByRun) {
  return findVerifiedRun({ sha, repository, runs, jobsByRun });
}

async function cli(args, env = {}) {
  try {
    const result = await execFileAsync(process.execPath, [script, ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...env,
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

async function inputFile(value) {
  const directory = await mkdtemp(join(tmpdir(), "release-reuse-"));
  const path = join(directory, "input.json");
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}

async function withServer(handler, callback) {
  const server = createServer(handler);
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  try {
    return await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolvePromise, rejectPromise) => {
      server.close((error) => error ? rejectPromise(error) : resolvePromise());
    });
  }
}

test("U1 合格运行返回verified、runId与url", () => {
  assert.deepEqual(verify([run()], { 101: successfulJobs() }), {
    verified: true,
    runId: 101,
    url: "https://example.invalid/actions/runs/101",
    reason: "已找到同一提交的全绿standard运行",
  });
});

test("U2 运行级采纳条件任一不符时拒绝并说明原因", async (t) => {
  const cases = [
    ["sha", { head_sha: "b".repeat(40) }, /SHA/u],
    ["path", { path: ".github/workflows/other.yml" }, /路径/u],
    ["event", { event: "push" }, /事件/u],
    ["status", { status: "in_progress" }, /完成/u],
    ["conclusion", { conclusion: "failure" }, /结论/u],
    ["head repository", { head_repository: { full_name: "fork/repo" } }, /来源仓库/u],
    ["repository", { repository: { full_name: "other/repo" } }, /运行仓库/u],
  ];
  for (const [name, overrides, reason] of cases) {
    await t.test(name, () => {
      const result = verify([run(overrides)], { 101: successfulJobs() });
      assert.equal(result.verified, false);
      assert.match(result.reason, reason);
    });
  }
  assert.equal(verify([], {}).reason, "未找到");
});

test("U3 缺少或失败的标准任务时不采纳", () => {
  const missing = successfulJobs().slice(1);
  assert.match(verify([run()], { 101: missing }).reason, /缺少标准任务/u);
  const failed = successfulJobs();
  failed[2] = { ...failed[2], conclusion: "failure" };
  assert.match(verify([run()], { 101: failed }).reason, /标准任务未成功/u);
});

test("U4 full档额外失败的macOS任务不影响采纳", () => {
  const jobs = [
    ...successfulJobs(),
    { name: "macos-latest / Node 22.13.0", conclusion: "failure" },
  ];
  assert.equal(verify([run()], { 101: jobs }).verified, true);
});

test("U5 多个合格运行取开始时间最新者，缺开始时间时使用创建时间", () => {
  const older = run({ id: 101, run_started_at: "2026-12-14T10:00:00Z" });
  const newer = run({
    id: 202,
    run_started_at: undefined,
    created_at: "2026-12-14T11:00:00Z",
    html_url: "https://example.invalid/actions/runs/202",
  });
  const result = verify([older, newer], { 101: successfulJobs(), 202: successfulJobs() });
  assert.equal(result.runId, 202);
  assert.equal(result.url, newer.html_url);
});

test("U6 CLI --input接受简化形态与API原样形态", async () => {
  const shapes = [
    { runs: [run()], jobs: { 101: successfulJobs() } },
    {
      runs: { workflow_runs: [run()] },
      jobs: { 101: { jobs: successfulJobs() } },
    },
  ];
  for (const shape of shapes) {
    const path = await inputFile(shape);
    const result = await cli(["--repo", repository, "--sha", sha, "--input", path]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).verified, true);
  }
});

test("U7 参数错误退出2；无令牌、无效JSON与API错误均安全降级", async () => {
  const invalidArgument = await cli(["--repo", repository, "--sha", "ABC"]);
  assert.equal(invalidArgument.status, 2);
  assert.equal(JSON.parse(invalidArgument.stdout).error.code, "INVALID_ARGUMENT");

  const noToken = await cli(["--repo", repository, "--sha", sha]);
  assert.equal(noToken.status, 0);
  assert.equal(JSON.parse(noToken.stdout).verified, false);

  const invalidPath = await inputFile("{not json");
  const invalidJson = await cli(["--repo", repository, "--sha", sha, "--input", invalidPath]);
  assert.equal(invalidJson.status, 0);
  assert.equal(JSON.parse(invalidJson.stdout).verified, false);

  const secret = "SENSITIVE_TOKEN_VALUE";
  await withServer((request, response) => {
    response.writeHead(500, { "content-type": "text/plain" });
    response.end(`failure ${request.headers.authorization}`);
  }, async (base) => {
    const failed = await cli(["--repo", repository, "--sha", sha], {
      GH_TOKEN: secret,
      GITHUB_API_URL: base,
    });
    assert.equal(failed.status, 0);
    assert.equal(JSON.parse(failed.stdout).verified, false);
    assert.equal(`${failed.stdout}${failed.stderr}`.includes(secret), false);
  });
});

test("U8 API请求带Bearer认证且只访问约定的运行与任务路径", async () => {
  const requests = [];
  const secret = "LOCAL_TEST_TOKEN";
  await withServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    response.setHeader("content-type", "application/json");
    if (request.url === `/repos/owner/repo/actions/workflows/ci-matrix.yml/runs?head_sha=${sha}&per_page=100`) {
      response.end(JSON.stringify({ workflow_runs: [run()] }));
      return;
    }
    if (request.url === "/repos/owner/repo/actions/runs/101/jobs?per_page=100") {
      response.end(JSON.stringify({ jobs: successfulJobs() }));
      return;
    }
    response.writeHead(404);
    response.end("{}");
  }, async (base) => {
    const result = await cli(["--repo", repository, "--sha", sha], {
      GITHUB_TOKEN: secret,
      GITHUB_API_URL: base,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).verified, true);
  });
  assert.deepEqual(requests.map(({ url }) => url), [
    `/repos/owner/repo/actions/workflows/ci-matrix.yml/runs?head_sha=${sha}&per_page=100`,
    "/repos/owner/repo/actions/runs/101/jobs?per_page=100",
  ]);
  assert.deepEqual(requests.map(({ authorization }) => authorization), [
    `Bearer ${secret}`,
    `Bearer ${secret}`,
  ]);
});

// —— 第1轮审查（T-116）证实的缺陷 ——

async function withOpenServer(handler, callback) {
  const server = createServer(handler);
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  try {
    return await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(() => resolvePromise()));
  }
}

const runsPath = `/repos/owner/repo/actions/workflows/ci-matrix.yml/runs?head_sha=${sha}&per_page=100`;

test("F1 HTTP 200 的无效JSON不把响应内容或令牌写进输出", async () => {
  const marker = "LEAKMARK_SECRET_7f3a";
  await withOpenServer((request, response) => {
    response.setHeader("content-type", "application/json");
    // 标记放在正文开头：JSON解析器的报错会引用正文开头的片段。
    response.end(`${marker} ${request.headers.authorization}`);
  }, async (base) => {
    const result = await cli(["--repo", repository, "--sha", sha], { GITHUB_TOKEN: marker, GITHUB_API_URL: base });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).verified, false);
    // 解析器报错会引用正文开头片段（如前10个字符），连前缀也不得出现。
    assert.equal(`${result.stdout}${result.stderr}`.includes(marker.slice(0, 8)), false);
  });
});

test("F2 整次查询有截止时间：响应头或响应体迟迟不完时安全降级", async () => {
  for (const stage of ["headers", "body"]) {
    await withOpenServer((request, response) => {
      if (stage === "body") {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"workflow_runs": [');
      }
      // 不结束响应，模拟持续未完成。
    }, async (base) => {
      const started = Date.now();
      const result = await cli(["--repo", repository, "--sha", sha], {
        GITHUB_TOKEN: "t",
        GITHUB_API_URL: base,
        RELEASE_REUSE_TIMEOUT_MS: "500",
      });
      assert.equal(result.status, 0, `${stage}: ${result.stderr}`);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.verified, false, stage);
      assert.match(payload.reason, /超时/u, stage);
      assert.ok(Date.now() - started < 10000, `${stage} 未在期限内结束`);
    });
  }
});

test("F3 跟随同源分页找到第二页的合格运行；不跟随指向其它主机的分页链接", async () => {
  const notQualified = Array.from({ length: 100 }, (_, index) => run({ id: 1000 + index, conclusion: "failure" }));
  const qualified = run({ id: 2000 });
  const requests = [];
  await withOpenServer((request, response) => {
    requests.push(request.url);
    response.setHeader("content-type", "application/json");
    const base = `http://${request.headers.host}`;
    if (request.url === runsPath) {
      response.setHeader("link", `<${base}${runsPath}&page=2>; rel="next", <${base}${runsPath}&page=2>; rel="last"`);
      response.end(JSON.stringify({ workflow_runs: notQualified }));
      return;
    }
    if (request.url === `${runsPath}&page=2`) {
      response.end(JSON.stringify({ workflow_runs: [qualified] }));
      return;
    }
    if (request.url === "/repos/owner/repo/actions/runs/2000/jobs?per_page=100") {
      response.end(JSON.stringify({ jobs: successfulJobs() }));
      return;
    }
    response.writeHead(404);
    response.end("{}");
  }, async (base) => {
    const result = await cli(["--repo", repository, "--sha", sha], { GITHUB_TOKEN: "t", GITHUB_API_URL: base });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.verified, true, payload.reason);
    assert.equal(payload.runId, 2000);
  });
  assert.ok(requests.includes(`${runsPath}&page=2`));

  const foreign = [];
  await withOpenServer((request, response) => {
    foreign.push(request.headers.authorization ?? "");
    response.end("{}");
  }, async (other) => {
    await withOpenServer((request, response) => {
      response.setHeader("content-type", "application/json");
      response.setHeader("link", `<${other}${runsPath}&page=2>; rel="next"`);
      response.end(JSON.stringify({ workflow_runs: notQualified }));
    }, async (base) => {
      const result = await cli(["--repo", repository, "--sha", sha], { GITHUB_TOKEN: "t", GITHUB_API_URL: base });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).verified, false);
    });
  });
  assert.deepEqual(foreign, []);
});

// —— 第2轮审查（T-116）证实的缺陷 ——

function cliBounded(args, env, limitMs) {
  return new Promise((resolvePromise) => {
    execFile(process.execPath, [script, ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
      encoding: "utf8",
      timeout: limitMs,
      killSignal: "SIGKILL",
    }, (error, stdout, stderr) => {
      resolvePromise({ status: error ? error.code ?? null : 0, signal: error?.signal ?? null, stdout, stderr });
    });
  });
}

test("G1 并发任务请求之一失败后取消其余请求，进程在期限内退出", async () => {
  const timers = [];
  await withOpenServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === runsPath) {
      response.end(JSON.stringify({ workflow_runs: [run({ id: 301 }), run({ id: 302 })] }));
      return;
    }
    if (request.url === "/repos/owner/repo/actions/runs/301/jobs?per_page=100") {
      setTimeout(() => response.end("not json"), 200);
      return;
    }
    if (request.url === "/repos/owner/repo/actions/runs/302/jobs?per_page=100") {
      response.writeHead(200);
      response.write('{"jobs": [');
      const timer = setInterval(() => response.write(" "), 100);
      timers.push(timer);
      response.on("close", () => clearInterval(timer));
      return;
    }
    response.writeHead(404);
    response.end("{}");
  }, async (base) => {
    const result = await cliBounded(["--repo", repository, "--sha", sha], {
      GITHUB_TOKEN: "t",
      GITHUB_API_URL: base,
      RELEASE_REUSE_TIMEOUT_MS: "3000",
    }, 15000);
    assert.equal(result.signal, null, "进程未在期限内退出");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).verified, false);
  });
  for (const timer of timers) clearInterval(timer);
});

test("G2 Link 头 rel 参数不在首位、链接为相对路径时仍翻页", async () => {
  const notQualified = Array.from({ length: 100 }, (_, index) => run({ id: 4000 + index, conclusion: "failure" }));
  await withOpenServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === runsPath) {
      response.setHeader("link", `<${runsPath}&page=2>; type="application/json"; rel="next"`);
      response.end(JSON.stringify({ workflow_runs: notQualified }));
      return;
    }
    if (request.url === `${runsPath}&page=2`) {
      response.end(JSON.stringify({ workflow_runs: [run({ id: 5000 })] }));
      return;
    }
    if (request.url === "/repos/owner/repo/actions/runs/5000/jobs?per_page=100") {
      response.end(JSON.stringify({ jobs: successfulJobs() }));
      return;
    }
    response.writeHead(404);
    response.end("{}");
  }, async (base) => {
    const result = await cli(["--repo", repository, "--sha", sha], { GITHUB_TOKEN: "t", GITHUB_API_URL: base });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.verified, true, payload.reason);
    assert.equal(payload.runId, 5000);
  });
});

// —— 第3轮审查（T-116）证实的缺陷：Link 头的空列表项须被忽略 ——

test("G3 Link 头含空列表项（多余逗号）时仍翻页", async () => {
  const notQualified = Array.from({ length: 100 }, (_, index) => run({ id: 6000 + index, conclusion: "failure" }));
  for (const prefix of [", ", ",, ", " , ,"]) {
    await withOpenServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === runsPath) {
        response.setHeader("link", `${prefix}<${runsPath}&page=2>; type="application/json"; rel="next"`);
        response.end(JSON.stringify({ workflow_runs: notQualified }));
        return;
      }
      if (request.url === `${runsPath}&page=2`) {
        response.end(JSON.stringify({ workflow_runs: [run({ id: 7000 })] }));
        return;
      }
      if (request.url === "/repos/owner/repo/actions/runs/7000/jobs?per_page=100") {
        response.end(JSON.stringify({ jobs: successfulJobs() }));
        return;
      }
      response.writeHead(404);
      response.end("{}");
    }, async (base) => {
      const result = await cli(["--repo", repository, "--sha", sha], { GITHUB_TOKEN: "t", GITHUB_API_URL: base });
      assert.equal(result.status, 0, result.stderr);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.verified, true, `${JSON.stringify(prefix)} ${payload.reason}`);
    });
  }
});
