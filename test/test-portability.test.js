import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { scanHermetic, scanWindows } from "../scripts/test-portability.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "scripts/test-portability.js");

function runCli(args, cwd = ROOT) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
}

function parseOutput(result) {
  assert.equal(result.signal, null);
  assert.doesNotThrow(() => JSON.parse(result.stdout), result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test("L1 本仓库全部已跟踪测试通过可移植性检查", () => {
  const result = runCli([]);
  const payload = parseOutput(result);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(payload, { ok: true, violations: [] });
});

test("L2 P1 只报告读取调用首参中的未跟踪字面量路径", () => {
  const text = [
    'import { join, resolve } from "node:path";',
    'const ROOT = resolve(import.meta.dirname, "..");',
    'readFileSync(join(ROOT, ".claude/settings.local.json"));',
    'readFileSync(join(ROOT, "package.json"));',
    'readFileSync(join(ROOT, variablePath));',
    'existsSync(join(ROOT, "local-only.json"));',
    'assert.equal(actual, resolve(ROOT, "local-only.json"));',
    '// portability-allow: 测试刻意读取外部夹具',
    'readFileSync(join(ROOT, "outside/fixture.json"));',
  ].join("\n");
  const violations = scanHermetic({
    files: [{ path: "test/example.test.js", text }],
    isTracked: (path) => path === "package.json",
  });
  assert.deepEqual(violations, [{
    rule: "P1",
    file: "test/example.test.js",
    line: 3,
    target: ".claude/settings.local.json",
  }]);

  const urlText = 'readFileSync(new URL("../missing.json", import.meta.url));\n';
  assert.deepEqual(scanHermetic({
    files: [{ path: "test/example.test.js", text: urlText }],
    isTracked: () => false,
  }), [{ rule: "P1", file: "test/example.test.js", line: 1, target: "missing.json" }]);
});

test("L3 P2 传播守卫辅助函数并接受三种Windows声明", () => {
  const prefix = [
    'const GUARD_UNSUPPORTED = process.platform === "win32" ? "unsupported" : false;',
    "function generated(guard, project) {",
    '  return spawnSync(process.execPath, [guard, "hooks", "--project", project]);',
    "}",
    "function twice(guard, project) {",
    "  return generated(guard, project);",
    "}",
  ].join("\n");
  const source = `${prefix}\ntest("old H2", () => {\n  twice(CLAUDE_GUARD, project);\n});\n`;
  assert.deepEqual(scanWindows({ files: [{ path: "test/host.test.js", text: source }] }), [{
    rule: "P2",
    file: "test/host.test.js",
    line: 8,
    test: "old H2",
  }]);

  for (const declared of [
    'test("skip", { skip: GUARD_UNSUPPORTED }, () => { generated(GUARD, project); });',
    'test("branch", () => { if (process.platform === "win32") return; generated(GUARD, project); });',
    'test("generate", async () => { await check({ host: "claude-code", generate: fake }); });',
  ]) {
    assert.deepEqual(scanWindows({
      files: [{ path: "test/declared.test.js", text: `${prefix}\n${declared}\n` }],
    }), [], declared);
  }

  const hostTest = 'test("host", () => { check({ host: "claude-code" }); });\n';
  assert.deepEqual(scanWindows({ files: [{ path: "test/no-host-check.test.js", text: hostTest }] }), []);
  assert.deepEqual(scanWindows({
    files: [{
      path: "test/with-host-check.test.js",
      text: `import { check } from "../src/host-check-cli.js";\n${hostTest}`,
    }],
  }), [{ rule: "P2", file: "test/with-host-check.test.js", line: 2, test: "host" }]);
});

test("L4 CLI 帮助、参数错误与临时git仓库违规", (t) => {
  const help = runCli(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(parseOutput(help).usage, /test-portability\.js/u);

  const unknown = runCli(["--unknown"]);
  assert.equal(unknown.status, 2, unknown.stderr || unknown.stdout);
  assert.equal(parseOutput(unknown).ok, false);

  const git = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true });
  if (git.error || git.status !== 0) {
    t.skip("环境没有可用的git命令");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "pm-portability-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "test", "bad.test.js"), [
    'import { join, resolve } from "node:path";',
    'const ROOT = resolve(import.meta.dirname, "..");',
    'readFileSync(join(ROOT, "local-only.json"));',
  ].join("\n"));
  const initialized = spawnSync("git", ["init"], { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(initialized.status, 0, initialized.stderr);
  const added = spawnSync("git", ["add", "test/bad.test.js"], { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(added.status, 0, added.stderr);

  const result = runCli(["--root", root]);
  const payload = parseOutput(result);
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.deepEqual(payload.violations, [{
    rule: "P1",
    file: "test/bad.test.js",
    line: 3,
    target: "local-only.json",
  }]);
});

// —— 主智能体审前自检（T-114）：模板字符串 `${}` 内嵌套模板/引号时，后续代码不能被当成字符串而漏报 ——

test("L5 嵌套模板字符串之后的辅助函数与用例仍被扫描", () => {
  const text = [
    "function shellQuote(value) {",
    "  return `'${String(value).replaceAll(\"'\", `'\\\\''`)}'`;",
    "}",
    "",
    "const label = `a${`b${\"}\"}c`}d`;",
    "",
    "function guardHooks(script, project) {",
    "  return runNode(script, ['hooks', '--project', project]);",
    "}",
    "",
    "test('A1 x', (t) => {",
    "  const expected = guardHooks(claudeGuard, project);",
    "});",
    "",
  ].join("\n");
  const violations = scanWindows({ files: [{ path: "test/nested.test.js", text }] });
  assert.deepEqual(violations.map(({ rule, line, test: name }) => [rule, line, name]), [["P2", 11, "A1 x"]]);

  const hermetic = scanHermetic({
    files: [{
      path: "test/nested.test.js",
      text: [
        'const ROOT = resolve(import.meta.dirname, "..");',
        "const quoted = `'${String(1).replaceAll(\"'\", `'\\\\''`)}'`;",
        'const data = readFileSync(join(ROOT, ".claude/settings.local.json"), "utf8");',
        "",
      ].join("\n"),
    }],
    isTracked: () => false,
  });
  assert.deepEqual(hermetic.map(({ rule, line, target }) => [rule, line, target]), [["P1", 3, ".claude/settings.local.json"]]);
});

test("L6 含引号或反引号的正则字面量之后的代码仍被扫描；除号不被当成正则", () => {
  const text = [
    "const re = /'/u;",
    "const re2 = /[\"`]/gu;",
    "const half = total / 2; const other = 'x'.length / 3;",
    "",
    "function guardHooks(script, project) {",
    "  return runNode(script, ['hooks', '--project', project]);",
    "}",
    "",
    "test('A1 x', (t) => {",
    "  guardHooks(a, b);",
    "});",
    "",
  ].join("\n");
  const violations = scanWindows({ files: [{ path: "test/regex.test.js", text }] });
  assert.deepEqual(violations.map(({ rule, line, test: name }) => [rule, line, name]), [["P2", 9, "A1 x"]]);
});

// —— 第1轮审查（T-114）证实的缺陷：每条为审查给出的最小复现 ——

function lines(...rows) {
  return `${rows.join("\n")}\n`;
}

function p1(text, isTracked = () => false) {
  return scanHermetic({ files: [{ path: "test/r.test.js", text }], isTracked })
    .map(({ line, target }) => [line, target]);
}

function p2(text) {
  return scanWindows({ files: [{ path: "test/r.test.js", text }] }).map(({ line, test: name }) => [line, name]);
}

test("L7 第1轮审查复现：模板插值、非BMP、块内skip、字符串冒充豁免、同名遮蔽、模板伪根、resolve绝对段", async (t) => {
  await t.test("1 模板插值中的真实代码仍被扫描", () => {
    const text = lines(
      'const ROOT = resolve(import.meta.dirname, "..");',
      'const value = `${readFileSync(join(ROOT, "missing.json"))}`;',
      "function generated() {",
      '  return run(["hooks", "--project", project]);',
      "}",
      'test("模板中的调用", () => {',
      "  return `${generated()}`;",
      "});",
    );
    assert.deepEqual(p1(text), [[2, "missing.json"]]);
    assert.deepEqual(p2(text), [[6, "模板中的调用"]]);
  });

  await t.test("2 非BMP字符不破坏位置", () => {
    for (const prefix of ["// 😀", 'const s = "😀";', "/* 😀 */"]) {
      const text = lines(prefix, 'test("应报告", () => {', '  run(["hooks", "--project", project]);', "});");
      assert.deepEqual(p2(text), [[2, "应报告"]], prefix);
    }
  });

  await t.test("3 回调内普通对象的 skip/todo 不算测试选项", () => {
    for (const key of ["skip", "todo"]) {
      const text = lines('test("未声明平台", () => {', `  const options = { ${key}: false };`, '  run(["hooks", "--project", project]);', "});");
      assert.deepEqual(p2(text), [[1, "未声明平台"]], key);
    }
  });

  await t.test("4 字符串内容不能冒充豁免注释", () => {
    const windows = lines('test("未声明平台", () => {', '  const example = "// portability-allow: 示例文本";', '  run(["hooks", "--project", project]);', "});");
    assert.deepEqual(p2(windows), [[1, "未声明平台"]]);
    const hermetic = lines(
      'const ROOT = resolve(import.meta.dirname, "..");',
      'const example = "// portability-allow: 示例文本";',
      'readFileSync(join(ROOT, "missing.json"));',
    );
    assert.deepEqual(p1(hermetic), [[3, "missing.json"]]);
  });

  await t.test("5 同名遮蔽：局部同名函数不传播；局部同名常量不算平台声明", () => {
    const shadowHelper = lines(
      "function generated() {",
      '  return run(["hooks", "--project", project]);',
      "}",
      'test("普通本地函数", () => {',
      "  const generated = () => 1;",
      "  generated();",
      "});",
    );
    assert.deepEqual(p2(shadowHelper), []);
    const shadowConstant = lines(
      "const PLATFORM = process.platform;",
      'test("未声明平台", () => {',
      "  const PLATFORM = false;",
      "  consume(PLATFORM);",
      '  run(["hooks", "--project", project]);',
      "});",
    );
    assert.deepEqual(p2(shadowConstant), [[2, "未声明平台"]]);
  });

  await t.test("6 模板文本里的伪根目录声明不算真实根变量", () => {
    const text = lines(
      "const example = `",
      'const TEMP = resolve(import.meta.dirname, "..");',
      "`;",
      'const TEMP = mkdtempSync(join(tmpdir(), "fixture-"));',
      'readFileSync(join(TEMP, "fixture.json"));',
    );
    assert.deepEqual(p1(text), []);
  });

  await t.test("7 resolve 遇到绝对段按真实语义得到仓库外目标", () => {
    const text = lines(
      'const ROOT = resolve(import.meta.dirname, "..");',
      'readFileSync(resolve(ROOT, "fixtures", "/local.json"));',
    );
    assert.deepEqual(p1(text, (path) => path === "fixtures/local.json"), [[2, "/local.json"]]);
  });
});

// —— 第2轮审查（T-114）证实的缺陷 ——

test("L8 第2轮审查复现：解构与无括号参数遮蔽、嵌套skip、模板插值逗号", async (t) => {
  await t.test("1a 解构声明遮蔽顶层平台常量", () => {
    const text = lines(
      "const PLATFORM = process.platform;",
      'test("未声明平台", () => {',
      "  const { PLATFORM } = { PLATFORM: false };",
      "  consume(PLATFORM);",
      '  run(["hooks", "--project", project]);',
      "});",
    );
    assert.deepEqual(p2(text), [[2, "未声明平台"]]);
  });

  await t.test("1b 无括号箭头参数遮蔽顶层辅助函数", () => {
    const text = lines(
      "function generated() {",
      '  return run(["hooks", "--project", project]);',
      "}",
      'test("本地参数", generated => {',
      "  generated();",
      "});",
    );
    assert.deepEqual(p2(text), []);
  });

  await t.test("2 只认选项对象的直接属性 skip/todo", () => {
    const text = lines(
      'test("未声明平台", { metadata: { skip: true } }, () => {',
      '  run(["hooks", "--project", project]);',
      "});",
    );
    assert.deepEqual(p2(text), [[1, "未声明平台"]]);
  });

  await t.test("3 模板插值内的逗号不分隔调用参数", () => {
    const text = lines(
      "test(`名称${1, 2}`, { skip: true }, () => {",
      '  run(["hooks", "--project", project]);',
      "});",
    );
    assert.deepEqual(p2(text), []);
  });
});

// —— 第3轮审查（T-114）证实的缺陷（内层箭头参数按合同“块级近似”处理，不在此列） ——

test("L9 第3轮审查复现：解构内注释、条件表达式中的 skip", async (t) => {
  await t.test("1 解构绑定里的注释不影响遮蔽识别", () => {
    const text = lines(
      "const PLATFORM = process.platform;",
      'test("遮蔽", () => {',
      "  const { PLATFORM /* 注释 */ } = {};",
      "  consume(PLATFORM);",
      '  run(["hooks", "--project", project]);',
      "});",
    );
    assert.deepEqual(p2(text), [[2, "遮蔽"]]);
  });

  await t.test("3 条件表达式分支中的 skip 不是选项属性", () => {
    const text = lines(
      "const skip = true;",
      'test("非选项属性", { metadata: true ? skip : false }, () => {',
      '  run(["hooks", "--project", project]);',
      "});",
    );
    assert.deepEqual(p2(text), [[2, "非选项属性"]]);
  });
});
