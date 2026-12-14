import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  addCheckTemplate,
  listCheckTemplates,
  removeCheckTemplate,
  showCheckTemplate,
} from "../src/check-templates.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-check-template-"));
  const state = join(root, "state");
  const project = join(root, "source-project");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, state, project, options: { env: { PM_SKILL_STATE_DIR: state } } };
}

function input(project, overrides = {}) {
  return {
    id: "stale-lock",
    title: "拒绝过期锁",
    scenario: "锁已经过期",
    steps: ["创建过期锁", "运行检查"],
    expected: "返回可恢复错误",
    forbidden: "不得删除无关文件",
    verification: "核对退出码与目标文件",
    tags: ["filesystem"],
    origin: project,
    ...overrides,
  };
}

test("add、list、show、remove形成完整流程且origin仅存16位哈希", (t) => {
  const { state, project, options } = fixture(t);
  const added = addCheckTemplate(input(project), options);
  const expectedOrigin = createHash("sha256").update(realpathSync(project)).digest("hex").slice(0, 16);
  assert.equal(added.origin, expectedOrigin);
  assert.match(added.origin, /^[a-f0-9]{16}$/u);
  assert.equal(added.origin.includes(project), false);

  assert.deepEqual(listCheckTemplates(options), [{
    id: "stale-lock",
    title: "拒绝过期锁",
    tags: ["filesystem"],
    createdAt: added.createdAt,
    origin: expectedOrigin,
  }]);
  assert.deepEqual(showCheckTemplate("stale-lock", options), added);
  const stored = join(state, "check-templates", "stale-lock.json");
  assert.equal(readFileSync(stored, "utf8").includes(project), false);

  assert.deepEqual(removeCheckTemplate("stale-lock", options), { id: "stale-lock", removed: true });
  assert.throws(() => showCheckTemplate("stale-lock", options), { code: "NOT_FOUND" });
});

test("重复ID返回CONFLICT且不覆盖", (t) => {
  const { project, options } = fixture(t);
  const first = addCheckTemplate(input(project), options);
  assert.throws(
    () => addCheckTemplate(input(project, { title: "新标题" }), options),
    { code: "CONFLICT" },
  );
  assert.equal(showCheckTemplate("stale-lock", options).title, first.title);
});

test("敏感内容与大代码块均拒绝并指出字段", (t) => {
  const { project, options } = fixture(t);
  const cases = [
    ["scenario", "包含 U-abc 的原话"],
    ["expected", "读取 .pm/project.sqlite"],
    ["forbidden", "不得输出 ghp_example"],
    ["verification", `\`\`\`js\n${"line\n".repeat(41)}\`\`\``],
  ];
  for (const [field, value] of cases) {
    assert.throws(
      () => addCheckTemplate(input(project, { id: `case-${field}`, [field]: value }), options),
      (error) => error.code === "INVALID_ARGUMENT" && error.message.includes(field),
    );
  }
});

test("模板文件在非Windows平台为0600", (t) => {
  const { state, project, options } = fixture(t);
  addCheckTemplate(input(project), options);
  if (process.platform !== "win32") {
    const mode = lstatSync(join(state, "check-templates", "stale-lock.json")).mode & 0o777;
    assert.equal(mode, 0o600);
  }
});

// —— 第1轮审查（T-127）证实的缺陷 ——

test("R1 id也做敏感内容过滤", (t) => {
  const { project, options } = fixture(t);
  assert.throws(() => addCheckTemplate(input(project, { id: "sk-abcdef0123" }), options), (error) => error?.code === "INVALID_ARGUMENT");
});

test("R2 四个反引号开启的代码块不能被三个反引号的行提前关闭", (t) => {
  const { project, options } = fixture(t);
  const body = Array.from({ length: 45 }, (_, index) => `line ${index}`);
  body.splice(5, 0, "```");
  const scenario = ["````", ...body, "````"].join("\n");
  assert.throws(() => addCheckTemplate(input(project, { scenario }), options), (error) => error?.code === "INVALID_ARGUMENT");
});

test("R3 已存在的宽松权限模板目录在添加后收紧为0700", { skip: process.platform === "win32" && "Windows没有POSIX权限位" }, (t) => {
  const { state, project, options } = fixture(t);
  const directory = join(state, "check-templates");
  mkdirSync(directory, { recursive: true, mode: 0o755 });
  addCheckTemplate(input(project), options);
  assert.equal(lstatSync(directory).mode & 0o777, 0o700);
});
