export const BOOTSTRAP_VERSION = 1;
export const BOOTSTRAP_BEGIN = "<!-- pm-skill:bootstrap v1 begin -->";
export const BOOTSTRAP_END = "<!-- pm-skill:bootstrap v1 end -->";

export function renderBootstrapBlock() {
  return `${BOOTSTRAP_BEGIN}
## pm-skill 项目接入

| 时机 | 约定 |
| --- | --- |
| 每次新会话 | 使用已登记的\`pm-skill\`技能与\`pm-skill\` MCP服务。 |
| 加载顺序 | 调用\`pm_roles\`→\`pm_caps\`→\`pm_cap\`→\`pm_call\`。 |
| 项目参数 | 以本仓库根目录为\`--project\`，执行加载检查与原话保存（M1–M7）。 |
| 不打断 | 新任务默认不打断正在执行的任务，除非用户特别提示；冲突仅暂停受影响部分。 |
| 上下文 | 遵守70%压缩与5次上限（\`host.enforcement-check\`核实）；pi用\`/pm-checkpoint\`。 |
| 新session | 用\`compaction.checkpoint-latest\`（MCP/CLI）或pi的\`/pm-restore\`载入现场。 |
| 缺失处理 | 技能或MCP缺失时报告原因，不擅自建档、改配置或写宿主设置。 |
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
