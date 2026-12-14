import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { dependencyClosure } from "../src/affected-tests.js";
import { CAPABILITIES } from "../src/capabilities.js";
import {
  cacheDirectory,
  cacheKey,
  clear,
  lookup,
  recordPass,
} from "../src/test-cache.js";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(ROOT, "src", "affected-tests-cli.js");
const HAS_GIT = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true }).status === 0;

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
  const root = mkdtempSync(join(tmpdir(), "pm-test-cache-repo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(root, "package.json", '{"private":true,"type":"module"}\n');
  for (const [path, text] of Object.entries(files)) put(root, path, text);
  git(root, ["init"]);
  git(root, ["add", "."]);
  const ignored = Object.keys(files).filter((path) => path.startsWith("node_modules/"));
  if (ignored.length > 0) git(root, ["add", "-f", ...ignored]);
  git(root, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", "initial"]);
  return root;
}

function stateDirectory(t) {
  const path = mkdtempSync(join(tmpdir(), "pm-test-cache-state-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function runCli(root, state, args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv, PM_SKILL_STATE_DIR: state };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [CLI, ...args, "--project", root], {
    cwd: root,
    encoding: "utf8",
    env,
    windowsHide: true,
  });
}

function planLine(result) {
  for (const output of [result.stderr, result.stdout]) {
    const line = output.trim().split("\n", 1)[0];
    if (line.startsWith("{")) return JSON.parse(line);
  }
  throw new Error("CLI未输出计划JSON");
}

function cacheFiles(state) {
  const base = join(state, "test-cache");
  try {
    return readdirSync(base, { recursive: true }).filter((path) => path.endsWith(".json"));
  } catch {
    return [];
  }
}

test("K1 依赖闭包覆盖导入、路径、join、目录与全局文件，并排除node_modules", (t) => {
  const root = fixture(t, {
    "package-lock.json": "{}\n",
    "lib/entry.js": 'import "./nested.js";\nexport const value = 1;\n',
    "lib/nested.js": "export const nested = true;\n",
    "assets/config.json": "{}\n",
    "dir/f.js": "export const f = true;\n",
    "fixtures/a.json": "{}\n",
    "fixtures/b.txt": "b\n",
    "node_modules/pkg/hidden.js": "export const hidden = true;\n",
    "test/cache.test.js": [
      'import "../lib/entry.js";',
      'const config = "assets/config.json";',
      'const joined = join("dir", "f.js");',
      'const directory = "fixtures/";',
      'const ignored = "node_modules/pkg/hidden.js";',
      "void config; void joined; void directory; void ignored;",
      "",
    ].join("\n"),
  });
  if (!root) return;
  const closure = dependencyClosure({ root, tests: ["test/cache.test.js"] }).get("test/cache.test.js");
  for (const path of [
    "test/cache.test.js",
    "lib/entry.js",
    "lib/nested.js",
    "assets/config.json",
    "dir/f.js",
    "fixtures/a.json",
    "fixtures/b.txt",
    "package.json",
    "package-lock.json",
  ]) assert.equal(closure.includes(path), true, path);
  assert.equal(closure.some((path) => path.startsWith("node_modules/")), false);
  assert.deepEqual(closure, [...closure].sort());
});

test("K2 缓存键只响应闭包内容、Node版本、平台与架构", (t) => {
  const root = fixture(t, { "test/a.test.js": "export {};\n", "lib/in.js": "one\n", "lib/out.js": "one\n" });
  if (!root) return;
  const options = { root, test: "test/a.test.js", files: ["test/a.test.js", "lib/in.js"] };
  const original = cacheKey(options);
  put(root, "lib/out.js", "two\n");
  assert.equal(cacheKey(options), original);
  put(root, "lib/in.js", "two\n");
  assert.notEqual(cacheKey(options), original);
  assert.notEqual(cacheKey({ ...options, node: "v999" }), cacheKey(options));
  assert.notEqual(cacheKey({ ...options, platform: "other" }), cacheKey(options));
  assert.notEqual(cacheKey({ ...options, arch: "other" }), cacheKey(options));
});

test("K3 --run --cache复用全部命中，并只重跑闭包改变的测试", (t) => {
  const root = fixture(t, {
    "lib/a.js": "export const value = 1;\n",
    "lib/b.js": "export const value = 1;\n",
    "test/a.test.js": 'import test from "node:test";\nimport { appendFileSync } from "node:fs";\nimport "../lib/a.js";\ntest("a", () => appendFileSync(process.env.MARKER, "a\\n"));\n',
    "test/b.test.js": 'import test from "node:test";\nimport { appendFileSync } from "node:fs";\nimport "../lib/b.js";\ntest("b", () => appendFileSync(process.env.MARKER, "b\\n"));\n',
  });
  if (!root) return;
  const state = stateDirectory(t);
  const marker = join(tmpdir(), `pm-test-cache-marker-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(marker, { force: true }));
  appendFileSync(join(root, "test", "a.test.js"), "// changed\n");
  appendFileSync(join(root, "test", "b.test.js"), "// changed\n");

  const first = runCli(root, state, ["--run", "--cache"], { MARKER: marker });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(planLine(first).cached, []);
  assert.equal(readFileSync(marker, "utf8").trim().split("\n").length, 2);

  const second = runCli(root, state, ["--run", "--cache"], { MARKER: marker });
  assert.equal(second.status, 0, second.stderr);
  const secondPlan = planLine(second);
  assert.deepEqual(secondPlan.cached, ["test/a.test.js", "test/b.test.js"]);
  assert.match(secondPlan.reasons["test/a.test.js"].join("\n"), /缓存复用：闭包未变/u);
  assert.equal(readFileSync(marker, "utf8").trim().split("\n").length, 2);

  put(root, "lib/a.js", "export const value = 2;\n");
  const third = runCli(root, state, ["--run", "--cache"], { MARKER: marker });
  assert.equal(third.status, 0, third.stderr);
  assert.deepEqual(planLine(third).cached, ["test/b.test.js"]);
  assert.equal(readFileSync(marker, "utf8").trim().split("\n").length, 3);
});

test("K4 失败与加载即抛错的测试不缓存，整体失败仍可记录其它通过文件", (t) => {
  const root = fixture(t, {
    "test/fail.test.js": 'import test from "node:test";\ntest("old", () => {});\n',
    "test/load.test.js": "export {};\n",
    "test/pass.test.js": 'import test from "node:test";\ntest("old", () => {});\n',
  });
  if (!root) return;
  const state = stateDirectory(t);
  put(root, "test/fail.test.js", 'import test from "node:test";\ntest("fail", () => { throw new Error("x"); });\n');
  put(root, "test/load.test.js", 'throw new Error("load");\n');
  put(root, "test/pass.test.js", 'import test from "node:test";\ntest("pass", () => {});\n');
  const first = runCli(root, state, ["--run", "--cache"]);
  assert.notEqual(first.status, 0);
  assert.deepEqual(planLine(first).cached, []);
  assert.equal(cacheFiles(state).length, 1);
  const second = runCli(root, state, ["--run", "--cache"]);
  assert.notEqual(second.status, 0);
  assert.deepEqual(planLine(second).cached, ["test/pass.test.js"]);
  assert.equal(cacheFiles(state).length, 1);
});

test("K5 损坏、超大与符号链接缓存条目均按未命中处理", (t) => {
  const state = stateDirectory(t);
  const directory = join(state, "entries");
  mkdirSync(directory);
  const corrupt = "1".repeat(64);
  const oversized = "2".repeat(64);
  const linked = "3".repeat(64);
  put(directory, `${corrupt}.json`, "not json\n");
  put(directory, `${oversized}.json`, "x".repeat(4097));
  assert.equal(lookup(directory, corrupt), null);
  assert.equal(lookup(directory, oversized), null);
  if (process.platform !== "win32") {
    put(directory, "target", JSON.stringify({ version: 1, test: "x", passedAt: "now" }));
    symlinkSync(join(directory, "target"), join(directory, `${linked}.json`));
    assert.equal(lookup(directory, linked), null);
  }
});

test("K6 缓存位于状态目录，权限私有，并可由CLI清空", (t) => {
  const root = fixture(t, { "test/a.test.js": "export {};\n" });
  if (!root) return;
  const state = stateDirectory(t);
  const directory = cacheDirectory(root, { env: { PM_SKILL_STATE_DIR: state } });
  assert.equal(directory.startsWith(join(state, "test-cache")), true);
  assert.equal(directory.startsWith(root), false);
  const key = "a".repeat(64);
  recordPass(directory, key, "test/a.test.js");
  if (process.platform !== "win32") {
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.equal(statSync(join(directory, `${key}.json`)).mode & 0o777, 0o600);
  }
  const result = runCli(root, state, ["--clear-cache"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { cleared: 1 });
  assert.equal(clear(directory), 0);
});

test("K7 条目超过上限时按mtime删除最旧项", (t) => {
  const directory = stateDirectory(t);
  const now = Date.now();
  const keys = [];
  for (let index = 0; index < 5; index += 1) {
    const key = index.toString(16).padStart(64, "0");
    keys.push(key);
    recordPass(directory, key, `test/${index}.test.js`, { maxEntries: 3 });
    const time = new Date(now - (10 - index) * 1000);
    try {
      utimesSync(join(directory, `${key}.json`), time, time);
    } catch {
      // 某些文件系统不允许调整mtime；实现仍按可用mtime排序。
    }
  }
  assert.deepEqual(readdirSync(directory).sort(), keys.slice(2).map((key) => `${key}.json`).sort());
});

test("K8 参数互斥、未开启缓存的输出兼容，能力登记完整", (t) => {
  const root = fixture(t, { "test/a.test.js": 'import test from "node:test";\ntest("a", () => {});\n' });
  if (!root) return;
  const state = stateDirectory(t);
  appendFileSync(join(root, "test", "a.test.js"), "// changed\n");
  const invalid = runCli(root, state, ["--list", "--cache"]);
  assert.equal(invalid.status, 2);
  assert.match(JSON.parse(invalid.stderr).error, /只能与--run同用/u);
  const regular = runCli(root, state, ["--run"]);
  assert.equal(regular.status, 0, regular.stderr);
  assert.equal(Object.hasOwn(planLine(regular), "cached"), false);

  const run = CAPABILITIES.find(({ id }) => id === "test.affected-run");
  assert.equal(run.entry.args, "--run [--cache] [--project ROOT] [--base REF]");
  assert.match(run.summary, /--cache复用闭包未变的已通过结果/u);
  assert.deepEqual(CAPABILITIES.find(({ id }) => id === "test.cache-clear"), {
    id: "test.cache-clear",
    role: "review",
    summary: "清空本项目在本机的测试结果缓存",
    effect: "file",
    consent: "none",
    entry: { path: "src/affected-tests-cli.js", command: null, args: "--clear-cache [--project ROOT]" },
    mcp: null,
    doc: "docs/project-rules.md",
  });
});

// —— 主智能体复核（T-123）证实的缺陷 ——

test("K9 经符号链接路径指定项目时仍能记录与复用（reporter给出真实路径）", { skip: process.platform === "win32" && "Windows创建符号链接需要特权" }, (t) => {
  const root = fixture(t, {
    "test/a.test.js": "import test from \"node:test\";\ntest(\"ok\", () => {});\n",
  });
  if (!root) return;
  appendFileSync(join(root, "test", "a.test.js"), "// changed\n");
  const holder = mkdtempSync(join(tmpdir(), "pm-test-cache-link-"));
  t.after(() => rmSync(holder, { recursive: true, force: true }));
  const link = join(holder, "project");
  symlinkSync(root, link, "dir");
  const state = stateDirectory(t);
  const first = runCli(link, state, ["--run", "--cache"]);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(planLine(first).cached, []);
  assert.equal(cacheFiles(state).length, 1);
  const second = runCli(link, state, ["--run", "--cache"]);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(planLine(second).cached, ["test/a.test.js"]);
});

// —— 第1轮审查（T-123）证实的缺陷 ——

test("K10 被.gitignore忽略的锁文件仍进入闭包，修改后键失效", (t) => {
  const root = fixture(t, {
    ".gitignore": "package-lock.json\n",
    "test/a.test.js": "export {};\n",
  });
  if (!root) return;
  writeFileSync(join(root, "package-lock.json"), "{\"lockfileVersion\":3}\n");
  const closure = dependencyClosure({ root, tests: ["test/a.test.js"] }).get("test/a.test.js");
  assert.ok(closure.includes("package-lock.json"), JSON.stringify(closure));
  const before = cacheKey({ root, test: "test/a.test.js", files: closure });
  writeFileSync(join(root, "package-lock.json"), "{\"lockfileVersion\":3,\"x\":1}\n");
  const after = cacheKey({ root, test: "test/a.test.js", files: closure });
  assert.notEqual(after, before);
});
