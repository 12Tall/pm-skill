import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { CAPABILITIES } from "../src/capabilities.js";
import {
  createTaskBranch,
  mergeTaskBranches,
  removeTaskBranches,
  statusTaskBranches,
} from "../src/task-branch.js";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(ROOT, "src", "task-branch-cli.js");

function gitRaw(cwd, args) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
}

function git(cwd, args) {
  const result = gitRaw(cwd, args);
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function fixture(t) {
  // Windows临时目录可能是8.3短名；实现返回长路径，期望值同样取原生真实路径。
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "pm-task-branch-")));
  const project = join(base, "repo");
  mkdirSync(project);
  git(project, ["init", "-b", "master"]);
  git(project, ["config", "user.name", "t"]);
  git(project, ["config", "user.email", "t@example.invalid"]);
  writeFileSync(join(project, "base.txt"), "base\n");
  git(project, ["add", "--", "base.txt"]);
  git(project, ["commit", "-m", "base"]);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, project, initial: git(project, ["rev-parse", "HEAD"]) };
}

function commitFile(worktree, path, text, message = path) {
  const target = join(worktree, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
  git(worktree, ["add", "--", path]);
  git(worktree, ["commit", "-m", message]);
  return git(worktree, ["rev-parse", "HEAD"]);
}

function errorCode(action, code) {
  assert.throws(action, (error) => error?.code === code);
}

function worktreeSnapshot(project) {
  return git(project, ["worktree", "list", "--porcelain"]);
}

function branchExists(project, branch) {
  return gitRaw(project, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0;
}

function cli(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: process.env,
    shell: false,
    windowsHide: true,
  });
}

test("B1 create默认路径位于仓库外并返回准确baseSha", (t) => {
  const { project, initial } = fixture(t);
  const result = createTaskBranch({ project, branch: "task/one", base: "HEAD" });
  assert.deepEqual(result, {
    branch: "task/one",
    path: join(dirname(project), `${basename(project)}.worktrees`, "task-one"),
    base: "HEAD",
    baseSha: initial,
  });
  assert.equal(existsSync(result.path), true);
  assert.equal(git(result.path, ["branch", "--show-current"]), "task/one");
  assert.equal(git(result.path, ["rev-parse", "HEAD"]), initial);
  assert.equal(branchExists(project, "task/one"), true);
});

test("B2 create拒绝非法输入且不产生分支或worktree", async (t) => {
  for (const [name, prepare, expected] of [
    ["leading option", () => ({ branch: "-x", base: "HEAD" }), "INVALID_ARGUMENT"],
    ["bad ref", () => ({ branch: "a..b", base: "HEAD" }), "INVALID_ARGUMENT"],
    ["existing branch", ({ project }) => {
      git(project, ["branch", "existing"]);
      return { branch: "existing", base: "HEAD" };
    }, "CONFLICT"],
    ["inside project", ({ project }) => ({
      branch: "inside",
      base: "HEAD",
      path: join(project, "nested", "worktree"),
    }), "INVALID_ARGUMENT"],
    ["existing path", ({ base }) => {
      const path = join(base, "occupied");
      mkdirSync(path);
      return { branch: "occupied", base: "HEAD", path };
    }, "CONFLICT"],
    ["invalid base", () => ({ branch: "bad-base", base: "missing-ref" }), "INVALID_ARGUMENT"],
  ]) {
    await t.test(name, (caseTest) => {
      const repo = fixture(caseTest);
      const before = worktreeSnapshot(repo.project);
      const options = prepare(repo);
      errorCode(() => createTaskBranch({ project: repo.project, ...options }), expected);
      assert.equal(worktreeSnapshot(repo.project), before);
      if (!["-x", "a..b", "existing"].includes(options.branch)) {
        assert.equal(branchExists(repo.project, options.branch), false);
      }
    });
  }
});

test("B3 project必须是主worktree顶层", (t) => {
  const { base, project } = fixture(t);
  const child = join(project, "child");
  mkdirSync(child);
  errorCode(
    () => createTaskBranch({ project: child, branch: "child-test", base: "HEAD" }),
    "INVALID_ARGUMENT",
  );

  const linked = join(base, "linked");
  git(project, ["worktree", "add", "-b", "linked", linked, "HEAD"]);
  errorCode(() => statusTaskBranches({ project: linked }), "INVALID_ARGUMENT");
});

test("B4 status报告领先、落后、已合并与脏状态", (t) => {
  const { project } = fixture(t);
  const feature = createTaskBranch({ project, branch: "feature", base: "HEAD" });
  commitFile(feature.path, "feature.txt", "feature\n");
  commitFile(project, "main.txt", "main\n");
  writeFileSync(join(feature.path, "dirty.txt"), "dirty\n");

  const done = createTaskBranch({ project, branch: "done", base: "HEAD" });
  commitFile(done.path, "done.txt", "done\n");
  const merged = mergeTaskBranches({ project, branches: ["done"] });
  assert.equal(merged.ok, true);

  const result = statusTaskBranches({ project });
  assert.equal(result.into, "master");
  const featureStatus = result.worktrees.find(({ branch }) => branch === "feature");
  assert.deepEqual(
    { ahead: featureStatus.ahead, behind: featureStatus.behind, merged: featureStatus.merged, dirty: featureStatus.dirty },
    { ahead: 1, behind: 3, merged: false, dirty: true },
  );
  const doneStatus = result.worktrees.find(({ branch }) => branch === "done");
  assert.equal(doneStatus.merged, true);
  assert.equal(doneStatus.ahead, 0);
  assert.equal(doneStatus.dirty, false);
});

test("B5 merge按顺序生成双亲提交并识别已合并分支", (t) => {
  const { project } = fixture(t);
  const first = createTaskBranch({ project, branch: "first", base: "HEAD" });
  const second = createTaskBranch({ project, branch: "second", base: "HEAD" });
  commitFile(first.path, "first.txt", "first\n");
  commitFile(second.path, "second.txt", "second\n");

  const result = mergeTaskBranches({ project, branches: ["first", "second"] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.results.map(({ branch, status }) => ({ branch, status })), [
    { branch: "first", status: "merged" },
    { branch: "second", status: "merged" },
  ]);
  for (const row of result.results) {
    assert.equal(git(project, ["rev-list", "--parents", "-n", "1", row.commit]).split(/\s+/u).length, 3);
  }
  assert.deepEqual(mergeTaskBranches({ project, branches: ["first"] }), {
    into: "master",
    ok: true,
    results: [{ branch: "first", status: "already-merged" }],
  });
});

test("B6 第二个分支冲突时中止该合并并不尝试后续分支", (t) => {
  const { project } = fixture(t);
  const first = createTaskBranch({ project, branch: "first", base: "HEAD" });
  const conflict = createTaskBranch({ project, branch: "conflict", base: "HEAD" });
  const third = createTaskBranch({ project, branch: "third", base: "HEAD" });
  commitFile(first.path, "first.txt", "first\n");
  commitFile(conflict.path, "base.txt", "branch\n");
  commitFile(third.path, "third.txt", "third\n");
  commitFile(project, "base.txt", "main\n");

  const result = mergeTaskBranches({ project, branches: ["first", "conflict", "third"] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.results, [
    { branch: "first", status: "merged", commit: result.results[0].commit },
    { branch: "conflict", status: "conflict", files: ["base.txt"] },
    { branch: "third", status: "not-attempted" },
  ]);
  assert.equal(git(project, ["rev-parse", "HEAD"]), result.results[0].commit);
  assert.equal(git(project, ["status", "--porcelain"]), "");
  assert.equal(existsSync(join(project, "third.txt")), false);
});

test("B7 merge预检拒绝主worktree或分支worktree未提交改动", (t) => {
  const { project } = fixture(t);
  const branch = createTaskBranch({ project, branch: "topic", base: "HEAD" });
  commitFile(branch.path, "topic.txt", "topic\n");
  const before = git(project, ["rev-parse", "HEAD"]);

  writeFileSync(join(project, "untracked.txt"), "x\n");
  errorCode(() => mergeTaskBranches({ project, branches: ["topic"] }), "INVALID_STATE");
  assert.equal(git(project, ["rev-parse", "HEAD"]), before);
  rmSync(join(project, "untracked.txt"));

  writeFileSync(join(branch.path, "untracked.txt"), "x\n");
  errorCode(() => mergeTaskBranches({ project, branches: ["topic"] }), "INVALID_STATE");
  assert.equal(git(project, ["rev-parse", "HEAD"]), before);
});

test("B8 remove只删除全部预检通过的已合并分支与worktree", async (t) => {
  await t.test("成功删除", (caseTest) => {
    const { project } = fixture(caseTest);
    const task = createTaskBranch({ project, branch: "done", base: "HEAD" });
    commitFile(task.path, "done.txt", "done\n");
    mergeTaskBranches({ project, branches: ["done"] });
    assert.deepEqual(removeTaskBranches({ project, branches: ["done"] }), {
      removed: [{ branch: "done", path: task.path }],
    });
    assert.equal(existsSync(task.path), false);
    assert.equal(branchExists(project, "done"), false);
  });

  await t.test("未合并分支使整批不删除", (caseTest) => {
    const { project } = fixture(caseTest);
    const done = createTaskBranch({ project, branch: "done", base: "HEAD" });
    const pending = createTaskBranch({ project, branch: "pending", base: "HEAD" });
    commitFile(done.path, "done.txt", "done\n");
    commitFile(pending.path, "pending.txt", "pending\n");
    mergeTaskBranches({ project, branches: ["done"] });
    errorCode(
      () => removeTaskBranches({ project, branches: ["done", "pending"] }),
      "NOT_MERGED",
    );
    assert.equal(existsSync(done.path), true);
    assert.equal(existsSync(pending.path), true);
    assert.equal(branchExists(project, "done"), true);
    assert.equal(branchExists(project, "pending"), true);
  });

  await t.test("脏worktree使整批不删除", (caseTest) => {
    const { project } = fixture(caseTest);
    const done = createTaskBranch({ project, branch: "done", base: "HEAD" });
    commitFile(done.path, "done.txt", "done\n");
    mergeTaskBranches({ project, branches: ["done"] });
    writeFileSync(join(done.path, "dirty.txt"), "dirty\n");
    errorCode(() => removeTaskBranches({ project, branches: ["done"] }), "INVALID_STATE");
    assert.equal(existsSync(done.path), true);
    assert.equal(branchExists(project, "done"), true);
  });

  await t.test("重复分支在删除前被拒绝", (caseTest) => {
    const { project } = fixture(caseTest);
    const done = createTaskBranch({ project, branch: "done", base: "HEAD" });
    commitFile(done.path, "done.txt", "done\n");
    mergeTaskBranches({ project, branches: ["done"] });
    errorCode(() => removeTaskBranches({ project, branches: ["done", "done"] }), "INVALID_ARGUMENT");
    assert.equal(existsSync(done.path), true);
    assert.equal(branchExists(project, "done"), true);
  });

  await t.test("显式into允许主worktree处于分离HEAD", (caseTest) => {
    const { project } = fixture(caseTest);
    const done = createTaskBranch({ project, branch: "done", base: "HEAD" });
    commitFile(done.path, "done.txt", "done\n");
    mergeTaskBranches({ project, branches: ["done"] });
    git(project, ["checkout", "--detach", "HEAD"]);
    assert.deepEqual(removeTaskBranches({ project, branches: ["done"], into: "master" }), {
      removed: [{ branch: "done", path: done.path }],
    });
  });
});

test("B9 CLI help、错误JSON与能力登记符合合同", () => {
  const help = cli(["--help"]);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, "");
  const payload = JSON.parse(help.stdout);
  assert.deepEqual(Object.keys(payload.commands), ["create", "status", "merge", "remove"]);
  assert.equal(payload.commands.merge, "merge --project ROOT --branch B [--branch B ...] [--into BRANCH]");

  for (const args of [[], ["unknown"], ["create", "--project", "."], ["status", "--bad", "x"]]) {
    const result = cli(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    const error = JSON.parse(result.stderr).error;
    assert.equal(typeof error.code, "string");
    assert.equal(typeof error.message, "string");
    assert.equal(result.stderr.trim().split("\n").length, 1);
  }

  const expected = [
    ["git.task-branch-create", "file", "user", "create", "--project ROOT --branch NAME --base REF [--path DIR]"],
    ["git.task-branch-status", "read", "none", "status", "--project ROOT [--into BRANCH]"],
    ["git.task-branch-merge", "file", "user", "merge", "--project ROOT --branch B [--branch B ...] [--into BRANCH]"],
    ["git.task-branch-remove", "destructive", "user", "remove", "--project ROOT --branch B [--branch B ...] [--into BRANCH]"],
  ];
  for (const [id, effect, consent, command, args] of expected) {
    const capability = CAPABILITIES.find((row) => row.id === id);
    assert.equal(capability.role, "git");
    assert.equal(capability.effect, effect);
    assert.equal(capability.consent, consent);
    assert.deepEqual(capability.entry, { path: "src/task-branch-cli.js", command, args });
    assert.equal(capability.mcp, null);
    assert.equal(capability.doc, "docs/git/task-branches.md");
  }

  const role = readFileSync(join(ROOT, "roles", "git.md"), "utf8");
  const doc = readFileSync(join(ROOT, "docs", "git", "task-branches.md"), "utf8");
  assert.match(role, /任务分支/u);
  assert.match(doc, /^# 任务分支与worktree\n\n\[← git角色卡\]\(\.\.\/\.\.\/roles\/git\.md\)/u);
});

test("B10 HEAD不在目标分支时remove仍完整删除已合入目标的分支，不留半删除状态", (t) => {
  const { project } = fixture(t);
  git(project, ["branch", "dev"]);
  const created = createTaskBranch({ project, branch: "task/x", base: "master" });
  commitFile(created.path, "x.txt", "x\n");
  assert.equal(mergeTaskBranches({ project, branches: ["task/x"] }).ok, true);
  git(project, ["checkout", "-q", "dev"]);
  const result = removeTaskBranches({ project, branches: ["task/x"], into: "master" });
  assert.deepEqual(result.removed.map(({ branch }) => branch), ["task/x"]);
  assert.equal(branchExists(project, "task/x"), false);
  assert.equal(worktreeSnapshot(project).includes(created.path), false);
});

// —— 第1轮审查（T-122）证实的缺陷 ——

test("B11 仓库内以..开头的目录仍算仓库内，拒绝建worktree", (t) => {
  const { project } = fixture(t);
  const before = worktreeSnapshot(project);
  errorCode(
    () => createTaskBranch({ project, branch: "task/dots", base: "master", path: join(project, "..tasks", "wt") }),
    "INVALID_ARGUMENT",
  );
  assert.equal(worktreeSnapshot(project), before);
  assert.equal(branchExists(project, "task/dots"), false);
});

test("B12 配置mergeOptions=--no-commit时仍生成合并提交，不留半合并", (t) => {
  const { project } = fixture(t);
  const created = createTaskBranch({ project, branch: "task/nc", base: "master" });
  const branchHead = commitFile(created.path, "nc.txt", "nc\n");
  git(project, ["config", "branch.master.mergeOptions", "--no-commit"]);
  const before = git(project, ["rev-parse", "HEAD"]);
  const result = mergeTaskBranches({ project, branches: ["task/nc"] });
  assert.equal(result.ok, true);
  assert.equal(result.results[0].status, "merged");
  const after = git(project, ["rev-parse", "HEAD"]);
  assert.notEqual(after, before);
  assert.equal(result.results[0].commit, after);
  assert.deepEqual(git(project, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(" ").slice(1), [before, branchHead]);
  assert.notEqual(gitRaw(project, ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"]).status, 0);
  assert.equal(git(project, ["status", "--porcelain"]), "");
});

test("B13 同一分支有多个worktree时全部检查是否干净", (t) => {
  const { project, base } = fixture(t);
  const created = createTaskBranch({ project, branch: "task/multi", base: "master" });
  commitFile(created.path, "m.txt", "m\n");
  const second = join(base, "second-wt");
  git(project, ["worktree", "add", "--force", second, "task/multi"]);
  // 让列表中较早的那个变脏，较晚的保持干净。
  writeFileSync(join(created.path, "dirty.txt"), "dirty\n");
  const before = git(project, ["rev-parse", "HEAD"]);
  errorCode(() => mergeTaskBranches({ project, branches: ["task/multi"] }), "INVALID_STATE");
  assert.equal(git(project, ["rev-parse", "HEAD"]), before);
  const status = statusTaskBranches({ project });
  assert.equal(status.worktrees.filter((entry) => entry.branch === "task/multi").length, 2);
});

test("B14 冲突文件名含非ASCII字符时按原名返回", (t) => {
  const { project } = fixture(t);
  writeFileSync(join(project, "中文.txt"), "base\n");
  git(project, ["add", "--", "中文.txt"]);
  git(project, ["commit", "-m", "zh"]);
  const created = createTaskBranch({ project, branch: "task/zh", base: "master" });
  commitFile(created.path, "中文.txt", "branch\n");
  commitFile(project, "中文.txt", "main\n");
  const result = mergeTaskBranches({ project, branches: ["task/zh"] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.results[0].files, ["中文.txt"]);
});

// —— 第2轮审查（T-122）证实的缺陷 ——

test("B15 POSIX下反斜杠是文件名字符：仓库内“..\\tasks”目录仍算仓库内", { skip: process.platform === "win32" && "Windows文件名不能含反斜杠或引号" }, (t) => {
  const { project } = fixture(t);
  const before = worktreeSnapshot(project);
  errorCode(
    () => createTaskBranch({ project, branch: "task/backslash", base: "master", path: join(project, "..\\tasks", "wt") }),
    "INVALID_ARGUMENT",
  );
  assert.equal(worktreeSnapshot(project), before);
  assert.equal(branchExists(project, "task/backslash"), false);
});
