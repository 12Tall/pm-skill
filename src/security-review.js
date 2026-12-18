import { isSecurityConstraint } from "./constraint-store.js";
import { latestGroups } from "./delivery.js";

// 只接受独立的启动语句，不能由提及角色、引用、否定句或普通的确认词触发。
const START = /^(?:\/hacker|启动[ \t]*Hacker(?:[ \t]*安全复核|[，,]检查本项目安全基线)?)[。！!]?$/iu;

export function requireExplicitRequest(store, inputId, expectedRevision, pattern) {
  if (store.info().revision !== expectedRevision) {
    throw Object.assign(new Error("项目版本已变化，请重新核对请求"), { code: "STALE_REVISION" });
  }
  // 只消费刚刚按M7保存的直接请求；报告写入推进版本，即使删除报告也不能重放旧输入。
  const [batch] = store.history({ after: expectedRevision - 1, limit: 1 });
  const changes = batch?.changes ?? [];
  const [input, label] = changes;
  const requestText = typeof input?.text === "string" ? input.text.trim() : "";
  if (changes.length !== 2 || input?.op !== "input.add" || input.id !== inputId ||
      input.kind !== "user" || input.source !== "direct:user" || requestText.length === 0 ||
      (pattern !== null && !pattern.test(requestText)) || label?.op !== "label.set" ||
      label.inputId !== inputId || label.by !== "agent") {
    const message = pattern === START
      ? "需要用户本轮单独明确启动 Hacker 的原话和标签"
      : "需要用户本轮单独明确启动或确认 Hacker 的原话和标签";
    throw Object.assign(new Error(message), { code: "EXPLICIT_REQUEST_REQUIRED" });
  }
}

// 仅盘点已确认基线与既有证据。报告不复制规则正文、命令、路径或日志，也不读取核验产物。
export function reviewSecurityBaseline(store, { inputId, expectedRevision, actor }) {
  requireExplicitRequest(store, inputId, expectedRevision, START);
  const constraints = store.constraints({ status: "confirmed" }).filter(isSecurityConstraint);
  const records = Map.groupBy(store.verifications(), (row) => row.constraintId);
  const items = constraints.map(({ id, nodeIds, updatedRevision }) => ({
    id,
    nodeIds,
    evidence: latestGroups(records.get(id) ?? []).map((row) => ({
      id: row.id,
      result: row.result,
      stale: row.createdRevision < updatedRevision,
    })),
  }));
  const report = {
    state: items.length === 0 ? "no-baseline" : "reviewed",
    baselineRevision: expectedRevision,
    items,
    notice: "仅汇总已有核验记录，未复测产物；无记录、过期或未执行均不能判定通过。",
  };
  const documentId = `hacker:report:${inputId}`;
  const { revision } = store.apply({
    expectedRevision,
    actor,
    reason: "按本轮明确请求复核已确认的安全基线与已有核验记录",
    changes: [{
      op: "doc.add", id: documentId, kind: "report", inputId,
      title: "Hacker：安全基线与核验记录复核", body: JSON.stringify(report),
    }],
  });
  return { revision, documentId, ...report };
}
