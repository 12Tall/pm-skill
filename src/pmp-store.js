import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ProjectStore, projectDatabasePath } from "./project-store.js";
import { validateBatch } from "./project-validation.js";

const ACTIVE_STATUSES = Object.freeze(["analyzing", "staged", "conflict"]);
const ALL_STATUSES = Object.freeze([
  "analyzing",
  "staged",
  "conflict",
  "applied",
  "discarded",
  "failed",
]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function withProjectStore(projectRoot, fn, options = {}) {
  const store = new ProjectStore(projectRoot, options);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function openStagedDatabase(projectRoot) {
  // 先通过 ProjectStore.info() 校验项目已建档且路径合法。
  const info = withProjectStore(projectRoot, (store) => store.info(), { readOnly: true });
  const path = projectDatabasePath(projectRoot);
  if (!existsSync(path)) {
    throw codedError("NOT_INITIALIZED", "project database is not initialized");
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  ensureStagedTable(db);
  return { db, info };
}

function ensureStagedTable(db) {
  // 增量表保持现有 schema_version 不变，避免破坏已有迁移测试。
  db.exec(`
    CREATE TABLE IF NOT EXISTS pm_staged_proposals (
      id TEXT PRIMARY KEY,
      input_id TEXT NOT NULL,
      raw_text TEXT NOT NULL,
      summary TEXT,
      status TEXT NOT NULL CHECK (status IN ('analyzing', 'staged', 'conflict', 'applied', 'discarded', 'failed')),
      has_conflict INTEGER NOT NULL DEFAULT 0 CHECK (has_conflict IN (0, 1)),
      touches_active INTEGER NOT NULL DEFAULT 0 CHECK (touches_active IN (0, 1)),
      conflict_report TEXT,
      changes_json TEXT,
      base_revision INTEGER NOT NULL,
      applied_revision INTEGER,
      model_used TEXT,
      error_text TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

function proposalId(revision) {
  return `PMP-${revision}-${randomBytes(4).toString("hex").toUpperCase()}`;
}

function parseJsonOrNull(text) {
  if (typeof text !== "string" || text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function formatProposal(row) {
  if (!row) return null;
  return {
    id: row.id,
    inputId: row.input_id,
    rawText: row.raw_text,
    summary: row.summary ?? null,
    status: row.status,
    hasConflict: row.has_conflict === 1,
    touchesActive: row.touches_active === 1,
    conflictReport: row.conflict_report ?? null,
    changes: parseJsonOrNull(row.changes_json),
    baseRevision: row.base_revision,
    appliedRevision: row.applied_revision ?? null,
    modelUsed: row.model_used ?? null,
    errorText: row.error_text ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function collectActiveNodeIds(nodes, out = new Set()) {
  for (const node of nodes) {
    if (node.state === "in_progress") out.add(node.id);
    if (Array.isArray(node.children) && node.children.length > 0) {
      collectActiveNodeIds(node.children, out);
    }
  }
  return out;
}

export function changesTouchActiveNodes(projectRoot, changes) {
  if (!Array.isArray(changes) || changes.length === 0) return false;
  const tree = withProjectStore(
    projectRoot,
    (store) => store.tree({ summary: true }),
    { readOnly: true },
  );
  const activeIds = collectActiveNodeIds(tree);
  if (activeIds.size === 0) return false;
  for (const change of changes) {
    if (!change || typeof change !== "object") continue;
    if (typeof change.id === "string" && activeIds.has(change.id)) return true;
    if (typeof change.nodeId === "string" && activeIds.has(change.nodeId)) return true;
  }
  return false;
}

export function createStagedProposal(projectRoot, { text, source = "direct:user:pmp", actor = "pmp" } = {}) {
  if (typeof text !== "string" || text.trim().length === 0) {
    throw invalid("text must be a non-empty string");
  }
  const captured = withProjectStore(projectRoot, (store) =>
    store.captureInput({
      text,
      label: "feature",
      by: "user",
      source,
      actor,
      reason: "旁路 /pmp 录入原话",
    }),
  );
  const now = new Date().toISOString();
  const id = proposalId(captured.revision);
  const { db } = openStagedDatabase(projectRoot);
  try {
    db.prepare(`
      INSERT INTO pm_staged_proposals (
        id, input_id, raw_text, summary, status, has_conflict, touches_active,
        conflict_report, changes_json, base_revision, applied_revision, model_used,
        error_text, created_at, updated_at
      ) VALUES (?, ?, ?, NULL, 'analyzing', 0, 0, NULL, NULL, ?, NULL, NULL, NULL, ?, ?)
    `).run(id, captured.id, text, captured.revision, now, now);
    const row = db.prepare("SELECT * FROM pm_staged_proposals WHERE id = ?").get(id);
    return formatProposal(row);
  } finally {
    db.close();
  }
}

export function getStagedProposal(projectRoot, id) {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw invalid("id must be a non-empty string");
  }
  const { db } = openStagedDatabase(projectRoot);
  try {
    const row = db.prepare("SELECT * FROM pm_staged_proposals WHERE id = ?").get(id);
    return formatProposal(row);
  } finally {
    db.close();
  }
}

export function listStagedProposals(projectRoot, { status, all = false } = {}) {
  if (status !== undefined && !ALL_STATUSES.includes(status)) {
    throw invalid(`invalid status; allowed: ${ALL_STATUSES.join(", ")}`);
  }
  const { db } = openStagedDatabase(projectRoot);
  try {
    let rows;
    if (status !== undefined) {
      rows = db
        .prepare("SELECT * FROM pm_staged_proposals WHERE status = ? ORDER BY created_at ASC")
        .all(status);
    } else if (all) {
      rows = db.prepare("SELECT * FROM pm_staged_proposals ORDER BY created_at ASC").all();
    } else {
      rows = db
        .prepare(
          `SELECT * FROM pm_staged_proposals WHERE status IN (${ACTIVE_STATUSES.map(() => "?").join(", ")}) ORDER BY created_at ASC`,
        )
        .all(...ACTIVE_STATUSES);
    }
    return rows.map(formatProposal);
  } finally {
    db.close();
  }
}

export function updateStagedProposal(projectRoot, id, patch = {}) {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw invalid("id must be a non-empty string");
  }
  const nextStatusOverride = patch.status;
  if (nextStatusOverride !== undefined && !ALL_STATUSES.includes(nextStatusOverride)) {
    throw invalid(`invalid status; allowed: ${ALL_STATUSES.join(", ")}`);
  }

  const touchesActiveComputed =
    typeof patch.touchesActive === "boolean"
      ? patch.touchesActive
      : patch.changes !== undefined
        ? changesTouchActiveNodes(projectRoot, patch.changes)
        : null;

  const { db } = openStagedDatabase(projectRoot);
  try {
    db.exec("BEGIN IMMEDIATE;");
    const existingRow = db
      .prepare("SELECT * FROM pm_staged_proposals WHERE id = ?")
      .get(id);
    if (!existingRow) {
      db.exec("ROLLBACK;");
      throw codedError("NOT_FOUND", `staged proposal not found: ${id}`);
    }
    const existing = formatProposal(existingRow);
    if (patch.expectedStatus !== undefined && existing.status !== patch.expectedStatus) {
      db.exec("ROLLBACK;");
      return existing;
    }

    const nextStatus = nextStatusOverride ?? existing.status;
    const nextChanges = patch.changes !== undefined ? patch.changes : existing.changes;
    const touchesActive =
      touchesActiveComputed !== null ? touchesActiveComputed : existing.touchesActive;
    const hasConflict =
      typeof patch.hasConflict === "boolean" ? patch.hasConflict : existing.hasConflict;

    const now = new Date().toISOString();
    db.prepare(`
      UPDATE pm_staged_proposals
      SET status = ?,
          summary = ?,
          has_conflict = ?,
          touches_active = ?,
          conflict_report = ?,
          changes_json = ?,
          applied_revision = ?,
          model_used = ?,
          error_text = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      nextStatus,
      patch.summary !== undefined ? patch.summary : existing.summary,
      hasConflict ? 1 : 0,
      touchesActive ? 1 : 0,
      patch.conflictReport !== undefined ? patch.conflictReport : existing.conflictReport,
      nextChanges !== null && nextChanges !== undefined ? JSON.stringify(nextChanges) : null,
      patch.appliedRevision !== undefined ? patch.appliedRevision : existing.appliedRevision,
      patch.modelUsed !== undefined ? patch.modelUsed : existing.modelUsed,
      patch.errorText !== undefined ? patch.errorText : existing.errorText,
      now,
      id,
    );
    const row = db.prepare("SELECT * FROM pm_staged_proposals WHERE id = ?").get(id);
    db.exec("COMMIT;");
    return formatProposal(row);
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors when not in transaction.
    }
    throw error;
  } finally {
    db.close();
  }
}

function claimProposalForApply(projectRoot, id) {
  const { db } = openStagedDatabase(projectRoot);
  try {
    db.exec("BEGIN IMMEDIATE;");
    const now = new Date().toISOString();
    const res = db
      .prepare(
        "UPDATE pm_staged_proposals SET status = 'applied', updated_at = ? WHERE id = ? AND status IN ('staged', 'conflict')",
      )
      .run(now, id);
    db.exec("COMMIT;");
    return res.changes === 1;
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  } finally {
    db.close();
  }
}

// 老版本模型有时按节点格式生成问题。只兼容这一种形状，不丢弃其它未知字段。
export function checkedProposalChanges(proposal, changes) {
  if (!Array.isArray(changes)) throw invalid("changes must be an array");
  if (!changes.length) return [];
  const checked = changes.map((change) => {
    if (change?.op !== "question.add") return change;
    if (Object.hasOwn(change, "inputId") && change.inputId !== proposal.inputId) {
      throw invalid("question.add inputId must match the captured input");
    }
    if (!Object.hasOwn(change, "text") && Object.hasOwn(change, "title")) {
      const { title, parentId, ...rest } = change;
      return { ...rest, text: title, inputId: proposal.inputId };
    }
    return { ...change, inputId: proposal.inputId };
  });
  validateBatch({
    expectedRevision: proposal.baseRevision,
    actor: "pmp",
    reason: "校验旁路提案",
    changes: checked,
  });
  return checked;
}

export function proposalNeedsConfirmation(proposal) {
  if (!proposal || typeof proposal !== "object") return true;
  if (proposal.hasConflict || proposal.touchesActive) return true;
  if (!Array.isArray(proposal.changes)) return true;

  return proposal.changes.some((change) => {
    if (!change || typeof change !== "object") return true;
    if (change.op === "node.add") {
      return Object.hasOwn(change, "state") && change.state !== "planned";
    }
    if (change.op === "node.update") {
      return (
        !change.patch ||
        typeof change.patch !== "object" ||
        Array.isArray(change.patch) ||
        Object.hasOwn(change.patch, "state")
      );
    }
    return change.op !== "question.add" && change.op !== "dependency.add";
  });
}

export function applyStagedProposals(
  projectRoot,
  { id, actor = "pmp-apply", confirmConflicts = false } = {},
) {
  const candidates = id
    ? [getStagedProposal(projectRoot, id)].filter(Boolean)
    : listStagedProposals(projectRoot, { all: false });

  if (id && candidates.length === 0) {
    throw codedError("NOT_FOUND", `staged proposal not found: ${id}`);
  }

  const applied = [];
  const needsConfirmation = [];
  const skipped = [];

  for (const proposal of candidates) {
    if (proposal.status === "analyzing") {
      skipped.push({ id: proposal.id, reason: "analyzing" });
      continue;
    }
    if (proposal.status !== "staged" && proposal.status !== "conflict") {
      skipped.push({ id: proposal.id, reason: `status:${proposal.status}` });
      continue;
    }

    if (proposalNeedsConfirmation(proposal) && !confirmConflicts) {
      needsConfirmation.push({
        id: proposal.id,
        inputId: proposal.inputId,
        summary: proposal.summary,
        hasConflict: proposal.hasConflict,
        touchesActive: proposal.touchesActive,
        conflictReport: proposal.conflictReport,
        changes: proposal.changes ?? [],
      });
      continue;
    }

    const changes = checkedProposalChanges(proposal, proposal.changes ?? []);
    if (!claimProposalForApply(projectRoot, proposal.id)) {
      skipped.push({ id: proposal.id, reason: "concurrent_claim" });
      continue;
    }

    let appliedRevision;
    try {
      appliedRevision = withProjectStore(
        projectRoot,
        (store) => store.info().revision,
        { readOnly: true },
      );
      if (changes.length > 0) {
        const result = withProjectStore(projectRoot, (store) =>
          store.apply({
            expectedRevision: appliedRevision,
            actor,
            reason: `延迟生效 /pmp 提案 ${proposal.id}${proposal.summary ? `: ${proposal.summary}` : ""}`,
            changes,
          }),
        );
        appliedRevision = result.revision;
      }
    } catch (error) {
      // 回滚认领状态，避免失败后误标为 applied。
      updateStagedProposal(projectRoot, proposal.id, {
        status: proposal.status,
      });
      throw error;
    }

    const updated = updateStagedProposal(projectRoot, proposal.id, {
      status: "applied",
      appliedRevision,
      changes,
      touchesActive: proposal.touchesActive,
    });
    applied.push(updated);
  }

  return { applied, needsConfirmation, skipped };
}

export function discardStagedProposal(projectRoot, id, { reason } = {}) {
  const existing = getStagedProposal(projectRoot, id);
  if (!existing) throw codedError("NOT_FOUND", `staged proposal not found: ${id}`);
  return updateStagedProposal(projectRoot, id, {
    status: "discarded",
    errorText: reason ?? existing.errorText,
  });
}
