import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { submit } from "../src/pmp-submit.js";

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-pmp-dedupe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".pm"));
  writeFileSync(join(root, ".pm", "project.sqlite"), "合成项目占位");
  return root;
}

function input(root, overrides = {}) {
  return {
    cwd: join(root, "子目录"),
    prompt: "$pmp 同一条用户原话",
    session_id: "session-1",
    turn_id: "turn-1",
    ...overrides,
  };
}

function sleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function outputText(value) {
  return [value?.text, value?.reason, value?.systemMessage].filter(Boolean).join("\n");
}

test("相同host、session、turn与原话并发提交只录入一次", async (t) => {
  const root = project(t);
  mkdirSync(join(root, "子目录"));
  let captures = 0;
  const capture = async () => {
    captures += 1;
    await sleep(80);
    return { id: "PMP-ONLY-ONE" };
  };

  const results = await Promise.all([
    submit(input(root), { host: "codex", capture }),
    submit(input(root), { host: "codex", capture }),
  ]);

  assert.equal(captures, 1);
  const duplicate = results.find((value) => outputText(value).includes("已由另一钩子录入"));
  const recorded = results.find((value) => outputText(value).includes("PMP-ONLY-ONE"));
  assert.ok(duplicate, JSON.stringify(results));
  assert.ok(recorded, JSON.stringify(results));
  assert.deepEqual(Object.keys(duplicate).sort(), Object.keys(recorded).sort(), "重复输出须保持宿主输出形状");
});

test("录入失败释放占位，同一提交可以立即重试", async (t) => {
  const root = project(t);
  let attempts = 0;
  const capture = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("合成失败");
    return { id: "PMP-RETRY" };
  };

  const failed = await submit(input(root), { host: "claude-code", project: root, capture });
  assert.match(outputText(failed), /旁路录入失败/u);
  const retried = await submit(input(root), { host: "claude-code", project: root, capture });
  assert.match(outputText(retried), /PMP-RETRY/u);
  assert.equal(attempts, 2);
});

test("占位超过10秒后相同提交可以再次录入", { timeout: 15_000 }, async (t) => {
  const root = project(t);
  let captures = 0;
  const capture = async () => ({ id: `PMP-${++captures}` });

  const first = await submit(input(root), { host: "antigravity", project: root, capture });
  assert.match(outputText(first), /PMP-1/u);
  await sleep(10_100);
  const second = await submit(input(root), { host: "antigravity", project: root, capture });
  assert.match(outputText(second), /PMP-2/u);
  assert.equal(captures, 2);
});

test("缺少session_id时不判重", async (t) => {
  const root = project(t);
  let captures = 0;
  const capture = async () => ({ id: `PMP-NO-SESSION-${++captures}` });
  const value = input(root, { session_id: undefined });

  const first = await submit(value, { host: "codex", project: root, capture });
  const second = await submit(value, { host: "codex", project: root, capture });
  assert.match(outputText(first), /PMP-NO-SESSION-1/u);
  assert.match(outputText(second), /PMP-NO-SESSION-2/u);
  assert.equal(captures, 2);
});

test("判重键包含host、turn_id与原话，任一不同都应录入", async (t) => {
  const root = project(t);
  let captures = 0;
  const capture = async () => ({ id: `PMP-KEY-${++captures}` });
  const base = input(root);
  const cases = [
    [base, "codex"],
    [{ ...base, turn_id: "turn-2" }, "codex"],
    [{ ...base, prompt: "$pmp 另一条原话" }, "codex"],
    [base, "claude-code"],
  ];
  for (const [value, host] of cases) {
    const result = await submit(value, { host, project: root, capture });
    assert.match(outputText(result), /PMP-KEY-/u);
  }
  assert.equal(captures, cases.length);
});

test("另一进程刚建占位、尚未写完时按重复处理；过期占位被并发接替时只录入一次", async (t) => {
  const root = project(t);
  mkdirSync(join(root, "子目录"));
  let captures = 0;
  const capture = async () => { captures += 1; await sleep(20); return { id: `P-${captures}` }; };
  await submit(input(root), { host: "codex", capture });
  assert.equal(captures, 1);
  const directory = join(root, ".pm", "pmp-turns");
  const claims = () => readdirSync(directory).filter((name) => name.startsWith("capture-")).map((name) => join(directory, name));
  for (const claim of claims()) writeFileSync(claim, "");
  await submit(input(root), { host: "codex", capture });
  assert.equal(captures, 1, "空占位是正在写入，不是损坏");
  for (let round = 0; round < 20; round += 1) {
    const old = new Date(Date.now() - 60_000);
    for (const claim of claims()) utimesSync(claim, old, old);
    captures = 0;
    await Promise.all(Array.from({ length: 6 }, () => submit(input(root), { host: "codex", capture })));
    assert.equal(captures, 1, `第 ${round} 轮`);
    assert.equal(claims().length, 1, "旧占位应清理");
  }
});
