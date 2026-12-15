import test from "node:test";
import assert from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { previewDispatch } from "../src/dispatch-preview.js";
import { ensureKindExtension, applyKindChange } from "../src/kind-store.js";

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
