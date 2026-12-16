import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { ROLES } from "../src/capabilities.js";
import {
  SKILL_ROOT,
  listCapabilities,
  listRoles,
} from "../src/capability-query.js";
import { MANDATORY_RULES } from "../src/mandatory-rules.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const skillPath = join(repositoryRoot, "SKILL.md");

function readSkill() {
  return readFileSync(skillPath, "utf8");
}

function roleCardPaths() {
  return readdirSync(join(repositoryRoot, "roles"))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => join(repositoryRoot, "roles", name));
}

function roleTableRows(markdown) {
  const lines = markdown.split("\n");
  const heading = lines.indexOf("## 角色");
  assert.notEqual(heading, -1, "SKILL.md must contain the role heading");
  const start = lines.findIndex((line, index) => index > heading && line.startsWith("|"));
  assert.notEqual(start, -1, "role table must exist after the role heading");
  const table = [];
  for (let index = start; index < lines.length && lines[index].startsWith("|"); index += 1) {
    table.push(lines[index]);
  }
  assert.ok(table.length >= 2, "role table must have a header and separator");
  return table.slice(2).map((line) => line.slice(1, -1).split("|").map((cell) => cell.trim()));
}

function frontmatter(markdown) {
  const match = markdown.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(match, "SKILL.md must start with frontmatter");
  return Object.fromEntries(match[1].split("\n").map((line) => {
    const colon = line.indexOf(":");
    assert.ok(colon > 0, `invalid frontmatter line: ${line}`);
    return [line.slice(0, colon), line.slice(colon + 1).trim()];
  }));
}

test("S1 SKILL.md token estimate is at most 2600", () => {
  const chars = Array.from(readSkill());
  const han = chars.filter((char) => {
    const point = char.codePointAt(0);
    return point >= 0x3400 && point <= 0x9fff;
  }).length;
  const estimate = han + Math.round((chars.length - han) / 3.5);
  assert.ok(estimate <= 2600, `estimated tokens: ${estimate}`);
});

test("S2 role table lists public registry roles in order with card links", () => {
  const expected = ROLES.filter((role) => !role.selfOnly).map((role) => role.id);
  const rows = roleTableRows(readSkill());
  const actual = rows.map(([role]) => role.match(/^`([^`]+)`(?:\s|$)/)?.[1]);
  assert.deepEqual(actual, expected);
  for (const [index, id] of expected.entries()) {
    assert.equal(rows[index].length, 3, `${id} row must have three columns`);
    assert.equal(rows[index][2], `[roles/${id}.md](roles/${id}.md)`);
  }
});

test("S3 every registry role has a matching role card", () => {
  for (const role of ROLES) {
    assert.equal(role.card, `roles/${role.id}.md`, role.id);
    const path = join(repositoryRoot, role.card);
    assert.equal(existsSync(path), true, `${role.card} must exist`);
    const text = readFileSync(path, "utf8");
    assert.ok(text.startsWith(`# 角色卡：\`${role.id}\` ${role.title}`), role.id);
    assert.ok(text.includes(`caps --role ${role.id}`), role.id);
  }
});

test("S4 router contains all CLI and MCP query steps", () => {
  const skill = readSkill();
  for (const text of [
    "roles-cli.js roles",
    "roles-cli.js caps --role R",
    "roles-cli.js cap --id X",
    "pm_roles",
    "pm_caps",
    "pm_cap",
    "pm_call",
  ]) {
    assert.ok(skill.includes(text), text);
  }
});

test("S5 only the mandatory managed block adds HTML comments", () => {
  const skill = readFileSync(skillPath, "utf8");
  // Count every opener and closer, so multi-line or unterminated comments cannot hide text.
  assert.equal(skill.split("<!--").length - 1, 2);
  assert.equal(skill.split("-->").length - 1, 2);
  assert.deepEqual(skill.match(/<!--[^\n]*-->/gu), [
    "<!-- pm-skill:mandatory v1 begin -->",
    "<!-- pm-skill:mandatory v1 end -->",
  ]);
  for (const path of roleCardPaths()) {
    assert.equal(readFileSync(path, "utf8").includes("<!--"), false, path);
  }
});

test("S6 role query results expose absolute card paths", () => {
  const listed = listRoles({ all: true }).roles;
  assert.deepEqual(listed.map(({ id }) => id), ROLES.map(({ id }) => id));
  for (const role of ROLES) {
    const expected = `${SKILL_ROOT}/roles/${role.id}.md`;
    assert.equal(listed.find(({ id }) => id === role.id)?.card, expected, role.id);
    assert.equal(listCapabilities(role.id).role.card, expected, role.id);
  }
});

test("S7 frontmatter has only the required keys and skill name", () => {
  const metadata = frontmatter(readSkill());
  assert.deepEqual(Object.keys(metadata), ["name", "description", "compatibility"]);
  assert.equal(metadata.name, "pm-skill");
});

test("S11 技能简介覆盖公开角色与自然提问场景", () => {
  const skill = readSkill();
  const description = frontmatter(skill).description;
  assert.equal(skill.match(/^description:[^\n]*$/gmu)?.length, 1, "description须为单行");
  assert.ok(Array.from(description).length <= 1024, "description不得超过1024码点");
  for (const [scene, pattern] of [
    ["需求", /需求/u],
    ["派工", /派工|子智能体/u],
    ["反复错误", /反复错误|重复错误|总是出错|一再出错/u],
    ["甘特", /甘特/u],
    ["备份", /备份/u],
    ["PR", /PR/u],
  ]) {
    assert.match(description, pattern, scene);
  }
  assert.match(description, /如何|怎么|怎么办|能否|是否可以|可以吗|该不该/u, "自然提问场景");
});

test("S12 角色表何时用与公开角色查询一致", () => {
  const rows = roleTableRows(readSkill());
  const roles = listRoles().roles;
  assert.equal(rows.length, roles.length);
  for (const [index, role] of roles.entries()) {
    assert.equal(rows[index][1], role.when, role.id);
  }
});

// S8 (main agent, after review round 1): cross-role rules must stay in the
// router, because an agent reads only its own role card.
test("S8 router keeps rules every role needs", () => {
  const skill = readFileSync(join(repositoryRoot, "SKILL.md"), "utf8");
  for (const text of [
    "| `<技能目录>` | 已审查提交的干净目录",
    "| 密钥 | 不读取、不打印；不上传计划库、会话或日志 |",
    "有上下级的数据用树形表格",
    "| 上下文压缩 |",
    "压缩后先读brief",
  ]) {
    assert.ok(skill.includes(text), text);
  }
});

// S9 (main agent, after P4a review round 1): gh-skill confirmation-scope rules
// must survive the merge into the git role.
test("S9 git card keeps confirmation-scope rules", () => {
  const card = readFileSync(join(repositoryRoot, "roles", "git.md"), "utf8");
  const faq = readFileSync(join(repositoryRoot, "docs", "git", "faq.md"), "utf8");
  for (const text of ["| 逐阶段确认 |", "| 简短“OK” |", "| 任务完成后 |", "| 明确有界的请求 |"]) {
    assert.ok(card.includes(text), text);
  }
  assert.ok(faq.includes("分别询问是否提交、是否push"), "faq commit/push question");
});

// S10（T-112）：pm角色卡必须保留工具优先步骤。
test("S10 pm card keeps the tools-first step", () => {
  const card = readFileSync(join(repositoryRoot, "roles", "pm.md"), "utf8");
  const toolsRow = card.split("\n").find((line) => line.startsWith("| 找工具 |"));
  assert.ok(toolsRow, "pm tools-first row");
  for (const text of ["M10", "问用户是否安装", "最后才写脚本"]) {
    assert.ok(toolsRow.includes(text), text);
  }
  assert.ok(card.split("\n").some((line) => line.includes("input.add") && line.includes("找工具")));

  const m10 = MANDATORY_RULES.find(({ id }) => id === "M10");
  assert.ok(m10?.text.includes("最后才写脚本"), "M10 script fallback");
});
