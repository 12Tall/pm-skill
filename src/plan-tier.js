import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const PATH_RISKS = [
  ".pm/",
  "migration",
  "schema",
  "backup",
  "restore",
  ".github/workflows/",
  "release",
];
const LINE_RISKS = [
  "rmSync",
  "unlink",
  "DROP TABLE",
  "DELETE FROM",
  "rename",
  "chmod",
  "process.kill",
  "--force",
];

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function git(root, args, { repository = false, allowFailure = false } = {}) {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  if (result.error) {
    if (repository) invalid("项目目录必须是git仓库");
    throw new Error(`无法运行git：${result.error.message}`);
  }
  if (result.status !== 0) {
    if (allowFailure) return null;
    if (repository) invalid("项目目录必须是git仓库");
    const message = result.stderr.trim();
    invalid(message || `git ${args[0]}执行失败`);
  }
  return result.stdout;
}

function assertRoot(root) {
  if (typeof root !== "string" || root.trim() === "") invalid("project不能为空");
  const absolute = resolve(root);
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
    invalid("project必须是已存在目录");
  }
  const inside = git(absolute, ["rev-parse", "--is-inside-work-tree"], { repository: true });
  if (inside.trim() !== "true") invalid("项目目录必须是git仓库");
  return absolute;
}

function hasHead(root) {
  return git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], { allowFailure: true }) !== null;
}

function zeroPaths(output) {
  return output.split("\0").filter(Boolean);
}

function lineCount(text) {
  if (text.length === 0) return 0;
  const count = text.split(/\r\n|\r|\n/u).length;
  return /(?:\r\n|\r|\n)$/u.test(text) ? count - 1 : count;
}

function numstat(root, args, path) {
  const output = git(root, [...args, "--numstat", "--", path]).trim();
  if (output === "") return { added: 0, removed: 0 };
  const fields = output.split("\t");
  return {
    added: /^\d+$/u.test(fields[0]) ? Number(fields[0]) : 0,
    removed: /^\d+$/u.test(fields[1]) ? Number(fields[1]) : 0,
  };
}

// 只在“@@”之后的块内取+/-行；块前的“---/+++”等是文件头。这样“++renameCount;”这类新增行不会被误当成文件头。
function changedPatchLines(root, args, path) {
  const output = git(root, [...args, "--unified=0", "--no-color", "--no-ext-diff", "--", path]);
  const lines = [];
  let inHunk = false;
  for (const line of output.split(/\r\n|\r|\n/u)) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
    } else if (line.startsWith("@@")) {
      inHunk = true;
    } else if (inHunk && (line.startsWith("+") || line.startsWith("-"))) {
      lines.push(line.slice(1));
    }
  }
  return lines;
}

function addRisk(risks, seen, path, match) {
  const key = `${path}\0${match}`;
  if (seen.has(key)) return;
  seen.add(key);
  risks.push({ path, match });
}

export function suggestPlanTier({ project, base = null }) {
  const root = assertRoot(project);
  if (base !== null && (typeof base !== "string" || base.trim() === "")) {
    invalid("base不能为空");
  }

  const head = hasHead(root);
  if (!head && base !== null) invalid("仓库尚无提交，不能使用--base");

  // --no-renames：重命名拆成删除+新增，来源与目标路径都参与统计和风险判断。
  const committedArgs = base === null ? null : ["diff", "--no-renames", `${base}...HEAD`];
  const worktreeArgs = head ? ["diff", "--no-renames", "HEAD"] : null;
  const committed = committedArgs === null
    ? []
    : zeroPaths(git(root, [...committedArgs, "--name-only", "-z"]));
  const worktree = worktreeArgs === null
    ? []
    : zeroPaths(git(root, [...worktreeArgs, "--name-only", "-z"]));
  const untracked = zeroPaths(git(root, ["ls-files", "--others", "--exclude-standard", "-z"]));
  if (!head) {
    untracked.push(...zeroPaths(git(root, ["ls-files", "--cached", "-z"])));
  }

  const files = [...new Set([...committed, ...worktree, ...untracked])].sort();
  const untrackedSet = new Set(untracked);
  let added = 0;
  let removed = 0;
  const risks = [];
  const seenRisks = new Set();

  for (const path of files) {
    const lower = path.toLowerCase();
    for (const match of PATH_RISKS) {
      if (lower.includes(match.toLowerCase())) addRisk(risks, seenRisks, path, match);
    }

    const lines = [];
    if (committed.includes(path)) {
      const stats = numstat(root, committedArgs, path);
      added += stats.added;
      removed += stats.removed;
      lines.push(...changedPatchLines(root, committedArgs, path));
    }
    if (worktree.includes(path)) {
      const stats = numstat(root, worktreeArgs, path);
      added += stats.added;
      removed += stats.removed;
      lines.push(...changedPatchLines(root, worktreeArgs, path));
    }
    if (untrackedSet.has(path)) {
      let text = "";
      try {
        text = readFileSync(resolve(root, path), "utf8");
      } catch {
        text = "";
      }
      added += lineCount(text);
      lines.push(...text.split(/\r\n|\r|\n/u));
    }
    for (const line of lines) {
      for (const match of LINE_RISKS) {
        if (line.includes(match)) addRisk(risks, seenRisks, path, match);
      }
    }
  }

  const changedLines = added + removed;
  let tier = "standard";
  const reasons = [];
  if (risks.length > 0 || files.length > 20 || changedLines > 800) {
    tier = "strict";
    if (risks.length > 0) reasons.push(`命中${risks.length}项高风险路径或关键词`);
    if (files.length > 20) reasons.push(`改动文件数${files.length}大于20`);
    if (changedLines > 800) reasons.push(`增删行数${changedLines}大于800`);
  } else if (files.length <= 3 && changedLines <= 100) {
    tier = "light";
    reasons.push(`改动文件数${files.length}不大于3且增删行数${changedLines}不大于100`);
  } else {
    reasons.push("改动规模介于轻量与严格阈值之间");
  }

  risks.sort((left, right) => left.path.localeCompare(right.path) || left.match.localeCompare(right.match));
  return { tier, reasons, stats: { files: files.length, added, removed }, risks };
}
