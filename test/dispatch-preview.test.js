import test from "node:test";
import assert from "node:assert";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { previewDispatch } from "../src/dispatch-preview.js";
import { ensureKindExtension, applyKindChange } from "../src/kind-store.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";

test("previewDispatch provides baseline and supports single-task override without persisting", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE pm_project_meta (id INTEGER PRIMARY KEY CHECK (id = 1), project_id TEXT, name TEXT, objective TEXT, revision INTEGER, created_at TEXT, updated_at TEXT);
    CREATE TABLE pm_project_nodes (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, description TEXT, state TEXT, acceptance TEXT);
    CREATE TABLE pm_project_inputs (id TEXT PRIMARY KEY, kind TEXT, text TEXT, source TEXT);
    CREATE TABLE pm_project_node_questions (node_id TEXT, question_id TEXT, position INTEGER);
    CREATE TABLE pm_project_questions (id TEXT PRIMARY KEY, state TEXT);
    INSERT INTO pm_project_meta VALUES (1, 'proj-1', 'test', 'obj', 1, '2026-01-01', '2026-01-01');
    INSERT INTO pm_project_nodes VALUES ('T-1', NULL, 'Test Node', 'desc', 'planned', 'acceptance criteria');
    INSERT INTO pm_project_inputs VALUES ('U-1', 'user', 'hello', 'src');
  `);
  ensureKindExtension(db);
  applyKindChange(db, { op: 'kind.set', nodeId: 'T-1', kind: 'write', inputId: 'U-1' }, 1, false);

  const preview = previewDispatch(db, 'T-1');
  assert.equal(preview.node, 'T-1');
  assert.equal(preview.kind, 'write');
  assert.equal(preview.overridden, false);

  const overridden = previewDispatch(db, 'T-1', {
    override: { via: 'pi', provider: 'openai-codex', model: 'gpt-6.2-sol', effort: 'high' }
  });
  assert.equal(overridden.overridden, true);
  assert.equal(overridden.effectiveSelected.model, 'gpt-6.2-sol');
  assert.equal(overridden.effectiveSelected.effort, 'high');
  db.close();
});

test("previewDispatch resolves baseline from confirmed runtime without task and rejects invalid override", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-preview-"));
  const project = join(root, "proj");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  ProjectStore.initialize(project, { name: "Preview Test", objective: "Test baseline" });
  const dbPath = projectDatabasePath(project);
  const store = new ProjectStore(project);
  store.apply({
    expectedRevision: 1,
    actor: "tester",
    reason: "setup preview test",
    changes: [
      { op: "input.add", id: "U-1", kind: "user", text: "req", source: "cli" },
      { op: "node.add", id: "T-1", parentId: null, title: "Write task", description: "desc", acceptance: "ok" }
    ]
  });
  store.close();

  const dbForKind = new DatabaseSync(dbPath);
  ensureKindExtension(dbForKind);
  applyKindChange(dbForKind, { op: "kind.set", nodeId: "T-1", kind: "write", inputId: "U-1" }, 2, false);
  dbForKind.close();

  const rt = new RuntimeStore(dbPath);
  const cfg = {
    schemaVersion: 3,
    hosts: ["*"],
    compaction: { threshold: 0.7, capability: "unknown" },
    agents: {},
    taskModels: {
      understand: { via: "host", provider: null, model: null, effort: "high" },
      design: { via: "host", provider: null, model: null, effort: "high" },
      plan: { via: "host", provider: null, model: null, effort: "high" },
      write: { via: "pi", provider: "openai-codex", model: "gpt-5.6-sol", effort: "medium" },
      test: { via: "pi", provider: "openai-codex", model: "gpt-5.6-sol", effort: "medium" },
      review: { via: "pi", provider: "openai-codex", model: "gpt-6-astra", effort: "medium" },
      conclude: { via: "pi", provider: "openai-codex", model: "gpt-5.6-sol", effort: "medium" },
      confirm: { via: "host", provider: null, model: null, effort: "high" }
    },
    evolution: null
  };
  const proposed = rt.propose(cfg);
  rt.confirm({
    revision: proposed.revision,
    actor: "user",
    evidence: "confirmed",
  });
  rt.close();

  const db = new DatabaseSync(dbPath);
  try {
    const preview = previewDispatch(db, "T-1");
    assert.ok(preview.baselineSelected !== null);
    assert.equal(preview.baselineSelected.kind, "write");
    assert.equal(preview.effectiveSelected.via, preview.baselineSelected.via);

    assert.throws(
      () => previewDispatch(db, "T-1", { override: { via: "invalid", effort: "invalid" } }),
      (err) => err && err.code === "INVALID_ARGUMENT"
    );
  } finally {
    db.close();
  }
});
