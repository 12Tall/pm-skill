import { randomBytes } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";
import { renderTreeTable } from "./tree-table.js";
import { sameFileIdentity } from "./file-identity.js";

export const PROGRESS_MARKER =
  "<!-- pm-skill progress v1: generated, do not edit -->";

const DESCRIPTION = "此文件是由计划库生成的快照，不是备份，不要手改。";
const STATE_LABELS = {
  planned: "计划中",
  in_progress: "进行中",
  blocked: "受阻",
  done: "已完成",
  cancelled: "已取消",
};
const STATE_ORDER = [
  "planned",
  "in_progress",
  "blocked",
  "done",
  "cancelled",
];
const MARKDOWN_SPECIAL = new Set([
  "\\",
  "`",
  "*",
  "_",
  "{",
  "}",
  "[",
  "]",
  "(",
  ")",
  "#",
  "+",
  "-",
  ".",
  "!",
  "|",
  "~",
]);
const WHITE_SPACE = /\p{White_Space}+/gu;
const MARKER_BYTES = Buffer.from(PROGRESS_MARKER, "utf8");

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function invalidState(message) {
  return codedError("INVALID_STATE", message);
}

function unsafe(message = "progress output path is unsafe") {
  return codedError("UNSAFE_PATH", message);
}

function cleanText(value) {
  let text = value.replace(WHITE_SPACE, " ");
  if (text.startsWith(" ")) text = text.slice(1);
  if (text.endsWith(" ")) text = text.slice(0, -1);

  let cleaned = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cleaned += text[index] + text[index + 1];
        index += 1;
      } else {
        cleaned += "\ufffd";
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      cleaned += "\ufffd";
      continue;
    }
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      cleaned += "\ufffd";
    } else {
      cleaned += text[index];
    }
  }
  return cleaned;
}

function escapeMarkdownText(value) {
  let escaped = "";
  for (const character of cleanText(value)) {
    if (character === "&") escaped += "&amp;";
    else if (character === "<") escaped += "&lt;";
    else if (character === ">") escaped += "&gt;";
    else if (MARKDOWN_SPECIAL.has(character)) escaped += `\\${character}`;
    else escaped += character;
  }
  return escaped;
}

function neutralizeMentions(value) {
  return value.replaceAll("@", "@\u200b");
}

function stateLabel(state) {
  const label = STATE_LABELS[state];
  if (label === undefined) throw invalidState("plan node state is invalid");
  return label;
}

function flattenNodes(nodes) {
  const flat = [];
  const pending = [];
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    pending.push(nodes[index]);
  }
  while (pending.length > 0) {
    const node = pending.pop();
    flat.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      pending.push(node.children[index]);
    }
  }
  return flat;
}

function includedUnfinishedIds(flat) {
  const included = new Set();
  for (let index = flat.length - 1; index >= 0; index -= 1) {
    const node = flat[index];
    if (
      (node.state !== "done" && node.state !== "cancelled") ||
      node.children.some((child) => included.has(child.id))
    ) {
      included.add(node.id);
    }
  }
  return included;
}

function planTable(nodes, included = null) {
  const rows = [];
  const pending = [];
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    pending.push({ node: nodes[index], target: rows });
  }

  while (pending.length > 0) {
    const { node, target } = pending.pop();
    if (included !== null && !included.has(node.id)) continue;
    const visibleChildren =
      included === null
        ? node.children
        : node.children.filter((child) => included.has(child.id));
    const row = {
      cells: [
        neutralizeMentions(node.title),
        stateLabel(node.state),
        node.children.length === 0
          ? node.effectivePoints === null
            ? "—"
            : String(node.effectivePoints)
          : "",
      ],
    };
    if (visibleChildren.length > 0) row.children = [];
    target.push(row);
    for (let index = visibleChildren.length - 1; index >= 0; index -= 1) {
      pending.push({ node: visibleChildren[index], target: row.children });
    }
  }

  return {
    columns: ["任务", "状态", { title: "点数", align: "right" }],
    rows,
  };
}

function progressValues(progress) {
  if (progress.status === "ready") {
    if (
      typeof progress.percentage !== "number" ||
      !Number.isFinite(progress.percentage) ||
      progress.percentage < 0 ||
      progress.percentage > 100
    ) {
      throw invalidState("project progress percentage is invalid");
    }
    return [
      String(progress.completedPoints),
      String(progress.totalPoints),
      { raw: `${progress.percentage}%` },
    ];
  }
  if (progress.status === "empty") return ["0", "0", "—"];
  if (progress.status === "missing_weights" || progress.status === "scope_conflict") {
    return ["—", "—", "—"];
  }
  throw invalidState("project progress status is invalid");
}

function renderSummary(input, counts) {
  const rows = [
    ["计划版本", String(input.revision), "", "", "", ""],
    ["UTC 日期", { raw: input.date }, "", "", "", ""],
  ];
  for (const root of input.roots) {
    const [completed, total, percentage] = progressValues(root.progress);
    rows.push([
      "根节点",
      neutralizeMentions(root.title),
      completed,
      total,
      percentage,
      "",
    ]);
  }
  for (const state of STATE_ORDER) {
    rows.push(["节点状态", stateLabel(state), "", "", "", String(counts[state])]);
  }

  const lines = [
    "| 汇总项 | 名称/值 | 已完成点数 | 总点数 | 百分比 | 节点数 |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const row of rows) {
    lines.push(
      `| ${row
        .map((cell) =>
          typeof cell === "object" ? cell.raw : escapeMarkdownText(cell),
        )
        .join(" | ")} |`,
    );
  }
  return lines.join("\n");
}

function renderPercentageGapReasons(input) {
  const entries = [];
  for (const root of input.roots) {
    const { progress } = root;
    if (progress.status === "missing_weights") {
      entries.push({
        reason: "缺已确认权重",
        leafCount: progress.missingWeightIds.length,
        row: [
          root.title,
          "缺已确认权重",
          String(progress.missingWeightIds.length),
          { raw: "`workload.propose`后由用户`workload.confirm`" },
        ],
      });
    } else if (progress.status === "scope_conflict") {
      entries.push({
        reason: "范围冲突",
        leafCount: progress.scopeConflictIds.length,
        row: [
          root.title,
          "范围冲突",
          String(progress.scopeConflictIds.length),
          "取消冲突叶子或恢复已取消祖先",
        ],
      });
    }
  }
  if (entries.length === 0) return null;

  const rows = entries.slice(0, 10).map((entry) => entry.row);
  if (entries.length > 10) {
    const remaining = entries.slice(10);
    const reasons = ["缺已确认权重", "范围冲突"].filter((reason) =>
      remaining.some((entry) => entry.reason === reason),
    );
    const leafCount = remaining.reduce(
      (sum, entry) => sum + entry.leafCount,
      0,
    );
    rows.push([
      `其余${remaining.length}个根节点`,
      reasons.join("、"),
      String(leafCount),
      { raw: "逐个查看：`project-cli progress --root ID`" },
    ]);
  }

  const lines = [
    "| 根节点 | 原因 | 叶子数 | 下一步 |",
    "| --- | --- | ---: | --- |",
  ];
  for (const row of rows) {
    lines.push(
      `| ${row
        .map((cell, index) => {
          if (typeof cell === "object") return cell.raw;
          const value = index === 0 ? neutralizeMentions(cell) : cell;
          return escapeMarkdownText(value);
        })
        .join(" | ")} |`,
    );
  }
  return lines.join("\n");
}

function revisionDate(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw invalidState("project revision timestamp is invalid");
  }
  return value.slice(0, 10);
}

export function readProgressSnapshot(store) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const snapshot = store.snapshot();
    const revision = snapshot.project.revision;
    const roots = [];
    let changed = false;
    for (const root of snapshot.nodes) {
      const progress = store.progress({ rootId: root.id });
      if (progress.revision !== revision) {
        changed = true;
        break;
      }
      roots.push({ id: root.id, title: root.title, progress });
    }
    if (changed) continue;
    const info = store.info();
    if (info.revision !== revision) continue;

    return {
      revision,
      date: revisionDate(info.updatedAt),
      nodes: snapshot.nodes,
      roots,
    };
  }
  throw codedError("BUSY", "project changed while the progress snapshot was read");
}

function summaryParts(input) {
  const flat = flattenNodes(input.nodes);
  const counts = Object.fromEntries(STATE_ORDER.map((state) => [state, 0]));
  for (const node of flat) {
    if (!Object.hasOwn(counts, node.state)) {
      throw invalidState("plan node state is invalid");
    }
    counts[node.state] += 1;
  }

  const unfinishedIds = includedUnfinishedIds(flat);
  const unfinished =
    unfinishedIds.size === 0
      ? "无"
      : renderTreeTable(planTable(input.nodes, unfinishedIds), {
          format: "markdown",
        }).slice(0, -1);
  return {
    summary: renderSummary(input, counts),
    percentageGapReasons: renderPercentageGapReasons(input),
    unfinished,
  };
}

function percentageGapParts(percentageGapReasons) {
  return percentageGapReasons === null
    ? []
    : ["", "## 没有百分比的原因", "", percentageGapReasons];
}

export function renderProgressFile(input) {
  const { summary, percentageGapReasons, unfinished } = summaryParts(input);
  const all = renderTreeTable(planTable(input.nodes), {
    format: "markdown",
  }).slice(0, -1);

  return [
    PROGRESS_MARKER,
    "# 进度",
    "",
    DESCRIPTION,
    "",
    summary,
    ...percentageGapParts(percentageGapReasons),
    "",
    "## 未完成",
    "",
    unfinished,
    "",
    "## 全部任务",
    "",
    all,
    "",
  ].join("\n");
}

// The live summary shown when the skill loads: the same summary and
// unfinished-task tables as PROGRESS.md, without the file notes or full tree.
export function renderProgressSummary(input) {
  const { summary, percentageGapReasons, unfinished } = summaryParts(input);
  return [
    "# 进度",
    "",
    summary,
    ...percentageGapParts(percentageGapReasons),
    "",
    "## 未完成",
    "",
    unfinished,
    "",
  ].join("\n");
}

function pathParts(path) {
  const root = parse(path).root;
  const suffix = path.slice(root.length);
  return {
    root,
    segments: suffix.length === 0 ? [] : suffix.split(sep).filter(Boolean),
  };
}

function isMetadataPath(path) {
  const { segments } = pathParts(path);
  return segments.some((segment) =>
    process.platform === "win32"
      ? segment.toLowerCase() === ".pm"
      : segment === ".pm",
  );
}

function inspectOutputPath(path) {
  if (isMetadataPath(path)) {
    throw unsafe("progress output must not be inside .pm");
  }

  const { root, segments } = pathParts(path);
  if (segments.length === 0) throw unsafe();
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return {
          exists: false,
          parentExists: index === segments.length - 1,
          stat: null,
        };
      }
      throw unsafe("progress output path could not be inspected safely");
    }
    if (stat.isSymbolicLink()) throw unsafe();
    if (index < segments.length - 1) {
      if (!stat.isDirectory()) throw unsafe();
    } else if (!stat.isFile()) {
      throw unsafe();
    } else {
      return { exists: true, parentExists: true, stat };
    }
  }
  throw unsafe();
}

function sameIdentity(left, right) {
  return sameFileIdentity(left, right);
}

function readStableFile(path, state) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    throw unsafe("progress output could not be read safely");
  }
  const after = inspectOutputPath(path);
  if (
    !after.exists ||
    !sameIdentity(state.stat, after.stat) ||
    after.stat.size !== bytes.length
  ) {
    throw unsafe("progress output changed while it was read");
  }
  return bytes;
}

function hasMarkerFirstLine(bytes) {
  const newline = bytes.indexOf(0x0a);
  const length = newline === -1 ? bytes.length : newline;
  return (
    length === MARKER_BYTES.length &&
    bytes.subarray(0, length).equals(MARKER_BYTES)
  );
}

function temporaryPath(path) {
  return resolve(
    dirname(path),
    `.pm-progress.${process.pid}.${randomBytes(12).toString("hex")}.tmp`,
  );
}

export function writeProgressFile(path, contents) {
  const output = resolve(path);
  const expected = Buffer.from(contents, "utf8");
  let state = inspectOutputPath(output);
  if (!state.parentExists) {
    throw invalid("progress output parent directory does not exist");
  }
  if (state.exists) {
    const current = readStableFile(output, state);
    if (!hasMarkerFirstLine(current)) {
      throw codedError(
        "FILE_EXISTS",
        "output exists and was not generated by this tool",
      );
    }
    if (current.equals(expected)) return false;
  }

  const temporary = temporaryPath(output);
  let renamed = false;
  try {
    writeFileSync(temporary, expected, {
      flag: "wx",
      mode: 0o644,
    });
    state = inspectOutputPath(output);
    if (!state.parentExists) {
      throw invalid("progress output parent directory does not exist");
    }
    if (state.exists) {
      const current = readStableFile(output, state);
      if (!hasMarkerFirstLine(current)) {
        throw codedError(
          "FILE_EXISTS",
          "output exists and was not generated by this tool",
        );
      }
      if (current.equals(expected)) return false;
    }
    renameSync(temporary, output);
    renamed = true;
    return true;
  } catch (error) {
    if (
      error?.code === "FILE_EXISTS" ||
      error?.code === "UNSAFE_PATH" ||
      error?.code === "INVALID_ARGUMENT"
    ) {
      throw error;
    }
    throw invalid("progress output could not be written atomically");
  } finally {
    if (!renamed) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Preserve the operation error.
      }
    }
  }
}

export function checkProgressFile(path, contents) {
  const output = resolve(path);
  const state = inspectOutputPath(output);
  if (!state.exists) return false;
  return readStableFile(output, state).equals(Buffer.from(contents, "utf8"));
}
