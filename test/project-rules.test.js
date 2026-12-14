import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  PROJECT_RULES,
  PROJECT_RULES_VERSION,
  evaluateFacts,
  findProjectRule,
  readProjectRules,
  renderProjectRulesInjection,
  renderProjectRulesLines,
  renderProjectRulesTable,
  ruleValue,
} from "../src/project-rules.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

function temporaryDirectory(t, prefix = "pm-project-rules-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function inputAndFact(directory, key, value) {
  const store = new ProjectStore(directory);
  try {
    return store.apply({
      expectedRevision: 1,
      actor: "测试",
      reason: "登记规则",
      changes: [
        { op: "input.add", id: "U-RULE", kind: "user", text: "开启", source: "test" },
        { op: "fact.set", key, value, certainty: "confirmed", inputId: "U-RULE" },
      ],
    });
  } finally {
    store.close();
  }
}

function expectInvalid(operation) {
  assert.throws(operation, { code: "INVALID_ARGUMENT" });
}

test("R1 六项预设固定、顺序正确且正文单行不超过120码点", () => {
  assert.equal(PROJECT_RULES_VERSION, 1);
  assert.deepEqual(PROJECT_RULES.map(({ id, name, key, title, params }) => ({
    id, name, key, title, params: [...params],
  })), [
    { id: "P1", name: "review-rounds", key: "rules.reviewRounds", title: "审查轮次", params: [] },
    { id: "P2", name: "writing-language", key: "rules.writingLanguage", title: "文档语言", params: ["language"] },
    { id: "P3", name: "affected-tests", key: "rules.affectedTests", title: "只跑相关测试", params: ["command"] },
    { id: "P4", name: "release-reuse", key: "rules.releaseReuse", title: "发布复用CI", params: ["workflow"] },
    { id: "P5", name: "branch-parallel", key: "rules.branchParallel", title: "按分支并行开发", params: [] },
    {
      id: "P6",
      name: "cross-platform-check",
      key: "rules.crossPlatformCheck",
      title: "合并前跨平台验证",
      params: ["platforms"],
    },
  ]);
  assert.equal(Object.isFrozen(PROJECT_RULES), true);
  for (const rule of PROJECT_RULES) {
    assert.equal(Object.isFrozen(rule), true);
    assert.equal(Object.isFrozen(rule.params), true);
    assert.equal(Object.isFrozen(rule.lines), true);
    for (const line of rule.lines) assert.ok(Array.from(line).length <= 120, line);
  }
  assert.equal(findProjectRule("P2")?.name, "writing-language");
  assert.equal(findProjectRule("writing-language")?.id, "P2");
  assert.equal(findProjectRule("p2"), null);
});

test("R2 ruleValue接受合法值并拒绝缺参、多参、控制字符、超长和非法工作流", () => {
  const p1 = findProjectRule("P1");
  const p2 = findProjectRule("P2");
  const p3 = findProjectRule("P3");
  const p4 = findProjectRule("P4");
  assert.equal(ruleValue(p1, { enabled: true, params: {} }), '{"version":1,"enabled":true}');
  assert.equal(ruleValue(p2, { enabled: true, params: { language: "中文" } }),
    '{"version":1,"enabled":true,"language":"中文"}');
  assert.equal(ruleValue(p3, { enabled: true, params: { command: "node --test" } }),
    '{"version":1,"enabled":true,"command":"node --test"}');
  assert.equal(ruleValue(p4, { enabled: true, params: { workflow: "ci-matrix.yaml" } }),
    '{"version":1,"enabled":true,"workflow":"ci-matrix.yaml"}');
  assert.equal(ruleValue(p4, { enabled: false, params: {} }), '{"version":1,"enabled":false}');

  expectInvalid(() => ruleValue(p2, { enabled: true, params: {} }));
  expectInvalid(() => ruleValue(p1, { enabled: true, params: { language: "中文" } }));
  expectInvalid(() => ruleValue(p2, { enabled: true, params: { language: "中\n文" } }));
  expectInvalid(() => ruleValue(p2, { enabled: true, params: { language: "x".repeat(41) } }));
  expectInvalid(() => ruleValue(p3, { enabled: true, params: { command: "x".repeat(201) } }));
  for (const workflow of [".github.yml", "ci", "ci.json", "a/b.yml", "ci yml"]) {
    expectInvalid(() => ruleValue(p4, { enabled: true, params: { workflow } }));
  }
});

test("R3 evaluateFacts区分不存在、关闭、未确认和各种非法值", () => {
  assert.equal(evaluateFacts([])[0].state, "off");
  const cases = [
    ['{"version":1,"enabled":false}', "confirmed", "off", undefined],
    ['{"version":1,"enabled":true}', "observed", "invalid", "not-confirmed"],
    ["{", "confirmed", "invalid", "invalid-value"],
    ['{"version":1,"enabled":true,"extra":1}', "confirmed", "invalid", "invalid-value"],
    ['{"version":2,"enabled":true}', "confirmed", "invalid", "invalid-value"],
    ['{"version":1,"enabled":"true"}', "confirmed", "invalid", "invalid-value"],
  ];
  for (const [value, certainty, state, problem] of cases) {
    const item = evaluateFacts([{
      key: "rules.reviewRounds", value, certainty, inputId: "U-1", updatedRevision: 2,
    }])[0];
    assert.equal(item.state, state, value);
    assert.equal(item.problem, problem, value);
    assert.equal(item.inputId, "U-1");
    assert.equal(item.updatedRevision, 2);
  }
  const on = evaluateFacts([{
    key: "rules.writingLanguage",
    value: '{"version":1,"enabled":true,"language":"中文"}',
    certainty: "confirmed",
    inputId: "U-2",
    updatedRevision: 3,
  }])[1];
  assert.deepEqual(on.config, { language: "中文" });
});

test("R4 渲染只包含开启规则，并转义表格命令", () => {
  const empty = evaluateFacts([]);
  assert.equal(renderProjectRulesLines(empty), "");
  assert.equal(renderProjectRulesInjection(empty), "");
  assert.equal(renderProjectRulesTable(empty), "");

  const rules = evaluateFacts([
    {
      key: "rules.reviewRounds",
      value: '{"version":1,"enabled":true}',
      certainty: "confirmed",
      inputId: "U-1",
      updatedRevision: 2,
    },
    {
      key: "rules.affectedTests",
      value: '{"version":1,"enabled":true,"command":"node --test `a|b`"}',
      certainty: "confirmed",
      inputId: "U-1",
      updatedRevision: 2,
    },
  ]);
  const injection = renderProjectRulesInjection(rules);
  assert.match(injection, /【P1 审查轮次】/u);
  assert.match(injection, /node --test `a\|b`/u);
  const table = renderProjectRulesTable(rules);
  assert.match(table, /^\| 项目规则 \|/u);
  assert.ok(table.includes("`` node --test `a\\|b` ``"), table);
});

test("R5 readProjectRules只读处理缺库、正常库、符号链接、坏库和锁", { timeout: 15000 }, (t) => {
  const absent = temporaryDirectory(t);
  assert.equal(readProjectRules(absent).status, "absent");
  assert.equal(existsSync(join(absent, ".pm")), false);

  const normal = temporaryDirectory(t);
  ProjectStore.initialize(normal, { name: "规则测试", objective: "验证只读" });
  inputAndFact(normal, "rules.writingLanguage", '{"version":1,"enabled":true,"language":"中文"}');
  const path = projectDatabasePath(normal);
  const before = readFileSync(path);
  const read = readProjectRules(normal);
  assert.equal(read.status, "ok");
  assert.equal(read.rules[1].state, "on");
  assert.deepEqual(readFileSync(path), before);

  if (process.platform !== "win32") {
    const linked = temporaryDirectory(t);
    ProjectStore.initialize(linked, { name: "链接", objective: "拒绝" });
    const linkedPath = projectDatabasePath(linked);
    const target = `${linkedPath}.real`;
    renameSync(linkedPath, target);
    symlinkSync(target, linkedPath);
    assert.deepEqual(readProjectRules(linked).status, "unreadable");
    assert.equal(readProjectRules(linked).reason, "unsafe-path");
  }

  const broken = temporaryDirectory(t);
  mkdirSync(join(broken, ".pm"));
  writeFileSync(join(broken, ".pm", "project.sqlite"), "not sqlite");
  assert.equal(readProjectRules(broken).status, "unreadable");

  const locked = temporaryDirectory(t);
  ProjectStore.initialize(locked, { name: "锁", objective: "分类" });
  const writer = new DatabaseSync(projectDatabasePath(locked));
  try {
    writer.exec("BEGIN EXCLUSIVE");
    const started = Date.now();
    const result = readProjectRules(locked);
    const elapsed = Date.now() - started;
    assert.equal(result.status, "unreadable");
    assert.equal(result.reason, "locked");
    assert.ok(elapsed >= 800 && elapsed < 4000, elapsed);
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

test("R6 参数中的$替换模式原样渲染，不被String.replace解释", () => {
  const rules = evaluateFacts([
    {
      key: "rules.affectedTests",
      value: JSON.stringify({ version: 1, enabled: true, command: "echo $& $` $' $$ x" }),
      certainty: "confirmed",
      inputId: "U-1",
      updatedRevision: 1,
    },
    {
      key: "rules.writingLanguage",
      value: JSON.stringify({ version: 1, enabled: true, language: "中文$&$'" }),
      certainty: "confirmed",
      inputId: "U-1",
      updatedRevision: 1,
    },
  ]);
  const injection = renderProjectRulesInjection(rules);
  assert.ok(injection.includes("相关的测试：`` echo $& $` $' $$ x ``"), injection);
  assert.ok(injection.includes("提交信息（含标题）用中文$&$'"), injection);
  assert.ok(!injection.includes("{command}") && !injection.includes("{language}"), injection);
  const table = renderProjectRulesTable(rules);
  assert.ok(table.includes("echo $& $` $' $$ x"), table);
  assert.ok(table.includes("用中文$&$'"), table);
});

test("R7 参数拒绝Unicode行分隔符U+2028与段分隔符U+2029", () => {
  const language = findProjectRule("P2");
  const command = findProjectRule("P3");
  for (const separator of [" ", " "]) {
    assert.throws(
      () => ruleValue(language, { enabled: true, params: { language: `中${separator}文` } }),
      { code: "INVALID_ARGUMENT" },
    );
    assert.throws(
      () => ruleValue(command, { enabled: true, params: { command: `npm${separator}test` } }),
      { code: "INVALID_ARGUMENT" },
    );
    const rules = evaluateFacts([{
      key: "rules.writingLanguage",
      value: JSON.stringify({ version: 1, enabled: true, language: `中${separator}文` }),
      certainty: "confirmed",
      inputId: "U-1",
      updatedRevision: 1,
    }]);
    assert.equal(rules[1].state, "invalid");
    assert.equal(rules[1].problem, "invalid-value");
  }
});

test("R8 命令含反引号时代码跨度定界符长于命令内最长反引号串并留空格", () => {
  for (const command of ["node --test `a`", "echo ``x``", "a`", "`b"]) {
    const rules = evaluateFacts([{
      key: "rules.affectedTests",
      value: JSON.stringify({ version: 1, enabled: true, command }),
      certainty: "confirmed",
      inputId: "U-1",
      updatedRevision: 1,
    }]);
    const longest = Math.max(...(command.match(/`+/gu) ?? [""]).map((run) => run.length));
    const fence = "`".repeat(longest + 1);
    assert.ok(
      renderProjectRulesInjection(rules).includes(`测试：${fence} ${command} ${fence}`),
      renderProjectRulesInjection(rules),
    );
    assert.ok(renderProjectRulesTable(rules).includes(`测试：${fence} ${command} ${fence}`));
  }
});

test("R9 P5定义、顺序、事实值与无参数约束固定", () => {
  const p5 = findProjectRule("P5");
  assert.equal(PROJECT_RULES.at(-2), p5);
  assert.deepEqual({
    id: p5?.id,
    name: p5?.name,
    key: p5?.key,
    title: p5?.title,
    params: [...(p5?.params ?? [])],
  }, {
    id: "P5",
    name: "branch-parallel",
    key: "rules.branchParallel",
    title: "按分支并行开发",
    params: [],
  });
  assert.equal(PROJECT_RULES.at(-3)?.id, "P4");
  for (const line of p5.lines) assert.ok(Array.from(line).length <= 120, line);
  assert.equal(ruleValue(p5, { enabled: true }), '{"version":1,"enabled":true}');
  expectInvalid(() => ruleValue(p5, { enabled: true, params: { extra: "x" } }));
});

test("R10 只开启P5时注入与表格包含P5正文且不含P1至P4", () => {
  const p5 = findProjectRule("P5");
  const rules = evaluateFacts([{
    key: "rules.branchParallel",
    value: '{"version":1,"enabled":true}',
    certainty: "confirmed",
    inputId: "U-5",
    updatedRevision: 5,
  }]);
  const injection = renderProjectRulesInjection(rules);
  assert.ok(injection.includes("【P5 按分支并行开发】"), injection);
  for (const line of p5.lines) assert.ok(injection.includes(line), line);
  for (const id of ["P1", "P2", "P3", "P4", "P6"]) assert.ok(!injection.includes(`【${id} `), injection);

  const table = renderProjectRulesTable(rules);
  assert.ok(table.includes("| P5 按分支并行开发 |"), table);
  for (const line of p5.lines) assert.ok(table.includes(line), line);
  for (const id of ["P1", "P2", "P3", "P4", "P6"]) assert.ok(!table.includes(`| ${id} `), table);
});

test("R11 P6在P5后，校验唯一平台清单并逐字代入正文", () => {
  const p6 = findProjectRule("P6");
  assert.equal(PROJECT_RULES.at(-1), p6);
  assert.equal(PROJECT_RULES.at(-2)?.id, "P5");
  assert.deepEqual({
    id: p6?.id,
    name: p6?.name,
    key: p6?.key,
    title: p6?.title,
    params: [...(p6?.params ?? [])],
  }, {
    id: "P6",
    name: "cross-platform-check",
    key: "rules.crossPlatformCheck",
    title: "合并前跨平台验证",
    params: ["platforms"],
  });
  assert.equal(ruleValue(p6, { enabled: true, params: { platforms: "linux,windows" } }),
    '{"version":1,"enabled":true,"platforms":"linux,windows"}');
  for (const platforms of [
    "",
    "linux,solaris",
    "linux,linux",
    "linux,windows,macos,android,linux",
  ]) {
    expectInvalid(() => ruleValue(p6, { enabled: true, params: { platforms } }));
  }
  const rules = evaluateFacts([{
    key: "rules.crossPlatformCheck",
    value: ruleValue(p6, { enabled: true, params: { platforms: "linux,windows" } }),
    certainty: "confirmed",
    inputId: "U-6",
    updatedRevision: 6,
  }]);
  const rendered = renderProjectRulesLines(rules);
  assert.ok(rendered.includes("项目声明支持的平台：linux,windows；"), rendered);
  assert.ok(!rendered.includes("{platforms}"), rendered);
});

test("R12 开启P6后注入包含P6标题与全部正文", () => {
  const p6 = findProjectRule("P6");
  const rules = evaluateFacts([{
    key: "rules.crossPlatformCheck",
    value: '{"version":1,"enabled":true,"platforms":"linux,windows,macos,android"}',
    certainty: "confirmed",
    inputId: "U-6",
    updatedRevision: 6,
  }]);
  const injection = renderProjectRulesInjection(rules);
  assert.ok(injection.includes("【P6 合并前跨平台验证】"), injection);
  for (const line of p6.lines) {
    assert.ok(injection.includes(line.split("{platforms}").join("linux,windows,macos,android")), line);
  }
});
