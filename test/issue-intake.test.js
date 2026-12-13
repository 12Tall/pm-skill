import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { CAPABILITIES } from "../src/capabilities.js";
import { planIssueIntake } from "../src/issue-intake.js";
import { ProjectStore } from "../src/project-store.js";

const ROOT = resolve(import.meta.dirname, "..");
const GIT_CLI = join(ROOT, "src", "git-cli.js");
const PROJECT_CLI = join(ROOT, "src", "project-cli.js");
const ROLES_CLI = join(ROOT, "src", "roles-cli.js");
const REPO = "Owner/Repo";
const HASH = createHash("sha256").update(REPO.toLowerCase()).digest("hex").slice(0, 8);

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-issue-intake-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  ProjectStore.initialize(root, { name: "Issue intake", objective: "Test issue intake" });
  return root;
}

function issue(number, overrides = {}) {
  return {
    number,
    title: `Title ${number}`,
    body: `Body ${number}`,
    author: { login: "Trusted", id: "ignored" },
    labels: [],
    url: `https://github.com/owner/repo/issues/${number}`,
    createdAt: "2026-12-13T00:00:00Z",
    ignored: true,
    ...overrides,
  };
}

function withStore(root, operation) {
  const store = new ProjectStore(root);
  try {
    return operation(store);
  } finally {
    store.close();
  }
}

function plan(root, issues, options = {}) {
  return withStore(root, (store) => planIssueIntake({
    issues,
    repo: REPO,
    allow: ["Trusted"],
    store,
    ...options,
  }));
}

function spawn(script, args, input = "") {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    input,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function apply(root, batch) {
  const file = join(root, "batch.json");
  writeFileSync(file, JSON.stringify(batch));
  const result = spawn(PROJECT_CLI, ["apply", "--project", root, "--file", file]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function cli(root, issues, extra = []) {
  return spawn(
    GIT_CLI,
    ["issue-intake", "--project", root, "--repo", REPO, "--allow", "Trusted", ...extra],
    JSON.stringify(issues),
  );
}

function invalid(operation) {
  assert.throws(operation, (error) => error?.code === "INVALID_ARGUMENT");
}

test("I1 trusted issue produces exact changes under a new root and applies cleanly", (t) => {
  const root = project(t);
  const item = issue(7, {
    title: " Preserve title ",
    body: " body stays verbatim ",
    labels: [{ name: "BUG", color: "ignored" }],
  });
  const result = plan(root, [item]);
  const rootId = `GH-ISSUES-${HASH}`;
  const inputId = `U-GH-ISSUE-7-${HASH}`;
  const nodeId = `GH-ISSUE-7-${HASH}`;

  assert.equal(result.rootId, rootId);
  assert.deepEqual(result.issues, [{
    number: 7,
    url: item.url,
    author: "Trusted",
    trusted: true,
    status: "new",
    inputId,
    nodeId,
  }]);
  assert.deepEqual(result.batch.changes, [
    {
      op: "node.add",
      id: rootId,
      title: "GitHub Issue：Owner/Repo",
      category: "issues",
      state: "planned",
    },
    {
      op: "input.add",
      id: inputId,
      kind: "user",
      text: "#7  Preserve title \n\n body stays verbatim ",
      source: `GitHub issue ${item.url} by @Trusted at 2026-12-13T00:00:00Z`,
    },
    { op: "label.set", inputId, label: "bug", by: "agent" },
    {
      op: "node.add",
      id: nodeId,
      parentId: rootId,
      title: "Issue #7:  Preserve title ",
      category: "bug",
      state: "planned",
      inputId,
      acceptance: "修复Issue #7所述问题；有复现或测试证据；推送后在Issue评论提交并关闭",
    },
  ]);
  assert.deepEqual(result.labelCommands, [[
    "gh", "issue", "edit", "7", "-R", REPO, "--add-label", "todo",
  ]]);
  assert.deepEqual(apply(root, result.batch), { revision: 2, applied: 4 });
  withStore(root, (store) => {
    assert.equal(store.input(inputId).text, "#7  Preserve title \n\n body stays verbatim ");
    assert.equal(store.tree({ rootId })[0].children[0].id, nodeId);
  });
});

test("I2 untrusted authors become observations and allowlist matching ignores case", (t) => {
  const root = project(t);
  const result = plan(root, [
    issue(1, { author: { login: "outsider" } }),
    issue(2, { author: { login: "tRuStEd" } }),
  ], { allow: ["TRUSTED"] });
  assert.equal(result.issues[0].status, "untrusted");
  assert.equal(result.issues[0].trusted, false);
  assert.equal(result.issues[0].nodeId, null);
  assert.equal(result.batch.changes[1].kind, "observation");
  assert.equal(result.issues[1].status, "new");
  assert.equal(result.issues[1].trusted, true);
  assert.equal(result.labelCommands.length, 1);
});

test("I3 rerun reports stored and only commands missing trusted labels", (t) => {
  const root = project(t);
  const items = [
    issue(1),
    issue(2, { labels: [{ name: "ToDo" }] }),
    issue(3, { author: { login: "other" } }),
  ];
  apply(root, plan(root, items).batch);
  const rerun = plan(root, items);
  assert.deepEqual(rerun.issues.map(({ status }) => status), ["stored", "stored", "stored"]);
  assert.equal(rerun.batch, null);
  assert.deepEqual(rerun.labelCommands, [[
    "gh", "issue", "edit", "1", "-R", REPO, "--add-label", "todo",
  ]]);
});

test("I4 label mapping follows priority and existing target labels suppress commands", (t) => {
  const root = project(t);
  const result = plan(root, [
    issue(1, { labels: [{ name: "feature" }, { name: "bug" }, { name: "TODO" }] }),
    issue(2, { labels: [{ name: "enhancement" }] }),
    issue(3, { labels: [{ name: "docs" }] }),
    issue(4, { labels: [{ name: "question" }] }),
    issue(5, { labels: [{ name: "help wanted" }] }),
  ]);
  assert.deepEqual(
    result.batch.changes.filter(({ op }) => op === "label.set").map(({ label }) => label),
    ["bug", "feature", "docs", "question", "other"],
  );
  assert.deepEqual(result.labelCommands.map((command) => command[3]), ["2", "3", "4", "5"]);
});

test("I5 oversized text is skipped and the 200-change limit defers whole issues", (t) => {
  const root = project(t);
  const tooLarge = plan(root, [issue(1, { body: "x".repeat(100001) })]);
  assert.equal(tooLarge.issues[0].status, "too_large");
  assert.equal(tooLarge.batch, null);
  assert.deepEqual(tooLarge.labelCommands, []);

  const many = plan(root, Array.from({ length: 67 }, (_, index) => issue(index + 1)));
  assert.equal(many.batch.changes.length, 199);
  assert.equal(many.issues.filter(({ status }) => status === "new").length, 66);
  assert.equal(many.issues[66].status, "deferred");
  assert.equal(many.issues[66].nodeId, `GH-ISSUE-67-${HASH}`);
  assert.equal(many.labelCommands.length, 66);
});

test("I6 parent validation and existing-root behavior are exact", (t) => {
  const root = project(t);
  const revision = withStore(root, (store) => store.info().revision);
  apply(root, {
    expectedRevision: revision,
    actor: "test",
    reason: "add parent",
    changes: [{ op: "node.add", id: "PARENT", title: "Parent" }],
  });
  const first = plan(root, [issue(1)], { parentId: "PARENT" });
  assert.equal(first.batch.changes[0].parentId, "PARENT");
  apply(root, first.batch);
  const second = plan(root, [issue(2)], { parentId: "PARENT" });
  assert.equal(second.batch.changes.some(({ id }) => id === `GH-ISSUES-${HASH}`), false);
  assert.throws(
    () => plan(root, [issue(3)], { parentId: "MISSING" }),
    (error) => error?.code === "NOT_FOUND",
  );
});

test("I7 input and option validation rejects every required malformed class", (t) => {
  const root = project(t);
  const call = (issues, options = {}) => plan(root, issues, options);
  invalid(() => call([], { repo: "bad" }));
  invalid(() => call([], { allow: ["bad_login"] }));
  invalid(() => call([issue(1, { url: "https://github.com/other/repo/issues/1" })]));
  invalid(() => call([issue(1, { url: "https://github.com/owner/repo/issues/2" })]));
  invalid(() => call([issue(1), issue(1)]));
  invalid(() => call({}));
  invalid(() => call(Array.from({ length: 201 }, (_, index) => issue(index + 1))));
  invalid(() => call([], { label: " bad" }));
});

test("I8 identical CLI runs are byte-identical and leave revision unchanged", (t) => {
  const root = project(t);
  const before = withStore(root, (store) => store.info().revision);
  const first = cli(root, [issue(1)]);
  const second = cli(root, [issue(1)]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, second.stdout);
  assert.equal(withStore(root, (store) => store.info().revision), before);
});

test("I9 CLI options, help, input limits, and existing commands remain stable", (t) => {
  const root = project(t);
  for (const args of [
    ["issue-intake"],
    ["issue-intake", "--project", root, "--repo", REPO],
    ["issue-intake", "--project", root, "--project", root, "--repo", REPO, "--allow", "Trusted"],
    ["issue-intake", "--project", root, "--repo", REPO, "--allow", "Trusted", "--unknown", "x"],
    ["issue-intake", "--project", root, "--repo", REPO, "--allow"],
  ]) {
    const result = spawn(GIT_CLI, args, "[]");
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(JSON.parse(result.stderr).error.code, "INVALID_ARGUMENT");
  }
  const help = spawn(GIT_CLI, ["--help"]);
  assert.equal(help.status, 0, help.stderr);
  const parsed = JSON.parse(help.stdout);
  assert.equal(parsed.commands["issue-intake"],
    "issue-intake --project ROOT --repo OWNER/REPO --allow LOGIN [--allow LOGIN ...] [--label NAME] [--parent ID] < ISSUES_JSON");
  assert.match(parsed.usage, /issue-intake/u);

  const oversized = `[${" ".repeat(8 * 1024 * 1024)}]`;
  const large = spawn(GIT_CLI,
    ["issue-intake", "--project", root, "--repo", REPO, "--allow", "Trusted"], oversized);
  assert.equal(large.status, 1);
  assert.match(JSON.parse(large.stderr).error.message, /8 MiB/u);

  const checks = spawn(GIT_CLI, ["checks"], "[]");
  assert.equal(checks.status, 0, checks.stderr);
  assert.equal(JSON.parse(checks.stdout).verdict, "none");
  const release = spawn(GIT_CLI, ["release-pages"]);
  assert.equal(release.status, 1);
});

test("I10 registry row, role card, and SKILL load step are present", () => {
  const releaseIndex = CAPABILITIES.findIndex(({ id }) => id === "git.release-pages");
  assert.deepEqual(CAPABILITIES[releaseIndex + 1], {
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
  const card = spawn(ROLES_CLI, ["cap", "--id", "git.issue-intake"]);
  assert.equal(card.status, 0, card.stderr);
  assert.match(JSON.parse(card.stdout).run, /git-cli\.js issue-intake --project ROOT/u);
  const skill = readFileSync(join(ROOT, "SKILL.md"), "utf8");
  assert.match(skill, /\| 5 \| `git\.issue-intake` \|/u);
});

test("I11 limits follow plan-DB UTF-16 lengths so every produced batch applies", (t) => {
  const root = project(t);
  const items = [
    issue(1, { title: "😀".repeat(150) }),
    issue(2, { title: "x", body: "😀".repeat(49990) }),
    issue(3, { title: "x", body: "😀".repeat(50000) }),
  ];
  const result = plan(root, items);
  assert.deepEqual(result.issues.map(({ status }) => status), ["new", "new", "too_large"]);
  const node = result.batch.changes.find((change) => change.op === "node.add" && change.id.startsWith("GH-ISSUE-1-"));
  assert.ok(node.title.length <= 300);
  assert.equal(node.title.length, 300);
  assert.equal(/[\uD800-\uDBFF]$/u.test(node.title), false);
  const text = result.batch.changes.find((change) => change.op === "input.add" && change.id.startsWith("U-GH-ISSUE-2-")).text;
  assert.ok(text.length <= 100000);
  apply(root, result.batch);
  invalid(() => plan(root, [issue(4, { createdAt: "😀".repeat(500) })]));
  invalid(() => plan(root, [issue(5, { createdAt: "x".repeat(101) })]));
});
