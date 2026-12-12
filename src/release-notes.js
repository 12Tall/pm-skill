const GROUPS = Object.freeze([
  Object.freeze({ id: "feature", name: "新功能" }),
  Object.freeze({ id: "fix", name: "修复" }),
  Object.freeze({ id: "docs", name: "文档" }),
  Object.freeze({ id: "other", name: "其它" }),
]);

function cell(value) {
  return String(value)
    .replace(/\r\n|\r|\n/gu, " ")
    .replaceAll("|", "\\|");
}

export function classifyCommit(subject) {
  const value = String(subject);
  const match = /^([a-z][a-z0-9-]*)(?:\(([^)]+)\))?!?: (.*)$/su.exec(value);
  if (match === null) return { group: "other", scope: null, text: value };
  const [, type, scope = null, text] = match;
  const group = type === "feat"
    ? "feature"
    : type === "fix"
      ? "fix"
      : type === "docs"
        ? "docs"
        : "other";
  return { group, scope, text };
}

export function renderReleaseNotes({ tag, commit, previous, changedFiles, commits }) {
  const grouped = new Map(GROUPS.map(({ id }) => [id, []]));
  for (const item of commits) {
    const classified = classifyCommit(item.subject);
    grouped.get(classified.group).push({ ...item, ...classified });
  }

  const lines = [
    `# ${cell(tag)}`,
    "",
    "| 提交 | 上一版 | 改动文件数 | 提交数 |",
    "| --- | --- | ---: | ---: |",
    `| \`${cell(commit)}\` | ${previous === null ? "无基准" : `\`${cell(previous)}\``} | ${changedFiles} | ${commits.length} |`,
  ];

  if (commits.length === 0) {
    lines.push("", "无新增提交。");
  } else {
    for (const { id, name } of GROUPS) {
      const items = grouped.get(id);
      if (items.length === 0) continue;
      lines.push(
        "",
        `## ${name}（${items.length}）`,
        "",
        "| 提交 | 范围 | 说明 |",
        "| --- | --- | --- |",
      );
      for (const item of items) {
        lines.push(
          `| \`${cell(item.sha.slice(0, 12))}\` | ${item.scope === null ? "—" : cell(item.scope)} | ${cell(item.text)} |`,
        );
      }
    }
  }

  lines.push("", "由提交标题自动生成，效果未另行核验。", "");
  return lines.join("\n");
}
