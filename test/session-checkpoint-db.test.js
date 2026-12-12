import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProjectStore } from "../src/project-store.js";
import {
  readSessionCheckpoint,
  saveSessionCheckpoint,
} from "../src/session-checkpoint.js";

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-checkpoint-db-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(root, { name: "Checkpoint test", objective: "Store checkpoints" });
  return root;
}

function input(cwd, sessionId, overrides = {}) {
  return {
    cwd,
    sessionId,
    sessionFile: null,
    compactions: 5,
    reason: "limit",
    usage: { tokens: 70, contextWindow: 100, percent: 70 },
    summary: "session summary",
    lastUserMessage: "last user message",
    ...overrides,
  };
}

function document(cwd, id) {
  const store = new ProjectStore(cwd);
  try {
    return store.readDocument(id).document;
  } finally {
    store.close();
  }
}

test("database checkpoint ids use the direct and hashed forms", async (t) => {
  const cwd = project(t);
  const short = await saveSessionCheckpoint(input(cwd, "short-session"));
  assert.equal(short.location, "db");
  assert.match(short.path, /#checkpoint:short-session$/u);

  const longId = `s${"x".repeat(149)}`;
  const hashed = await saveSessionCheckpoint(input(cwd, longId));
  const digest = createHash("sha256").update(longId).digest("hex");
  assert.equal(hashed.path.endsWith(`#checkpoint:h${digest}`), true);
  assert.equal(existsSync(join(cwd, ".pm", "checkpoints")), false);
});

test("database body has ordered summary rows, bounded cells, and round-trips", async (t) => {
  const cwd = project(t);
  const saved = await saveSessionCheckpoint(input(cwd, "body-session", {
    usage: { note: `${"wide|line\n".repeat(30)}` },
    lastUserMessage: "🙂".repeat(150),
  }));
  const doc = document(cwd, "checkpoint:body-session");
  assert.ok(Array.from(doc.title).length <= 120);
  assert.match(doc.body, /^## 摘要\n/u);
  assert.match(doc.body, /\n## 会话摘要\n/u);
  assert.match(doc.body, /\n## 数据\n/u);
  const labels = [...doc.body.matchAll(/^\| (时间|会话|压缩|用量|分支|改动文件|计划|待答问题|最后用户消息) \|/gmu)]
    .map((match) => match[1]);
  assert.deepEqual(labels, [
    "时间", "会话", "压缩", "用量", "分支", "改动文件", "计划", "待答问题", "最后用户消息",
  ]);
  for (const line of doc.body.split("\n").filter((candidate) => candidate.startsWith("| "))) {
    const cells = line.slice(2, -2).split(" | ");
    assert.ok(cells.every((cell) => Array.from(cell).length <= 120));
  }
  const read = await readSessionCheckpoint(cwd, "body-session");
  assert.equal(read.location, "db");
  assert.deepEqual(read.checkpoint, saved.checkpoint);
});

test("oversized database bodies drop plan before truncating summary", async (t) => {
  const cwd = project(t);
  const saved = await saveSessionCheckpoint(input(cwd, "large-session", {
    usage: { blob: "x".repeat(970_000) },
    summary: "s".repeat(32_000),
  }));
  const doc = document(cwd, "checkpoint:large-session");
  assert.ok(Buffer.byteLength(doc.body, "utf8") <= 1_000_000);
  assert.equal(saved.checkpoint.plan, null);
  assert.ok(saved.checkpoint.summary.length < 32_000);
  assert.deepEqual((await readSessionCheckpoint(cwd, "large-session")).checkpoint, saved.checkpoint);
});

test("database save retries a stale revision and updates one document", async (t) => {
  const cwd = project(t);
  const originalApply = ProjectStore.prototype.apply;
  let stale = true;
  ProjectStore.prototype.apply = function patchedApply(batch) {
    if (stale) {
      stale = false;
      const error = new Error("synthetic stale revision");
      error.code = "STALE_REVISION";
      throw error;
    }
    return originalApply.call(this, batch);
  };
  t.after(() => {
    ProjectStore.prototype.apply = originalApply;
  });

  const first = await saveSessionCheckpoint(input(cwd, "retry-session"));
  assert.equal(first.location, "db");
  const before = document(cwd, "checkpoint:retry-session");
  const second = await saveSessionCheckpoint(input(cwd, "retry-session", { reason: "command" }));
  const after = document(cwd, "checkpoint:retry-session");
  assert.equal(after.createdRevision, before.createdRevision);
  assert.equal(after.updatedRevision, before.updatedRevision + 1);
  assert.equal((await readSessionCheckpoint(cwd, "retry-session")).checkpoint.reason, "command");
});

// Added by the main agent after P5a review round 1 (medium): another writer
// may add the same checkpoint document between our existence check and our
// write. The save must retry and end as an update, not fail.
test("a concurrent first save of the same session is retried as an update", async (t) => {
  const cwd = project(t);
  const original = ProjectStore.prototype.readDocument;
  let injected = false;
  ProjectStore.prototype.readDocument = function patched(id) {
    const result = (() => {
      try {
        return original.call(this, id);
      } catch (error) {
        if (error?.code !== "NOT_FOUND" || injected || !id.startsWith("checkpoint:")) throw error;
        injected = true;
        const other = new ProjectStore(cwd);
        try {
          other.apply({
            expectedRevision: other.info().revision,
            actor: "other-writer",
            reason: "race",
            changes: [{ op: "doc.add", id, kind: "checkpoint", title: "other", body: "other" }],
          });
        } finally {
          other.close();
        }
        throw error;
      }
    })();
    return result;
  };
  t.after(() => {
    ProjectStore.prototype.readDocument = original;
  });

  const saved = await saveSessionCheckpoint(input(cwd, "race-session"));
  assert.equal(injected, true);
  assert.equal(saved.location, "db");
  assert.match(document(cwd, "checkpoint:race-session").body, /## 摘要/u);
});

// Added after P5a review round 1 (low): the contract title format.
test("title without Git is 无Git@—", async (t) => {
  const cwd = project(t);
  await saveSessionCheckpoint(input(cwd, "nogit-session"));
  assert.equal(document(cwd, "checkpoint:nogit-session").title, "现场 · 第5次压缩 · 无Git@—");
});
