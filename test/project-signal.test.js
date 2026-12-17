import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { validateBatch } from "../src/project-validation.js";
import { ProjectStore } from "../src/project-store.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const mcpPath = fileURLToPath(new URL("../src/mcp-server.js", import.meta.url));

function temporaryProject(t) {
  const parent = mkdtempSync(join(tmpdir(), "pm-project-signal-"));
  const project = join(parent, "project");
  mkdirSync(project);
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, { name: "Signal", objective: "High-signal reads" });
  return project;
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "independent-tester",
    reason: "verify IMPR-TOKEN-P3-SIGNAL-740",
    changes,
  };
}

function seedSignalProject(project) {
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        { op: "input.add", id: "U-SOURCE", kind: "user", text: "signal request", source: "contract" },
        { op: "input.add", id: "O-CLOSE", kind: "observation", text: "closed with evidence", source: "verification" },
        { op: "question.add", id: "Q-OPEN", text: "Which signal?", inputId: "U-SOURCE" },
        { op: "node.add", id: "N-PLAN-B", title: "planned B" },
        { op: "node.add", id: "N-DONE-B", title: "done B", state: "done", acceptance: "accepted", evidence: "verified" },
        { op: "node.add", id: "N-BLOCK-B", title: "blocked B", state: "blocked" },
        { op: "node.add", id: "N-IP-B", title: "in progress B", state: "in_progress", acceptance: "accepted" },
        { op: "node.add", id: "N-CANCEL-B", title: "cancelled B", state: "cancelled" },
        { op: "node.add", id: "N-PLAN-A", title: "planned A" },
        { op: "node.add", id: "N-DONE-A", title: "done A", state: "done", acceptance: "accepted", evidence: "verified" },
        { op: "node.add", id: "N-BLOCK-A", title: "blocked A", state: "blocked" },
        { op: "node.add", id: "N-IP-A", title: "in progress A", state: "in_progress", acceptance: "accepted" },
        { op: "node.add", id: "N-CANCEL-A", title: "cancelled A", state: "cancelled" },
        { op: "node.add", id: "T-ROOT", title: "tree root" },
        { op: "node.add", id: "T-ACTIVE", title: "active branch", parentId: "T-ROOT", state: "blocked" },
        { op: "node.add", id: "T-ACTIVE-LEAF", title: "active leaf", parentId: "T-ACTIVE" },
        { op: "node.add", id: "T-HISTORY", title: "history branch", parentId: "T-ROOT", state: "done", acceptance: "accepted", evidence: "verified" },
        { op: "node.add", id: "T-CANCELLED", title: "cancelled branch", parentId: "T-ROOT", state: "cancelled" },
        { op: "ledger.add", id: "ISSUE-OPEN-B", kind: "issue", title: "open issue B", inputId: "U-SOURCE" },
        { op: "ledger.add", id: "ISSUE-CLOSED", kind: "issue", title: "closed issue", inputId: "U-SOURCE" },
        { op: "ledger.close", id: "ISSUE-CLOSED", inputId: "O-CLOSE", conclusion: "resolved", evidence: "verified" },
        { op: "ledger.add", id: "RISK-OPEN-A", kind: "risk", title: "open risk A", inputId: "U-SOURCE" },
      ]),
    );
  } finally {
    store.close();
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 15000,
  });
}

function parseCliSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function parseCliFailure(result) {
  assert.notEqual(result.status, 0, result.stdout);
  assert.equal(result.stdout, "");
  return JSON.parse(result.stderr).error;
}

function callMcp(name, args) {
  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  };
  const result = spawnSync(process.execPath, [mcpPath], {
    cwd: root,
    encoding: "utf8",
    input: `${JSON.stringify(request)}\n`,
    env: { ...process.env, PM_SKILL_USAGE_LOG: "0" },
    timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  const response = JSON.parse(result.stdout.trim());
  assert.equal(response.error, undefined, JSON.stringify(response));
  return response.result;
}

function ids(nodes) {
  return nodes.map(({ id }) => id);
}

function assertSummaryNode(node) {
  assert.deepEqual(Object.keys(node).sort(), ["children", "id", "parentId", "state", "title"]);
  for (const child of node.children) assertSummaryNode(child);
}

test("brief 默认仅返回有序活动节点，includeDone 追加历史，并按 limit 返回开放台账摘要", (t) => {
  const project = temporaryProject(t);
  seedSignalProject(project);
  const store = new ProjectStore(project);
  try {
    const brief = store.brief({ limit: 50 });
    assert.deepEqual(ids(brief.nodes), [
      "N-IP-A", "N-IP-B",
      "N-BLOCK-A", "N-BLOCK-B", "T-ACTIVE",
      "N-PLAN-A", "N-PLAN-B", "T-ACTIVE-LEAF", "T-ROOT",
    ]);
    assert.equal(brief.nodes.some(({ state }) => state === "done" || state === "cancelled"), false);
    assert.equal(brief.nextQuestion.id, "Q-OPEN");
    assert.equal(brief.counts.nodes, 15);
    assert.deepEqual(brief.openRecords, [
      { id: "ISSUE-OPEN-B", kind: "issue", title: "open issue B" },
      { id: "RISK-OPEN-A", kind: "risk", title: "open risk A" },
    ]);
    assert.equal(brief.truncated, false);

    const withHistory = store.brief({ limit: 50, includeDone: true });
    assert.deepEqual(ids(withHistory.nodes), [
      "N-IP-A", "N-IP-B",
      "N-BLOCK-A", "N-BLOCK-B", "T-ACTIVE",
      "N-PLAN-A", "N-PLAN-B", "T-ACTIVE-LEAF", "T-ROOT",
      "N-DONE-A", "N-DONE-B", "T-HISTORY",
      "N-CANCEL-A", "N-CANCEL-B", "T-CANCELLED",
    ]);
    assert.deepEqual(withHistory.nextQuestion, brief.nextQuestion);
    assert.deepEqual(withHistory.counts, brief.counts);

    const limited = store.brief({ limit: 1 });
    assert.deepEqual(ids(limited.nodes), ["N-IP-A"]);
    assert.deepEqual(limited.openRecords, [
      { id: "ISSUE-OPEN-B", kind: "issue", title: "open issue B" },
    ]);
    assert.equal(limited.truncated, true);
  } finally {
    store.close();
  }
});

test("brief 没有开放 issue/risk 时省略 openRecords", (t) => {
  const project = temporaryProject(t);
  const store = new ProjectStore(project);
  try {
    const brief = store.brief();
    assert.equal(Object.hasOwn(brief, "openRecords"), false);
    assert.equal(brief.nextQuestion, null);
  } finally {
    store.close();
  }
});

test("tree active 保留活动节点及完整祖先路径，summary 可与 root 组合，默认树保持完整", (t) => {
  const project = temporaryProject(t);
  seedSignalProject(project);
  const store = new ProjectStore(project);
  try {
    const original = store.tree({ rootId: "T-ROOT" });
    assert.deepEqual(ids(original[0].children), ["T-ACTIVE", "T-CANCELLED", "T-HISTORY"]);
    assert.ok(Object.hasOwn(original[0], "description"));
    assert.ok(Object.hasOwn(original[0], "acceptance"));
    assert.ok(Object.hasOwn(original[0], "questionIds"));

    const active = store.tree({ rootId: "T-ROOT", active: true });
    assert.deepEqual(ids(active), ["T-ROOT"]);
    assert.deepEqual(ids(active[0].children), ["T-ACTIVE"]);
    assert.deepEqual(ids(active[0].children[0].children), ["T-ACTIVE-LEAF"]);

    const summary = store.tree({ rootId: "T-ROOT", active: true, summary: true });
    assertSummaryNode(summary[0]);
    assert.deepEqual(summary, [
      {
        id: "T-ROOT",
        title: "tree root",
        state: "planned",
        parentId: null,
        children: [
          {
            id: "T-ACTIVE",
            title: "active branch",
            state: "blocked",
            parentId: "T-ROOT",
            children: [
              {
                id: "T-ACTIVE-LEAF",
                title: "active leaf",
                state: "planned",
                parentId: "T-ACTIVE",
                children: [],
              },
            ],
          },
        ],
      },
    ]);
    assert.deepEqual(store.tree({ rootId: "T-HISTORY", active: true }), []);
    assert.deepEqual(store.tree({ rootId: "T-ROOT" }), original);
  } finally {
    store.close();
  }
});

test("CLI、兼容 MCP、pm_call 与 Store 对 brief/tree 参数保持一致", (t) => {
  const project = temporaryProject(t);
  seedSignalProject(project);
  const store = new ProjectStore(project);
  try {
    const expectedBrief = store.brief({ limit: 4, includeDone: true });
    assert.deepEqual(
      parseCliSuccess(runCli(["brief", "--project", project, "--limit", "4", "--include-done"])),
      expectedBrief,
    );
    const legacyBrief = callMcp("pm_brief", { project, limit: 4, includeDone: true });
    assert.equal(legacyBrief.isError, false, JSON.stringify(legacyBrief));
    assert.deepEqual(legacyBrief.structuredContent, expectedBrief);
    const metaBrief = callMcp("pm_call", {
      capability: "plan.brief",
      arguments: { project, limit: 4, includeDone: true },
    });
    assert.equal(metaBrief.isError, false, JSON.stringify(metaBrief));
    assert.deepEqual(metaBrief.structuredContent, expectedBrief);

    const expectedTree = store.tree({ rootId: "T-ROOT", active: true, summary: true });
    assert.deepEqual(
      parseCliSuccess(runCli(["tree", "--project", project, "--root", "T-ROOT", "--active", "--summary"])),
      expectedTree,
    );
    const legacyTree = callMcp("pm_tree", { project, root: "T-ROOT", active: true, summary: true });
    assert.equal(legacyTree.isError, false, JSON.stringify(legacyTree));
    assert.deepEqual(legacyTree.structuredContent, expectedTree);
    const metaTree = callMcp("pm_call", {
      capability: "plan.tree",
      arguments: { project, root: "T-ROOT", active: true, summary: true },
    });
    assert.equal(metaTree.isError, false, JSON.stringify(metaTree));
    assert.deepEqual(metaTree.structuredContent, expectedTree);
  } finally {
    store.close();
  }
});

test("枚举、缺字段、MCP 与 CLI 无效参数错误均给出 allowed 或必填键", (t) => {
  const invalidMessage = (change) => {
    assert.throws(
      () => validateBatch(batch(1, [change])),
      (error) => {
        assert.equal(error?.code, "INVALID_ARGUMENT");
        assert.equal(typeof error.message, "string");
        invalidMessage.last = error.message;
        return true;
      },
    );
    return invalidMessage.last;
  };

  assert.match(
    invalidMessage({ op: "label.set", inputId: "U-1", label: "invalid", by: "agent" }),
    /allowed:.*feature.*bug.*docs.*question.*other/,
  );
  assert.match(invalidMessage({ op: "invalid-op" }), /allowed:.*input\.add/);
  assert.match(
    invalidMessage({ op: "node.add", id: "N-1", title: "invalid state", state: "invalid" }),
    /allowed:.*planned.*in_progress.*blocked.*done.*cancelled/,
  );
  assert.match(invalidMessage({ op: "node.add", id: "N-1" }), /(missing|required).*title/);

  const project = temporaryProject(t);
  const cliError = parseCliFailure(runCli(["brief", "--project", project, "--unknown-option"]));
  assert.equal(cliError.code, "INVALID_ARGUMENT");
  assert.match(cliError.message, /allowed:.*--project.*--limit.*--include-done/);

  const mcpError = callMcp("pm_call", {
    capability: "plan.brief",
    arguments: { includeDone: true },
  });
  assert.equal(mcpError.isError, true, JSON.stringify(mcpError));
  assert.equal(mcpError.structuredContent.error.code, "INVALID_ARGUMENT");
  assert.match(mcpError.structuredContent.error.message, /(missing|required).*project/);
});

test("缺值提示指出对应选项，MCP 树根参数与文档一致", async () => {
  const { run } = await import("../src/project-cli.js");
  await assert.rejects(run(["brief", "--project"]), /--project/u);
  const { readFileSync } = await import("node:fs");
  const doc = readFileSync(join(root, "docs/project-database.md"), "utf8");
  assert.match(doc, /MCP.*`root`.*`rootId`/u);
});
