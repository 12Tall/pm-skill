import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { run as runAntigravity } from "../hosts/antigravity/compaction-guard.js";
import { run as runClaude } from "../hosts/claude-code/compaction-guard.js";
import registerPiGuard from "../hosts/pi/compaction-guard.js";
import { check } from "../src/host-check-cli.js";
import {
  MANDATORY_RULES,
  renderMandatoryInjection,
} from "../src/mandatory-rules.js";
import { saveSessionCheckpoint } from "../src/session-checkpoint.js";

// 守卫（Claude Code、Antigravity）按设计拒绝Windows；依赖其hooks生成的用例在Windows上跳过。
const GUARD_UNSUPPORTED = process.platform === "win32" ? "守卫按设计不支持Windows（hooks返回UNSUPPORTED_PLATFORM）" : false;

const ROOT = resolve(import.meta.dirname, "..");
const STATE_ROOT = join(tmpdir(), `pm-mandatory-hooks-${process.pid}`);
process.env.PM_SKILL_STATE_DIR = STATE_ROOT;

function fixture(t, prefix = "pm-mandatory-hooks-") {
  const path = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function claudeInput(project, source, sessionId = "current-session") {
  return JSON.stringify({
    hook_event_name: "SessionStart",
    source,
    session_id: sessionId,
    transcript_path: join(project, "session.jsonl"),
    cwd: project,
  });
}

function writeTranscript(path, count) {
  writeFileSync(
    path,
    `${Array.from({ length: count }, (_, index) => JSON.stringify({
      conversationId: "conversation-a",
      type: "CHECKPOINT",
      status: "DONE",
      content: `summary-${index + 1}`,
    })).join("\n")}${count > 0 ? "\n" : ""}`,
  );
}

function systemMessage(payload) {
  return payload.injectSteps?.[0]?.systemMessage?.systemMessage;
}

function createPiHarness(project) {
  const handlers = new Map();
  const pi = {
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand() {},
    appendEntry() {},
    sendMessage() {},
  };
  registerPiGuard(pi);
  const ctx = {
    cwd: project,
    hasUI: false,
    sessionManager: {
      getEntries: () => [],
      getSessionId: () => "pi-session",
      getSessionFile: () => null,
      getHeader: () => null,
    },
    getContextUsage: () => null,
    ui: { setStatus() {}, notify() {} },
  };
  return { handlers, ctx };
}

test("K1 renderMandatoryInjection is deterministic, complete, and bounded", () => {
  const injection = renderMandatoryInjection();
  assert.equal(renderMandatoryInjection(), injection);
  assert.ok(injection.startsWith("pm-skill强制约定（M1–M25，必须遵守；来源 src/mandatory-rules.js）：\n"));
  for (const { id } of MANDATORY_RULES) assert.ok(injection.includes(`${id} `), id);
  assert.equal(MANDATORY_RULES.length, 25);
  assert.ok(Array.from(injection).length <= 2000);
});

test("K2 Claude SessionStart always injects and appends recovery context", async (t) => {
  const project = fixture(t);
  const injection = renderMandatoryInjection();
  for (const source of ["startup", "resume", "clear", "compact"]) {
    const result = await runClaude(["hook", "--project", project], {
      stdinText: claudeInput(project, source),
    });
    assert.equal(result.status, 0);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.ok(context.includes(injection), source);
  }

  await saveSessionCheckpoint({
    cwd: project,
    sessionId: "previous-session",
    sessionFile: null,
    compactions: 5,
    reason: "limit",
    usage: null,
    summary: "private summary",
    lastUserMessage: "private request",
  });
  const recovered = await runClaude(["hook", "--project", project], {
    stdinText: claudeInput(project, "startup"),
  });
  const recoveredContext = JSON.parse(recovered.stdout).hookSpecificOutput.additionalContext;
  assert.equal(recoveredContext.indexOf(injection), 0);
  assert.ok(recoveredContext.indexOf("上一个session已达到压缩上限") > injection.length);

  const invalid = await runClaude(["hook", "--project", project], {
    stdinText: claudeInput(project, "startup", "bad/session"),
  });
  assert.ok(JSON.parse(invalid.stdout).hookSpecificOutput.additionalContext.includes(injection));
});

test("K3 Claude matcher and host enforcement follow generated hooks", { skip: GUARD_UNSUPPORTED }, async (t) => {
  const project = fixture(t);
  const generated = JSON.parse((await runClaude(["hooks", "--project", project])).stdout);
  assert.equal(
    generated.hooks.SessionStart[0].matcher,
    "startup|resume|clear|compact",
  );
  writeJson(join(project, ".claude/settings.local.json"), generated);
  assert.equal(
    (await check({ project, host: "claude-code" })).items.find(({ id }) => id === "hook.SessionStart").status,
    "ok",
  );
  generated.hooks.SessionStart[0].matcher = "startup|clear";
  writeJson(join(project, ".claude/settings.local.json"), generated);
  assert.equal(
    (await check({ project, host: "claude-code" })).items.find(({ id }) => id === "hook.SessionStart").status,
    "different",
  );
});

test("K4 pi before_agent_start keeps exactly one mandatory section", async (t) => {
  const project = fixture(t);
  const { handlers, ctx } = createPiHarness(project);
  assert.ok(handlers.has("before_agent_start"));
  const sections = {};
  const event = {
    systemPrompt: "base prompt",
    systemPromptOptions: { sections },
  };
  for (const handler of handlers.get("before_agent_start")) {
    await handler(event, ctx);
    await handler(event, ctx);
  }
  const values = Object.values(sections);
  assert.equal(values.filter((value) => value === renderMandatoryInjection()).length, 1);
  assert.equal(Object.keys(sections).filter((key) => key === "pm_skill_mandatory_rules").length, 1);
  assert.ok(handlers.has("session_before_compact"));
  assert.ok(handlers.has("session_compact"));
});

test("K5 Antigravity injects at start and once after each new checkpoint", async (t) => {
  const project = fixture(t);
  const transcript = join(project, "conversation.jsonl");
  writeTranscript(transcript, 0);
  const baseInput = {
    conversationId: "conversation-a",
    transcriptPath: transcript,
    lastUserInput: "continue",
  };
  const started = await runAntigravity(["hook", "--project", project], {
    stdinText: JSON.stringify({ ...baseInput, hookEventName: "SessionStart" }),
  });
  assert.equal(systemMessage(started), renderMandatoryInjection());

  writeTranscript(transcript, 1);
  const first = await runAntigravity(["hook", "--project", project], {
    stdinText: JSON.stringify({ ...baseInput, hookEventName: "PreInvocation" }),
  });
  assert.equal(systemMessage(first), renderMandatoryInjection());
  assert.deepEqual(
    await runAntigravity(["hook", "--project", project], {
      stdinText: JSON.stringify({ ...baseInput, hookEventName: "PreInvocation" }),
    }),
    {},
  );

  writeTranscript(transcript, 5);
  const stopped = await runAntigravity(["hook", "--project", project], {
    stdinText: JSON.stringify({ ...baseInput, hookEventName: "PreInvocation" }),
  });
  assert.equal(stopped.terminationBehavior, "terminate");
  assert.equal(systemMessage(stopped), undefined);
});

test("K5b Antigravity generated hooks include SessionStart and PreInvocation", { skip: GUARD_UNSUPPORTED }, async (t) => {
  const project = fixture(t);
  const generated = await runAntigravity(["hooks", "--project", project]);
  assert.ok(generated["pm-compaction-limit"].SessionStart);
  assert.ok(generated["pm-compaction-limit"].PreInvocation);
});

// —— 第1轮审查（T-110c）证实的缺陷：其它扩展返回 systemPrompt 时 pi 改用 forceSystemPrompt，sections 被忽略 ——

// 按 pi 1.9.1 runner.emitBeforeAgentStart 的链式语义模拟：返回 systemPrompt 即设 forceSystemPrompt；
// 强制提示存在时最终提示只取它，sections 不再渲染。
async function runPiChain(handlers, ctx, options) {
  const render = () => (options.forceSystemPrompt !== undefined
    ? options.forceSystemPrompt
    : ["base prompt", ...Object.entries(options.sections).map(([name, text]) => `<${name}>\n${text}\n</${name}>`)].join("\n\n"));
  for (const handler of handlers) {
    const event = {
      type: "before_agent_start",
      get systemPrompt() {
        return render();
      },
      systemPromptOptions: options,
    };
    const result = await handler(event, ctx);
    if (result?.systemPrompt !== undefined) options.forceSystemPrompt = result.systemPrompt;
  }
  return render();
}

function occurrences(text, part) {
  return text.split(part).length - 1;
}

test("K7 pi 在其它扩展强制替换系统提示后仍恰含一节强制约定", async (t) => {
  const project = fixture(t);
  const { handlers, ctx } = createPiHarness(project);
  const guard = handlers.get("before_agent_start");
  const injection = renderMandatoryInjection();
  const forcing = (event) => ({ systemPrompt: "forced by another extension" });
  const appending = (event) => ({ systemPrompt: `${event.systemPrompt}\n\nextra` });

  // 强制替换在本扩展之前：两次运行（含已注入过的强制提示）都只出现一次。
  for (let run = 0; run < 2; run += 1) {
    const final = await runPiChain([forcing, ...guard, ...guard], ctx, { sections: {} });
    assert.equal(occurrences(final, injection), 1, final.slice(0, 80));
    assert.ok(final.startsWith("forced by another extension"));
  }
  // 预置 forceSystemPrompt（无其它扩展）。
  const preset = await runPiChain(guard, ctx, { sections: {}, forceSystemPrompt: "preset" });
  assert.equal(occurrences(preset, injection), 1);
  // 其它扩展在本扩展之后、基于 event.systemPrompt 追加：节已渲染进其中，只出现一次。
  const after = await runPiChain([...guard, appending], ctx, { sections: {} });
  assert.equal(occurrences(after, injection), 1);
  // 无强制提示时只改 sections、不返回 systemPrompt（保持缓存友好）。
  const options = { sections: {} };
  const plain = await runPiChain(guard, ctx, options);
  assert.equal(options.forceSystemPrompt, undefined);
  assert.equal(occurrences(plain, injection), 1);
});
