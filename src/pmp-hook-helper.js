import { existsSync } from "node:fs";
import { join } from "node:path";

function hasProjectDatabase(projectRoot) {
  return (
    typeof projectRoot === "string" &&
    projectRoot.length > 0 &&
    existsSync(join(projectRoot, ".pm", "project.sqlite"))
  );
}

/**
 * 在任务结束或中断时兜底尝试生效漏网的 /pmp 暂存提案；
 * 未建档或无待处理提案时静默返回 null。
 */
export async function flushStagedProposalsSafe(projectRoot, actor = "host-hook") {
  if (!hasProjectDatabase(projectRoot)) return null;
  try {
    const { applyStagedProposals, listStagedProposals } = await import(
      "./pmp-store.js"
    );
    const pending = listStagedProposals(projectRoot, { all: false });
    if (pending.length === 0) return null;
    const outcome = applyStagedProposals(projectRoot, { actor });
    const lines = [];
    if (outcome.applied.length > 0) {
      const ids = outcome.applied.map((item) => item.id).join(", ");
      lines.push(`/pmp 暂存提案已生效（${outcome.applied.length} 项）：${ids}。`);
    }
    if (outcome.needsConfirmation.length > 0) {
      const items = outcome.needsConfirmation
        .map((item) => `${item.id}（${item.summary ?? "待确认"}）`)
        .join("；");
      lines.push(
        `/pmp 有 ${outcome.needsConfirmation.length} 项冲突或涉及活动节点的提案待确认：${items}。请运行 pmp-cli.js apply --confirm-conflicts 生效或 discard 丢弃。`,
      );
    }
    return lines.length > 0 ? lines.join(" ") : null;
  } catch {
    return null;
  }
}

/**
 * 只读检查是否存在待处理 /pmp 提案，供会话开始或恢复时提示。
 */
export async function pendingStagedNotice(projectRoot) {
  if (!hasProjectDatabase(projectRoot)) return null;
  try {
    const { listStagedProposals, proposalNeedsConfirmation } = await import(
      "./pmp-store.js"
    );
    const pending = listStagedProposals(projectRoot, { all: false });
    if (pending.length === 0) return null;
    const conflictCount = pending.filter(
      (item) => item.status !== "analyzing" && proposalNeedsConfirmation(item),
    ).length;
    return `检测到 ${pending.length} 项待生效 /pmp 提案（其中 ${conflictCount} 项含冲突、活动节点或不安全改动待确认）；后台整理完成后会自动更新安全待办。`;
  } catch {
    return null;
  }
}
