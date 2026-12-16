import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";

const DEFAULT_TIMEOUT_SECONDS = 600;
const METHOD_LIMIT = 4000;
const OUTPUT_LIMIT = 1000;
const SEVERITY = new Map([
  ["unverified", 1],
  ["not-run", 2],
  ["stale", 3],
  ["fail", 4],
]);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function codePoints(value) {
  return Array.from(value);
}

function truncateStart(value, maximum) {
  return codePoints(value).slice(0, maximum).join("");
}

function truncateEnd(value, maximum) {
  return codePoints(value).slice(-maximum).join("");
}

function visibleOutput(value) {
  const text = typeof value === "string" ? value : "";
  return text.split("").map((character) => {
    const code = character.codePointAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return `\\u${code.toString(16).padStart(4, "0")}`;
    }
    return character;
  }).join("");
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function inside(root, path) {
  const fromRoot = relative(root, path);
  return fromRoot === "" || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== ".." && !isAbsolute(fromRoot));
}

function checkedArtifact(project, artifact) {
  if (typeof artifact !== "string" || artifact.trim().length === 0 || isAbsolute(artifact)) {
    throw invalid("artifact must be a relative path inside the project");
  }
  const root = realpathSync(resolve(project));
  const lexicalPath = resolve(root, artifact);
  if (!inside(root, lexicalPath)) throw invalid("artifact must be inside the project");
  let metadata;
  let actualPath;
  try {
    metadata = lstatSync(lexicalPath);
    actualPath = realpathSync(lexicalPath);
  } catch {
    throw invalid("artifact must be an existing regular file");
  }
  if (!inside(root, actualPath) || metadata.isSymbolicLink() || !metadata.isFile()) {
    throw invalid("artifact must be a non-symbolic-link regular file inside the project");
  }
  const normalized = relative(root, lexicalPath).split(sep).join("/");
  return { root, path: lexicalPath, normalized };
}

// 读文件末尾最多64 KiB（输出写到临时文件，不受内存缓冲上限影响）。
function fileTail(path) {
  const descriptor = openSync(path, "r");
  try {
    const size = fstatSync(descriptor).size;
    const length = Math.min(size, 64 * 1024);
    const buffer = Buffer.alloc(length);
    readSync(descriptor, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    closeSync(descriptor);
  }
}

// 运行检查命令：stdout/stderr写入临时文件，大输出不会因缓冲区上限中止检查。
function runCheck(command, cwd, timeoutMs) {
  const directory = mkdtempSync(join(tmpdir(), "pm-delivery-verify-"));
  const outPath = join(directory, "stdout");
  const errPath = join(directory, "stderr");
  const out = openSync(outPath, "w");
  const err = openSync(errPath, "w");
  try {
    const execution = spawnSync(command[0], command.slice(1), {
      cwd,
      shell: false,
      stdio: ["ignore", out, err],
      timeout: timeoutMs,
      windowsHide: true,
    });
    closeSync(out);
    closeSync(err);
    return { execution, stdout: fileTail(outPath), stderr: fileTail(errPath) };
  } finally {
    try { closeSync(out); } catch { /* 已关闭 */ }
    try { closeSync(err); } catch { /* 已关闭 */ }
    rmSync(directory, { recursive: true, force: true });
  }
}

function verificationId() {
  return `V-${Date.now()}-${randomBytes(3).toString("hex")}`;
}

function methodText(command) {
  return truncateStart(JSON.stringify(command), METHOD_LIMIT);
}

function resultDetails(durationMs, stdout, stderr, changed) {
  const sections = [`耗时毫秒=${durationMs}`];
  if (changed) sections.push("检查期间产物被改动");
  sections.push(`stdout末尾=${truncateEnd(visibleOutput(stdout), OUTPUT_LIMIT)}`);
  sections.push(`stderr末尾=${truncateEnd(visibleOutput(stderr), OUTPUT_LIMIT)}`);
  return truncateStart(sections.join("；"), METHOD_LIMIT);
}

export function verifyDelivery(store, options) {
  const {
    project,
    constraintId,
    artifact,
    platform,
    executor,
    expectedRevision,
    actor,
    nodeId = null,
    sha = null,
    timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
    command,
  } = options;
  if (!Array.isArray(command) || command.length === 0 || command.some((item) => typeof item !== "string")) {
    throw invalid("a check command is required");
  }
  const constraint = store.constraint(constraintId);
  if (constraint.status !== "confirmed") {
    throw codedError("INVALID_STATE", "constraint must be confirmed before verification");
  }
  if (store.info().revision !== expectedRevision) {
    throw codedError("STALE_REVISION", "project revision does not match");
  }
  const checked = checkedArtifact(project, artifact);
  const before = sha256(checked.path);
  const started = Date.now();
  const { execution, stdout, stderr } = runCheck(command, checked.root, Math.ceil(timeoutSeconds * 1000));
  const durationMs = Date.now() - started;
  // 运行后重新做完整的路径检查（仍在项目内、非符号链接的普通文件）再比摘要；任何一项不符都算产物被改动。
  let after = null;
  try {
    const recheck = checkedArtifact(project, artifact);
    after = recheck.path === checked.path ? sha256(recheck.path) : null;
  } catch {
    after = null;
  }
  const changed = after !== before;
  let result;
  let exitCode;
  if (execution.error || execution.status === null) {
    result = "not-run";
    exitCode = null;
  } else {
    exitCode = execution.status;
    result = exitCode === 0 && !changed ? "pass" : "fail";
  }
  const id = verificationId();
  const change = {
    op: "verification.add",
    id,
    constraintId,
    nodeId,
    artifact: checked.normalized,
    artifactSha256: before,
    method: methodText(command),
    result,
    platform,
    executor,
    sha,
    details: resultDetails(durationMs, stdout, stderr, changed),
  };
  if (exitCode !== null) change.exitCode = exitCode;
  // 执行器通道：只有这里能记录pass（自报的普通批次会被拒绝）。
  const applied = store.apply({
    expectedRevision,
    actor,
    reason: `核验交付产物 ${checked.normalized}`,
    changes: [change],
  }, { trustedVerification: true });
  return {
    revision: applied.revision,
    id,
    result,
    exitCode,
    artifactSha256: before,
  };
}

function flattenTrees(roots) {
  const nodes = [];
  const visit = (node) => {
    nodes.push(node);
    for (const child of node.children) visit(child);
  };
  for (const root of roots) visit(root);
  return nodes;
}

function taskReport(root) {
  const leaves = flattenTrees([root]).filter((node) => node.children.length === 0);
  const done = leaves.filter((node) => node.state === "done");
  const cancelled = leaves.filter((node) => node.state === "cancelled");
  const doneWithoutEvidence = done.filter((node) => node.evidence.length === 0).map((node) => node.id);
  const pending = leaves.filter((node) =>
    node.state !== "cancelled" && (node.state !== "done" || node.evidence.length === 0))
    .map((node) => node.id);
  return {
    state: pending.length === 0 ? "complete" : "incomplete",
    leaves: { total: leaves.length, done: done.length, cancelled: cancelled.length },
    pending,
    doneWithoutEvidence,
  };
}

export function latestGroups(verifications) {
  const groups = new Map();
  for (const verification of verifications) {
    const key = `${verification.platform}\u0000${verification.artifact}`;
    const current = groups.get(key);
    if (!current || verification.createdRevision >= current.createdRevision) {
      groups.set(key, verification);
    }
  }
  return [...groups.values()];
}

function currentArtifactState(project, verification) {
  let checked;
  try {
    checked = checkedArtifact(project, verification.artifact);
  } catch {
    return "stale";
  }
  try {
    return sha256(checked.path) === verification.artifactSha256 ? verification.result : "stale";
  } catch {
    return "stale";
  }
}

function worstState(states) {
  let worst = "pass";
  for (const state of states) {
    if ((SEVERITY.get(state) ?? 0) > (SEVERITY.get(worst) ?? 0)) worst = state;
  }
  return worst;
}

function constraintState(project, verifications, constraint) {
  const groups = latestGroups(verifications);
  if (groups.length === 0) return { state: "unverified", groups: [] };
  const states = groups.map((verification) => ({
    verification,
    // 约束在核验之后被修改（含改写后重新确认）：旧结论核验的是旧约束，按stale处理。
    state: verification.createdRevision < constraint.updatedRevision
      ? "stale"
      : verification.result === "pass"
        ? currentArtifactState(project, verification)
        : verification.result,
  }));
  return { state: worstState(states.map(({ state }) => state)), groups: states };
}

function acceptanceReport(store, project, root, allNodes) {
  const subtreeIds = new Set(flattenTrees([root]).map((node) => node.id));
  const byId = new Map(allNodes.map((node) => [node.id, node]));
  const ancestorIds = new Set();
  let current = root;
  while (current !== undefined) {
    ancestorIds.add(current.id);
    current = current.parentId === null ? undefined : byId.get(current.parentId);
  }
  const applicable = store.constraints({ status: "confirmed" }).filter((constraint) =>
    constraint.nodeIds.length === 0 || constraint.nodeIds.some((id) =>
      subtreeIds.has(id) || ancestorIds.has(id)));
  const allVerifications = store.verifications();
  const blockers = [];
  for (const constraint of applicable) {
    const assessment = constraintState(
      project,
      allVerifications.filter((verification) => verification.constraintId === constraint.id),
      constraint,
    );
    if (assessment.state !== "pass") {
      const affected = assessment.groups
        .filter(({ state }) => state !== "pass")
        .map(({ verification, state }) => `${verification.platform}/${verification.artifact}:${state}`);
      blockers.push({
        constraintId: constraint.id,
        reason: affected.length === 0 ? assessment.state : affected.join("，"),
        recheck: constraint.verification || "重跑verify",
      });
    }
  }
  for (const review of store.reviews({ state: "open" })) {
    if (subtreeIds.has(review.nodeId) && ["ask-user", "fix-test"].includes(review.decision)) {
      blockers.push({
        reviewId: review.id,
        reason: `审查仍为open且决定为${review.decision}`,
        recheck: "解决审查后重跑delivery.report",
      });
    }
  }
  return { state: blockers.length === 0 ? "passed" : "blocked", blockers };
}

function releaseReport(store, releaseInputId) {
  if (releaseInputId === null) {
    return { authorized: false, reason: "需用户单独授权；本工具不发布" };
  }
  try {
    const input = store.input(releaseInputId);
    if (input.kind === "user") return { authorized: true, inputId: releaseInputId };
    return { authorized: false, reason: "指定输入不是用户输入；本工具不发布" };
  } catch (error) {
    if (error?.code === "NOT_FOUND") {
      return { authorized: false, reason: "指定输入不存在；本工具不发布" };
    }
    throw error;
  }
}

export function deliveryReport(store, options) {
  const { project, rootId, releaseInputId = null } = options;
  const roots = store.tree();
  const allNodes = flattenTrees(roots);
  const root = allNodes.find((node) => node.id === rootId);
  if (!root) throw codedError("NOT_FOUND", "root node was not found");
  const revision = store.info().revision;
  return {
    root: rootId,
    revision,
    task: taskReport(root),
    acceptance: acceptanceReport(store, project, root, allNodes),
    release: releaseReport(store, releaseInputId),
  };
}
