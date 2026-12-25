import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { analyzeAndApply, buildReorgPrompt } from "../src/pmp-reorg.js";
import { submit } from "../src/pmp-submit.js";
import {
  applyStagedProposals,
  createStagedProposal,
  getStagedProposal,
  listStagedProposals,
  proposalNeedsConfirmation,
  updateStagedProposal,
} from "../src/pmp-store.js";
import { ProjectStore } from "../src/project-store.js";

const ROOT = resolve(import.meta.dirname, "..");
const SUBMIT_CLI = join(ROOT, "src/pmp-submit.js");

function temporary(t, prefix = "pmp-sidecar-") {
  const path = mkdtempSync(join(tmpdir(), prefix));
  // 后台整理进程以项目目录为 cwd，退出前 Windows 删目录报 EBUSY。
  // Node 22 的 rmSync 首次 rmdir 遇 EBUSY 不重试，异步 rm 才按 maxRetries 等待。
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 10 }));
  return path;
}

function project(t, prefix) {
  const root = temporary(t, prefix);
  ProjectStore.initialize(root, { name: "旁路测试", objective: "验证独立整理并立即更新待办" });
  return root;
}

function apply(projectRoot, changes, actor = "测试写入") {
  const store = new ProjectStore(projectRoot);
  try {
    return store.apply({
      expectedRevision: store.info().revision,
      actor,
      reason: "构造旁路测试数据",
      changes,
    });
  } finally {
    store.close();
  }
}

function snapshot(projectRoot) {
  const store = new ProjectStore(projectRoot, { readOnly: true });
  try {
    return { info: store.info(), tree: store.tree(), nextQuestion: store.nextQuestion() };
  } finally {
    store.close();
  }
}

function proposal(changes, overrides = {}) {
  return {
    status: "staged",
    hasConflict: false,
    touchesActive: false,
    changes,
    ...overrides,
  };
}

function modelResult(value) {
  return { modelUsed: "mock:旁路测试", text: JSON.stringify(value) };
}

function captureSpy(id = "P-SIDECAR-1") {
  const calls = [];
  return {
    calls,
    capture: async (projectRoot, value) => {
      calls.push({ projectRoot, value });
      return { id };
    },
  };
}

test("梳理提示要求一句摘要并把原话拆成多条无状态根待办", (t) => {
  const root = project(t, "pmp-sidecar-prompt-");
  const item = createStagedProposal(root, { text: "同时增加导出和导入" });
  const prompt = buildReorgPrompt(root, item);
  assert.match(prompt, /summary/u);
  assert.match(prompt, /一句/u);
  assert.match(prompt, /一条或多条/u);
  assert.match(prompt, new RegExp(`N-${item.inputId}-1`, "u"));
  assert.match(prompt, new RegExp(`N-${item.inputId}-2`, "u"));
  assert.doesNotMatch(prompt, /"state"\s*:/u);
});

test("analyzeAndApply 将多条待办梳理后立即写入计划树", async (t) => {
  const root = project(t, "pmp-sidecar-apply-");
  const item = createStagedProposal(root, { text: "增加导出，同时补充导入" });
  const result = await analyzeAndApply(root, item.id, {
    actor: "旁路自动整理",
    runModel: async () => modelResult({
      summary: "增加导出和导入能力",
      hasConflict: false,
      touchesActive: false,
      conflictReport: "无冲突",
      changes: [
        { op: "node.add", id: `N-${item.inputId}-1`, title: "增加导出能力" },
        { op: "node.add", id: `N-${item.inputId}-2`, title: "补充导入能力" },
      ],
    }),
  });

  assert.equal(result.status, "applied");
  assert.equal(getStagedProposal(root, item.id).status, "applied");
  const roots = snapshot(root).tree;
  assert.deepEqual(roots.map(({ id }) => id), [`N-${item.inputId}-1`, `N-${item.inputId}-2`]);
  assert.deepEqual(roots.map(({ state }) => state), ["planned", "planned"]);
});

test("安全集合可自动应用，冲突、活动节点及其余变更必须确认", () => {
  for (const changes of [
    [{ op: "node.add", id: "N-1", title: "待办" }],
    [{ op: "node.add", id: "N-2", title: "待办", state: "planned" }],
    [{ op: "question.add", id: "Q-1", text: "范围是什么？" }],
    [{ op: "dependency.add", prerequisiteId: "N-1", dependentId: "N-2" }],
    [{ op: "node.update", id: "N-1", patch: { title: "新标题" } }],
  ]) assert.equal(proposalNeedsConfirmation(proposal(changes)), false, JSON.stringify(changes));

  for (const candidate of [
    proposal([{ op: "node.add", id: "N-3", title: "进行中", state: "in_progress" }]),
    proposal([{ op: "node.update", id: "N-1", patch: { state: "done" } }]),
    proposal([{ op: "fact.set", key: "scope", value: "扩大" }]),
    proposal([{ op: "question.answer", id: "Q-1", answer: "全部" }]),
    proposal([{ op: "dependency.remove", prerequisiteId: "N-1", dependentId: "N-2" }]),
    proposal([{ op: "node.add", id: "N-4", title: "待办" }], { hasConflict: true }),
    proposal([{ op: "node.add", id: "N-5", title: "待办" }], { touchesActive: true }),
  ]) assert.equal(proposalNeedsConfirmation(candidate), true, JSON.stringify(candidate));
});

test("各类须确认的变更保持 staged 且不自动改计划", async (t) => {
  const unsafeCases = [
    ["事实", { op: "fact.set", key: "release", value: "today" }],
    ["回答", { op: "question.answer", id: "Q-MISSING", answerInputId: "U-MISSING" }],
    ["删除依赖", { op: "dependency.remove", prerequisiteId: "A", dependentId: "B" }],
    ["改状态", { op: "node.update", id: "ROOT", patch: { state: "done" } }],
    ["冲突", { op: "node.add", id: "N-CONFLICT", title: "冲突待办" }, { hasConflict: true }],
    ["活动节点", { op: "node.add", id: "N-ACTIVE", title: "活动待办" }, { touchesActive: true }],
  ];
  for (const [label, change, flags = {}] of unsafeCases) {
    await t.test(label, (t) => {
      const root = project(t, `pmp-sidecar-confirm-${label}-`);
      if (label === "改状态") apply(root, [{ op: "node.add", id: "ROOT", title: "根任务" }]);
      const before = snapshot(root).tree;
      const item = createStagedProposal(root, { text: `尝试${label}` });
      updateStagedProposal(root, item.id, {
        status: "staged",
        summary: `尝试${label}`,
        hasConflict: false,
        touchesActive: false,
        changes: [change],
        ...flags,
      });
      const outcome = applyStagedProposals(root, { id: item.id, actor: "自动整理" });
      assert.equal(outcome.applied.length, 0);
      assert.equal(outcome.needsConfirmation.length, 1);
      assert.equal(getStagedProposal(root, item.id).status, "staged");
      assert.deepEqual(snapshot(root).tree, before);
    });
  }
});

test("并发写入触发 STALE_REVISION 后最多三次内重试并成功", async (t) => {
  const root = project(t, "pmp-sidecar-retry-");
  const item = createStagedProposal(root, { text: "新增重试后的待办" });
  let calls = 0;
  const result = await analyzeAndApply(root, item.id, {
    actor: "重试测试",
    runModel: async () => {
      calls += 1;
      if (calls === 1) {
        Promise.resolve().then(() => queueMicrotask(() => {
          apply(root, [{ op: "node.add", id: "CONCURRENT", title: "并发写入" }], "并发作者");
        }));
      }
      return modelResult({
        summary: "新增重试后的待办",
        hasConflict: false,
        touchesActive: false,
        changes: [{ op: "node.add", id: `N-${item.inputId}-1`, title: "重试后的待办" }],
      });
    },
  });
  assert.equal(result.status, "applied");
  assert.equal(calls, 1, "revision 重试不应重复调用独立模型");
  assert.deepEqual(snapshot(root).tree.map(({ id }) => id).sort(), ["CONCURRENT", `N-${item.inputId}-1`].sort());
});

test("模型失败不改计划且提案保留失败信息", async (t) => {
  const root = project(t, "pmp-sidecar-model-failure-");
  apply(root, [{ op: "node.add", id: "KEEP", title: "保留" }]);
  const before = snapshot(root).tree;
  const item = createStagedProposal(root, { text: "不会成功的整理" });
  const result = await analyzeAndApply(root, item.id, {
    runModel: async () => { throw new Error("合成模型失败"); },
  });
  assert.equal(result.status, "failed");
  assert.match(result.errorText, /合成模型失败/u);
  assert.deepEqual(snapshot(root).tree, before);
});

test("submit 只匹配独立 /pmp 或 $pmp 前缀", async (t) => {
  const root = project(t, "pmp-submit-match-");
  const spy = captureSpy();
  for (const prompt of ["普通提示", "/pmpx 不应匹配", "$pmpx 不应匹配", "  /pmpx  "]) {
    assert.equal(await submit({ prompt, cwd: root }, { host: "claude-code", project: root, capture: spy.capture }), null);
  }
  assert.equal(spy.calls.length, 0);
  assert.deepEqual(await submit({ prompt: "  $pmp 保存这条  ", cwd: root }, {
    host: "antigravity", project: root, capture: spy.capture,
  }), { decision: "deny", reason: "已旁路录入 P-SIDECAR-1，后台整理待办中" });
  assert.equal(spy.calls[0].value.text, "保存这条");
});

test("submit 返回成功、用法、未建档和失败四类中文消息", async (t) => {
  const root = project(t, "pmp-submit-messages-");
  const empty = await submit({ prompt: "/pmp   ", cwd: root }, { host: "claude-code", project: root, capture: captureSpy().capture });
  assert.match(empty.text, /用法/u);

  const missing = temporary(t, "pmp-submit-uninitialized-");
  const notInitialized = await submit({ prompt: "/pmp 内容", cwd: missing }, {
    host: "antigravity", project: missing, capture: captureSpy().capture,
  });
  assert.equal(notInitialized.decision, "deny");
  assert.match(notInitialized.reason, /建档|初始化/u);

  const success = await submit({ prompt: "/pmp 内容", cwd: root }, {
    host: "claude-code", project: root, capture: captureSpy("P-OK").capture,
  });
  assert.deepEqual(success, { text: "已旁路录入 P-OK，后台整理待办中" });

  const failure = await submit({ prompt: "/pmp 原话必须返回", cwd: root }, {
    host: "claude-code",
    project: root,
    capture: async () => { throw new Error("磁盘已满"); },
  });
  assert.match(failure.text, /^旁路录入失败：磁盘已满/u);
  assert.match(failure.text, /原话必须返回/u);
});

test("三宿主输出形状与 source、actor 映射正确", async (t) => {
  const root = project(t, "pmp-submit-hosts-");
  for (const [host, expectedSource] of [
    ["antigravity", "direct:user:pmp:agy"],
    ["claude-code", "direct:user:pmp:claude"],
  ]) {
    const spy = captureSpy(`P-${host}`);
    const output = await submit({ prompt: "/pmp 宿主映射", cwd: root }, { host, project: root, capture: spy.capture });
    if (host === "antigravity") assert.deepEqual(Object.keys(output).sort(), ["decision", "reason"]);
    else assert.deepEqual(Object.keys(output), ["text"]);
    assert.equal(spy.calls[0].value.source, expectedSource);
    assert.equal(typeof spy.calls[0].value.actor, "string");
  }

  const codexSpy = captureSpy("P-codex");
  const codex = await submit({ prompt: "/pmp 宿主映射", cwd: root }, {
    host: "codex", project: root, capture: codexSpy.capture,
  });
  assert.equal("decision" in codex, false);
  assert.deepEqual(Object.keys(codex).sort(), ["hookSpecificOutput", "systemMessage"]);
  assert.equal(codexSpy.calls[0].value.source, "direct:user:pmp:codex");
  assert.equal(typeof codexSpy.calls[0].value.actor, "string");
});

test("Codex 判忙覆盖空闲、忙时和无法确定，后两者绝不 block", async (t) => {
  const root = project(t, "pmp-submit-codex-state-");
  const spy = captureSpy("P-CODEX");
  const options = { host: "codex", project: root, capture: spy.capture };

  assert.equal(await submit({ prompt: "普通提示", cwd: root, session_id: "S-IDLE", turn_id: "T-1" }, options), null);
  const idle = await submit({ prompt: "/pmp 空闲录入", cwd: root, session_id: "S-IDLE", turn_id: "T-2" }, options);
  assert.deepEqual(idle, { decision: "block", reason: "已旁路录入 P-CODEX，后台整理待办中" });

  const unknownFirst = await submit({ prompt: "/pmp 首次无法确定", cwd: root, session_id: "S-BUSY", turn_id: "T-SAME" }, options);
  assert.equal("decision" in unknownFirst, false);
  const busy = await submit({ prompt: "/pmp 忙时录入", cwd: root, session_id: "S-BUSY", turn_id: "T-SAME" }, options);
  assert.equal("decision" in busy, false);
  assert.equal(busy.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(busy.hookSpecificOutput.additionalContext, /钩子.*处理/u);
  assert.match(busy.hookSpecificOutput.additionalContext, /原任务照旧/u);

  const unknown = await submit({ prompt: "/pmp 缺少会话字段", cwd: root }, options);
  assert.equal("decision" in unknown, false);
  assert.equal("systemMessage" in unknown, true);
});

test("真实子进程逐字保存危险原话且不经 shell 执行", (t) => {
  const root = project(t, "pmp-submit-process-");
  const nested = join(root, "含 空格", "nested");
  mkdirSync(nested, { recursive: true });
  const marker = join(root, "不应生成");
  const raw = `保留引号 \"' 与换行\n$(node -e \"require('fs').writeFileSync('${marker.replaceAll("\\", "\\\\")}','bad')\")`;
  const child = spawnSync(process.execPath, [SUBMIT_CLI, "--host", "antigravity"], {
    cwd: nested,
    input: JSON.stringify({ prompt: `/pmp ${raw}`, cwd: nested }),
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(child.status, 0, child.stderr);
  const output = JSON.parse(child.stdout);
  assert.equal(output.decision, "deny");
  assert.match(output.reason, /^已旁路录入 /u);
  assert.equal(existsSync(marker), false);
  const found = listStagedProposals(root, { all: true }).find(({ rawText }) => rawText === raw);
  assert.ok(found, "原话未逐字写入计划库");
  const store = new ProjectStore(root, { readOnly: true });
  try {
    assert.equal(store.input(found.inputId).text, raw);
    assert.equal(store.input(found.inputId).source, "direct:user:pmp:agy");
  } finally {
    store.close();
  }
});

test("梳理提示要求范围不明时提问，不猜测待办", (t) => {
  const root = project(t);
  const created = createStagedProposal(root, { text: "弄好一点" });
  assert.match(buildReorgPrompt(root, created), /范围未明时.*question\.add/u);
});
