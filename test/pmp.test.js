import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import piPmpExtension from "../hosts/pi/pmp-extension.js";
import { run as runAntigravityGuard } from "../hosts/antigravity/compaction-guard.js";
import { resolvePmpHeadlessModel } from "../src/pmp-reorg.js";
import { run as runPmpCli } from "../src/pmp-cli.js";
import {
  flushStagedProposalsSafe,
  pendingStagedNotice,
} from "../src/pmp-hook-helper.js";
import { reorganizeStagedProposal } from "../src/pmp-reorg.js";
import {
  applyStagedProposals,
  createStagedProposal,
  discardStagedProposal,
  getStagedProposal,
  listStagedProposals,
  updateStagedProposal,
} from "../src/pmp-store.js";
import {
  ProjectStore,
  projectDatabasePath,
} from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";

const tempDirs = [];

function createTempProject() {
  const dir = mkdtempSync(join(tmpdir(), "pmp-test-"));
  tempDirs.push(dir);
  ProjectStore.initialize(dir, {
    name: "pmp-test",
    objective: "测试 /pmp 旁路暂存与延迟生效",
  });
  const store = new ProjectStore(dir);
  try {
    const info = store.info();
    store.apply({
      expectedRevision: info.revision,
      actor: "test",
      reason: "初始化活动节点",
      changes: [
        { op: "node.add", id: "ROOT", title: "主计划" },
        {
          op: "node.add",
          id: "ACTIVE-1",
          title: "进行中任务",
          parentId: "ROOT",
          state: "in_progress",
          acceptance: "完成测试",
        },
      ],
    });
  } finally {
    store.close();
  }
  return dir;
}

function readInfo(project) {
  const store = new ProjectStore(project, { readOnly: true });
  try {
    return store.info();
  } finally {
    store.close();
  }
}

function readTree(project) {
  const store = new ProjectStore(project, { readOnly: true });
  try {
    return store.tree({ summary: true });
  } finally {
    store.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("/pmp 暂存、梳理与延迟生效", () => {
  test("capture 立即存原话且不改动现有计划树，无冲突提案在结束后自动生效", async () => {
    const project = createTempProject();
    const beforeRev = readInfo(project).revision;

    const created = createStagedProposal(project, {
      text: "补充导出 Markdown 报表功能",
    });
    assert.equal(created.status, "analyzing");
    // 原话写入使 revision +1，但计划节点树未新增节点。
    assert.equal(readInfo(project).revision, beforeRev + 1);
    const treeBefore = readTree(project);
    assert.equal(treeBefore[0].children.length, 1);

    const analyzed = await reorganizeStagedProposal(project, created.id, {
      runModel: async () => ({
        modelUsed: "mock:test-model",
        text: JSON.stringify({
          summary: "新增导出 Markdown 报表节点",
          hasConflict: false,
          touchesActive: false,
          conflictReport: "无冲突",
          changes: [
            {
              op: "node.add",
              id: "FEAT-MD",
              title: "导出 Markdown 报表",
              parentId: "ROOT",
            },
          ],
        }),
      }),
    });
    assert.equal(analyzed.status, "staged");
    assert.equal(analyzed.hasConflict, false);
    assert.equal(analyzed.touchesActive, false);

    // 生效前仍未改动节点树。
    assert.equal(readTree(project)[0].children.length, 1);

    const outcome = applyStagedProposals(project, { actor: "task-end" });
    assert.equal(outcome.applied.length, 1);
    assert.equal(outcome.needsConfirmation.length, 0);
    assert.equal(getStagedProposal(project, created.id).status, "applied");

    const treeAfter = readTree(project);
    assert.equal(treeAfter[0].children.length, 2);
  });

  test("冲突或涉及进行中节点的提案暂停等待确认，确认后才生效", async () => {
    const project = createTempProject();
    const updated = await runPmpCli(
      ["capture", "--project", project, "--text", "暂停当前任务并改做重构", "--sync"],
      {
        runModel: async () => ({
          modelUsed: "mock:conflict-model",
          text: JSON.stringify({
            summary: "与进行中任务 ACTIVE-1 冲突，需调整",
            hasConflict: true,
            touchesActive: true,
            conflictReport: "与 ACTIVE-1 目标冲突，建议先标记 ACTIVE-1 为 blocked",
            changes: [
              { op: "node.update", id: "ACTIVE-1", patch: { state: "blocked" } },
              {
                op: "node.add",
                id: "REFACTOR-1",
                title: "紧急重构",
                parentId: "ROOT",
              },
            ],
          }),
        }),
      },
    );
    assert.equal(updated.status, "conflict");
    assert.equal(updated.touchesActive, true);

    const firstApply = await runPmpCli(["apply", "--project", project]);
    assert.equal(firstApply.applied.length, 0);
    assert.equal(firstApply.needsConfirmation.length, 1);
    assert.equal(firstApply.needsConfirmation[0].id, updated.id);

    const confirmed = await runPmpCli([
      "apply",
      "--project",
      project,
      "--id",
      updated.id,
      "--confirm-conflicts",
    ]);
    assert.equal(confirmed.applied.length, 1);
    assert.equal(getStagedProposal(project, updated.id).status, "applied");
  });

  test("discard、status 与 hook helper 在有/无库时行为正确", async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "pmp-empty-"));
    tempDirs.push(emptyDir);
    assert.equal(await flushStagedProposalsSafe(emptyDir), null);
    assert.equal(await pendingStagedNotice(emptyDir), null);

    const project = createTempProject();
    const item = createStagedProposal(project, { text: "临时想法" });
    assert.match(await pendingStagedNotice(project), /检测到 1 项待生效 \/pmp 提案/);

    const discarded = discardStagedProposal(project, item.id, {
      reason: "不再需要",
    });
    assert.equal(discarded.status, "discarded");
    assert.equal(listStagedProposals(project, { all: false }).length, 0);
    assert.equal(await pendingStagedNotice(project), null);
  });

  test("pi 扩展注册 /pmp 命令与 agent_end 钩子", () => {
    const commands = new Map();
    const events = new Map();
    piPmpExtension({
      on(name, handler) {
        events.set(name, handler);
      },
      registerCommand(name, spec) {
        commands.set(name, spec);
      },
      sendMessage() {},
    });
    assert.equal(commands.has("pmp"), true);
    assert.equal(events.has("agent_end"), true);
  });

  test("resolvePmpHeadlessModel 遵循 resolveTaskModel({ project, kind }) 契约", () => {
    const project = createTempProject();
    const taskModels = {};
    for (const kind of [
      "understand",
      "design",
      "plan",
      "write",
      "test",
      "review",
      "conclude",
      "confirm",
    ]) {
      taskModels[kind] = {
        via: "pi",
        provider: "synthetic",
        model: `${kind}-model`,
        effort: "medium",
      };
    }
    const runtime = new RuntimeStore(projectDatabasePath(project));
    try {
      runtime.propose({
        schemaVersion: 3,
        hosts: ["pi"],
        compaction: { threshold: 0.7, capability: "unknown" },
        agents: {},
        taskModels,
        evolution: null,
      });
      runtime.confirm({ revision: 1, actor: "tester", evidence: "pmp test" });
    } finally {
      runtime.close();
    }
    const resolved = resolvePmpHeadlessModel(project);
    assert.equal(resolved.via, "pi");
    assert.equal(resolved.kind, "plan");
  });

  test("Antigravity SessionStart 存在待生效提案时将提示注入 systemMessage", async () => {
    const project = createTempProject();
    createStagedProposal(project, { text: "待提示的旁路需求" });
    const decision = await runAntigravityGuard(["hook", "--project", project], {
      stdinText: JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: "conv-pmp-test-1",
      }),
    });
    const text = decision?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(text, /检测到 1 项待生效 \/pmp 提案/);
  });

  test("并发 applyStagedProposals 不会对同一提案重复执行 store.apply", async () => {
    const project = createTempProject();
    const created = createStagedProposal(project, { text: "防重入提案" });
    await reorganizeStagedProposal(project, created.id, {
      runModel: async () => ({
        modelUsed: "mock:test",
        text: JSON.stringify({
          summary: "新增防重入节点",
          hasConflict: false,
          touchesActive: false,
          conflictReport: "无冲突",
          changes: [
            {
              op: "node.add",
              id: "ONCE-1",
              title: "只应用一次",
              parentId: "ROOT",
            },
          ],
        }),
      }),
    });
    const [r1, r2] = await Promise.all([
      Promise.resolve(applyStagedProposals(project, { actor: "a1" })),
      Promise.resolve(applyStagedProposals(project, { actor: "a2" })),
    ]);
    assert.equal(r1.applied.length + r2.applied.length, 1);
  });
});

test("空项目的分析示例本身可应用为根节点，能追溯本次输入", async () => {
  const project = mkdtempSync(join(tmpdir(), "pmp-empty-plan-"));
  tempDirs.push(project);
  ProjectStore.initialize(project, { name: "空项目", objective: "新增根节点" });
  const item = createStagedProposal(project, { text: "新增搜索框" });
  const proposal = await reorganizeStagedProposal(project, item.id, {
    runModel: ({ prompt }) => prompt.split("格式如下：\n")[1].split("\n规则：")[0],
  });
  assert.equal(proposal.status, "staged");
  const result = applyStagedProposals(project, { id: item.id });
  assert.equal(result.applied.length, 1);
  const store = new ProjectStore(project, { readOnly: true });
  try {
    assert.equal(store.tree()[0].inputId, item.inputId);
  } finally {
    store.close();
  }
});

for (const legacy of [false, true]) {
  test(`旁路澄清兼容节点式字段并保留原话来源（${legacy ? "已有暂存" : "新分析"}）`, async () => {
    const project = createTempProject();
    const item = createStagedProposal(project, { text: "清理" });
    const changes = [{ op: "question.add", id: "Q-CLEAN", title: "清理哪些内容？", parentId: "ROOT" }];
    const data = { summary: "澄清范围", hasConflict: false, changes };
    if (legacy) updateStagedProposal(project, item.id, { ...data, status: "staged" });
    else await reorganizeStagedProposal(project, item.id, { runModel: () => JSON.stringify(data) });
    const expected = [{ op: "question.add", id: "Q-CLEAN", text: "清理哪些内容？", inputId: item.inputId }];
    if (!legacy) assert.deepEqual(getStagedProposal(project, item.id).changes, expected);
    const result = applyStagedProposals(project, { id: item.id });
    assert.deepEqual(result.applied[0].changes, expected);
    const store = new ProjectStore(project, { readOnly: true });
    try {
      assert.equal(store.nextQuestion().inputId, item.inputId);
      assert.equal(store.nextQuestion().text, expected[0].text);
    } finally {
      store.close();
    }
  });
}

test("模型输出不符合批次契约时不进入待生效状态", async () => {
  const project = createTempProject();
  for (const change of [
    { op: "node.add", id: "MISSING-TITLE" },
    { op: "question.add", id: "Q-X", title: "不应接受额外字段", unknown: 1 },
    { op: "question.add", id: "Q-Y", text: "不应冒用来源", inputId: "OTHER" },
  ]) {
    const item = createStagedProposal(project, { text: "补充细节" });
    const result = await reorganizeStagedProposal(project, item.id, {
      runModel: () => JSON.stringify({ summary: "不合规", hasConflict: false, changes: [change] }),
    });
    assert.equal(result.status, "failed");
    assert.ok(result.errorText);
  }
  assert.deepEqual(listStagedProposals(project), []);
});
