import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  planPlatformCheck,
  parseOriginRepo,
  requestPlatformCheck,
  resultPlatformCheck,
} from "../src/platform-check.js";

const root = resolve(import.meta.dirname, "..");

function temporary(t, prefix = "platform-check-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function riskRepository(t, branch) {
  const directory = temporary(t, "platform-plan-");
  git(directory, "init", "-b", "main");
  git(directory, "config", "user.name", "test");
  git(directory, "config", "user.email", "test@example.invalid");
  mkdirSync(join(directory, "src"));
  mkdirSync(join(directory, "test"));
  writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module", scripts: { test: "node --test test/example.test.js" } }));
  writeFileSync(join(directory, "src", "example.js"), "export const value = 1;\n");
  writeFileSync(join(directory, "test", "example.test.js"), "import test from 'node:test'; test('ok', () => {});\n");
  git(directory, "add", ".");
  git(directory, "commit", "-m", "base");
  const base = git(directory, "rev-parse", "HEAD");
  if (branch !== "main") git(directory, "switch", "-c", branch);
  writeFileSync(join(directory, "src", "example.js"), "import { spawnSync } from 'node:child_process';\nexport const value = spawnSync;\n");
  return { directory, base };
}

function branchExecutor(branch, main = "main") {
  return (_command, args) => {
    const text = args.join(" ");
    if (text.includes("symbolic-ref --quiet --short HEAD")) return { status: 0, stdout: `${branch}\n`, stderr: "" };
    if (text.includes("refs/remotes/origin/HEAD")) return { status: 0, stdout: `origin/${main}\n`, stderr: "" };
    return { status: 1, stdout: "", stderr: "" };
  };
}

test("C1 plan在默认分支阻断，任务分支列出推送与触发命令", (t) => {
  // 固定本机为Linux：在Windows runner上windows会是local（CI实测），与本用例要验证的远端路径无关。
  const main = riskRepository(t, "main");
  const blocked = planPlatformCheck({ project: main.directory, base: main.base, platforms: ["windows"] }, {
    execute: branchExecutor("main"), processPlatform: "linux",
  });
  assert.equal(blocked.byPlatform.windows.status, "blocked");
  assert.equal(blocked.byPlatform.windows.reason, "定向测试需在任务分支");

  git(main.directory, "switch", "-c", "task/platform");
  const planned = planPlatformCheck({ project: main.directory, base: main.base, platforms: ["windows"] }, {
    execute: branchExecutor("task/platform"), processPlatform: "linux",
  });
  assert.equal(planned.byPlatform.windows.status, "needs-remote");
  assert.deepEqual(planned.byPlatform.windows.commands, [
    "git push origin task/platform",
    "gh workflow run ci-matrix.yml --ref task/platform -f tier=targeted -f targeted_os=windows -f targeted_tests=\"test/example.test.js\"",
  ]);
});

test("C2 request预览不执行；执行时依次push、触发并找到匹配SHA", () => {
  let calls = 0;
  const preview = requestPlatformCheck({
    project: root, os: "windows", tests: "test/example.test.js", branch: "task/platform", execute: false,
  }, { execute: () => { calls += 1; throw new Error("不得执行"); } });
  assert.equal(calls, 0);
  assert.equal(preview.commands.length, 2);

  const seen = [];
  let dispatched = false;
  const execute = (command, args) => {
    seen.push([command, ...args]);
    const text = args.join(" ");
    if (text.includes("refs/remotes/origin/HEAD")) return { status: 0, stdout: "origin/main\n", stderr: "" };
    if (text.includes("remote get-url origin")) return { status: 0, stdout: "https://github.com/acme/repo.git\n", stderr: "" };
    if (text.includes("task/platform^{commit}")) return { status: 0, stdout: "abc123\n", stderr: "" };
    if (command === "gh" && args[0] === "workflow") {
      dispatched = true;
      return { status: 0, stdout: "https://github.com/acme/repo/actions/runs/42\n", stderr: "✓ Created workflow_dispatch event\n" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const output = requestPlatformCheck({
    project: root, os: "windows", tests: "test/example.test.js", branch: "task/platform", execute: true,
  }, { execute, now: () => Date.parse("2030-01-01T00:00:00Z") });
  const push = seen.findIndex((row) => row[0] === "git" && row.includes("push"));
  const dispatch = seen.findIndex((row) => row[0] === "gh" && row[1] === "workflow");
  assert.ok(push >= 0 && dispatch > push);
  assert.deepEqual({ runId: output.runId, sha: output.sha, origin: output.origin }, {
    runId: 42, sha: "abc123", origin: "https://github.com/acme/repo.git",
  });
});

function resultExecutor(view, evidence = {}, platform = "windows") {
  return (command, args) => {
    if (command === "git" && args.join(" ").includes("remote get-url origin")) {
      return { status: 0, stdout: "https://github.com/acme/repo.git\n", stderr: "" };
    }
    if (command !== "gh") throw new Error(`unexpected command: ${command}`);
    if (args[0] === "run" && args[1] === "view") return { status: 0, stdout: JSON.stringify(view), stderr: "" };
    if (args[0] === "run" && args[1] === "download") {
      const destination = args[args.indexOf("-D") + 1];
      for (const [node, files] of Object.entries(evidence)) {
        const runner = platform === "ubuntu" ? "ubuntu-24.04" : `${platform}-latest`;
        const artifact = join(destination, `triage-${runner}-node-${node}`);
        mkdirSync(artifact, { recursive: true });
        writeFileSync(join(artifact, "files.json"), JSON.stringify({ files }));
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
}

const complete = { headSha: "abc", status: "completed", conclusion: "success", url: "https://example.invalid/run" };

function result(options, execute) {
  return resultPlatformCheck({
    project: root, run: "1", sha: "abc", os: "windows", tests: "test/a.test.js", ...options,
  }, { execute });
}

test("C3 SHA不符、未完成与取消都不verified，取消保留失败", () => {
  const mismatch = result({}, resultExecutor({ ...complete, headSha: "other" }));
  assert.equal(mismatch.status, "sha-mismatch");
  const incomplete = result({}, resultExecutor({ ...complete, status: "in_progress", conclusion: null }));
  assert.equal(incomplete.status, "incomplete");
  const cancelled = result({}, resultExecutor({
    ...complete,
    conclusion: "cancelled",
    jobs: [{ name: "windows", conclusion: "failure", steps: [{ name: "test", conclusion: "failure" }] }],
  }));
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.carryOver.length, 2);
});

test("C4 逐文件区分passed、failed、skipped、not-executed，两个Node都须满足", () => {
  const evidence = {
    "22.13.0": {
      "test/pass.test.js": { pass: 2, fail: 0, skip: [], todo: 0 },
      "test/fail.test.js": { pass: 0, fail: 1, skip: [], todo: 0 },
      "test/skip.test.js": { pass: 0, fail: 0, skip: [{ name: "case", reason: "unsupported" }], todo: 0 },
    },
    "26.13.1": {
      "test/pass.test.js": { pass: 1, fail: 0, skip: [], todo: 0 },
      "test/fail.test.js": { pass: 1, fail: 0, skip: [], todo: 0 },
      "test/skip.test.js": { pass: 1, fail: 0, skip: [], todo: 0 },
    },
  };
  const output = resultPlatformCheck({
    project: root, run: "1", sha: "abc", os: "windows",
    tests: "test/pass.test.js test/fail.test.js test/skip.test.js test/missing.test.js",
  }, { execute: resultExecutor(complete, evidence) });
  assert.equal(output.verified, false);
  assert.equal(output.tests["test/pass.test.js"]["22.13.0"].status, "passed");
  assert.equal(output.tests["test/fail.test.js"]["22.13.0"].status, "failed");
  assert.equal(output.tests["test/skip.test.js"]["22.13.0"].status, "pending-verification");
  assert.equal(output.tests["test/missing.test.js"]["26.13.1"].status, "not-executed");
});

test("C5 仅unsupported且原因匹配的跳过可通过", (t) => {
  const capabilities = join(temporary(t), "capabilities.json");
  writeFileSync(capabilities, JSON.stringify({ features: [{
    id: "mode", description: "权限位", platforms: { linux: "supported", windows: "unsupported", macos: "supported" }, skipReason: "POSIX mode",
  }] }));
  const skipped = { "test/a.test.js": { pass: 0, fail: 0, skip: [{ name: "mode", reason: "POSIX mode unavailable" }], todo: 0 } };
  const evidence = { "22.13.0": skipped, "26.13.1": skipped };
  const allowed = result({ capabilities }, resultExecutor(complete, evidence));
  assert.equal(allowed.verified, true);
  assert.equal(allowed.tests["test/a.test.js"]["22.13.0"].status, "skipped-allowed");

  writeFileSync(capabilities, JSON.stringify({ features: [{
    id: "mode", description: "权限位", platforms: { linux: "supported", windows: "supported", macos: "supported" }, skipReason: "POSIX mode",
  }] }));
  const denied = result({ capabilities }, resultExecutor(complete, evidence));
  assert.equal(denied.verified, false);
  assert.equal(denied.tests["test/a.test.js"]["22.13.0"].status, "pending-verification");
});

test("C5a 限定文件与完整用例名的跳过仅在声明的不支持平台放行", () => {
  const capabilities = join(root, "test/fixtures/platform-capabilities.json");
  const testFile = "test/host-check.test.js";
  const testName = "H19 Windows 上守卫不支持时 Claude Code 与 Antigravity 各项均为 unknown";
  const skipReason = "仅在Windows上运行";

  const check = ({ os, file = testFile, name = testName, reason = skipReason, row }) => {
    const files = row ?? { [file]: { pass: 0, fail: 0, skip: [{ name, reason }], todo: 0 } };
    const evidence = { "22.13.0": files, "26.13.1": files };
    return result({ os, tests: file, capabilities }, resultExecutor(complete, evidence, os));
  };

  for (const os of ["ubuntu", "macos"]) {
    const output = check({ os });
    assert.equal(output.verified, true, os);
    assert.equal(output.tests[testFile]["22.13.0"].status, "skipped-allowed", os);
  }

  for (const [label, options, expectedStatus] of [
    ["错误文件", { os: "ubuntu", file: "test/other.test.js" }, "pending-verification"],
    ["错误用例", { os: "ubuntu", name: `${testName}（其它）` }, "pending-verification"],
    ["错误原因", { os: "ubuntu", reason: "仅在Windows运行" }, "pending-verification"],
    ["非字符串原因", { os: "macos", reason: [skipReason] }, "pending-verification"],
    ["错误平台", { os: "windows" }, "pending-verification"],
    ["失败证据", { os: "ubuntu", row: { [testFile]: { pass: 0, fail: 1, skip: [], todo: 0 } } }, "failed"],
    ["无证据", { os: "ubuntu", row: {} }, "not-executed"],
  ]) {
    const output = check(options);
    assert.equal(output.verified, false, label);
    assert.equal(output.tests[options.file ?? testFile]["22.13.0"].status, expectedStatus, label);
  }
});

test("C5b 能力范围字段必须成对且为非空字符串", (t) => {
  const capabilities = join(temporary(t), "capabilities.json");
  const base = {
    id: "scoped",
    description: "限定用例",
    platforms: { linux: "unsupported", windows: "supported", macos: "unsupported" },
    skipReason: "^仅在Windows上运行$",
  };
  const evidence = {
    "22.13.0": { "test/a.test.js": { pass: 0, fail: 0, skip: [{ name: "case", reason: "仅在Windows上运行" }], todo: 0 } },
    "26.13.1": { "test/a.test.js": { pass: 0, fail: 0, skip: [{ name: "case", reason: "仅在Windows上运行" }], todo: 0 } },
  };
  for (const scope of [
    { testFile: "test/a.test.js" },
    { testName: "case" },
    { testFile: "", testName: "case" },
    { testFile: "test/a.test.js", testName: "" },
    { testFile: "test/a.test.js", testName: " " },
    { testFile: 1, testName: "case" },
  ]) {
    writeFileSync(capabilities, JSON.stringify({ features: [{ ...base, ...scope }] }));
    assert.throws(
      () => result({ os: "ubuntu", capabilities }, resultExecutor(complete, evidence, "ubuntu")),
      (error) => error?.code === "INVALID_ARGUMENT",
      JSON.stringify(scope),
    );
  }
});

test("C6 Android固定报告无runner且不执行命令", () => {
  const output = resultPlatformCheck({ project: root, run: "1", sha: "abc", os: "android", tests: "test/a.test.js" }, {
    execute: () => { throw new Error("不得执行"); },
  });
  assert.deepEqual(output, { verified: false, status: "unverified-no-runner", os: "android", tests: ["test/a.test.js"] });
});

test("C7 platform-reporter统计pass、fail、skip、todo与加载失败", (t) => {
  const directory = temporary(t, "platform-reporter-");
  const mixed = join(directory, "mixed.test.js");
  const broken = join(directory, "broken.test.js");
  const output = join(directory, "files.json");
  writeFileSync(mixed, `
    import test from "node:test";
    test("pass", () => {});
    test("fail", () => { throw new Error("boom"); });
    test("skip", { skip: "not here" }, () => {});
    test("todo", { todo: "later" }, () => {});
  `);
  writeFileSync(broken, "export {\n");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [
    "--test",
    // Windows上绝对路径（D:\\…）不能作模块说明符，须用file URL（CI实测）。
    `--test-reporter=${pathToFileURL(join(root, "src", "platform-reporter.js")).href}`,
    `--test-reporter-destination=${output}`,
    mixed, broken,
  ], { cwd: root, encoding: "utf8", env });
  assert.equal(run.error, undefined);
  const files = JSON.parse(readFileSync(output, "utf8")).files;
  const mixedRow = files[relative(root, mixed).split("\\").join("/")];
  const brokenRow = files[relative(root, broken).split("\\").join("/")];
  assert.deepEqual(mixedRow, {
    pass: 1, fail: 1, skip: [{ name: "skip", reason: "not here" }], todo: 1,
    passNames: ["pass"], failNames: ["fail"], todoNames: ["todo"],
  });
  assert.equal(brokenRow.fail, 1);
});

// —— 第1轮审查（T-130）证实的缺陷 ——

function unknownDefaultExecutor(seen) {
  return (command, args) => {
    seen.push([command, ...args]);
    const text = args.join(" ");
    if (text.includes("refs/remotes/origin/HEAD")) return { status: 1, stdout: "", stderr: "" };
    if (command === "gh" && args[0] === "repo") return { status: 1, stdout: "", stderr: "not logged in" };
    if (text.includes("symbolic-ref --quiet --short HEAD")) return { status: 0, stdout: "task/platform\n", stderr: "" };
    if (text.includes("show-ref")) return { status: 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
}

test("C8 无法确定默认分支时拒绝推送（fail closed）", () => {
  const seen = [];
  assert.throws(() => requestPlatformCheck({
    project: root, os: "windows", tests: "test/example.test.js", branch: "task/platform", execute: true,
  }, { execute: unknownDefaultExecutor(seen) }), (error) => error?.code === "INVALID_STATE");
  assert.equal(seen.some((row) => row[0] === "git" && row.includes("push")), false);
});

test("C9 工作流按全部空白（含换行）切分用例，不只读第一行", () => {
  const workflow = readFileSync(join(root, ".github", "workflows", "ci-matrix.yml"), "utf8");
  assert.equal(/read -r -a selected <<<\s*"?\$/u.test(workflow), false);
  assert.match(workflow, /set -f/u);
});

test("C10 只认gh返回的本次运行链接，且须属于origin的仓库", () => {
  const outputs = [
    ["", "✓ Created workflow_dispatch event for ci-matrix.yml at task/platform\nhttps://github.com/acme/repo/actions/runs/7\n", 7],
    ["https://github.com/other/repo/actions/runs/9\n", "", null],
    ["✓ Created workflow_dispatch event\n", "", null],
  ];
  for (const [stdout, stderr, expected] of outputs) {
    const execute = (command, args) => {
      const text = args.join(" ");
      if (text.includes("refs/remotes/origin/HEAD")) return { status: 0, stdout: "origin/main\n", stderr: "" };
      if (text.includes("remote get-url origin")) return { status: 0, stdout: "git@github.com:acme/repo.git\n", stderr: "" };
      if (text.includes("task/platform^{commit}")) return { status: 0, stdout: "abc123\n", stderr: "" };
      if (command === "gh" && args[0] === "workflow") return { status: 0, stdout, stderr };
      if (command === "gh") throw new Error(`不应调用：gh ${text}`);
      return { status: 0, stdout: "", stderr: "" };
    };
    const output = requestPlatformCheck({
      project: root, os: "windows", tests: "test/example.test.js", branch: "task/platform", execute: true,
    }, { execute });
    assert.equal(output.runId, expected);
    if (expected === null) assert.match(output.reason, /无法确认/u);
  }
});

test("C11 推送前先报告目标（origin、分支、提交）", () => {
  const order = [];
  const execute = (command, args) => {
    const text = args.join(" ");
    if (command === "git" && args.includes("push")) order.push("push");
    if (text.includes("refs/remotes/origin/HEAD")) return { status: 0, stdout: "origin/main\n", stderr: "" };
    if (text.includes("remote get-url origin")) return { status: 0, stdout: "https://github.com/acme/repo.git\n", stderr: "" };
    if (text.includes("task/platform^{commit}")) return { status: 0, stdout: "abc123\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  requestPlatformCheck({
    project: root, os: "windows", tests: "test/example.test.js", branch: "task/platform", execute: true,
  }, {
    execute,
    log: (event) => order.push(`${event.event}:${event.origin}:${event.branch}:${event.sha}`),
  });
  assert.deepEqual(order, ["push-target:https://github.com/acme/repo.git:task/platform:abc123", "push"]);
});

test("C12 数组形式的用例同样校验数量与格式；空集合不能被核验", () => {
  for (const tests of [[], ["../x.test.js"], Array.from({ length: 51 }, (_, index) => `test/t${index}.test.js`)]) {
    assert.throws(() => result({ tests }, resultExecutor(complete, {})), (error) => error?.code === "INVALID_ARGUMENT");
    assert.throws(() => requestPlatformCheck({
      project: root, os: "windows", tests, branch: "task/platform", execute: false,
    }, { execute: () => { throw new Error("不得执行"); } }), (error) => error?.code === "INVALID_ARGUMENT");
  }
});

// —— 第2轮审查（T-130）证实的缺陷 ——

test("C13 默认分支只按origin确定（ls-remote --symref origin HEAD），不用gh repo view的其它仓库", () => {
  const seen = [];
  const execute = (command, args) => {
    seen.push([command, ...args]);
    const text = args.join(" ");
    if (text.includes("refs/remotes/origin/HEAD")) return { status: 1, stdout: "", stderr: "" };
    if (command === "git" && args.includes("ls-remote")) return { status: 0, stdout: "ref: refs/heads/main\tHEAD\nabc\tHEAD\n", stderr: "" };
    if (command === "gh" && args[0] === "repo") return { status: 0, stdout: "develop\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.throws(() => requestPlatformCheck({
    project: root, os: "windows", tests: "test/example.test.js", branch: "main", execute: true,
  }, { execute }), (error) => error?.code === "INVALID_STATE");
  assert.equal(seen.some((row) => row[0] === "git" && row.includes("push")), false);
  assert.equal(seen.some((row) => row[0] === "gh" && row[1] === "repo"), false);
});

test("C14 并发请求产生的同SHA运行不会被认作本次：以gh返回的运行ID为准，不列运行猜测", () => {
  const calls = [];
  const execute = (command, args) => {
    calls.push([command, ...args]);
    const text = args.join(" ");
    if (text.includes("refs/remotes/origin/HEAD")) return { status: 0, stdout: "origin/main\n", stderr: "" };
    if (text.includes("remote get-url origin")) return { status: 0, stdout: "https://github.com/acme/repo.git\n", stderr: "" };
    if (text.includes("task/platform^{commit}")) return { status: 0, stdout: "abc123\n", stderr: "" };
    if (command === "gh" && args[0] === "workflow") return { status: 0, stdout: "https://github.com/acme/repo/actions/runs/6\n", stderr: "" };
    if (command === "gh" && args[0] === "run" && args[1] === "list") {
      return { status: 0, stdout: JSON.stringify([{ databaseId: 5, headSha: "abc123", createdAt: "2030-01-01T00:00:00Z", url: "other" }]), stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const output = requestPlatformCheck({
    project: root, os: "windows", tests: "test/example.test.js", branch: "task/platform", execute: true,
  }, { execute });
  assert.equal(output.runId, 6);
  assert.equal(calls.some((row) => row[0] === "gh" && row[1] === "run"), false);
});

test("C15 gh用-R绑定origin的仓库；origin无法解析时推送前拒绝", () => {
  assert.equal(parseOriginRepo("https://github.com/acme/repo.git"), "github.com/acme/repo");
  assert.equal(parseOriginRepo("https://user@GitHub.com/acme/repo/"), "github.com/acme/repo");
  assert.equal(parseOriginRepo("git@github.com:acme/repo.git"), "github.com/acme/repo");
  assert.equal(parseOriginRepo("ssh://git@ghe.example.com:22/acme/repo.git"), "ghe.example.com/acme/repo");
  for (const bad of ["/srv/repo.git", "file:///srv/repo.git", "https://github.com/repo.git", "", "https://github.com/acme/../x"]) {
    assert.equal(parseOriginRepo(bad), null, bad);
  }
  const seen = [];
  const execute = (origin) => (command, args) => {
    seen.push([command, ...args]);
    const text = args.join(" ");
    if (text.includes("refs/remotes/origin/HEAD")) return { status: 0, stdout: "origin/main\n", stderr: "" };
    if (text.includes("remote get-url origin")) return { status: 0, stdout: `${origin}\n`, stderr: "" };
    if (text.includes("task/platform^{commit}")) return { status: 0, stdout: "abc123\n", stderr: "" };
    if (command === "gh" && args[0] === "workflow") return { status: 0, stdout: "https://github.com/acme/repo/actions/runs/3\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const options = { project: root, os: "windows", tests: "test/example.test.js", branch: "task/platform", execute: true };
  const output = requestPlatformCheck(options, { execute: execute("https://github.com/acme/repo.git") });
  const dispatch = seen.find((row) => row[0] === "gh" && row[1] === "workflow");
  assert.equal(dispatch[dispatch.indexOf("-R") + 1], "github.com/acme/repo");
  assert.equal(output.repo, "github.com/acme/repo");
  seen.length = 0;
  assert.throws(() => requestPlatformCheck(options, { execute: execute("/srv/repo.git") }), (error) => error?.code === "INVALID_STATE");
  assert.equal(seen.some((row) => row[0] === "git" && row.includes("push")), false);
});

test("C16 result同样用-R绑定origin，且运行ID须为正整数", () => {
  const seen = [];
  const base = resultExecutor(complete, {});
  const execute = (command, args) => { seen.push([command, ...args]); return base(command, args); };
  result({}, execute);
  for (const row of seen.filter((item) => item[0] === "gh")) {
    assert.equal(row[row.indexOf("-R") + 1], "github.com/acme/repo", row.join(" "));
  }
  for (const bad of ["-R", "0", "1a", ""]) {
    assert.throws(() => result({ run: bad }, resultExecutor(complete, {})), (error) => error?.code === "INVALID_ARGUMENT");
  }
});

test("C17 超出安全整数的运行ID原样保留为字符串，不丢精度", () => {
  const execute = (command, args) => {
    const text = args.join(" ");
    if (text.includes("refs/remotes/origin/HEAD")) return { status: 0, stdout: "origin/main\n", stderr: "" };
    if (text.includes("remote get-url origin")) return { status: 0, stdout: "https://github.com/acme/repo.git\n", stderr: "" };
    if (text.includes("task/platform^{commit}")) return { status: 0, stdout: "abc123\n", stderr: "" };
    if (command === "gh" && args[0] === "workflow") {
      return { status: 0, stdout: "https://github.com/acme/repo/actions/runs/9007199254740993\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const output = requestPlatformCheck({
    project: root, os: "windows", tests: "test/example.test.js", branch: "task/platform", execute: true,
  }, { execute });
  assert.equal(String(output.runId), "9007199254740993");
});
