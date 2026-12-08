import { ensureDependencyExtension } from "./dependency-store.js";
import { ensureKindExtension, readNodeKind } from "./kind-store.js";
import { validateStoredConfig } from "./runtime-config.js";
import { selectTaskModel } from "./task-models.js";

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function invalidState(message = "project dispatch data is invalid") {
  return codedError("INVALID_STATE", message);
}

function assertHeadless(task, selected) {
  if (selected.via !== "pi") {
    if (
      selected.via === "host" ||
      selected.via === "advisor" ||
      (selected.via === "agent" && Object.hasOwn(task, "cli"))
    ) {
      throw codedError(
        "KIND_NOT_HEADLESS",
        "task kind is not configured for headless pi",
      );
    }
    if (selected.via !== "agent") {
      throw invalid("task model dispatch is invalid");
    }
  }
  if (
    selected.via === "agent" &&
    !Object.hasOwn(selected.commands, task.mode)
  ) {
    throw codedError(
      "AGENT_MODE_UNSUPPORTED",
      "configured agent does not support the task mode",
    );
  }
  if (selected.via === "agent" && task.sandbox === "bwrap") {
    throw codedError(
      "SANDBOX_UNSUPPORTED",
      "configured agent commands do not support bwrap",
    );
  }
}

function tableExists(db, name) {
  return Boolean(
    db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(name),
  );
}

function runtimeProfile(db) {
  const schemaPresent = tableExists(db, "pm_runtime_schema");
  const profilePresent = tableExists(db, "pm_runtime_profile");
  if (schemaPresent) {
    const schema = db
      .prepare("SELECT version FROM pm_runtime_schema WHERE id = 1")
      .get();
    if (!schema || schema.version !== 1) {
      throw codedError(
        schema ? "UNSUPPORTED_SCHEMA_VERSION" : "INVALID_STATE",
        schema
          ? "runtime schema version is not supported"
          : "stored runtime schema is invalid",
      );
    }
  } else if (profilePresent) {
    throw codedError("INVALID_STATE", "stored runtime schema is invalid");
  }
  if (!profilePresent) return null;

  const row = db
    .prepare(`
      SELECT revision, state, config_json, confirmed_by, confirmation_evidence
      FROM pm_runtime_profile
      WHERE id = 1
    `)
    .get();
  if (!row) return null;
  if (
    !Number.isSafeInteger(row.revision) ||
    row.revision <= 0 ||
    !["pending", "confirmed", "revoked"].includes(row.state)
  ) {
    throw codedError("INVALID_STATE", "stored runtime profile is invalid");
  }
  let config;
  try {
    config = validateStoredConfig(JSON.parse(row.config_json));
  } catch {
    throw codedError("INVALID_STATE", "stored runtime profile is invalid");
  }
  return {
    revision: row.revision,
    state: row.state,
    config,
    confirmedBy: row.state === "confirmed" ? row.confirmed_by : null,
    confirmationEvidence:
      row.state === "confirmed" ? row.confirmation_evidence : null,
  };
}

function parentTitles(db, node) {
  const reversed = [];
  const seen = new Set([node.id]);
  let parentId = node.parent_id;
  while (parentId !== null) {
    if (typeof parentId !== "string" || seen.has(parentId)) {
      throw invalidState("plan tree is invalid");
    }
    seen.add(parentId);
    const parent = db
      .prepare("SELECT id, parent_id, title FROM pm_project_nodes WHERE id = ?")
      .get(parentId);
    if (!parent || typeof parent.title !== "string") {
      throw invalidState("plan tree is invalid");
    }
    reversed.push(parent.title);
    parentId = parent.parent_id;
  }
  return reversed.reverse();
}

function lengthLabel(value) {
  return `${Buffer.byteLength(value, "utf8")} UTF-8 bytes`;
}

export function appendNodePrompt(basePrompt, extraPrompt) {
  if (typeof basePrompt !== "string" || typeof extraPrompt !== "string") {
    throw invalid("task.prompt is invalid");
  }
  const prompt = `${basePrompt}\n\n# 补充说明\n[${lengthLabel(extraPrompt)}]\n${extraPrompt}`;
  if (
    prompt.trim().length === 0 ||
    prompt.includes("\0") ||
    Buffer.byteLength(prompt, "utf8") > 100000
  ) {
    throw invalid("task.prompt is invalid");
  }
  return prompt;
}

export function buildNodePrompt(details, extraPrompt = null) {
  const parentLines = details.parents.length === 0
    ? "（无）"
    : details.parents
        .map(
          (title, index) =>
            `${index + 1}. [${lengthLabel(title)}]\n${title}`,
        )
        .join("\n");
  let prompt = [
    "# 任务",
    `编号：${details.nodeId}`,
    `标题（${lengthLabel(details.title)}）：`,
    details.title,
    `类型：${details.kind}`,
    "从根节点到父节点的标题：",
    parentLines,
    "",
    "# 说明",
    `[${lengthLabel(details.description)}]`,
    details.description,
    "",
    "# 验收条件",
    `[${lengthLabel(details.acceptance)}]`,
    details.acceptance,
    "",
    "# 固定规则",
    "- 只做这个任务。",
    "- 不修改计划库 `.pm/`。",
    "- 不把任务标为完成。",
    "- 不提交、不推送。",
    "- 做不到或有歧义就停下说明。",
    "- 最后列出改动的文件、运行过的检查与结果、未完成项。",
  ].join("\n");
  if (extraPrompt !== null) return appendNodePrompt(prompt, extraPrompt);
  if (
    prompt.trim().length === 0 ||
    prompt.includes("\0") ||
    Buffer.byteLength(prompt, "utf8") > 100000
  ) {
    throw invalid("task.prompt is invalid");
  }
  return prompt;
}

function notReadyReasons(db, node) {
  const reasons = [];
  if (node.state !== "planned" && node.state !== "in_progress") {
    reasons.push(`state is ${node.state}; expected planned or in_progress`);
  }
  if (typeof node.acceptance !== "string" || node.acceptance.trim().length === 0) {
    reasons.push("acceptance criteria are blank");
  }
  const questions = db
    .prepare(`
      SELECT q.id
      FROM pm_project_node_questions nq
      JOIN pm_project_questions q ON q.id = nq.question_id
      WHERE nq.node_id = ? AND q.state <> 'answered'
      ORDER BY nq.position ASC, q.id ASC
    `)
    .all(node.id)
    .map(({ id }) => id);
  if (questions.length > 0) {
    reasons.push(`associated questions are unanswered: ${questions.join(", ")}`);
  }

  const dependencyPresent = ensureDependencyExtension(db);
  if (dependencyPresent) {
    const prerequisites = db
      .prepare(`
        SELECT n.id
        FROM pm_project_dependency_edges d
        JOIN pm_project_nodes n ON n.id = d.prerequisite_id
        WHERE d.dependent_id = ? AND n.state <> 'done'
        ORDER BY n.id ASC
      `)
      .all(node.id)
      .map(({ id }) => id);
    if (prerequisites.length > 0) {
      reasons.push(`prerequisites are not done: ${prerequisites.join(", ")}`);
    }
  }
  return reasons;
}

export function readNodeDispatch(db, nodeId, options = {}) {
  const node = db
    .prepare(`
      SELECT id, parent_id, title, description, state, acceptance
      FROM pm_project_nodes
      WHERE id = ?
    `)
    .get(nodeId);
  if (!node) throw codedError("NOT_FOUND", "node was not found");

  const child = db
    .prepare("SELECT 1 AS present FROM pm_project_nodes WHERE parent_id = ? LIMIT 1")
    .get(nodeId);
  if (child) throw codedError("NODE_NOT_LEAF", "node is not a leaf");

  const kindPresent = ensureKindExtension(db);
  const kindEntry = readNodeKind(db, nodeId, kindPresent);
  if (kindEntry === null) {
    throw codedError(
      "NODE_KIND_MISSING",
      "node kind is missing; use kind.set before dispatch",
    );
  }

  const reasons = notReadyReasons(db, node);
  if (reasons.length > 0) {
    throw codedError("NODE_NOT_READY", `node is not ready: ${reasons.join("; ")}`);
  }

  const meta = db
    .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
    .get();
  if (
    !meta ||
    typeof meta.project_id !== "string" ||
    !Number.isSafeInteger(meta.revision) ||
    meta.revision <= 0
  ) {
    throw invalidState();
  }
  const prompt = buildNodePrompt(
    {
      nodeId: node.id,
      title: node.title,
      kind: kindEntry.kind,
      parents: parentTitles(db, node),
      description: node.description,
      acceptance: node.acceptance,
    },
    Object.hasOwn(options, "extraPrompt") ? options.extraPrompt : null,
  );

  let selected = null;
  if (Object.hasOwn(options, "task")) {
    selected = selectTaskModel(runtimeProfile(db), kindEntry.kind);
    assertHeadless(options.task, selected);
  }

  return {
    projectId: meta.project_id,
    revision: meta.revision,
    node: node.id,
    kind: kindEntry.kind,
    prompt,
    selected,
  };
}
