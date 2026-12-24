import { join } from "node:path";
import { resolveKindTask, runWorker } from "./headless.js";
import {
  checkedProposalChanges,
  changesTouchActiveNodes,
  getStagedProposal,
  updateStagedProposal,
} from "./pmp-store.js";
import { ProjectStore } from "./project-store.js";
import { resolveTaskModel } from "./task-models.js";

const ALLOWED_OPS = new Set([
  "node.add",
  "node.update",
  "fact.set",
  "question.add",
  "question.answer",
  "dependency.add",
  "dependency.remove",
]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function buildReorgPrompt(projectRoot, proposal) {
  const store = new ProjectStore(projectRoot, { readOnly: true });
  let info;
  let tree;
  let brief;
  try {
    info = store.info();
    tree = store.tree({ summary: true });
    brief = store.brief({ limit: 20 });
  } finally {
    store.close();
  }

  return [
    "你是项目管理规划梳理助手，只读分析现有计划树与用户新需求，不得执行写操作或修改文件。",
    "请判断该旁路需求（/pmp）与现有计划、进行中任务是否存在冲突，并给出梳理/整改提案。",
    "",
    `项目：${info.name}（revision: ${info.revision}）`,
    `原话输入ID：${proposal.inputId}`,
    `用户旁路需求：${proposal.rawText}`,
    "",
    "当前活跃/待办简报（JSON）：",
    JSON.stringify(brief, null, 2),
    "",
    "当前计划树摘要（JSON）：",
    JSON.stringify(tree, null, 2),
    "",
    "请仅输出一个合法 JSON 对象（不要额外解释），格式如下：",
    JSON.stringify(
      {
        summary: "一句话中文需求摘要（不超过60字）",
        hasConflict: false,
        touchesActive: false,
        conflictReport: "无冲突，或说明与哪条计划冲突及整改方式",
        changes: [
          {
            op: "node.add",
            id: `N-${proposal.inputId}`,
            title: "中文节点标题",
            inputId: proposal.inputId,
          },
        ],
      },
      null,
      2,
    ),
    "规则：",
    "1. changes 仅可使用 node.add、node.update、fact.set、question.add、question.answer、dependency.add、dependency.remove。",
    "2. 若新需求与进行中（in_progress）或已计划（planned）节点目标冲突，hasConflict 设为 true，并在 changes 中给出整改方案（例如调整/取消/拆分冲突节点）。",
    "3. 若无需修改计划树，changes 可为空数组 []。",
    "4. 根节点省略 parentId，子节点的 parentId 必须引用现有或本批已创建的节点。新增节点用本次原话 inputId，节点 ID 不得重复。",
    `5. 范围未明时仅提问。question.add 示例：${JSON.stringify({ op: "question.add", id: `Q-${proposal.inputId}`, text: "具体范围是什么？", inputId: proposal.inputId })}。`,
  ].join("\n");
}

function extractJsonObject(text) {
  if (typeof text !== "string" || text.trim().length === 0) {
    throw codedError("INVALID_MODEL_OUTPUT", "model output is empty");
  }
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    throw codedError("INVALID_MODEL_OUTPUT", "model output does not contain JSON");
  }
  return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
}

export function parseReorgResponse(rawText) {
  const parsed = extractJsonObject(rawText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw codedError("INVALID_MODEL_OUTPUT", "parsed output must be a JSON object");
  }
  if (typeof parsed.summary !== "string" || parsed.summary.trim().length === 0) {
    throw codedError("INVALID_MODEL_OUTPUT", "summary must be a non-empty string");
  }
  if (typeof parsed.hasConflict !== "boolean") {
    throw codedError("INVALID_MODEL_OUTPUT", "hasConflict must be a boolean");
  }
  if (
    parsed.touchesActive !== undefined &&
    typeof parsed.touchesActive !== "boolean"
  ) {
    throw codedError("INVALID_MODEL_OUTPUT", "touchesActive must be a boolean");
  }
  if (
    parsed.conflictReport !== undefined &&
    parsed.conflictReport !== null &&
    typeof parsed.conflictReport !== "string"
  ) {
    throw codedError("INVALID_MODEL_OUTPUT", "conflictReport must be a string or null");
  }
  if (!Array.isArray(parsed.changes)) {
    throw codedError("INVALID_MODEL_OUTPUT", "changes must be an array");
  }
  for (const change of parsed.changes) {
    if (!change || typeof change !== "object" || !ALLOWED_OPS.has(change.op)) {
      throw codedError(
        "INVALID_MODEL_OUTPUT",
        `unsupported change op; allowed: ${[...ALLOWED_OPS].join(", ")}`,
      );
    }
  }
  return {
    summary: parsed.summary.trim(),
    hasConflict: parsed.hasConflict,
    touchesActive: Boolean(parsed.touchesActive),
    conflictReport: parsed.conflictReport?.trim() || null,
    changes: parsed.changes,
  };
}

export function resolvePmpHeadlessModel(projectRoot) {
  for (const kind of ["plan", "write"]) {
    const resolved = resolveTaskModel({ project: projectRoot, kind });
    if (resolved?.via === "pi" || resolved?.via === "agent") {
      return { ...resolved, kind };
    }
  }
  throw codedError(
    "NO_HEADLESS_MODEL",
    "runtime has no confirmed headless model for plan/write",
  );
}

async function defaultRunModel({ projectRoot, prompt }) {
  const selected = resolvePmpHeadlessModel(projectRoot);
  const { task } = resolveKindTask(
    {
      mode: "read-only",
      cwd: projectRoot,
      sandbox: selected.via === "pi" ? "bwrap" : "none",
      timeoutSeconds: 180,
      prompt,
    },
    selected,
  );
  const result = await runWorker(task);
  if (!result.ok) {
    throw codedError(
      "MODEL_RUN_FAILED",
      result.reason || result.stderr || "model run failed",
    );
  }
  return {
    text: result.text || "",
    modelUsed: `${selected.via}:${selected.provider ? `${selected.provider}/` : ""}${selected.model ?? ""}`,
  };
}

export async function reorganizeStagedProposal(
  projectRoot,
  proposalId,
  { runModel } = {},
) {
  const proposal = getStagedProposal(projectRoot, proposalId);
  if (!proposal) {
    throw codedError("NOT_FOUND", `staged proposal not found: ${proposalId}`);
  }
  const prompt = buildReorgPrompt(projectRoot, proposal);
  const runner = typeof runModel === "function" ? runModel : defaultRunModel;
  try {
    const output = await runner({ projectRoot, proposal, prompt });
    const text = typeof output === "string" ? output : output?.text;
    const modelUsed = typeof output === "object" && output !== null ? output.modelUsed ?? null : null;
    const parsed = parseReorgResponse(text);
    const changes = checkedProposalChanges(proposal, parsed.changes);
    const touchesActive =
      parsed.touchesActive || changesTouchActiveNodes(projectRoot, changes);
    return updateStagedProposal(projectRoot, proposalId, {
      expectedStatus: "analyzing",
      status: parsed.hasConflict ? "conflict" : "staged",
      summary: parsed.summary,
      hasConflict: parsed.hasConflict,
      touchesActive,
      conflictReport: parsed.conflictReport,
      changes,
      modelUsed,
      errorText: null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return updateStagedProposal(projectRoot, proposalId, {
      expectedStatus: "analyzing",
      status: "failed",
      errorText: message,
    });
  }
}
