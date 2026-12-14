import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { suggestPlanTier } from "../src/plan-tier.js";

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-plan-tier-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, "init", "--quiet");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test User");
  writeFileSync(join(root, "README.md"), "base\n");
  git(root, "add", "README.md");
  git(root, "commit", "--quiet", "-m", "initial");
  return root;
}

test("小工作区改动建议light", (t) => {
  const root = repository(t);
  writeFileSync(join(root, "small.js"), "export const value = 1;\n");
  assert.deepEqual(suggestPlanTier({ project: root }), {
    tier: "light",
    reasons: ["改动文件数1不大于3且增删行数1不大于100"],
    stats: { files: 1, added: 1, removed: 0 },
    risks: [],
  });
});

test("危险关键词与工作流路径建议strict并列出命中", (t) => {
  const root = repository(t);
  writeFileSync(join(root, "danger.js"), "rmSync(target);\n");
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, ".github", "workflows", "ci.yml"), "name: test\n");
  const result = suggestPlanTier({ project: root });
  assert.equal(result.tier, "strict");
  assert.deepEqual(result.risks, [
    { path: ".github/workflows/ci.yml", match: ".github/workflows/" },
    { path: "danger.js", match: "rmSync" },
  ]);
});

test("文件数与行数阈值进入strict", (t) => {
  const manyFiles = repository(t);
  for (let index = 0; index < 21; index += 1) {
    writeFileSync(join(manyFiles, `file-${index}.txt`), "x\n");
  }
  const filesResult = suggestPlanTier({ project: manyFiles });
  assert.equal(filesResult.tier, "strict");
  assert.equal(filesResult.stats.files, 21);

  const manyLines = repository(t);
  writeFileSync(join(manyLines, "large.txt"), `${"line\n".repeat(801)}`);
  const linesResult = suggestPlanTier({ project: manyLines });
  assert.equal(linesResult.tier, "strict");
  assert.equal(linesResult.stats.added, 801);
});

test("--base统计已提交改动并叠加到结果", (t) => {
  const root = repository(t);
  const base = git(root, "rev-parse", "HEAD");
  writeFileSync(join(root, "committed.txt"), "one\ntwo\n");
  git(root, "add", "committed.txt");
  git(root, "commit", "--quiet", "-m", "change");
  const result = suggestPlanTier({ project: root, base });
  assert.deepEqual(result.stats, { files: 1, added: 2, removed: 0 });
  assert.equal(result.tier, "light");
});

test("非git目录返回INVALID_ARGUMENT", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-plan-tier-not-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => suggestPlanTier({ project: root }), { code: "INVALID_ARGUMENT" });
});

// —— 第1轮审查（T-127）证实的缺陷 ——

test("R4 新增行以++开头（如++renameCount）仍参与关键词扫描", (t) => {
  const root = repository(t);
  writeFileSync(join(root, "counter.js"), "let renameCount = 0;\n");
  git(root, "add", "counter.js");
  git(root, "commit", "--quiet", "-m", "counter");
  writeFileSync(join(root, "counter.js"), "let renameCount = 0;\n++renameCount;\n");
  const result = suggestPlanTier({ project: root });
  assert.equal(result.tier, "strict");
  assert.ok(result.risks.some(({ match }) => match === "rename"), JSON.stringify(result.risks));
});

test("R5 已提交的重命名也检查来源路径（移出高风险路径）", (t) => {
  const root = repository(t);
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, ".github", "workflows", "ci.yml"), "name: ci\non: push\njobs: {}\n");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "ci");
  const base = git(root, "rev-parse", "HEAD");
  mkdirSync(join(root, "docs"), { recursive: true });
  git(root, "mv", ".github/workflows/ci.yml", "docs/ci.yml");
  git(root, "commit", "--quiet", "-m", "move");
  const result = suggestPlanTier({ project: root, base });
  assert.equal(result.tier, "strict");
  assert.ok(result.risks.some(({ path }) => path === ".github/workflows/ci.yml"), JSON.stringify(result.risks));
});
