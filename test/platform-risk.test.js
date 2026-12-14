import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(ROOT, "src", "platform-risk-cli.js");
const GIT = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true });
const HAS_GIT = !GIT.error && GIT.status === 0;

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function put(root, path, text) {
  const target = join(root, ...path.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

function fixture(t, files = {}) {
  if (!HAS_GIT) {
    t.skip("环境没有可用的git命令");
    return null;
  }
  const root = mkdtempSync(join(tmpdir(), "pm-platform-risk-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const defaults = {
    "package.json": `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`,
    "src/value.js": "export const value = 1;\n",
    "test/value.test.js": 'import { value } from "../src/value.js";\nvoid value;\n',
  };
  for (const [path, text] of Object.entries({ ...defaults, ...files })) put(root, path, text);
  git(root, ["init"]);
  git(root, ["add", "."]);
  git(root, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", "initial"]);
  return { root, base: git(root, ["rev-parse", "HEAD"]) };
}

function run(root, base, extra = []) {
  return spawnSync(process.execPath, [CLI, "--project", root, "--base", base, ...extra], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
}

function json(result, stream = "stdout") {
  const text = result[stream].trim();
  assert.notEqual(text, "", result.stderr || result.stdout);
  assert.doesNotThrow(() => JSON.parse(text), text);
  return JSON.parse(text);
}

function commit(root, path, text, message = "change") {
  put(root, path, text);
  git(root, ["add", path]);
  git(root, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", message]);
}

test("P1 缺少明确基线时退出2且stderr只有错误JSON", () => {
  const result = spawnSync(process.execPath, [CLI, "--project", ROOT], {
    cwd: ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim().split("\n").length, 1);
  const found = json(result, "stderr");
  assert.equal(found.error.code, "INVALID_ARGUMENT");
  assert.match(found.error.message, /需要明确的比较基线/u);
});

test("P2 干净工作树仍按base找到已提交改动、风险与测试", (t) => {
  const foundFixture = fixture(t, {
    "src/path.js": "export const pathValue = 1;\n",
    "test/path.test.js": 'import { pathValue } from "../src/path.js";\nvoid pathValue;\n',
  });
  if (!foundFixture) return;
  const { root, base } = foundFixture;
  commit(root, "src/path.js", 'export const pathValue = relative("a", "b");\n');
  assert.equal(git(root, ["status", "--porcelain"]), "");
  const result = run(root, base);
  assert.equal(result.status, 0, result.stderr);
  const found = json(result);
  assert.ok(found.rows.length > 0);
  assert.equal(found.rows.some((row) => row.risk === "path"), true);
  assert.equal(found.rows.some((row) => row.tests.includes("test/path.test.js")), true);
});

test("P3 七类改动行风险均记录文件、行号与匹配词", (t) => {
  const foundFixture = fixture(t, {
    "src/risk.js": "export const value = 1;\n",
    "test/risk.test.js": 'import "../src/risk.js";\n',
  });
  if (!foundFixture) return;
  const { root, base } = foundFixture;
  put(root, "src/risk.js", [
    'const pathValue = relative("a", "b");',
    "chmodSync(file, 0o755);",
    "renameSync(from, to);",
    'const sqlite = new DatabaseSync("x.db"); sqlite.close();',
    'spawn("node", [], { windowsHide: true });',
    'const hooks = "settings.json";',
    'const ending = "\\r\\n"; // CRLF',
    "export { pathValue, hooks, ending };",
    "",
  ].join("\n"));
  const result = run(root, base);
  assert.equal(result.status, 0, result.stderr);
  const found = json(result);
  const expected = new Set([
    "path",
    "permissions",
    "file-replace",
    "sqlite-cleanup",
    "process",
    "host-integration",
    "line-endings",
  ]);
  assert.deepEqual(new Set(found.rows.map((row) => row.risk)), expected);
  for (const row of found.rows) {
    assert.equal(row.change, "src/risk.js");
    assert.ok(Number.isSafeInteger(row.line) && row.line > 0);
    assert.match(row.reason, /匹配：/u);
  }
});

test("P4 编排改动追加配置旅程，即使旅程源码未改", (t) => {
  const foundFixture = fixture(t, {
    "ops/pipeline.json": "{}\n",
    "test/journey.test.js": "export {};\n",
  });
  if (!foundFixture) return;
  const { root, base } = foundFixture;
  put(root, "ops/pipeline.json", '{"changed":true}\n');
  const config = join(root, "risk.json");
  writeFileSync(config, `${JSON.stringify({
    testPattern: "^test/.+\\.test\\.js$",
    orchestration: ["ops/"],
    journeys: ["test/journey.test.js"],
  })}\n`);
  const result = run(root, base, ["--config", config]);
  assert.equal(result.status, 0, result.stderr);
  const row = json(result).rows.find((item) => item.risk === "orchestration");
  assert.ok(row);
  assert.equal(row.tests.includes("test/journey.test.js"), true);
  assert.equal(git(root, ["diff", "--name-only", base, "--"]).includes("test/journey.test.js"), false);
});

test("P5 只有Markdown改动时docOnly且只保留本机平台", (t) => {
  const foundFixture = fixture(t, { "docs/readme.md": "# 旧\n" });
  if (!foundFixture) return;
  const { root, base } = foundFixture;
  put(root, "docs/readme.md", "# 新\n");
  const result = run(root, base);
  assert.equal(result.status, 0, result.stderr);
  const found = json(result);
  assert.equal(found.docOnly, true);
  assert.deepEqual(found.rows, []);
  assert.deepEqual(Object.keys(found.byPlatform), [found.local]);
  assert.equal(found.byPlatform[found.local].status, "local");
});

test("P6 本机local、其它桌面needs-remote、Android无runner且不算通过", (t) => {
  const foundFixture = fixture(t, {
    "src/path.js": "export const value = 1;\n",
    "test/path.test.js": 'import "../src/path.js";\n',
  });
  if (!foundFixture) return;
  const { root, base } = foundFixture;
  put(root, "src/path.js", 'export const value = relative("a", "b");\n');
  const result = run(root, base, ["--platforms", "linux,windows,macos,android"]);
  assert.equal(result.status, 0, result.stderr);
  const found = json(result);
  assert.equal(found.byPlatform[found.local].local, true);
  assert.equal(found.byPlatform[found.local].status, "local");
  for (const platform of ["windows", "macos"].filter((name) => name !== found.local)) {
    assert.equal(found.byPlatform[platform].status, "needs-remote");
  }
  assert.deepEqual(found.byPlatform.android, {
    tests: [],
    local: false,
    status: "unverified-no-runner",
  });
});

test("P7 没有风险命中时byPlatform只含本机平台", (t) => {
  const foundFixture = fixture(t);
  if (!foundFixture) return;
  const { root, base } = foundFixture;
  put(root, "src/value.js", "export const value = 2;\n");
  const result = run(root, base);
  assert.equal(result.status, 0, result.stderr);
  const found = json(result);
  assert.deepEqual(found.rows, []);
  assert.deepEqual(Object.keys(found.byPlatform), [found.local]);
});

test("P8 未知配置键、非法平台与无效REF均为参数错误", (t) => {
  const foundFixture = fixture(t);
  if (!foundFixture) return;
  const { root, base } = foundFixture;
  const config = join(root, "bad.json");
  writeFileSync(config, '{"unknown":true}\n');
  for (const args of [
    ["--config", config],
    ["--platforms", "linux,solaris"],
  ]) {
    const result = run(root, base, args);
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.equal(result.stdout, "");
    assert.equal(json(result, "stderr").error.code, "INVALID_ARGUMENT");
  }
  const invalidRef = run(root, "missing-ref");
  assert.equal(invalidRef.status, 2);
  assert.equal(json(invalidRef, "stderr").error.code, "INVALID_ARGUMENT");
});

// —— 主智能体复核（T-129）证实的缺陷 ——

test("P9 文档里出现rename、chmod等字样不产生平台风险；同批代码改动照常扫描", (t) => {
  const context = fixture(t);
  if (!context) return;
  put(context.root, "docs/guide.md", "用rename替换文件；必要时chmod 0o600；spawn子进程。\n");
  commit(context.root, "src/value.js", "export const value = 2;\n");
  git(context.root, ["add", "docs/guide.md"]);
  git(context.root, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", "docs"]);
  const report = json(run(context.root, context.base));
  assert.equal(report.docOnly, false);
  assert.deepEqual(report.rows.filter((row) => row.change === "docs/guide.md"), []);
  assert.deepEqual(Object.keys(report.byPlatform), [report.local]);
});

// —— 第1轮审查（T-129）证实的缺陷 ——

test("P10 基线分支独有的改动不算本分支改动（REF...HEAD语义）", (t) => {
  const context = fixture(t);
  if (!context) return;
  git(context.root, ["checkout", "-q", "-b", "other"]);
  commit(context.root, "src/spawner.js", "import { spawn } from \"node:child_process\";\nspawn(\"x\");\n");
  const ref = git(context.root, ["rev-parse", "HEAD"]);
  git(context.root, ["checkout", "-q", "-"]);
  const report = json(run(context.root, ref));
  assert.deepEqual(report.rows.filter((row) => row.change === "src/spawner.js"), []);
});

test("P11 重命名也检查来源路径（移出hosts/仍报host-integration）", (t) => {
  const context = fixture(t, { "hosts/a.js": "export {};\n" });
  if (!context) return;
  put(context.root, "src/a.js", "export {};\n");
  git(context.root, ["rm", "-q", "hosts/a.js"]);
  git(context.root, ["add", "src/a.js"]);
  git(context.root, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "move"]);
  const report = json(run(context.root, context.base));
  assert.ok(report.rows.some((row) => row.change === "hosts/a.js" && row.risk === "host-integration"), JSON.stringify(report.rows));
});

test("P12 纯重命名没有内容改动行，不触发关键词风险", (t) => {
  const context = fixture(t, { "src/a.js": "chmodSync(file, 0o755);\n" });
  if (!context) return;
  git(context.root, ["mv", "src/a.js", "src/b.js"]);
  git(context.root, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "rename"]);
  const report = json(run(context.root, context.base));
  assert.deepEqual(report.rows.filter((row) => row.risk === "permissions"), [], JSON.stringify(report.rows));
});

// —— 第2轮审查（T-129）证实的缺陷 ——

test("P13 文件名含引号或反斜杠时git加引号输出，改动行仍归到真实路径", { skip: process.platform === "win32" && "Windows文件名不能含反斜杠或引号" }, (t) => {
  const context = fixture(t, { 'src/a"b.js': "export {};\n", "src/c\\d.js": "export {};\n" });
  if (!context) return;
  commit(context.root, 'src/a"b.js', "export {};\nchmodSync(file, 0o755);\n");
  commit(context.root, "src/c\\d.js", "export {};\nchmodSync(file, 0o700);\n");
  const report = json(run(context.root, context.base));
  for (const path of ['src/a"b.js', "src/c\\d.js"]) {
    assert.ok(report.rows.some((row) => row.change === path && row.risk === "permissions"), JSON.stringify(report.rows));
  }
});

// —— 第3轮审查（T-129）证实的缺陷 ——

test("P14 带引号的路径含BMP以外字符（如emoji）时仍正确还原", { skip: process.platform === "win32" && "Windows文件名不能含反斜杠或引号" }, (t) => {
  const name = 'src/😀"x.js';
  const context = fixture(t, { [name]: "export {};\n" });
  if (!context) return;
  commit(context.root, name, "export {};\nchmodSync(file, 0o755);\n");
  const report = json(run(context.root, context.base));
  assert.ok(report.rows.some((row) => row.change === name && row.risk === "permissions"), JSON.stringify(report.rows));
});
