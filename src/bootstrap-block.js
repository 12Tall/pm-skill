export const BOOTSTRAP_VERSION = 1;
export const BOOTSTRAP_BEGIN = "<!-- pm-skill:bootstrap v1 begin -->";
export const BOOTSTRAP_END = "<!-- pm-skill:bootstrap v1 end -->";

export function renderBootstrapBlock() {
  return `${BOOTSTRAP_BEGIN}
## pm-skill接入

| 时机 | 约定 |
| --- | --- |
| 新会话 | 使用已登记的\`pm-skill\`技能与\`pm-skill\` MCP。 |
| 加载 | 仓库根作\`--project\`；优先\`session.boot\`聚合M1–M6，不可用则回退。 |
| M5/M7 | 配置启用仍执行\`git.issue-intake\`；原话优先\`input.capture\`，否则\`input.add+label.set\`。 |
| 不打断 | 新任务默认不打断正在执行的任务，除非用户特别提示；仅暂停冲突部分。 |
| 上下文 | \`host.enforcement-check\`核实70%压缩与5次上限；pi用\`/pm-checkpoint\`。 |
| 恢复 | \`compaction.checkpoint-latest\`或pi的\`/pm-restore\`；压缩后先读brief。 |
| 缺失 | 报告原因；不擅自建档、改配置或写宿主设置。 |
${BOOTSTRAP_END}
`;
}

function allIndexes(bytes, marker) {
  const indexes = [];
  const needle = Buffer.from(marker);
  let cursor = 0;
  while ((cursor = bytes.indexOf(needle, cursor)) !== -1) {
    indexes.push(cursor);
    cursor += needle.length;
  }
  return indexes;
}

export function inspectBootstrapBlock(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  const begins = allIndexes(bytes, BOOTSTRAP_BEGIN);
  const ends = allIndexes(bytes, BOOTSTRAP_END);
  if (begins.length === 0 && ends.length === 0) return { status: "missing" };
  if (begins.length !== 1 || ends.length !== 1 || begins[0] > ends[0]) {
    return { status: "conflict" };
  }
  let end = ends[0] + Buffer.byteLength(BOOTSTRAP_END);
  if (bytes[end] === 0x0d && bytes[end + 1] === 0x0a) end += 2;
  else if (bytes[end] === 0x0a) end += 1;
  return {
    status: bytes.subarray(begins[0], end).equals(Buffer.from(renderBootstrapBlock()))
      ? "current"
      : "stale",
    start: begins[0],
    end,
  };
}
