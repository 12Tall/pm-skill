import assert from "node:assert/strict";
import test from "node:test";

import { classifyCommit, renderReleaseNotes } from "../src/release-notes.js";

test("classifyCommit recognizes conventional prefixes and breaking markers", () => {
  assert.deepEqual(classifyCommit("feat(api): add endpoint"), {
    group: "feature",
    scope: "api",
    text: "add endpoint",
  });
  assert.deepEqual(classifyCommit("feat!: break compatibility"), {
    group: "feature",
    scope: null,
    text: "break compatibility",
  });
  assert.deepEqual(classifyCommit("fix: repair it"), {
    group: "fix",
    scope: null,
    text: "repair it",
  });
  assert.deepEqual(classifyCommit("docs(readme)!: explain it"), {
    group: "docs",
    scope: "readme",
    text: "explain it",
  });
  assert.deepEqual(classifyCommit("test(unit): cover it"), {
    group: "other",
    scope: "unit",
    text: "cover it",
  });
  assert.deepEqual(classifyCommit("plain subject"), {
    group: "other",
    scope: null,
    text: "plain subject",
  });
});

test("renderReleaseNotes groups commits, keeps order, and renders complete cells", () => {
  const long = `long ${"x".repeat(240)}`;
  const markdown = renderReleaseNotes({
    tag: "v1|candidate",
    commit: "f".repeat(40),
    previous: "e".repeat(40),
    changedFiles: 7,
    commits: [
      { sha: "1".repeat(40), subject: "fix(core): first fix" },
      { sha: "2".repeat(40), subject: "feat: first feature" },
      { sha: "3".repeat(40), subject: "docs: line one\nline two" },
      { sha: "4".repeat(40), subject: "plain | subject" },
      { sha: "5".repeat(40), subject: `fix: ${long}` },
      { sha: "6".repeat(40), subject: "feat(ui)!: second feature" },
    ],
  });

  assert.ok(markdown.endsWith("\n"));
  assert.ok(markdown.startsWith("# v1\\|candidate\n"));
  assert.match(markdown, /\| 提交 \| 上一版 \| 改动文件数 \| 提交数 \|/u);
  assert.match(markdown, /## 新功能（2）[\s\S]*first feature[\s\S]*second feature/u);
  assert.match(markdown, /## 修复（2）[\s\S]*first fix[\s\S]*long /u);
  assert.match(markdown, /## 文档（1）[\s\S]*line one line two/u);
  assert.match(markdown, /## 其它（1）/u);
  assert.ok(markdown.includes("plain \\| subject"));
  assert.ok(markdown.includes(long));
  assert.match(markdown, /\| `111111111111` \| core \| first fix \|/u);
  assert.match(markdown, /\| `222222222222` \| — \| first feature \|/u);
  assert.ok(markdown.endsWith("由提交标题自动生成，效果未另行核验。\n"));
});

test("renderReleaseNotes uses the empty-range line and no group sections", () => {
  const markdown = renderReleaseNotes({
    tag: "same",
    commit: "a".repeat(40),
    previous: "a".repeat(40),
    changedFiles: 0,
    commits: [],
  });
  assert.match(markdown, /\| 0 \| 0 \|\n/u);
  assert.match(markdown, /\n无新增提交。\n/u);
  assert.doesNotMatch(markdown, /^## /mu);
  assert.ok(markdown.endsWith("由提交标题自动生成，效果未另行核验。\n"));
});
