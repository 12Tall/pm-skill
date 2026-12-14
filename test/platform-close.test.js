import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ProjectStore } from "../src/project-store.js";
import { attributePlatformFailure, closePlatformFailure } from "../src/platform-check.js";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function fixture(t, { platform = "windows", runUrl = "https://example.invalid/failure" } = {}) {
  const project = mkdtempSync(join(tmpdir(), "platform-close-"));
  let store = null;
  // 先关库再删目录：Windows不能删除打开的sqlite（CI实测EBUSY）。
  t.after(() => {
    store?.close();
    rmSync(project, { recursive: true, force: true, maxRetries: 5 });
  });
  mkdirSync(join(project, "test", "fixtures"), { recursive: true });
  writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(project, "test", "example.test.js"), "import test from 'node:test';\ntest('ok', () => {});\n");
  writeFileSync(join(project, "test", "fixtures", "ci-known-failures.json"), "[]\n");
  git(project, "init", "-b", "main");
  git(project, "config", "user.name", "test");
  git(project, "config", "user.email", "test@example.invalid");
  git(project, "add", "package.json", "test");
  git(project, "commit", "-m", "failure");
  const failureSha = git(project, "rev-parse", "HEAD");
  ProjectStore.initialize(project, { name: "平台关闭测试", objective: "合成数据" });
  store = new ProjectStore(project);
  store.apply({
    expectedRevision: 1,
    actor: "test",
    reason: "建立节点与约束",
    changes: [
      { op: "input.add", id: "U-SOURCE", kind: "user", text: "来源", source: "测试" },
      { op: "node.add", id: "N-1", title: "节点" },
      {
        op: "constraint.add", id: "C-1", title: "共有行为", rule: "各平台一致", scope: "平台测试",
        forbidden: "跳过失败", verification: "双平台通过", status: "proposed", sourceInputId: "U-SOURCE", nodeIds: ["N-1"],
      },
    ],
  });
  attributePlatformFailure(store, {
    id: "R-1", node: "N-1", test: "test/example.test.js", assertion: "共有行为必须通过",
    classification: "implementation-defect", decision: "fix-implementation", platform,
    failureSha, runUrl, constraintIds: ["C-1"],
    expectedRevision: store.info().revision, actor: "test",
  });
  return { project, store, failureSha };
}

function commitFix(project, mutate = () => {}) {
  mutate();
  writeFileSync(join(project, "fixed.txt"), "fixed\n");
  git(project, "add", "fixed.txt", "test");
  git(project, "commit", "-m", "fix");
  return git(project, "rev-parse", "HEAD");
}

function passedResult({ sha = "match", os = "windows", status = "passed", url = "https://example.invalid/run" } = {}) {
  return {
    verified: status === "passed",
    status: status === "passed" ? "verified" : "pending-verification",
    os,
    headSha: sha,
    url,
    tests: {
      "test/example.test.js": {
        "22.13.0": { status },
        "26.13.1": { status },
      },
    },
  };
}

function gitAndLocalExecutor(project, localStatus = 0) {
  return (command, args, options = {}) => {
    if (command === "git") return spawnSync(command, args, { ...options, encoding: "utf8" });
    if (command === process.execPath) return { status: localStatus, stdout: "", stderr: "" };
    throw new Error(`不应执行：${command} ${args.join(" ")}`);
  };
}

function closeOptions(store, project, fixSha, overrides = {}) {
  return {
    project, id: "R-1", fixSha, fixRun: "101", regressionRun: "102", regressionOs: "ubuntu",
    expectedRevision: store.info().revision, actor: "test", ...overrides,
  };
}

function successfulRemote(options) {
  return passedResult({ os: options.os, url: `https://example.invalid/run/${options.run}` });
}

test("K1 attribute写入open审查，并沿用分类与决定组合校验", (t) => {
  const { project, store, failureSha } = fixture(t);
  const row = store.reviews()[0];
  assert.deepEqual({
    state: row.state, nodeId: row.nodeId, test: row.test, classification: row.classification,
    decision: row.decision, platform: row.platform, failureSha: row.failureSha,
    evidence: row.evidence, constraintIds: row.constraintIds,
  }, {
    state: "open", nodeId: "N-1", test: "test/example.test.js", classification: "implementation-defect",
    decision: "fix-implementation", platform: "windows", failureSha,
    evidence: "https://example.invalid/failure", constraintIds: ["C-1"],
  });
  const revision = store.info().revision;
  assert.throws(() => attributePlatformFailure(store, {
    id: "R-BAD", node: "N-1", test: "test/example.test.js", assertion: "错误组合",
    classification: "environment", decision: "fix-test", platform: "windows", failureSha,
    expectedRevision: revision, actor: "test",
  }), (error) => error?.code === "INVALID_ARGUMENT");
  assert.equal(store.info().revision, revision);
  assert.equal(project.length > 0, true);
});

test("K2 fix运行SHA不符、平台不符或用例skipped时不关闭且库不变", (t) => {
  const cases = [
    { name: "SHA不符", result: { verified: false, status: "sha-mismatch", url: "x" } },
    { name: "平台不符", result: passedResult({ os: "ubuntu" }) },
    { name: "跳过", result: passedResult({ status: "skipped-allowed" }) },
  ];
  for (const item of cases) {
    const { project, store } = fixture(t);
    const fixSha = commitFix(project);
    const revision = store.info().revision;
    const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
      execute: gitAndLocalExecutor(project),
      resultPlatformCheck: (options) => options.run === "101" ? item.result : successfulRemote(options),
    });
    assert.equal(output.closed, false, item.name);
    assert.equal(store.info().revision, revision, item.name);
    assert.equal(store.reviews()[0].state, "open", item.name);
  }
});

test("K3 缺回归或同平台回归不关闭；不同本机平台退出0后关闭", (t) => {
  {
    const { project, store } = fixture(t);
    const fixSha = commitFix(project);
    const output = closePlatformFailure(store, closeOptions(store, project, fixSha, {
      regressionRun: undefined, regressionOs: undefined,
    }), { execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote });
    assert.equal(output.closed, false);
    assert.match(output.reasons.join(" "), /缺少/u);
  }
  {
    const { project, store } = fixture(t);
    const fixSha = commitFix(project);
    const output = closePlatformFailure(store, closeOptions(store, project, fixSha, {
      regressionOs: "windows",
    }), { execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote });
    assert.equal(output.closed, false);
    assert.match(output.reasons.join(" "), /不同/u);
  }
  {
    const { project, store } = fixture(t);
    const fixSha = commitFix(project);
    const output = closePlatformFailure(store, closeOptions(store, project, fixSha, {
      regressionRun: undefined, regressionOs: undefined, regressionLocal: true,
    }), {
      execute: gitAndLocalExecutor(project), platform: () => "linux", resultPlatformCheck: successfulRemote,
    });
    assert.equal(output.closed, true);
    // execPath在Windows含反斜杠，不能直接拼正则。
    assert.equal(output.review.evidence.includes(`${process.execPath} --test test/example.test.js`), true);
    assert.match(output.review.evidence, /退出码0/u);
  }
});

test("K4 diff新增整文件跳过、基线条目或retries时拒绝并指出文件", async (t) => {
  const mutations = [
    {
      label: "skip",
      mutate: (project) => writeFileSync(join(project, "test", "example.test.js"), "import test from 'node:test';\ntest.skip('all', () => {});\n"),
      expected: /test\/example\.test\.js:\d+/u,
    },
    {
      label: "baseline",
      mutate: (project) => writeFileSync(join(project, "test", "fixtures", "ci-known-failures.json"), "[\"test/example.test.js\"]\n"),
      expected: /test\/fixtures\/ci-known-failures\.json/u,
    },
    {
      label: "retry",
      mutate: (project) => writeFileSync(join(project, "test", "example.test.js"), "import test from 'node:test';\ntest('ok', { retries: 2 }, () => {});\n"),
      expected: /test\/example\.test\.js:\d+/u,
    },
  ];
  for (const item of mutations) {
    await t.test(item.label, (subtest) => {
      const { project, store } = fixture(subtest);
      const fixSha = commitFix(project, () => item.mutate(project));
      const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
        execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote,
      });
      assert.equal(output.closed, false);
      assert.match(output.reasons.join(" "), item.expected);
      assert.equal(store.reviews()[0].state, "open");
    });
  }
});

test("K5 全部满足后resolved并写fixSha与证据；再次close为INVALID_STATE", (t) => {
  const { project, store, failureSha } = fixture(t);
  const fixSha = commitFix(project);
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote,
  });
  assert.equal(output.closed, true);
  assert.equal(output.review.state, "resolved");
  assert.equal(output.review.fixSha, fixSha);
  assert.match(output.review.evidence, new RegExp(failureSha, "u"));
  assert.match(output.review.evidence, /原平台：windows/u);
  assert.match(output.review.evidence, /failure/u);
  assert.match(output.review.evidence, /run\/101/u);
  assert.match(output.review.evidence, /run\/102/u);
  assert.throws(() => closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote,
  }), (error) => error?.code === "INVALID_STATE");
});

test("K6 用户git配置（diff.noprefix、color.diff=always）不能让禁止项检查失效", (t) => {
  for (const [key, value] of [["diff.noprefix", "true"], ["color.diff", "always"], ["diff.mnemonicPrefix", "true"]]) {
    const { project, store } = fixture(t);
    git(project, "config", key, value);
    const fixSha = commitFix(project, () => writeFileSync(
      join(project, "test", "example.test.js"), "import test from 'node:test';\ntest.skip('all', () => {});\n",
    ));
    const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
      execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote,
    });
    assert.equal(output.closed, false, key);
    assert.match(output.reasons.join(" "), /test\/example\.test\.js:\d+/u, key);
  }
});

test("K7 本机回归要求工作树干净：未提交的改动不能冒充修复SHA的结果", (t) => {
  const { project, store } = fixture(t);
  const fixSha = commitFix(project);
  writeFileSync(join(project, "test", "example.test.js"), "import test from 'node:test';\ntest('patched', () => {});\n");
  const revision = store.info().revision;
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha, {
    regressionRun: undefined, regressionOs: undefined, regressionLocal: true,
  }), { execute: gitAndLocalExecutor(project), platform: () => "linux", resultPlatformCheck: successfulRemote });
  assert.equal(output.closed, false);
  assert.match(output.reasons.join(" "), /工作树/u);
  assert.equal(store.info().revision, revision);
});

test("K8 基线只删除条目不算新增；新增或改宽条目仍拒绝", (t) => {
  const write = (project, value) => writeFileSync(
    join(project, "test", "fixtures", "ci-known-failures.json"), `${JSON.stringify(value)}\n`,
  );
  const seed = { version: 1, entries: [{ file: "test/a.test.js", name: "a" }, { file: "test/b.test.js", name: "b" }] };
  const cases = [
    { label: "删除", key: "DEL", next: { version: 1, entries: [{ file: "test/b.test.js", name: "b" }] }, closed: true },
    { label: "新增", key: "ADD", next: { version: 1, entries: [...seed.entries, { file: "test/example.test.js", name: "ok" }] }, closed: false },
    { label: "改宽", key: "WIDE", next: { version: 1, entries: [{ file: "test/a.test.js", name: "*" }, seed.entries[1]] }, closed: false },
  ];
  for (const item of cases) {
    const { project, store } = fixture(t);
    write(project, seed);
    git(project, "add", "test");
    git(project, "commit", "-m", "seed baseline");
    const failureSha = git(project, "rev-parse", "HEAD");
    const id = `R-${item.key}`;
    attributePlatformFailure(store, {
      id, node: "N-1", test: "test/example.test.js", assertion: "共有行为必须通过",
      classification: "implementation-defect", decision: "fix-implementation", platform: "windows",
      failureSha, expectedRevision: store.info().revision, actor: "test",
    });
    const fixSha = commitFix(project, () => write(project, item.next));
    const output = closePlatformFailure(store, closeOptions(store, project, fixSha, { id }), {
      execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote,
    });
    assert.equal(output.closed, item.closed, `${item.label}: ${JSON.stringify(output.reasons ?? [])}`);
  }
});

test("K9 注释与字符串中的retries、test.skip不算新增重试或跳过", (t) => {
  const { project, store } = fixture(t);
  const fixSha = commitFix(project, () => writeFileSync(join(project, "test", "example.test.js"), [
    "import test from 'node:test';",
    "// retries: 不允许重试；也不用 test.skip( 跳过",
    "/* retry( ) */",
    "const note = \"retries: 0 and test.skip(\";",
    "test('ok', () => { void note; });",
    "",
  ].join("\n")));
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote,
  });
  assert.equal(output.closed, true, JSON.stringify(output.reasons ?? []));
});

test("K10 关闭证据含回归平台与两个Node版本的实际结果", (t) => {
  const { project, store } = fixture(t);
  const fixSha = commitFix(project);
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote,
  });
  assert.equal(output.closed, true);
  assert.match(output.review.evidence, /回归平台：ubuntu/u);
  assert.match(output.review.evidence, /fix结果：22\.13\.0 passed、26\.13\.1 passed/u);
  assert.match(output.review.evidence, /回归结果：22\.13\.0 passed、26\.13\.1 passed/u);
});

test("K11 缩小已有基线条目（删平台）不算新增；去掉限制键或扩平台仍拒绝", (t) => {
  const write = (project, value) => writeFileSync(
    join(project, "test", "fixtures", "ci-known-failures.json"), `${JSON.stringify(value)}\n`,
  );
  const entry = { file: "test/a.test.js", name: "a", platforms: ["linux", "darwin", "win32"], node: "*" };
  const narrow = { file: "test/a.test.js", name: "a", platforms: ["linux", "darwin"], node: "*" };
  const cases = [
    { key: "NARROW", seed: { version: 1, entries: [entry] }, next: { version: 1, entries: [narrow] }, closed: true },
    { key: "WIDEN", seed: { version: 1, entries: [narrow] }, next: { version: 1, entries: [entry] }, closed: false },
    { key: "DROPKEY", seed: { version: 1, entries: [narrow] }, next: { version: 1, entries: [{ file: "test/a.test.js", name: "a", node: "*" }] }, closed: false },
  ];
  for (const item of cases) {
    const { project, store } = fixture(t);
    write(project, item.seed);
    git(project, "add", "test");
    git(project, "commit", "-m", "seed baseline");
    const failureSha = git(project, "rev-parse", "HEAD");
    const id = `R-${item.key}`;
    attributePlatformFailure(store, {
      id, node: "N-1", test: "test/example.test.js", assertion: "共有行为必须通过",
      classification: "implementation-defect", decision: "fix-implementation", platform: "windows",
      failureSha, expectedRevision: store.info().revision, actor: "test",
    });
    const fixSha = commitFix(project, () => write(project, item.next));
    const output = closePlatformFailure(store, closeOptions(store, project, fixSha, { id }), {
      execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote,
    });
    assert.equal(output.closed, item.closed, `${item.key}: ${JSON.stringify(output.reasons ?? [])}`);
  }
});

test("K12 修复后的基线无法解析时拒绝关闭", (t) => {
  const { project, store } = fixture(t);
  const fixSha = commitFix(project, () => writeFileSync(join(project, "test", "fixtures", "ci-known-failures.json"), "[\n"));
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote,
  });
  assert.equal(output.closed, false);
  assert.match(output.reasons.join(" "), /无法解析/u);
});

test("K13 新增键即使值为空对象或空数组也算新增", (t) => {
  for (const [key, value] of [["EMPTYOBJ", {}], ["EMPTYARR", []]]) {
    const { project, store } = fixture(t);
    const file = join(project, "test", "fixtures", "ci-known-failures.json");
    writeFileSync(file, `${JSON.stringify({ version: 1 })}\n`);
    git(project, "add", "test");
    git(project, "commit", "-m", "seed baseline");
    const failureSha = git(project, "rev-parse", "HEAD");
    const id = `R-${key}`;
    attributePlatformFailure(store, {
      id, node: "N-1", test: "test/example.test.js", assertion: "共有行为必须通过",
      classification: "implementation-defect", decision: "fix-implementation", platform: "windows",
      failureSha, expectedRevision: store.info().revision, actor: "test",
    });
    const fixSha = commitFix(project, () => writeFileSync(file, `${JSON.stringify({ version: 1, "test/example.test.js": value })}\n`));
    const output = closePlatformFailure(store, closeOptions(store, project, fixSha, { id }), {
      execute: gitAndLocalExecutor(project), resultPlatformCheck: successfulRemote,
    });
    assert.equal(output.closed, false, key);
    assert.match(output.reasons.join(" "), /新增已知失败条目/u, key);
  }
});

function allowedSkipResult(options, pass = 3, skipNames = ["other"], passNames = ["ok", "目标"]) {
  const row = {
    status: "skipped-allowed", pass, skipNames, passNames, failNames: [], todoNames: [],
    skips: skipNames.map((name) => ({ name, reason: "平台不支持", status: "skipped-allowed" })),
  };
  return {
    verified: true, status: "verified", os: options.os, headSha: "match", url: `https://example.invalid/run/${options.run}`,
    tests: { "test/example.test.js": { "22.13.0": row, "26.13.1": row } },
  };
}

function failureRun(skipNames, { failNames = ["目标"], passNames = ["ok"] } = {}) {
  const row = { status: "failed", fail: failNames.length, skipNames, failNames, passNames, todoNames: [] };
  return { verified: false, status: "pending-verification", os: "windows", tests: { "test/example.test.js": { "22.13.0": row, "26.13.1": row } } };
}

const FAILURE_URL = "https://github.com/acme/repo/actions/runs/100";

test("K14 文件里只有与修复无关、清单允许的平台跳过且有用例通过时可关闭", (t) => {
  const { project, store } = fixture(t, { runUrl: FAILURE_URL });
  const fixSha = commitFix(project);
  const seen = [];
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project),
    resultPlatformCheck: (options) => {
      seen.push([options.run, options.sha]);
      if (options.run === "100") return failureRun(["other"]);
      return options.run === "101" ? allowedSkipResult(options) : successfulRemote(options);
    },
  });
  assert.equal(seen.some(([run, sha]) => run === "100" && sha === store.reviews()[0].failureSha), true);
  assert.equal(output.closed, true, JSON.stringify(output.reasons ?? []));
  assert.match(output.review.evidence, /fix结果：22\.13\.0 skipped-allowed（通过3）/u);
});

test("K15 修复在该测试文件中新增任何skip或todo时拒绝，即使跳过被清单允许", (t) => {
  for (const [key, line] of [
    ["COND", "test('ok', { skip: process.platform === 'win32' && '平台不支持' }, () => {});"],
    ["CALL", "test('ok', (t) => { t.skip('平台不支持'); });"],
    ["TODO", "test('ok', { todo: true }, () => {});"],
  ]) {
    const { project, store } = fixture(t);
    const fixSha = commitFix(project, () => writeFileSync(
      join(project, "test", "example.test.js"), `import test from 'node:test';\n${line}\n`,
    ));
    const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
      execute: gitAndLocalExecutor(project),
      resultPlatformCheck: (options) => options.run === "101" ? allowedSkipResult(options) : successfulRemote(options),
    });
    assert.equal(output.closed, false, key);
    assert.match(output.reasons.join(" "), /test\/example\.test\.js:\d+ 新增跳过或todo/u, key);
  }
});

test("K16 全部被允许跳过、没有通过的用例时不关闭", (t) => {
  const { project, store } = fixture(t);
  const fixSha = commitFix(project);
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project),
    resultPlatformCheck: (options) => options.run === "101" ? allowedSkipResult(options, 0) : successfulRemote(options),
  });
  assert.equal(output.closed, false);
});

test("K17 修复改动跳过条件所依赖的值（不改skip行）使失败用例被跳过→不关闭", (t) => {
  const { project, store } = fixture(t, { runUrl: FAILURE_URL });
  const fixSha = commitFix(project);
  const revision = store.info().revision;
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project),
    resultPlatformCheck: (options) => {
      if (options.run === "100") return failureRun(["other"]);
      return options.run === "101" ? allowedSkipResult(options, 1, ["other", "目标"], ["ok"]) : successfulRemote(options);
    },
  });
  assert.equal(output.closed, false);
  assert.equal(store.info().revision, revision);
});

test("K18 原平台有跳过但审查没有失败运行链接、无法比对时不关闭", (t) => {
  const { project, store } = fixture(t);
  const fixSha = commitFix(project);
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project),
    resultPlatformCheck: (options) => options.run === "101" ? allowedSkipResult(options) : successfulRemote(options),
  });
  assert.equal(output.closed, false);
  assert.match(output.reasons.join(" "), /失败运行/u);
});

test("K19 失败用例与被跳过用例同名时无法区分→不关闭", (t) => {
  const { project, store } = fixture(t, { runUrl: FAILURE_URL });
  const fixSha = commitFix(project);
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project),
    resultPlatformCheck: (options) => {
      if (options.run === "100") return failureRun(["同名"], { failNames: ["同名"], passNames: [] });
      return options.run === "101" ? allowedSkipResult(options, 1, ["同名"], ["同名"]) : successfulRemote(options);
    },
  });
  assert.equal(output.closed, false);
});

test("K20 失败运行证据没有用例名（旧reporter）时不接受跳过", (t) => {
  const { project, store } = fixture(t, { runUrl: FAILURE_URL });
  const fixSha = commitFix(project);
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project),
    resultPlatformCheck: (options) => {
      if (options.run === "100") {
        const row = { status: "failed", fail: 1, skipNames: ["other"] };
        return { verified: false, os: "windows", tests: { "test/example.test.js": { "22.13.0": row, "26.13.1": row } } };
      }
      return options.run === "101" ? allowedSkipResult(options) : successfulRemote(options);
    },
  });
  assert.equal(output.closed, false);
});

test("K21 有失败运行用例名时以名单为准：改动无关用例的skip行不妨碍关闭", (t) => {
  const { project, store } = fixture(t, { runUrl: FAILURE_URL });
  const fixSha = commitFix(project, () => writeFileSync(join(project, "test", "example.test.js"), [
    "import test from 'node:test';",
    "test('ok', () => {});",
    "test('目标', () => {});",
    "test('other', { skip: process.platform === 'win32' && '平台不支持' }, () => {});",
    "",
  ].join("\n")));
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project),
    resultPlatformCheck: (options) => {
      if (options.run === "100") return failureRun(["other"]);
      return options.run === "101" ? allowedSkipResult(options) : successfulRemote(options);
    },
  });
  assert.equal(output.closed, true, JSON.stringify(output.reasons ?? []));
});

test("K22 有用例名时即使文件严格passed，失败用例被删除或改名也不关闭", (t) => {
  const { project, store } = fixture(t, { runUrl: FAILURE_URL });
  const fixSha = commitFix(project);
  const passedWithout = (options) => {
    const row = { status: "passed", pass: 1, skipNames: [], passNames: ["ok"], failNames: [], todoNames: [] };
    return { verified: true, os: options.os, url: "u", tests: { "test/example.test.js": { "22.13.0": row, "26.13.1": row } } };
  };
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project),
    resultPlatformCheck: (options) => {
      if (options.run === "100") return failureRun([]);
      return options.run === "101" ? passedWithout(options) : successfulRemote(options);
    },
  });
  assert.equal(output.closed, false);
});

test("K23 取失败运行出错时按无名单处理（严格passed+新增skip行检查），不抛错", (t) => {
  const { project, store } = fixture(t, { runUrl: FAILURE_URL });
  const fixSha = commitFix(project);
  const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
    execute: gitAndLocalExecutor(project),
    resultPlatformCheck: (options) => {
      if (options.run === "100") throw Object.assign(new Error("gh失败"), { code: "COMMAND_FAILED" });
      return successfulRemote(options);
    },
  });
  assert.equal(output.closed, true, JSON.stringify(output.reasons ?? []));
});

test("K24 失败只出现在一个Node版本时仍用其名单：删除失败用例不关闭，失败用例通过则关闭", (t) => {
  const failureOneNode = () => ({
    verified: false, os: "windows", tests: { "test/example.test.js": {
      "22.13.0": { status: "failed", fail: 1, skipNames: [], failNames: ["目标"], passNames: ["ok"], todoNames: [] },
      "26.13.1": { status: "passed", pass: 2, skipNames: [], failNames: [], passNames: ["ok", "目标"], todoNames: [] },
    } },
  });
  const fixRun = (options, passNames) => {
    const row = { status: "passed", pass: passNames.length, skipNames: [], passNames, failNames: [], todoNames: [] };
    return { verified: true, os: options.os, url: "u", tests: { "test/example.test.js": { "22.13.0": row, "26.13.1": row } } };
  };
  for (const [passNames, closed] of [[["ok"], false], [["ok", "目标"], true]]) {
    const { project, store } = fixture(t, { runUrl: FAILURE_URL });
    const fixSha = commitFix(project);
    const output = closePlatformFailure(store, closeOptions(store, project, fixSha), {
      execute: gitAndLocalExecutor(project),
      resultPlatformCheck: (options) => {
        if (options.run === "100") return failureOneNode();
        return options.run === "101" ? fixRun(options, passNames) : successfulRemote(options);
      },
    });
    assert.equal(output.closed, closed, JSON.stringify(passNames));
  }
});
