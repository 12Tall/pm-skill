import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(ROOT, "scripts", "test-affected.js");
const GIT = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true });
const HAS_GIT = !GIT.error && GIT.status === 0;

function run(root, args = ["--list"]) {
  return spawnSync(process.execPath, [CLI, ...args, "--root", root], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
}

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
  const root = mkdtempSync(join(tmpdir(), "pm-affected-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const defaults = {
    "package.json": `${JSON.stringify({
      private: true,
      type: "module",
      scripts: { test: "node --test --test-reporter=tap test/fallback.test.js test/test-portability.test.js" },
    }, null, 2)}\n`,
    "test/fallback.test.js": "export {};\n",
    "test/test-portability.test.js": "export {};\n",
  };
  for (const [path, text] of Object.entries({ ...defaults, ...files })) put(root, path, text);
  git(root, ["init"]);
  git(root, ["add", "."]);
  git(root, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", "initial"]);
  return root;
}

function payload(result, stream = "stdout") {
  assert.equal(result.signal, null);
  const text = result[stream].trim().split("\n")[0] ?? "";
  assert.doesNotThrow(() => JSON.parse(text), result.stderr || result.stdout);
  return JSON.parse(text);
}

test("A1 改动JS经传递import选择依赖测试", (t) => {
  const root = fixture(t, {
    "src/a.js": "export const a = 1;\n",
    "src/b.js": 'import { a } from "./a.js";\nexport const b = a;\n',
    "test/b.test.js": 'import { b } from "../src/b.js";\nvoid b;\n',
    "test/unrelated.test.js": "export {};\n",
  });
  if (!root) return;
  put(root, "src/a.js", "export const a = 2;\n");
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  const found = payload(result);
  assert.equal(found.tests.includes("test/b.test.js"), true);
  assert.equal(found.tests.includes("test/unrelated.test.js"), false);
  assert.match(found.reasons["test/b.test.js"].join("\n"), /test\/b\.test\.js -> src\/b\.js -> src\/a\.js/u);
});

test("A2 同一调用的路径段字面量生效，注释不生效", (t) => {
  const root = fixture(t, {
    "src/c-cli.js": "export const c = 1;\n",
    "test/path.test.js": 'const target = join(ROOT, "src", "c-cli.js");\nvoid target;\n',
    "test/comment.test.js": "// join(ROOT, \"src\", \"c-cli.js\")\nexport {};\n",
  });
  if (!root) return;
  put(root, "src/c-cli.js", "export const c = 2;\n");
  const found = payload(run(root));
  assert.equal(found.tests.includes("test/path.test.js"), true);
  assert.equal(found.tests.includes("test/comment.test.js"), false);
});

test("A3 新增scripts文件触发能力登记规则", (t) => {
  const root = fixture(t, {
    "test/capabilities-acceptance.test.js": "export {};\n",
  });
  if (!root) return;
  put(root, "scripts/new.js", "export {};\n");
  const found = payload(run(root));
  assert.equal(found.tests.includes("test/capabilities-acceptance.test.js"), true);
  assert.match(found.reasons["test/capabilities-acceptance.test.js"].join("\n"), /规则映射/u);
});

test("A4 Markdown改动选择两个文档测试", (t) => {
  const root = fixture(t, {
    "docs/x.md": "# X\n",
    "test/docs-prose.test.js": "export {};\n",
    "test/doc-links.test.js": "export {};\n",
  });
  if (!root) return;
  put(root, "docs/x.md", "# X2\n");
  const found = payload(run(root));
  assert.equal(found.tests.includes("test/docs-prose.test.js"), true);
  assert.equal(found.tests.includes("test/doc-links.test.js"), true);
});

test("A4b token预算来源改动选择棘轮测试", (t) => {
  const targets = [
    "SKILL.md",
    "roles/pm.md",
    "src/bootstrap-block.js",
    "src/mandatory-rules.js",
    "src/capabilities.js",
    "src/mcp-server.js",
    "test/fixtures/token-budget-baseline.json",
  ];
  const files = Object.fromEntries(targets.map((path) => [path, `${path}\n`]));
  files["test/token-budget.test.js"] = "export {};\n";
  const root = fixture(t, files);
  if (!root) return;
  for (const path of targets) put(root, path, `${path} changed\n`);
  const found = payload(run(root));
  assert.equal(found.tests.includes("test/token-budget.test.js"), true);
  assert.match(found.reasons["test/token-budget.test.js"].join("\n"), /规则映射/u);
});

test("A5 未映射改动回退npm test，无需测试文件不回退", async (t) => {
  await t.test("未映射", (t2) => {
    const root = fixture(t2);
    if (!root) return;
    put(root, "tools/odd.txt", "odd\n");
    const found = payload(run(root));
    assert.deepEqual(found.unmapped, ["tools/odd.txt"]);
    assert.equal(found.tests.includes("test/fallback.test.js"), true);
  });
  await t.test("无需测试", (t2) => {
    const root = fixture(t2, { "PROGRESS.md": "old\n" });
    if (!root) return;
    put(root, "PROGRESS.md", "new\n");
    const found = payload(run(root));
    assert.deepEqual(found.unmapped, []);
    assert.equal(found.tests.includes("test/fallback.test.js"), false);
  });
});

test("A6 旅程只在自身改动时入选", async (t) => {
  const journey = "test/skill-journey-acceptance.test.js";
  await t.test("依赖改动只记录跳过", (t2) => {
    const root = fixture(t2, {
      "src/journey.js": "export const value = 1;\n",
      [journey]: 'import { value } from "../src/journey.js";\nvoid value;\n',
    });
    if (!root) return;
    put(root, "src/journey.js", "export const value = 2;\n");
    const found = payload(run(root));
    assert.equal(found.tests.includes(journey), false);
    assert.equal(found.journeysSkipped.includes(journey), true);
  });
  await t.test("旅程自身改动", (t2) => {
    const root = fixture(t2, { [journey]: "export {};\n" });
    if (!root) return;
    put(root, journey, "export const changed = true;\n");
    const found = payload(run(root));
    assert.equal(found.tests.includes(journey), true);
    assert.equal(found.journeysSkipped.includes(journey), false);
  });
});

test("A7 无改动时清单为空且run退出0", (t) => {
  const root = fixture(t);
  if (!root) return;
  const listed = run(root);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(payload(listed).tests, []);
  const executed = run(root, ["--run"]);
  assert.equal(executed.status, 0, executed.stderr);
  assert.deepEqual(payload(executed, "stderr").tests, []);
});

test("A8 base并入已提交改动且未跟踪测试自身入选", (t) => {
  const root = fixture(t, { "src/base.js": "export const value = 1;\n" });
  if (!root) return;
  const base = git(root, ["rev-parse", "HEAD"]);
  put(root, "src/base.js", "export const value = 2;\n");
  git(root, ["add", "src/base.js"]);
  git(root, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", "base change"]);
  put(root, "test/new.test.js", "export {};\n");
  const found = payload(run(root, ["--base", base, "--list"]));
  assert.equal(found.changed.includes("src/base.js"), true);
  assert.equal(found.changed.includes("test/new.test.js"), true);
  assert.equal(found.tests.includes("test/new.test.js"), true);
});

test("A9 CLI帮助与参数错误均输出JSON", (t) => {
  if (!HAS_GIT) t.diagnostic("此用例不需要git");
  const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8", windowsHide: true });
  assert.equal(help.status, 0, help.stderr);
  assert.match(payload(help).usage, /test-affected\.js/u);

  for (const args of [["--unknown"], ["--list", "--run"]]) {
    const result = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.equal(payload(result, "stderr").ok, false);
  }
});

test("A10 本仓库list输出可解析JSON", () => {
  const result = spawnSync(process.execPath, [CLI, "--list"], {
    cwd: ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const found = payload(result);
  assert.equal(Array.isArray(found.tests), true);
  assert.equal(readFileSync(CLI, "utf8").startsWith("#!/usr/bin/env node"), true);
});

// —— 第1轮审查（T-115）证实的缺陷 ——

test("R1 未暂存的删除与重命名不使选择器失败，旧路径仍挑出依赖测试", (t) => {
  const root = fixture(t, {
    "src/a.js": "export const a = 1;\n",
    "src/b.js": "export const b = 1;\n",
    "test/a.test.js": 'import { a } from "../src/a.js";\nvoid a;\n',
    "test/b.test.js": 'import { b } from "../src/b.js";\nvoid b;\n',
    "test/gone.test.js": "export {};\n",
  });
  if (!root) return;
  rmSync(join(root, "src", "a.js"));
  rmSync(join(root, "test", "gone.test.js"));
  const moved = readFileSync(join(root, "src", "b.js"), "utf8");
  rmSync(join(root, "src", "b.js"));
  put(root, "src/c.js", moved);
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  const found = payload(result);
  assert.equal(found.tests.includes("test/a.test.js"), true);
  assert.equal(found.tests.includes("test/b.test.js"), true);
  assert.equal(found.tests.includes("test/gone.test.js"), false);
  for (const path of ["src/a.js", "src/b.js", "src/c.js", "test/gone.test.js"]) {
    assert.equal(found.changed.includes(path), true, path);
  }
});

test("R2 测试辅助模块按路径运行CLI或createRequire加载时，依赖传递到测试", (t) => {
  const root = fixture(t, {
    "src/a.js": "export const a = 1;\n",
    "src/b.cjs": "module.exports = 1;\n",
    "test/helper-url.js": 'import { spawnSync } from "node:child_process";\nexport function run() {\n  return spawnSync(process.execPath, [new URL("../src/a.js", import.meta.url).pathname]);\n}\n',
    "test/helper-join.js": 'import { join } from "node:path";\nconst ROOT = join(import.meta.dirname, "..");\nexport const cli = join(ROOT, "src", "a.js");\n',
    "test/helper-require.js": 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nexport const value = require("../src/b.cjs");\n',
    "test/indirect-url.test.js": 'import { run } from "./helper-url.js";\nvoid run;\n',
    "test/indirect-join.test.js": 'import { cli } from "./helper-join.js";\nvoid cli;\n',
    "test/indirect-require.test.js": 'import { value } from "./helper-require.js";\nvoid value;\n',
    "test/direct.test.js": 'import "../src/a.js";\n',
  });
  if (!root) return;
  put(root, "src/a.js", "export const a = 2;\n");
  put(root, "src/b.cjs", "module.exports = 2;\n");
  const found = payload(run(root));
  for (const name of ["test/indirect-url.test.js", "test/indirect-join.test.js", "test/indirect-require.test.js", "test/direct.test.js"]) {
    assert.equal(found.tests.includes(name), true, name);
  }
});

test("R3 带转义的字面量动态导入也建立依赖", (t) => {
  const root = fixture(t, {
    "src/a.js": "export const a = 1;\n",
    "test/escaped-u.test.js": 'await import("../src/\\u0061.js");\n',
    "test/escaped-x.test.js": 'await import("../src/\\x61.js");\n',
    "test/escaped-brace.test.js": 'await import("../src/\\u{61}.js");\n',
    "test/direct.test.js": 'import "../src/a.js";\n',
  });
  if (!root) return;
  put(root, "src/a.js", "export const a = 2;\n");
  const found = payload(run(root));
  for (const name of ["test/escaped-u.test.js", "test/escaped-x.test.js", "test/escaped-brace.test.js"]) {
    assert.equal(found.tests.includes(name), true, name);
  }
});

// —— 第2轮审查（T-115）低级缺陷：require/import() 参数不是单一字面量时不建依赖 ——

test("R4 require 与 import() 的参数含拼接时不当作字面量依赖", (t) => {
  const root = fixture(t, {
    "test/a.js": "export const a = 1;\n",
    "test/a.js.cjs": "module.exports = 1;\n",
    "test/actual.test.js": 'import "./a.js";\n',
    "test/helper.js": 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nexport const value = require("./a.js" + ".cjs");\n',
    "test/indirect.test.js": 'import "./helper.js";\n',
    "test/dynamic.test.js": 'await import("./a.js" + "?x");\n',
  });
  if (!root) return;
  put(root, "test/a.js", "export const a = 2;\n");
  const found = payload(run(root));
  assert.equal(found.tests.includes("test/actual.test.js"), true);
  assert.equal(found.tests.includes("test/indirect.test.js"), false);
  assert.equal(found.tests.includes("test/dynamic.test.js"), false);
});
