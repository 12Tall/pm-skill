import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const scriptPath = join(root, "scripts", "label-rules.js");
const workflowPath = join(root, ".github", "workflows", "labeler.yml");
const formDirectory = join(root, ".github", "ISSUE_TEMPLATE");

async function loadLabelFor() {
  const module = await import(pathToFileURL(scriptPath));
  return module.labelFor;
}

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "label-rules-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function runEvent(t, payload) {
  const directory = temporaryDirectory(t);
  const eventPath = join(directory, "event.json");
  writeFileSync(eventPath, `${JSON.stringify(payload)}\n`);
  const result = spawnSync(process.execPath, [scriptPath, "--event", eventPath], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

const prCases = [
  ["feat: add export", "enhancement"],
  ["feat(api): add export", "enhancement"],
  ["feat!: replace export", "enhancement"],
  ["feat(api)!: replace export", "enhancement"],
  ["fix: stop crash", "bug"],
  ["fix(core): stop crash", "bug"],
  ["fix!: stop crash", "bug"],
  ["fix(core)!: stop crash", "bug"],
  ["docs: update guide", "documentation"],
  ["docs(readme): update guide", "documentation"],
  ["docs!: replace guide", "documentation"],
  ["docs(readme)!: replace guide", "documentation"],
  ["chore: add feature docs", null],
  ["Feature: add export", null],
];

test("G2 PR conventional prefixes, scopes, and breaking markers", async () => {
  const labelFor = await loadLabelFor();
  for (const [title, expected] of prCases) {
    assert.equal(labelFor({ kind: "pr", title, body: "bug docs question" }), expected, title);
  }
});

const issueKeywords = {
  bug: ["bug", "error", "crash", "fail", "broken", "exception", "报错", "错误", "失败", "崩溃", "异常"],
  documentation: ["doc", "docs", "readme", "typo", "文档", "说明"],
  question: ["question", "how to", "how do", "why", "如何", "怎么", "为什么"],
  enhancement: ["feature", "request", "add", "support", "希望", "支持", "新增", "功能"],
};

test("G3 every English and Chinese issue keyword matches title and body", async () => {
  const labelFor = await loadLabelFor();
  for (const [expected, keywords] of Object.entries(issueKeywords)) {
    for (const keyword of keywords) {
      assert.equal(labelFor({ kind: "issue", title: `Case ${keyword}`, body: "" }), expected, `title: ${keyword}`);
      assert.equal(labelFor({ kind: "issue", title: "普通标题", body: `Case ${keyword}` }), expected, `body: ${keyword}`);
    }
  }
  assert.equal(labelFor({ kind: "issue", title: "可以这样用吗？", body: "" }), "question");
  assert.equal(labelFor({ kind: "issue", title: "可以这样用？", body: "" }), "question");
  assert.equal(labelFor({ kind: "issue", title: "CASE ERROR", body: "" }), "bug");
});

test("G3 issue priority applies within the selected title or body", async () => {
  const labelFor = await loadLabelFor();
  assert.equal(labelFor({ kind: "issue", title: "bug docs question feature", body: "" }), "bug");
  assert.equal(labelFor({ kind: "issue", title: "docs question feature", body: "" }), "documentation");
  assert.equal(labelFor({ kind: "issue", title: "question feature", body: "" }), "question");
  assert.equal(labelFor({ kind: "issue", title: "普通标题", body: "新增功能但是失败" }), "bug");
});

test("G3 title matches before body and unmatched issues return null", async () => {
  const labelFor = await loadLabelFor();
  assert.equal(labelFor({ kind: "issue", title: "feature request", body: "crash error" }), "enhancement");
  assert.equal(labelFor({ kind: "issue", title: "docs update", body: "bug crash" }), "documentation");
  assert.equal(labelFor({ kind: "issue", title: "Routine maintenance", body: "No category here" }), null);
});

test("G1 CLI reads an issues event", (t) => {
  assert.deepEqual(runEvent(t, {
    issue: { number: 17, title: "应用报错", body: "details" },
  }), { number: 17, kind: "issue", label: "bug" });
});

test("G1 CLI reads a pull_request_target event", (t) => {
  assert.deepEqual(runEvent(t, {
    pull_request: { number: 23, title: "docs(readme)!: rewrite", body: "fix crash" },
  }), { number: 23, kind: "pr", label: "documentation" });
});

test("G4 workflow has safe triggers, permissions, checkout, and labeling guard", () => {
  const text = readFileSync(workflowPath, "utf8");
  assert.match(text, /^on:\s*\n\s+issues:\s*\n\s+types:\s*\[opened, edited\]\s*\n\s+pull_request_target:\s*\n\s+types:\s*\[opened, edited\]/m);
  assert.match(text, /^permissions:\s*\{\}\s*$/m);
  assert.match(text, /^\s+permissions:\s*\n\s+contents:\s*read\s*\n\s+issues:\s*write\s*\n\s+pull-requests:\s*write\s*$/m);
  assert.match(text, /actions\/checkout@[0-9a-f]{40}/i);
  assert.match(text, /ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/);
  assert.match(text, /persist-credentials:\s*false/);
  assert.doesNotMatch(text, /github\.event\.pull_request\.head/);
  assert.match(text, /node scripts\/label-rules\.js --event "\$GITHUB_EVENT_PATH"/);
  assert.match(text, /enhancement\|bug\|documentation\|question/);
  assert.match(text, /gh api/);
  assert.match(text, /gh issue edit[^\n]*--add-label/);
  assert.match(text, /secrets\.GITHUB_TOKEN/);
  assert.doesNotMatch(text, /secrets\.(?!GITHUB_TOKEN)/);
});

test("G4 workflow pins every action to a full SHA", () => {
  const text = readFileSync(workflowPath, "utf8");
  const actions = [...text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)\s*$/gm)].map((match) => match[1]);
  assert.ok(actions.length > 0);
  for (const action of actions) assert.match(action, /^[^@]+@[0-9a-f]{40}$/i);
});

const forms = [
  ["bug.yml", "bug"],
  ["feature.yml", "enhancement"],
  ["docs.yml", "documentation"],
  ["question.yml", "question"],
];

test("G5 issue forms preset exactly one matching type label", () => {
  for (const [file, label] of forms) {
    const text = readFileSync(join(formDirectory, file), "utf8");
    assert.match(text, new RegExp(`^labels:\\s*\\[${label}\\]\\s*$`, "m"), file);
  }
  const config = readFileSync(join(formDirectory, "config.yml"), "utf8");
  assert.match(config, /^blank_issues_enabled:\s*true\s*$/m);
});

test("workflow never removes labels; a person-set type label always stays", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  assert.doesNotMatch(workflow, /--remove-label/);
  assert.doesNotMatch(workflow, /DELETE/);
});

test("docs state the check-then-add race and that the workflow never removes labels", () => {
  const docs = readFileSync(join(root, "docs", "git", "labels.md"), "utf8");
  assert.match(docs, /竞态/);
  assert.match(docs, /不删除/);
});
