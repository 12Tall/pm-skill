import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { planAffectedTests } from "../src/affected-tests.js";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(ROOT, "src", "affected-tests-cli.js");
const GIT = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true });
const HAS_GIT = !GIT.error && GIT.status === 0;

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function put(root, path, text = "export {};\n") {
  const target = join(root, ...path.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

function fixture(t, files = {}) {
  if (!HAS_GIT) {
    t.skip("环境没有可用的git命令");
    return null;
  }
  const root = mkdtempSync(join(tmpdir(), "pm-generic-affected-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(root, "package.json", '{"private":true,"type":"module"}\n');
  for (const [path, text] of Object.entries(files)) put(root, path, text);
  git(root, ["init"]);
  git(root, ["add", "."]);
  const dependencyFiles = Object.keys(files).filter((path) => path.startsWith("node_modules/"));
  if (dependencyFiles.length > 0) git(root, ["add", "-f", ...dependencyFiles]);
  git(root, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", "initial"]);
  return root;
}

function plan(root, options = {}) {
  return planAffectedTests({ root, ...options });
}

function runCli(root, args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [CLI, ...args, "--project", root], {
    cwd: root,
    encoding: "utf8",
    env,
    windowsHide: true,
  });
}

function jsonLine(text) {
  const line = text.trim().split("\n", 1)[0] ?? "";
  assert.doesNotThrow(() => JSON.parse(line), text);
  return JSON.parse(line);
}

test("G1 通用默认按直接与间接import选择测试", (t) => {
  const root = fixture(t, {
    "lib/a.js": "export const a = 1;\n",
    "lib/b.js": 'import { a } from "./a.js";\nexport const b = a;\n',
    "test/a.test.js": 'import { a } from "../lib/a.js";\nvoid a;\n',
    "test/indirect.test.js": 'import { b } from "../lib/b.js";\nvoid b;\n',
    "test/unrelated.test.js": "export {};\n",
  });
  if (!root) return;
  put(root, "lib/a.js", "export const a = 2;\n");
  const found = plan(root);
  assert.deepEqual(found.tests, ["test/a.test.js", "test/indirect.test.js"]);
  assert.equal(found.tests.includes("test/unrelated.test.js"), false);
});

test("G2 改动测试文件本身时直接选中", (t) => {
  const root = fixture(t, { "spec/example-test.mjs": "export {};\n" });
  if (!root) return;
  put(root, "spec/example-test.mjs", "export const changed = true;\n");
  const found = plan(root);
  assert.deepEqual(found.tests, ["spec/example-test.mjs"]);
  assert.match(found.reasons["spec/example-test.mjs"].join("\n"), /测试文件本身发生改动/u);
});

test("G3 node_modules文件不作候选且不进入依赖图", (t) => {
  const root = fixture(t, {
    "lib/a.js": "export const a = 1;\n",
    "test/real.test.js": 'import "../lib/a.js";\n',
    "node_modules/pkg/helper.js": 'import "../../lib/a.js";\n',
    "node_modules/pkg/hidden.test.js": 'import "./helper.js";\n',
  });
  if (!root) return;
  put(root, "lib/a.js", "export const a = 2;\n");
  const found = plan(root);
  assert.equal(found.tests.includes("test/real.test.js"), true);
  assert.equal(found.tests.some((path) => path.startsWith("node_modules/")), false);
});

test("G4 未映射JSON与README均回退全部候选测试", async (t) => {
  for (const [path, text] of [["config/data.json", "{}\n"], ["README.md", "old\n"]]) {
    await t.test(path, (t2) => {
      const root = fixture(t2, {
        [path]: text,
        "test/a.test.js": "export {};\n",
        "spec/b_test.cjs": "module.exports = {};\n",
      });
      if (!root) return;
      put(root, path, `${text.trim()} changed\n`);
      const found = plan(root);
      assert.deepEqual(found.tests, ["spec/b_test.cjs", "test/a.test.js"]);
      assert.deepEqual(found.unmapped, [path]);
    });
  }
});

test("G5 删除与重命名保留旧路径依赖选择", (t) => {
  const root = fixture(t, {
    "lib/deleted.js": "export const value = 1;\n",
    "lib/old.js": "export const value = 1;\n",
    "test/deleted.test.js": 'import "../lib/deleted.js";\n',
    "test/renamed.test.js": 'import "../lib/old.js";\n',
  });
  if (!root) return;
  rmSync(join(root, "lib", "deleted.js"));
  git(root, ["mv", "lib/old.js", "lib/new.js"]);
  const found = plan(root);
  assert.equal(found.tests.includes("test/deleted.test.js"), true);
  assert.equal(found.tests.includes("test/renamed.test.js"), true);
  for (const path of ["lib/deleted.js", "lib/new.js", "lib/old.js"]) {
    assert.equal(found.changed.includes(path), true, path);
  }
});

test("G6 base并入已提交改动", (t) => {
  const root = fixture(t, {
    "lib/a.js": "export const value = 1;\n",
    "test/a.test.js": 'import "../lib/a.js";\n',
  });
  if (!root) return;
  const base = git(root, ["rev-parse", "HEAD"]);
  put(root, "lib/a.js", "export const value = 2;\n");
  git(root, ["add", "lib/a.js"]);
  git(root, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", "change"]);
  const found = plan(root, { base });
  assert.equal(found.base, base);
  assert.deepEqual(found.changed, ["lib/a.js"]);
  assert.deepEqual(found.tests, ["test/a.test.js"]);
});

test("G7 非git目录抛出INVALID_ARGUMENT", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-not-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => plan(root), (error) => {
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.match(error.message, /git仓库/u);
    return true;
  });
});

test("G8 CLI list与run传递测试退出码", async (t) => {
  await t.test("list与通过", (t2) => {
    const root = fixture(t2, { "test/pass.test.js": "import test from 'node:test';\ntest('pass', () => {});\n" });
    if (!root) return;
    put(root, "test/pass.test.js", "import test from 'node:test';\ntest('pass changed', () => {});\n");
    const listed = runCli(root, ["--list"]);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(jsonLine(listed.stdout).tests, ["test/pass.test.js"]);
    const executed = runCli(root, ["--run"]);
    assert.equal(executed.status, 0, executed.stderr);
    assert.deepEqual(jsonLine(executed.stderr).tests, ["test/pass.test.js"]);
  });

  await t.test("失败", (t2) => {
    const root = fixture(t2, { "test/fail.test.js": "import test from 'node:test';\ntest('old', () => {});\n" });
    if (!root) return;
    put(root, "test/fail.test.js", "import test from 'node:test';\ntest('fail', () => { throw new Error('x'); });\n");
    const executed = runCli(root, ["--run"]);
    assert.notEqual(executed.status, 0);
    assert.deepEqual(jsonLine(executed.stderr).tests, ["test/fail.test.js"]);
  });
});

test("G9 alwaysRun、skipUnlessChanged、ruleTests与fallbackTests生效", async (t) => {
  await t.test("始终运行、跳过与规则", (t2) => {
    const root = fixture(t2, {
      "lib/a.js": "export const value = 1;\n",
      "test/skipped.test.js": 'import "../lib/a.js";\n',
      "test/always.test.js": "export {};\n",
      "test/rule.test.js": "export {};\n",
    });
    if (!root) return;
    put(root, "lib/a.js", "export const value = 2;\n");
    const found = plan(root, {
      alwaysRun: [{ path: "test/always.test.js", reason: "固定检查" }],
      skipUnlessChanged: ["test/skipped.test.js"],
      ruleTests: (path) => path === "lib/a.js" ? ["test/rule.test.js"] : [],
    });
    assert.deepEqual(found.tests, ["test/always.test.js", "test/rule.test.js"]);
    assert.deepEqual(found.journeysSkipped, ["test/skipped.test.js"]);
    assert.deepEqual(found.unmapped, []);
  });

  await t.test("自定义回退", (t2) => {
    const root = fixture(t2, {
      "data/value.json": "{}\n",
      "test/a.test.js": "export {};\n",
      "test/b.test.js": "export {};\n",
    });
    if (!root) return;
    put(root, "data/value.json", '{"changed":true}\n');
    let receivedRoot = null;
    let receivedCandidates = null;
    const found = plan(root, {
      fallbackTests: (candidateRoot, candidates) => {
        receivedRoot = candidateRoot;
        receivedCandidates = candidates;
        return ["test/b.test.js"];
      },
    });
    assert.equal(receivedRoot, root);
    assert.deepEqual(receivedCandidates, ["test/a.test.js", "test/b.test.js"]);
    assert.deepEqual(found.tests, ["test/b.test.js"]);
  });
});

test("G10 CommonJS项目的require('./x')建立依赖链，不回退全量", (t) => {
  const root = fixture(t, {
    "lib/a.js": "module.exports = 1;\n",
    "lib/b.js": "const a = require('./a');\nmodule.exports = a + 1;\n",
    "lib/c.cjs": "module.exports = 3;\n",
    "test/b.test.js": "const b = require(\"../lib/b\");\n",
    "test/c.test.js": "const c = require('../lib/c.cjs');\n",
    "test/other.test.js": "module.exports = 0;\n",
  });
  if (!root) return;
  put(root, "lib/a.js", "module.exports = 2;\n");
  put(root, "lib/c.cjs", "module.exports = 4;\n");
  const result = plan(root);
  assert.deepEqual(result.unmapped, []);
  assert.deepEqual(result.tests, ["test/b.test.js", "test/c.test.js"]);
});

test("G11 路径引用链没有到达任何测试时仍算未映射并回退全量", (t) => {
  const root = fixture(t, {
    "data.json": "{}\n",
    "lib/unused.js": "export const p = \"data.json\";\n",
    "test/a.test.js": "export {};\n",
  });
  if (!root) return;
  put(root, "data.json", "{\"x\":1}\n");
  const result = plan(root);
  assert.deepEqual(result.unmapped, ["data.json"]);
  assert.deepEqual(result.tests, ["test/a.test.js"]);
});

test("G12 尚无提交的git仓库：全部文件按新增处理，CLI --list退出0", (t) => {
  if (!HAS_GIT) {
    t.skip("环境没有可用的git命令");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "pm-generic-affected-unborn-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ["init"]);
  put(root, "lib/a.js", "export const a = 1;\n");
  put(root, "test/a.test.js", "import \"../lib/a.js\";\n");
  put(root, "test/b.test.js", "export {};\n");
  git(root, ["add", "lib/a.js"]);
  const result = plan(root);
  assert.deepEqual(result.changed, ["lib/a.js", "test/a.test.js", "test/b.test.js"]);
  assert.deepEqual(result.tests, ["test/a.test.js", "test/b.test.js"]);
  const cli = runCli(root, ["--list"]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).tests, ["test/a.test.js", "test/b.test.js"]);
});
