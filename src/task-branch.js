import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return failure("INVALID_ARGUMENT", message);
}

function git(cwd, args) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
}

function gitFailed(message) {
  return failure("GIT_FAILED", message);
}

function successful(result, message) {
  if (result.error || result.status !== 0) throw gitFailed(message);
  return result.stdout.trim();
}

function canonicalExisting(path, message) {
  try {
    // 原生realpath会展开Windows 8.3短名（如RUNNER~1），与git返回的长路径一致（CI实测）。
    return realpathSync.native(path);
  } catch {
    throw invalid(message);
  }
}

function resolveGitPath(project, value) {
  return canonicalExisting(
    isAbsolute(value) ? value : resolve(project, value),
    "project Git directory is invalid",
  );
}

export function validateProject(project) {
  if (typeof project !== "string" || project.length === 0) {
    throw invalid("project must be a main worktree root");
  }
  const root = canonicalExisting(resolve(project), "project must be a main worktree root");
  const topResult = git(root, ["rev-parse", "--show-toplevel"]);
  if (topResult.error || topResult.status !== 0) {
    throw invalid("project must be a main worktree root");
  }
  const top = canonicalExisting(topResult.stdout.trim(), "project must be a main worktree root");
  if (root !== top) throw invalid("project must be a main worktree root");

  const gitDirResult = git(root, ["rev-parse", "--git-dir"]);
  const commonDirResult = git(root, ["rev-parse", "--git-common-dir"]);
  if (gitDirResult.error || gitDirResult.status !== 0 || commonDirResult.error || commonDirResult.status !== 0) {
    throw invalid("project must be a main worktree root");
  }
  const gitDir = resolveGitPath(root, gitDirResult.stdout.trim());
  const commonDir = resolveGitPath(root, commonDirResult.stdout.trim());
  if (gitDir !== commonDir) throw invalid("project must be a main worktree root");
  return root;
}

export function validateBranch(project, branch) {
  if (typeof branch !== "string" || branch.length === 0 || branch.startsWith("-")) {
    throw invalid("branch name is invalid");
  }
  const result = git(project, ["check-ref-format", "--branch", branch]);
  if (result.error || result.status !== 0) throw invalid("branch name is invalid");
  return branch;
}

function branchRef(branch) {
  return `refs/heads/${branch}`;
}

function branchExists(project, branch) {
  const result = git(project, ["show-ref", "--verify", "--quiet", branchRef(branch)]);
  if (result.error || ![0, 1].includes(result.status)) {
    throw gitFailed("branch could not be inspected");
  }
  return result.status === 0;
}

function requireBranch(project, branch) {
  validateBranch(project, branch);
  if (!branchExists(project, branch)) throw failure("NOT_FOUND", "branch was not found");
  return branch;
}

function currentBranch(project, { allowDetached = false } = {}) {
  const result = git(project, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (result.error) throw gitFailed("current branch could not be inspected");
  if (result.status === 1 && allowDetached) return null;
  if (result.status === 1) throw failure("INVALID_STATE", "a target branch is required for detached HEAD");
  if (result.status !== 0) throw gitFailed("current branch could not be inspected");
  return result.stdout.trim();
}

function targetBranch(project, into) {
  const branch = into === undefined ? currentBranch(project) : validateBranch(project, into);
  if (!branchExists(project, branch)) throw failure("NOT_FOUND", "target branch was not found");
  return branch;
}

function resolveCommit(project, ref) {
  if (typeof ref !== "string" || ref.length === 0) throw invalid("base must name a commit");
  const result = git(project, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  if (result.error || result.status !== 0) throw invalid("base must name a commit");
  return result.stdout.trim();
}

function isInside(root, path) {
  const child = relative(root, path);
  if (child === "") return true;
  if (isAbsolute(child)) return false;
  // 按当前平台分隔符取首段：仓库内名为“..tasks”或POSIX下“..\\tasks”的目录不是上级目录。
  return child.split(sep)[0] !== "..";
}

function pathExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function canonicalDestination(path) {
  const missing = [];
  let cursor = resolve(path);
  while (!pathExists(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) throw invalid("worktree path is invalid");
    missing.unshift(basename(cursor));
    cursor = parent;
  }
  return resolve(realpathSync.native(cursor), ...missing);
}

function defaultWorktreePath(project, branch) {
  const safeBranch = branch.split("/").join("-");
  return canonicalDestination(resolve(dirname(project), `${basename(project)}.worktrees`, safeBranch));
}

function parseWorktrees(project) {
  const output = successful(
    git(project, ["worktree", "list", "--porcelain", "-z"]),
    "worktrees could not be listed",
  );
  if (output.length === 0) return [];
  return output.split("\0\0").filter(Boolean).map((record) => {
    const worktree = {};
    for (const field of record.split("\0")) {
      const separator = field.indexOf(" ");
      const key = separator === -1 ? field : field.slice(0, separator);
      const value = separator === -1 ? true : field.slice(separator + 1);
      worktree[key] = value;
    }
    if (typeof worktree.worktree !== "string" || typeof worktree.HEAD !== "string") {
      throw gitFailed("worktree list is invalid");
    }
    const path = existsSync(worktree.worktree)
      ? realpathSync.native(worktree.worktree)
      : resolve(worktree.worktree);
    const prefix = "refs/heads/";
    return {
      path,
      head: worktree.HEAD,
      branch: typeof worktree.branch === "string" && worktree.branch.startsWith(prefix)
        ? worktree.branch.slice(prefix.length)
        : null,
    };
  });
}

// 同一分支可被--force检出到多个worktree：按分支收集全部，逐个检查。
function worktreesByBranch(project) {
  const map = new Map();
  for (const worktree of parseWorktrees(project)) {
    if (worktree.branch === null) continue;
    const list = map.get(worktree.branch) ?? [];
    list.push(worktree);
    map.set(worktree.branch, list);
  }
  return map;
}

function dirty(path) {
  const result = git(path, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (result.error || result.status !== 0) throw gitFailed("worktree status could not be inspected");
  return result.stdout.length > 0;
}

function ancestor(project, branch, into) {
  const result = git(project, [
    "merge-base",
    "--is-ancestor",
    branchRef(branch),
    branchRef(into),
  ]);
  if (result.error || ![0, 1].includes(result.status)) {
    throw gitFailed("merge relationship could not be inspected");
  }
  return result.status === 0;
}

function head(project) {
  return successful(git(project, ["rev-parse", "--verify", "HEAD"]), "HEAD could not be inspected");
}

export function createTaskBranch({ project, branch, base, path } = {}) {
  const root = validateProject(project);
  validateBranch(root, branch);
  if (branchExists(root, branch)) throw failure("CONFLICT", "branch already exists");
  const baseSha = resolveCommit(root, base);
  const requestedPath = path === undefined ? defaultWorktreePath(root, branch) : resolve(path);
  if (isInside(root, requestedPath)) throw invalid("worktree path must be outside the project");
  if (pathExists(requestedPath)) {
    let existingTarget = null;
    try {
      existingTarget = realpathSync.native(requestedPath);
    } catch {
      // 悬空符号链接仍属于已存在路径，按冲突处理。
    }
    if (existingTarget !== null && isInside(root, existingTarget)) {
      throw invalid("worktree path must be outside the project");
    }
    throw failure("CONFLICT", "worktree path already exists");
  }
  const target = canonicalDestination(requestedPath);
  if (isInside(root, target)) throw invalid("worktree path must be outside the project");

  const result = git(root, ["worktree", "add", "-b", branch, target, baseSha]);
  if (result.error || result.status !== 0) throw gitFailed("worktree could not be created");
  return { branch, path: target, base, baseSha };
}

export function statusTaskBranches({ project, into } = {}) {
  const root = validateProject(project);
  const target = targetBranch(root, into);
  const worktrees = [];
  for (const worktree of parseWorktrees(root)) {
    if (worktree.path === root || worktree.branch === null) continue;
    const counts = successful(git(root, [
      "rev-list",
      "--left-right",
      "--count",
      `${branchRef(target)}...${branchRef(worktree.branch)}`,
    ]), "branch distance could not be inspected");
    const match = /^(\d+)\s+(\d+)$/u.exec(counts);
    if (!match) throw gitFailed("branch distance is invalid");
    worktrees.push({
      branch: worktree.branch,
      path: worktree.path,
      head: worktree.head,
      ahead: Number(match[2]),
      behind: Number(match[1]),
      merged: ancestor(root, worktree.branch, target),
      dirty: dirty(worktree.path),
    });
  }
  return { into: target, worktrees };
}

function assertMainReady(project, into) {
  const current = currentBranch(project);
  if (current !== into) throw failure("INVALID_STATE", "main worktree is not on the target branch");
  if (dirty(project)) throw failure("INVALID_STATE", "main worktree is not clean");
}

function validateBranchList(project, branches) {
  if (!Array.isArray(branches) || branches.length === 0) {
    throw invalid("at least one branch is required");
  }
  const requested = branches.map((branch) => requireBranch(project, branch));
  if (new Set(requested).size !== requested.length) throw invalid("branch names must be unique");
  return requested;
}

function assertBranchWorktreesClean(project, branches, worktrees) {
  for (const branch of branches) {
    for (const worktree of worktrees.get(branch) ?? []) {
      if (dirty(worktree.path)) throw failure("INVALID_STATE", "a branch worktree is not clean");
    }
  }
}

function restoreFailedMerge(project, expectedHead) {
  const mergeHead = git(project, ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"]);
  if (mergeHead.error || ![0, 1].includes(mergeHead.status)) {
    throw gitFailed("failed merge state could not be inspected");
  }
  if (mergeHead.status === 0) {
    const aborted = git(project, ["merge", "--abort"]);
    if (aborted.error || aborted.status !== 0) {
      throw gitFailed("failed merge could not be aborted");
    }
  } else if (head(project) !== expectedHead || dirty(project)) {
    const reset = git(project, ["reset", "--hard", expectedHead]);
    if (reset.error || reset.status !== 0) throw gitFailed("failed merge could not be restored");
  }
  if (head(project) !== expectedHead || dirty(project)) {
    throw gitFailed("failed merge did not restore a clean worktree");
  }
}

export function mergeTaskBranches({ project, branches, into } = {}) {
  const root = validateProject(project);
  const target = targetBranch(root, into);
  assertMainReady(root, target);
  const requested = validateBranchList(root, branches);
  const worktrees = worktreesByBranch(root);
  assertBranchWorktreesClean(root, requested, worktrees);

  const results = [];
  for (let index = 0; index < requested.length; index += 1) {
    const branch = requested[index];
    if (ancestor(root, branch, target)) {
      results.push({ branch, status: "already-merged" });
      continue;
    }
    const before = head(root);
    const branchHead = successful(git(root, ["rev-parse", "--verify", branchRef(branch)]), "branch could not be inspected");
    // 显式--commit --no-squash：覆盖branch.<name>.mergeOptions等配置，避免停在未提交的合并。
    const merged = git(root, ["merge", "--no-ff", "--commit", "--no-squash", "--no-edit", "--", branchRef(branch)]);
    if (!merged.error && merged.status === 0) {
      const commit = head(root);
      const parents = successful(git(root, ["rev-list", "--parents", "-n", "1", commit]), "merge commit could not be inspected")
        .split(" ").slice(1);
      const pending = git(root, ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"]);
      if (parents.length !== 2 || parents[0] !== before || parents[1] !== branchHead || pending.status === 0) {
        restoreFailedMerge(root, before);
        throw gitFailed("merge did not produce a merge commit");
      }
      results.push({ branch, status: "merged", commit });
      continue;
    }
    // -z输出原始路径，不受core.quotePath转义影响。
    const unresolved = git(root, ["diff", "--name-only", "-z", "--diff-filter=U"]);
    if (unresolved.error || unresolved.status !== 0) {
      throw gitFailed("merge conflict could not be inspected");
    }
    const files = unresolved.stdout.split("\0").filter(Boolean);
    restoreFailedMerge(root, before);
    if (files.length === 0) throw gitFailed("branch could not be merged");
    results.push({ branch, status: "conflict", files });
    for (const skipped of requested.slice(index + 1)) {
      results.push({ branch: skipped, status: "not-attempted" });
    }
    return { into: target, ok: false, results };
  }
  return { into: target, ok: true, results };
}

export function removeTaskBranches({ project, branches, into } = {}) {
  const root = validateProject(project);
  const target = targetBranch(root, into);
  const requested = validateBranchList(root, branches);
  const current = currentBranch(root, { allowDetached: true });
  const worktrees = worktreesByBranch(root);

  const verifiedHeads = new Map();
  for (const branch of requested) {
    if (branch === target || branch === current) {
      throw failure("INVALID_STATE", "target or current branch cannot be removed");
    }
    if (!ancestor(root, branch, target)) {
      throw failure("NOT_MERGED", "branch has not been merged into the target");
    }
    for (const worktree of worktrees.get(branch) ?? []) {
      if (worktree.path === root) throw failure("INVALID_STATE", "main worktree branch cannot be removed");
      if (dirty(worktree.path)) throw failure("INVALID_STATE", "a branch worktree is not clean");
    }
    verifiedHeads.set(branch, successful(
      git(root, ["rev-parse", "--verify", branchRef(branch)]),
      "branch could not be inspected",
    ));
  }

  const removed = [];
  for (const branch of requested) {
    const branchWorktrees = worktrees.get(branch) ?? [];
    for (const worktree of branchWorktrees) {
      const result = git(root, ["worktree", "remove", worktree.path]);
      if (result.error || result.status !== 0) throw gitFailed("worktree could not be removed");
    }
    // 已按目标分支核实合并；git branch -d只对照当前HEAD，HEAD不在目标分支时会误拒并留下半删除状态。
    // 因此先确认分支仍指向核实时的提交，再用-D删除。
    const now = successful(git(root, ["rev-parse", "--verify", branchRef(branch)]), "branch could not be inspected");
    if (now !== verifiedHeads.get(branch)) throw failure("CONFLICT", "branch moved after it was checked");
    const deleted = git(root, ["branch", "-D", "--", branch]);
    if (deleted.error || deleted.status !== 0) throw gitFailed("branch could not be removed");
    removed.push({ branch, path: branchWorktrees[0]?.path ?? null });
  }
  return { removed };
}
