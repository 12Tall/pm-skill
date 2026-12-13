import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { CAPABILITIES } from "../src/capabilities.js";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const GIT_CLI = resolve(ROOT, "src/git-cli.js");
const PROJECT_CLI = resolve(ROOT, "src/project-cli.js");
const ROLES_CLI = resolve(ROOT, "src/roles-cli.js");

function spawn(file, args, input = "", maxBuffer = 24 * 1024 * 1024) {
  return spawnSync(process.execPath, [file, ...args], {
    cwd: ROOT,
    input,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer,
  });
}

function successJson(result) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^[^\n]+\n$/u);
  return JSON.parse(result.stdout);
}

function errorCode(result, expected) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^[^\n]+\n$/u);
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, expected);
  return payload.error;
}

function createProject(t, prefix = "pm-issue-intake-acceptance-") {
  const project = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const initialized = successJson(spawn(PROJECT_CLI, [
    "init", "--project", project, "--name", "Acceptance", "--objective", "Issue intake",
  ]));
  assert.equal(initialized.revision, 1);
  return project;
}

function projectJson(project, command, args = [], input = "") {
  return successJson(spawn(PROJECT_CLI, [command, "--project", project, ...args], input));
}

function applyBatch(project, batch) {
  return projectJson(project, "apply", ["--file", "-"], JSON.stringify(batch));
}

function intakeResult(project, issues, {
  repo = "octo/repo",
  allow = ["alice"],
  label,
  parent,
} = {}) {
  const args = ["issue-intake", "--project", project, "--repo", repo];
  for (const login of allow) args.push("--allow", login);
  if (label !== undefined) args.push("--label", label);
  if (parent !== undefined) args.push("--parent", parent);
  return spawn(GIT_CLI, args, JSON.stringify(issues));
}

function issue(number, overrides = {}) {
  const repo = overrides.repo ?? "octo/repo";
  const base = {
    number,
    title: `Title ${number}`,
    body: `Body ${number}`,
    author: { login: "alice", id: 123, is_bot: false, name: "Ignored" },
    labels: [],
    url: `https://github.com/${repo}/issues/${number}`,
    createdAt: "2026-12-13T00:00:00Z",
    ignored: true,
  };
  const value = { ...base, ...overrides };
  delete value.repo;
  return value;
}

function repoHash(repo) {
  return createHash("sha256").update(repo.toLowerCase()).digest("hex").slice(0, 8);
}

function labelCommand(number, repo = "octo/repo", label = "todo") {
  return ["gh", "issue", "edit", String(number), "-R", repo, "--add-label", label];
}

function findNode(node, id) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findNode(item, id);
      if (found !== null) return found;
    }
    return null;
  }
  if (node.id === id) return node;
  return findNode(node.children ?? [], id);
}

test("A1 I1 trusted issue emits exact root/input/label/task changes and applies", (t) => {
  const project = createProject(t);
  const repo = "Octo/Repo";
  const h = repoHash(repo);
  const fixture = issue(7, {
    repo: "octo/repo",
    title: "  Fix 🐛  ",
    body: "first line\nsecond line",
    labels: [{ name: "BUG", color: "ignored" }],
  });
  const payload = successJson(intakeResult(project, [fixture], { repo, allow: ["alice"] }));
  const rootId = `GH-ISSUES-${h}`;
  const inputId = `U-GH-ISSUE-7-${h}`;
  const nodeId = `GH-ISSUE-7-${h}`;
  const source = `GitHub issue ${fixture.url} by @alice at ${fixture.createdAt}`;
  const text = "#7   Fix 🐛  \n\nfirst line\nsecond line";

  assert.deepEqual(payload, {
    repo,
    revision: 1,
    rootId,
    issues: [{
      number: 7,
      url: fixture.url,
      author: "alice",
      trusted: true,
      status: "new",
      inputId,
      nodeId,
    }],
    batch: {
      expectedRevision: 1,
      actor: "issue-intake",
      reason: `收件GitHub Issue：${repo}`,
      changes: [
        { op: "node.add", id: rootId, title: `GitHub Issue：${repo}`, category: "issues", state: "planned" },
        { op: "input.add", id: inputId, kind: "user", text, source },
        { op: "label.set", inputId, label: "bug", by: "agent" },
        {
          op: "node.add",
          id: nodeId,
          parentId: rootId,
          title: "Issue #7:   Fix 🐛  ",
          category: "bug",
          state: "planned",
          inputId,
          acceptance: "修复Issue #7所述问题；有复现或测试证据；推送后在Issue评论提交并关闭",
        },
      ],
    },
    labelCommands: [labelCommand(7, repo)],
  });

  assert.deepEqual(applyBatch(project, payload.batch), { revision: 2, applied: 4 });
  assert.deepEqual(projectJson(project, "input", ["--id", inputId]), {
    id: inputId, kind: "user", text, source,
  });
  const tree = projectJson(project, "tree");
  assert.equal(findNode(tree, rootId).parentId, null);
  assert.equal(findNode(tree, nodeId).inputId, inputId);
  assert.equal(findNode(tree, nodeId).category, "bug");
});

test("A2 I2 mixed ordering stores untrusted observations only and matches allowlist case-insensitively", (t) => {
  const project = createProject(t);
  const repo = "Octo/Mixed";
  const h = repoHash(repo);
  const fixtures = [
    issue(4, { repo: "octo/mixed", author: { login: "ALICE" } }),
    issue(2, { repo: "OCTO/MIXED", author: { login: "mallory" } }),
  ];
  const payload = successJson(intakeResult(project, fixtures, {
    repo,
    allow: ["alice", "ALICE"],
  }));
  const rootId = `GH-ISSUES-${h}`;
  const observationId = `O-GH-ISSUE-2-${h}`;
  const userId = `U-GH-ISSUE-4-${h}`;
  const nodeId = `GH-ISSUE-4-${h}`;

  assert.deepEqual(payload.issues, [
    {
      number: 2,
      url: fixtures[1].url,
      author: "mallory",
      trusted: false,
      status: "untrusted",
      inputId: observationId,
      nodeId: null,
    },
    {
      number: 4,
      url: fixtures[0].url,
      author: "ALICE",
      trusted: true,
      status: "new",
      inputId: userId,
      nodeId,
    },
  ]);
  assert.deepEqual(payload.batch.changes.map(({ op, id }) => [op, id]), [
    ["node.add", rootId],
    ["input.add", observationId],
    ["input.add", userId],
    ["label.set", undefined],
    ["node.add", nodeId],
  ]);
  assert.deepEqual(payload.batch.changes[1], {
    op: "input.add",
    id: observationId,
    kind: "observation",
    text: "#2 Title 2\n\nBody 2",
    source: `GitHub issue ${fixtures[1].url} by @mallory at ${fixtures[1].createdAt}`,
  });
  assert.deepEqual(payload.labelCommands, [labelCommand(4, repo)]);

  applyBatch(project, payload.batch);
  assert.equal(projectJson(project, "input", ["--id", observationId]).kind, "observation");
  assert.equal(projectJson(project, "input", ["--id", userId]).kind, "user");
  const tree = projectJson(project, "tree");
  assert.equal(findNode(tree, `GH-ISSUE-2-${h}`), null);
  assert.equal(findNode(tree, nodeId).parentId, rootId);
});

test("A3 I3 rerun is stored with null batch and still labels stored trusted issues missing the label", (t) => {
  const project = createProject(t);
  const h = repoHash("octo/repo");
  const fixtures = [
    issue(1),
    issue(2, { labels: [{ name: "ToDo" }] }),
  ];
  const first = successJson(intakeResult(project, fixtures));
  assert.deepEqual(first.labelCommands, [labelCommand(1)]);
  applyBatch(project, first.batch);

  const second = successJson(intakeResult(project, fixtures));
  assert.deepEqual(second.issues.map(({ number, status, inputId, nodeId }) => ({ number, status, inputId, nodeId })), [
    { number: 1, status: "stored", inputId: `U-GH-ISSUE-1-${h}`, nodeId: `GH-ISSUE-1-${h}` },
    { number: 2, status: "stored", inputId: `U-GH-ISSUE-2-${h}`, nodeId: `GH-ISSUE-2-${h}` },
  ]);
  assert.equal(second.revision, 2);
  assert.equal(second.batch, null);
  assert.deepEqual(second.labelCommands, [labelCommand(1)]);
  assert.equal(projectJson(project, "input", ["--id", `U-GH-ISSUE-1-${h}`]).kind, "user");
  assert.equal(findNode(projectJson(project, "tree"), `GH-ISSUE-2-${h}`).state, "planned");
});

test("A4 I4 label mapping follows precedence and existing target labels suppress commands", (t) => {
  const project = createProject(t);
  const fixtures = [
    issue(1, { labels: [{ name: "question" }, { name: "BUG" }, { name: "TODO" }] }),
    issue(2, { labels: [{ name: "feature" }, { name: "enhancement" }, { name: "todo" }] }),
    issue(3, { labels: [{ name: "docs" }, { name: "documentation" }, { name: "Todo" }] }),
    issue(4, { labels: [{ name: "QUESTION" }, { name: "todo" }] }),
    issue(5, { labels: [{ name: "triage" }, { name: "todo" }] }),
  ];
  const payload = successJson(intakeResult(project, fixtures));
  assert.deepEqual(payload.issues.map(({ status }) => status), ["new", "new", "new", "new", "new"]);
  assert.deepEqual(
    payload.batch.changes.filter(({ op }) => op === "label.set").map(({ label }) => label),
    ["bug", "feature", "docs", "question", "other"],
  );
  assert.deepEqual(
    payload.batch.changes.filter(({ op }) => op === "node.add").slice(1).map(({ category }) => category),
    ["bug", "feature", "docs", "question", "other"],
  );
  assert.deepEqual(payload.labelCommands, []);

  applyBatch(project, payload.batch);
  const tree = projectJson(project, "tree");
  for (const [number, category] of [[1, "bug"], [2, "feature"], [3, "docs"], [4, "question"], [5, "other"]]) {
    const id = `GH-ISSUE-${number}-${repoHash("octo/repo")}`;
    assert.equal(findNode(tree, id).category, category);
    assert.equal(projectJson(project, "input", ["--id", `U-GH-ISSUE-${number}-${repoHash("octo/repo")}`]).kind, "user");
  }
});

test("A5 I5 oversized text is skipped and change overflow defers whole ordered issues", (t) => {
  const project = createProject(t);
  const h = repoHash("octo/repo");
  const fixtures = [
    issue(1, { body: "x".repeat(100000) }),
    ...Array.from({ length: 68 }, (_, index) => issue(index + 2, { labels: [{ name: "todo" }] })),
  ];
  const payload = successJson(intakeResult(project, fixtures));

  assert.deepEqual(payload.issues.map(({ status }) => status), [
    "too_large",
    ...Array(66).fill("new"),
    "deferred",
    "deferred",
  ]);
  assert.equal(payload.issues[0].nodeId, null);
  assert.equal(payload.issues[67].nodeId, `GH-ISSUE-68-${h}`);
  assert.equal(payload.issues[68].nodeId, `GH-ISSUE-69-${h}`);
  assert.equal(payload.batch.changes.length, 199);
  assert.deepEqual(payload.batch.changes.slice(0, 5).map(({ op, id }) => [op, id]), [
    ["node.add", `GH-ISSUES-${h}`],
    ["input.add", `U-GH-ISSUE-2-${h}`],
    ["label.set", undefined],
    ["node.add", `GH-ISSUE-2-${h}`],
    ["input.add", `U-GH-ISSUE-3-${h}`],
  ]);
  assert.deepEqual(payload.batch.changes.slice(-3).map(({ op, id }) => [op, id]), [
    ["input.add", `U-GH-ISSUE-67-${h}`],
    ["label.set", undefined],
    ["node.add", `GH-ISSUE-67-${h}`],
  ]);
  assert.deepEqual(payload.labelCommands, []);

  assert.deepEqual(applyBatch(project, payload.batch), { revision: 2, applied: 199 });
  assert.equal(projectJson(project, "input", ["--id", `U-GH-ISSUE-2-${h}`]).kind, "user");
  assert.equal(projectJson(project, "input", ["--id", `U-GH-ISSUE-67-${h}`]).kind, "user");
  errorCode(spawn(PROJECT_CLI, ["input", "--project", project, "--id", `U-GH-ISSUE-1-${h}`]), "NOT_FOUND");
  const root = findNode(projectJson(project, "tree"), `GH-ISSUES-${h}`);
  assert.equal(root.children.length, 66);
});

test("A6 I6 parent is enforced for a new root, absent parents fail, and existing roots are not re-added", (t) => {
  const project = createProject(t);
  const parentBatch = {
    expectedRevision: 1,
    actor: "acceptance",
    reason: "parent fixture",
    changes: [{ op: "node.add", id: "PARENT", title: "Parent", category: "fixture", state: "planned" }],
  };
  applyBatch(project, parentBatch);

  const first = successJson(intakeResult(project, [issue(10)], { parent: "PARENT" }));
  const h = repoHash("octo/repo");
  assert.equal(first.revision, 2);
  assert.deepEqual(first.batch.changes[0], {
    op: "node.add",
    id: `GH-ISSUES-${h}`,
    title: "GitHub Issue：octo/repo",
    category: "issues",
    state: "planned",
    parentId: "PARENT",
  });
  applyBatch(project, first.batch);
  assert.equal(findNode(projectJson(project, "tree"), `GH-ISSUES-${h}`).parentId, "PARENT");
  assert.equal(projectJson(project, "input", ["--id", `U-GH-ISSUE-10-${h}`]).kind, "user");

  const second = successJson(intakeResult(project, [issue(11)], { parent: "PARENT" }));
  assert.equal(second.revision, 3);
  assert.deepEqual(second.batch.changes.map(({ op, id }) => [op, id]), [
    ["input.add", `U-GH-ISSUE-11-${h}`],
    ["label.set", undefined],
    ["node.add", `GH-ISSUE-11-${h}`],
  ]);
  assert.equal(second.batch.changes.some(({ id }) => id === `GH-ISSUES-${h}`), false);
  applyBatch(project, second.batch);
  assert.equal(findNode(projectJson(project, "tree"), `GH-ISSUE-11-${h}`).parentId, `GH-ISSUES-${h}`);

  errorCode(intakeResult(project, [issue(12)], { parent: "MISSING" }), "NOT_FOUND");
});

test("A7 I7 malformed repos, logins, issues, URLs, counts, and labels are INVALID_ARGUMENT", (t) => {
  const project = createProject(t);
  const cases = [
    intakeResult(project, [issue(1)], { repo: "bad" }),
    intakeResult(project, [issue(1)], { allow: ["bad_login"] }),
    intakeResult(project, [issue(1, { url: "https://github.com/other/repo/issues/1" })]),
    intakeResult(project, [issue(1, { url: "https://github.com/octo/repo/issues/2" })]),
    intakeResult(project, [issue(1), issue(1)]),
    intakeResult(project, {}),
    intakeResult(project, Array.from({ length: 201 }, (_, index) => issue(index + 1))),
    intakeResult(project, [issue(1)], { label: "-bad" }),
  ];
  for (const result of cases) errorCode(result, "INVALID_ARGUMENT");
});

test("A8 I8 output is byte-deterministic, intake is read-only, and stale batches are rejected", (t) => {
  const project = createProject(t);
  const fixtures = [issue(2), issue(1, { author: { login: "mallory" } })];
  const before = projectJson(project, "info").revision;
  const first = intakeResult(project, fixtures);
  const second = intakeResult(project, fixtures);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, second.stdout);
  assert.equal(projectJson(project, "info").revision, before);

  const payload = JSON.parse(first.stdout);
  assert.equal(payload.batch.expectedRevision, before);
  applyBatch(project, {
    expectedRevision: before,
    actor: "acceptance",
    reason: "unrelated apply",
    changes: [{
      op: "input.add",
      id: "O-UNRELATED-A8",
      kind: "observation",
      text: "unrelated",
      source: "acceptance fixture",
    }],
  });
  assert.equal(projectJson(project, "input", ["--id", "O-UNRELATED-A8"]).text, "unrelated");
  errorCode(spawn(PROJECT_CLI, ["apply", "--project", project, "--file", "-"], JSON.stringify(payload.batch)), "STALE_REVISION");
});

test("A9 I9 CLI parsing, help, 8 MiB limit, and pre-existing git commands remain available", (t) => {
  const project = createProject(t);
  const invalidArgs = [
    ["issue-intake", "--repo", "octo/repo", "--allow", "alice"],
    ["issue-intake", "--project", project, "--allow", "alice"],
    ["issue-intake", "--project", project, "--repo", "octo/repo"],
    ["issue-intake", "--project", project, "--project", project, "--repo", "octo/repo", "--allow", "alice"],
    ["issue-intake", "--project", project, "--repo", "octo/repo", "--repo", "octo/repo", "--allow", "alice"],
    ["issue-intake", "--project", project, "--repo", "octo/repo", "--allow", "alice", "--label", "todo", "--label", "todo"],
    ["issue-intake", "--project", project, "--repo", "octo/repo", "--allow", "alice", "--parent", "P", "--parent", "P"],
    ["issue-intake", "--project", project, "--repo", "octo/repo", "--allow", "alice", "--unknown", "x"],
    ["issue-intake", "--project", project, "--repo", "octo/repo", "--allow"],
  ];
  for (const args of invalidArgs) errorCode(spawn(GIT_CLI, args, "[]"), "INVALID_ARGUMENT");

  const help = successJson(spawn(GIT_CLI, ["--help"]));
  const syntax = "issue-intake --project ROOT --repo OWNER/REPO --allow LOGIN [--allow LOGIN ...] [--label NAME] [--parent ID] < ISSUES_JSON";
  assert.equal(help.commands["issue-intake"], syntax);
  assert.equal(help.usage.includes(syntax), true);

  const oversized = ` ${" ".repeat(8 * 1024 * 1024)}`;
  assert.ok(Buffer.byteLength(oversized) > 8 * 1024 * 1024);
  errorCode(spawn(GIT_CLI, [
    "issue-intake", "--project", project, "--repo", "octo/repo", "--allow", "alice",
  ], oversized), "INVALID_ARGUMENT");

  assert.deepEqual(successJson(spawn(GIT_CLI, ["checks"], "[]")), {
    verdict: "none",
    total: 0,
    buckets: { pass: [], pending: [], fail: [], cancel: [], skipping: [], unknown: [] },
  });
  const gate = successJson(spawn(GIT_CLI, ["merge-gate"], JSON.stringify({
    repo: "octo/repo",
    pr: {
      number: 1,
      state: "OPEN",
      isDraft: false,
      headRefOid: "abc",
      mergeable: "MERGEABLE",
      reviewDecision: "APPROVED",
      url: "https://github.com/octo/repo/pull/1",
    },
    checks: [{ name: "test", bucket: "pass" }],
    reviewedSha: "abc",
    mergeMethod: "squash",
    taskOwned: true,
    unresolvedThreads: 0,
    deploymentGated: false,
  })));
  assert.equal(gate.eligible, true);
  assert.deepEqual(gate.argv, ["pr", "merge", "1", "-R", "octo/repo", "--squash", "--match-head-commit", "abc"]);
  const pages = successJson(spawn(GIT_CLI, ["release-pages", "--repo", ROOT]));
  assert.equal(pages.written, false);
  assert.equal(pages.htmlDir, "progress");
  assert.equal(pages.path, resolve(ROOT, ".github/workflows/pm-release-pages.yml"));
});

test("A10 I10 registry row, role card, roles CLI, and SKILL step are exact", () => {
  const releaseIndex = CAPABILITIES.findIndex(({ id }) => id === "git.release-pages");
  const intakeIndex = CAPABILITIES.findIndex(({ id }) => id === "git.issue-intake");
  assert.equal(intakeIndex, releaseIndex + 1);
  assert.deepEqual(CAPABILITIES[intakeIndex], {
    id: "git.issue-intake",
    role: "git",
    summary: "把打开的GitHub Issue转成计划批次：名单内作者为用户输入并建任务，其他为观察；输出todo标签命令",
    effect: "read",
    consent: "none",
    entry: {
      path: "src/git-cli.js",
      command: "issue-intake",
      args: "--project ROOT --repo OWNER/REPO --allow LOGIN [--allow LOGIN ...] [--label NAME] [--parent ID] < ISSUES_JSON",
    },
    mcp: null,
    doc: "docs/git/issue-intake.md",
  });

  const card = successJson(spawn(ROLES_CLI, ["cap", "--id", "git.issue-intake"]));
  assert.equal(card.id, "git.issue-intake");
  assert.equal(card.run, `node ${ROOT}/src/git-cli.js issue-intake --project ROOT --repo OWNER/REPO --allow LOGIN [--allow LOGIN ...] [--label NAME] [--parent ID] < ISSUES_JSON`);
  // roles-cli joins the skill root and paths with "/" on every platform.
  assert.equal(card.doc, `${ROOT}/docs/git/issue-intake.md`);

  const role = readFileSync(resolve(ROOT, "roles/git.md"), "utf8");
  assert.match(role, /\| 打开的Issue收件、todo标签与修复 \| \[Issue收件\]\(\.\.\/docs\/git\/issue-intake\.md\) \|/u);
  assert.match(role, /仅名单内作者的Issue经`git\.issue-intake`存为用户输入/u);
  const skill = readFileSync(resolve(ROOT, "SKILL.md"), "utf8");
  // Amended after review (1500-token router budget): the allowlist exception lives in step 5.
  const missingSkillRequirements = [
    "| 5 | `git.issue-intake` | 已开启：名单内Issue即用户输入 |",
    "3–5失败则说明原因后继续",
  ].filter((required) => !skill.includes(required));
  assert.deepEqual(missingSkillRequirements, []);
});
