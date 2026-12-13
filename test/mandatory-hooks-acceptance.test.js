import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// 守卫（Claude Code、Antigravity）按设计拒绝Windows；依赖其hooks生成的用例在Windows上跳过。
const GUARD_UNSUPPORTED = process.platform === "win32" ? "守卫按设计不支持Windows（hooks返回UNSUPPORTED_PLATFORM）" : false;

const fileStateDir = mkdtempSync(join(tmpdir(), "pm-mandatory-hooks-file-state-"));
process.env.PM_SKILL_STATE_DIR = fileStateDir;
after(() => rmSync(fileStateDir, { recursive: true, force: true }));

const root = resolve(import.meta.dirname, "..");
const claudeGuard = join(root, "hosts/claude-code/compaction-guard.js");
const antigravityGuard = join(root, "hosts/antigravity/compaction-guard.js");
const hostCheckCli = join(root, "src/host-check-cli.js");

const { MANDATORY_RULES, renderMandatoryInjection } = await import("../src/mandatory-rules.js");
const { default: piCompactionGuard } = await import("../hosts/pi/compaction-guard.js");

function temporaryDirectory(t, prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function runNode(script, args, { input = "", stateDir, env = {} } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    input,
    encoding: "utf8",
    shell: false,
    env: {
      ...process.env,
      PM_SKILL_STATE_DIR: stateDir ?? process.env.PM_SKILL_STATE_DIR,
      ...env,
    },
  });
}

function parseJsonOutput(result, label) {
  assert.equal(result.signal, null, `${label} 不应被信号终止：${result.stderr}`);
  assert.notEqual(result.stdout.trim(), "", `${label} 应输出 JSON：${result.stderr}`);
  return JSON.parse(result.stdout);
}

function runHook(script, project, stateDir, payload) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  const result = runNode(script, ["hook", "--project", project], { input, stateDir });
  return { result, output: result.stdout.trim() === "" ? null : JSON.parse(result.stdout) };
}

function countOccurrences(text, expected) {
  return text.split(expected).length - 1;
}

function systemMessages(output) {
  return (output?.injectSteps ?? [])
    .map((step) => step?.systemMessage?.systemMessage)
    .filter((message) => typeof message === "string");
}

function assertAntigravityKeys(output) {
  const allowed = new Set(["injectSteps", "terminationBehavior"]);
  for (const key of Object.keys(output)) {
    assert.ok(allowed.has(key), `Antigravity 输出含 protojson 未声明顶层键：${key}`);
  }
}

function checkpointLines(count) {
  return Array.from(
    { length: count },
    () => JSON.stringify({ type: "CHECKPOINT", status: "DONE" }),
  ).join("\n") + "\n";
}

function itemById(report, id) {
  const item = report.items.find((candidate) => candidate.id === id);
  assert.ok(item, `检查报告缺少 ${id}`);
  return item;
}

test("B1 K1：强制约定注入文本完整、确定且不超过 2000 码点", () => {
  const first = renderMandatoryInjection();
  const second = renderMandatoryInjection();

  assert.equal(first, second);
  assert.equal([...first].length <= 2_000, true, `实际长度：${[...first].length}`);
  assert.equal(MANDATORY_RULES.length, 25);
  for (let number = 1; number <= 25; number += 1) {
    assert.match(first, new RegExp(`(^|\\n)M${number}(?=\\s)`), `缺少 M${number}`);
  }
});

test("B2 K2：Claude Code 四类 SessionStart、恢复顺序、非法会话与非法 stdin", (t) => {
  const project = temporaryDirectory(t, "pm-claude-hooks-project-");
  const stateDir = temporaryDirectory(t, "pm-claude-hooks-state-");
  const injection = renderMandatoryInjection();

  for (const source of ["startup", "resume", "clear", "compact"]) {
    const { result, output } = runHook(claudeGuard, project, stateDir, {
      hook_event_name: "SessionStart",
      source,
      session_id: source === "resume" ? "bad/id" : `session-${source}`,
    });
    assert.equal(result.status, 0, `${source}: ${result.stderr}`);
    assert.deepEqual(Object.keys(output), ["hookSpecificOutput"]);
    assert.deepEqual(Object.keys(output.hookSpecificOutput), ["hookEventName", "additionalContext"]);
    assert.equal(output.hookSpecificOutput.hookEventName, "SessionStart");
    assert.equal(output.hookSpecificOutput.additionalContext, injection);
  }

  const transcript = join(project, "recovery.jsonl");
  writeFileSync(
    transcript,
    Array.from(
      { length: 5 },
      () => JSON.stringify({ type: "system", subtype: "compact_boundary" }),
    ).join("\n") + "\n",
  );
  const blocked = runHook(claudeGuard, project, stateDir, {
    hook_event_name: "PreCompact",
    session_id: "old-session",
    transcript_path: transcript,
  });
  assert.equal(blocked.result.status, 2);

  const startup = runHook(claudeGuard, project, stateDir, {
    hook_event_name: "SessionStart",
    source: "startup",
    session_id: "new-session",
  });
  assert.equal(startup.result.status, 0, startup.result.stderr);
  const context = startup.output.hookSpecificOutput.additionalContext;
  assert.equal(context.startsWith(injection), true);
  assert.ok(context.indexOf("上一个session已达到压缩上限") > injection.length);

  // 非法 stdin 读不出事件类型：沿用已有合同，按 PreCompact 失败关闭（退出 2）；
  // Claude Code 的 SessionStart 不会因退出 2 被阻断。
  const invalid = runHook(claudeGuard, project, stateDir, "{not-json");
  assert.equal(invalid.result.status, 2, invalid.result.stderr);
  assert.match(invalid.result.stderr, /次数读不出来/u);
});

test("B3 K3：Claude Code matcher 与 enforcement-check 新旧配置结果", { skip: GUARD_UNSUPPORTED }, (t) => {
  const stateDir = temporaryDirectory(t, "pm-claude-check-state-");
  const newProject = temporaryDirectory(t, "pm-claude-check-new-");
  const generatedResult = runNode(claudeGuard, ["hooks", "--project", newProject], { stateDir });
  assert.equal(generatedResult.status, 0, generatedResult.stderr);
  const generated = parseJsonOutput(generatedResult, "Claude hooks");
  assert.equal(generated.hooks.SessionStart[0].matcher, "startup|resume|clear|compact");

  const newSettings = join(newProject, ".claude/settings.local.json");
  mkdirSync(dirname(newSettings), { recursive: true });
  writeFileSync(newSettings, JSON.stringify(generated));
  const newCheck = runNode(
    hostCheckCli,
    ["check", "--project", newProject, "--host", "claude-code"],
    { stateDir },
  );
  assert.equal(newCheck.status, 0, newCheck.stderr);
  assert.equal(itemById(parseJsonOutput(newCheck, "新 Claude 配置检查"), "hook.SessionStart").status, "ok");

  const oldProject = temporaryDirectory(t, "pm-claude-check-old-");
  const oldSettings = join(oldProject, ".claude/settings.local.json");
  const oldGeneratedResult = runNode(claudeGuard, ["hooks", "--project", oldProject], { stateDir });
  const oldGenerated = parseJsonOutput(oldGeneratedResult, "旧 Claude hooks 基线");
  oldGenerated.hooks.SessionStart[0].matcher = "startup|clear";
  mkdirSync(dirname(oldSettings), { recursive: true });
  writeFileSync(oldSettings, JSON.stringify(oldGenerated));
  const oldCheck = runNode(
    hostCheckCli,
    ["check", "--project", oldProject, "--host", "claude-code"],
    { stateDir },
  );
  assert.equal(oldCheck.status, 0, oldCheck.stderr);
  assert.equal(
    itemById(parseJsonOutput(oldCheck, "旧 Claude 配置检查"), "hook.SessionStart").status,
    "different",
  );
});

test("B4 K4：pi before_agent_start 对 sections 异常形态回退且不重复", async () => {
  const handlers = new Map();
  const commands = new Map();
  const api = {
    on(name, handler) {
      handlers.set(name, handler);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    appendEntry() {},
    sendMessage() {},
  };
  piCompactionGuard(api);

  assert.ok(handlers.has("before_agent_start"));
  assert.ok(handlers.has("session_start"));
  assert.ok(handlers.has("session_before_compact"));
  assert.ok(handlers.has("session_compact"));
  assert.ok(commands.has("pm-checkpoint"));
  assert.ok(commands.has("pm-restore"));

  const injection = renderMandatoryInjection();
  const handler = handlers.get("before_agent_start");
  const sections = {};
  assert.equal(await handler({ systemPrompt: "base", systemPromptOptions: { sections } }), undefined);
  assert.equal(await handler({ systemPrompt: "base", systemPromptOptions: { sections } }), undefined);
  assert.deepEqual(sections, { pm_skill_mandatory_rules: injection });

  for (const systemPromptOptions of [{}, { sections: [] }, { sections: null }]) {
    const first = await handler({ systemPrompt: "base", systemPromptOptions });
    assert.equal(typeof first?.systemPrompt, "string");
    const second = await handler({ systemPrompt: first.systemPrompt, systemPromptOptions });
    assert.equal(countOccurrences(second.systemPrompt, injection), 1);
    assert.equal(second.systemPrompt.startsWith("base"), true);
  }
});

test("B5 K5：Antigravity 会话与压缩后注入、去重、损坏恢复与上限", (t) => {
  const project = temporaryDirectory(t, "pm-agy-hooks-project-");
  const stateDir = temporaryDirectory(t, "pm-agy-hooks-state-");
  const injection = renderMandatoryInjection();

  const sessionStart = runHook(antigravityGuard, project, stateDir, {
    hookEventName: "SessionStart",
    conversationId: "conversation-start",
  });
  assert.equal(sessionStart.result.status, 0, sessionStart.result.stderr);
  assert.deepEqual(Object.keys(sessionStart.output), ["injectSteps"]);
  assertAntigravityKeys(sessionStart.output);
  assert.deepEqual(systemMessages(sessionStart.output), [injection]);

  const transcript = join(project, "trajectory.jsonl");
  writeFileSync(transcript, checkpointLines(1));
  const payload = {
    hookEventName: "PreInvocation",
    conversationId: "conversation-one",
    transcriptPath: transcript,
    invocationNum: 0,
    initialNumSteps: 0,
  };
  const first = runHook(antigravityGuard, project, stateDir, payload);
  assert.equal(first.result.status, 0, first.result.stderr);
  assertAntigravityKeys(first.output);
  assert.deepEqual(systemMessages(first.output), [injection]);

  const repeated = runHook(antigravityGuard, project, stateDir, { ...payload, invocationNum: 1 });
  assert.equal(repeated.result.status, 0, repeated.result.stderr);
  assertAntigravityKeys(repeated.output);
  assert.deepEqual(systemMessages(repeated.output), []);
  assert.equal("injectSteps" in repeated.output, false);

  const stateFiles = readdirSync(stateDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name === "conversation-one.json")
    .map((entry) => join(entry.parentPath, entry.name));
  assert.equal(stateFiles.length, 1, `应定位当前对话的注入状态文件：${stateFiles.join(", ")}`);
  writeFileSync(stateFiles[0], "损坏的 JSON");
  writeFileSync(transcript, checkpointLines(2));
  const afterCorruption = runHook(antigravityGuard, project, stateDir, payload);
  assert.equal(afterCorruption.result.status, 0, afterCorruption.result.stderr);
  assertAntigravityKeys(afterCorruption.output);
  assert.deepEqual(systemMessages(afterCorruption.output), [injection]);

  const sameCheckpoint = runHook(antigravityGuard, project, stateDir, { ...payload, invocationNum: 1 });
  assert.equal(sameCheckpoint.result.status, 0, sameCheckpoint.result.stderr);
  assertAntigravityKeys(sameCheckpoint.output);
  assert.deepEqual(systemMessages(sameCheckpoint.output), []);

  writeFileSync(transcript, checkpointLines(6));
  const atLimit = runHook(antigravityGuard, project, stateDir, {
    ...payload,
    conversationId: "conversation-limit",
  });
  assert.equal(atLimit.result.status, 0, atLimit.result.stderr);
  assertAntigravityKeys(atLimit.output);
  assert.equal(atLimit.output.terminationBehavior, "terminate");
  assert.deepEqual(systemMessages(atLimit.output), []);

  const invalid = runHook(antigravityGuard, project, stateDir, "{not-json");
  assert.equal(invalid.result.status, 0, invalid.result.stderr);
  assertAntigravityKeys(invalid.output);
});

test("B5b K5：Antigravity 生成配置含 SessionStart，检查器对旧配置报 missing", { skip: GUARD_UNSUPPORTED }, (t) => {
  const project = temporaryDirectory(t, "pm-agy-hooks-project-");
  const stateDir = temporaryDirectory(t, "pm-agy-hooks-state-");
  const generatedResult = runNode(antigravityGuard, ["hooks", "--project", project], { stateDir });
  assert.equal(generatedResult.status, 0, generatedResult.stderr);
  const generated = parseJsonOutput(generatedResult, "Antigravity hooks");
  assert.ok(Array.isArray(generated["pm-compaction-limit"].SessionStart));
  assert.ok(Array.isArray(generated["pm-compaction-limit"].PreInvocation));

  const oldProject = temporaryDirectory(t, "pm-agy-hooks-old-");
  const oldConfigPath = join(oldProject, ".agents/hooks.json");
  const oldConfigResult = runNode(antigravityGuard, ["hooks", "--project", oldProject], { stateDir });
  const oldConfig = parseJsonOutput(oldConfigResult, "Antigravity 旧配置基线");
  delete oldConfig["pm-compaction-limit"].SessionStart;
  mkdirSync(dirname(oldConfigPath), { recursive: true });
  writeFileSync(oldConfigPath, JSON.stringify(oldConfig));
  const check = runNode(
    hostCheckCli,
    ["check", "--project", oldProject, "--host", "antigravity"],
    { stateDir },
  );
  assert.equal(check.status, 0, check.stderr);
  assert.equal(
    itemById(parseJsonOutput(check, "旧 Antigravity 配置检查"), "hook.SessionStart").status,
    "missing",
  );
});
