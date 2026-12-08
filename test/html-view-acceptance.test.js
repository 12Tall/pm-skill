import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { renderPlanHtml } from "../src/html-view.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { validateBatch, validateProject } from "../src/project-validation.js";

const GENERATED_AT = "2025-03-01T02:03:04.000Z";
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function temporaryProject(t, prefix = "pm-html-view-acceptance-") {
  const parent = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(parent, "project");
  mkdirSync(project);
  return project;
}

function validatedProjectFixture(value) {
  validateProject(value);
  return value;
}

function validatedBatchFixture(value) {
  validateBatch(value);
  return value;
}

function initialize(project, name = "Synthetic HTML project", objective = "Verify the HTML task view") {
  ProjectStore.initialize(project, validatedProjectFixture({ name, objective }));
  return new ProjectStore(project);
}

function batch(expectedRevision, changes) {
  return validatedBatchFixture({
    expectedRevision,
    actor: "html-view-acceptance-tester",
    reason: "exercise the published T-030 contract",
    changes,
  });
}

function applyNext(store, changes) {
  return store.apply(batch(store.info().revision, changes));
}

function userInput(id, text = `Synthetic user input for ${id}`) {
  return {
    op: "input.add",
    id,
    kind: "user",
    text,
    source: "synthetic HTML acceptance fixture",
  };
}

function projectNode(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Synthetic task ${id}`,
    ...overrides,
  };
}

function propose(id, nodeId, points) {
  return {
    op: "workload.propose",
    id,
    nodeId,
    points,
    rationale: `Synthetic estimate for ${nodeId}`,
  };
}

function confirm(id, inputId = "U-CONFIRM") {
  return { op: "workload.confirm", id, inputId };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function nodeCount(nodes) {
  return nodes.reduce((count, node) => count + 1 + nodeCount(node.children), 0);
}

function findNode(nodes, id) {
  for (const node of nodes) {
    if (node.id === id) return node;
    const nested = findNode(node.children, id);
    if (nested) return nested;
  }
  return null;
}

function stripEffectivePoints(nodes) {
  return nodes.map((node) => {
    const { effectivePoints, ...treeNode } = node;
    assert.ok(Object.hasOwn(node, "effectivePoints"));
    return {
      ...treeNode,
      children: stripEffectivePoints(node.children),
    };
  });
}

function decodeHtml(value) {
  return value.replace(
    /&(amp|lt|gt|quot|#39|#x[0-9a-f]+|#[0-9]+);/gi,
    (match, entity) => {
      const normalized = entity.toLowerCase();
      if (normalized === "amp") return "&";
      if (normalized === "lt") return "<";
      if (normalized === "gt") return ">";
      if (normalized === "quot") return '"';
      if (normalized === "#39") return "'";
      if (normalized.startsWith("#x")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(2), 16));
      }
      if (normalized.startsWith("#")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(1), 10));
      }
      return match;
    },
  );
}

function parseAttributes(source) {
  const attributes = Object.create(null);
  const body = source
    .replace(/^<\/?\s*[^\s/>]+/u, "")
    .replace(/\/?\s*>$/u, "");
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (const match of body.matchAll(pattern)) {
    const [, name, doubleQuoted, singleQuoted, bare] = match;
    attributes[name.toLowerCase()] = decodeHtml(
      doubleQuoted ?? singleQuoted ?? bare ?? "",
    );
  }
  return attributes;
}

function parseDocument(html) {
  const scrubbed = html
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/giu, "$1$2")
    .replace(/(<style\b[^>]*>)[\s\S]*?(<\/style>)/giu, "$1$2");
  const root = { tag: "#document", attrs: {}, children: [], parent: null };
  const stack = [root];
  const tokens = scrubbed.match(/<!--[\s\S]*?-->|<![^>]*>|<\/?[A-Za-z][^>]*>|[^<]+/gu) ?? [];

  for (const token of tokens) {
    if (token.startsWith("<!--") || /^<!/u.test(token)) continue;
    if (token.startsWith("</")) {
      const tag = token.match(/^<\/\s*([^\s>]+)/u)?.[1]?.toLowerCase();
      while (stack.length > 1) {
        const current = stack.pop();
        if (current.tag === tag) break;
      }
      continue;
    }
    if (token.startsWith("<")) {
      const tag = token.match(/^<\s*([^\s/>]+)/u)?.[1]?.toLowerCase();
      if (!tag) continue;
      const parent = stack.at(-1);
      const node = {
        tag,
        attrs: parseAttributes(token),
        children: [],
        parent,
      };
      parent.children.push(node);
      if (!VOID_ELEMENTS.has(tag) && !token.endsWith("/>")) stack.push(node);
      continue;
    }
    if (token !== "") {
      stack.at(-1).children.push({ tag: "#text", text: token, parent: stack.at(-1) });
    }
  }
  return root;
}

function descendants(root, predicate) {
  const found = [];
  const visit = (node) => {
    if (predicate(node)) found.push(node);
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return found;
}

function nodeText(node) {
  if (node.tag === "#text") return decodeHtml(node.text);
  return (node.children ?? []).map(nodeText).join("");
}

function visibleText(html) {
  return nodeText(parseDocument(html)).replace(/\s+/gu, " ").trim();
}

function inlineContent(html, tag) {
  const matches = [
    ...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "giu")),
  ];
  assert.equal(matches.length, 1, `expected one inline ${tag}`);
  return matches[0][1];
}

function sha256Source(value) {
  return `sha256-${createHash("sha256").update(value, "utf8").digest("base64")}`;
}

function render(snapshot, details = true) {
  return renderPlanHtml(snapshot, { details, generatedAt: GENERATED_AT });
}

function hasProgressBar(html) {
  const document = parseDocument(html);
  return descendants(
    document,
    (node) => node.tag === "progress" || node.attrs?.role?.toLowerCase() === "progressbar",
  ).length > 0;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function createStatusSnapshot(t) {
  const project = temporaryProject(t, "pm-html-status-");
  const store = initialize(project, "状态项目", "覆盖五种任务状态");
  try {
    applyNext(store, [
      userInput("U-CONFIRM", "Synthetic confirmation of all four active leaf estimates"),
      projectNode("STATUS-ROOT", { title: "状态根节点", category: "组合" }),
      projectNode("STATUS-DONE", {
        parentId: "STATUS-ROOT",
        title: "已完成叶子",
        category: "完成分类",
        state: "done",
        acceptance: "完成验收",
        evidence: "完成证据",
      }),
      projectNode("STATUS-IN-PROGRESS", {
        parentId: "STATUS-ROOT",
        title: "进行中叶子",
        category: "进行分类",
        state: "in_progress",
        acceptance: "进行中验收",
      }),
      projectNode("STATUS-BLOCKED", {
        parentId: "STATUS-ROOT",
        title: "受阻叶子",
        category: "受阻分类",
        state: "blocked",
      }),
      projectNode("STATUS-PLANNED", {
        parentId: "STATUS-ROOT",
        title: "计划中叶子",
        category: "计划分类",
      }),
      projectNode("STATUS-CANCELLED", {
        parentId: "STATUS-ROOT",
        title: "已取消叶子",
        category: "取消分类",
        state: "cancelled",
      }),
      propose("W-DONE", "STATUS-DONE", 1),
      confirm("W-DONE"),
      propose("W-IN-PROGRESS", "STATUS-IN-PROGRESS", 1),
      confirm("W-IN-PROGRESS"),
      propose("W-BLOCKED", "STATUS-BLOCKED", 1),
      confirm("W-BLOCKED"),
      propose("W-PLANNED", "STATUS-PLANNED", 1),
      confirm("W-PLANNED"),
    ]);
    const snapshot = store.snapshot();
    assert.equal(snapshot.progress.status, "ready");
    assert.equal(snapshot.progress.percentage, 25);
    return snapshot;
  } finally {
    store.close();
  }
}

function attack(label) {
  return `${label}-SENTINEL <b onclick=x></script></style> & **md** [x](https://x.invalid)`;
}

function createRichSnapshot(t) {
  const payloads = {
    name: attack("PROJECT-NAME"),
    objective: attack("PROJECT-OBJECTIVE"),
    title: attack("NODE-TITLE"),
    description: attack("NODE-DESCRIPTION"),
    category: attack("CATEGORY"),
    acceptance: attack("NODE-ACCEPTANCE"),
    evidence: attack("NODE-EVIDENCE"),
    questionText: attack("QUESTION-TEXT"),
  };
  assert.equal(payloads.category.length, 80, "category fixture must exercise the real maximum");
  const rawSentinel = "RAW-INPUT-MUST-NOT-LEAK";
  const factSentinel = "FACT-MUST-NOT-LEAK";
  const sourceId = "U-SOURCE-LEAK";
  const questionId = "Q-DETAIL-LEAK";
  const project = temporaryProject(t, "pm-html-rich-");
  const store = initialize(project, payloads.name, payloads.objective);
  try {
    applyNext(store, [
      userInput(sourceId, rawSentinel),
      {
        op: "fact.set",
        key: "html.hidden.fact",
        value: factSentinel,
        certainty: "confirmed",
        inputId: sourceId,
      },
      {
        op: "question.add",
        id: questionId,
        text: payloads.questionText,
        inputId: sourceId,
      },
      projectNode("RICH-ROOT", { title: "Rich root" }),
      projectNode("RICH-NODE", {
        parentId: "RICH-ROOT",
        title: payloads.title,
        description: payloads.description,
        category: payloads.category,
        state: "blocked",
        inputId: sourceId,
        acceptance: payloads.acceptance,
        evidence: payloads.evidence,
        questionIds: [questionId],
      }),
      propose("W-RICH", "RICH-NODE", 3),
      confirm("W-RICH", sourceId),
    ]);
    return {
      snapshot: store.snapshot(),
      payloads,
      rawSentinel,
      factSentinel,
      sourceId,
      questionId,
    };
  } finally {
    store.close();
  }
}

function createEmptySnapshot(t) {
  const project = temporaryProject(t, "pm-html-empty-");
  const store = initialize(project, "空项目", "没有叶子");
  try {
    return store.snapshot();
  } finally {
    store.close();
  }
}

function createConflictSnapshot(t) {
  const project = temporaryProject(t, "pm-html-conflict-");
  const store = initialize(project, "冲突项目", "取消祖先不取消后代");
  try {
    applyNext(store, [
      userInput("U-CONFIRM", "Confirm the child estimate"),
      projectNode("CONFLICT-PARENT", { title: "将被取消的父项" }),
      projectNode("CONFLICT-LEAF", {
        parentId: "CONFLICT-PARENT",
        title: "仍有效的后代",
      }),
      propose("W-CONFLICT", "CONFLICT-LEAF", 2),
      confirm("W-CONFLICT"),
    ]);
    applyNext(store, [
      {
        op: "node.update",
        id: "CONFLICT-PARENT",
        patch: { state: "cancelled" },
      },
    ]);
    const snapshot = store.snapshot();
    assert.equal(snapshot.progress.status, "scope_conflict");
    return snapshot;
  } finally {
    store.close();
  }
}

function createTreeSnapshot(t) {
  const project = temporaryProject(t, "pm-html-tree-");
  const store = initialize(project, "树项目", "检查顺序、层级和无脚本内容");
  try {
    applyNext(store, [
      userInput("U-CONFIRM", "Confirm selected tree leaf estimates"),
      projectNode("TREE-A", { title: "树根 A", category: "父项分类" }),
      projectNode("TREE-A1", {
        parentId: "TREE-A",
        title: "第一层 A1",
        category: "中间分类",
      }),
      projectNode("TREE-A1A", {
        parentId: "TREE-A1",
        title: "第二层 A1A",
        category: "中间分类",
      }),
      projectNode("TREE-A1A1", {
        parentId: "TREE-A1A",
        title: "未确认点数叶子",
        category: "叶子分类",
      }),
      projectNode("TREE-A2", {
        parentId: "TREE-A",
        title: "已完成同级叶子",
        category: "叶子分类",
        state: "done",
        acceptance: "A2 acceptance detail",
        evidence: "A2 evidence detail",
      }),
      projectNode("TREE-B", {
        title: "树根 B 叶子",
        category: "独立分类",
        description: "TREE-B description detail",
      }),
      propose("W-TREE-A2", "TREE-A2", 2),
      confirm("W-TREE-A2"),
      propose("W-TREE-B", "TREE-B", 3),
      confirm("W-TREE-B"),
    ]);
    const snapshot = store.snapshot();
    snapshot.nodes.reverse();
    const rootA = findNode(snapshot.nodes, "TREE-A");
    rootA.children.reverse();
    return snapshot;
  } finally {
    store.close();
  }
}

function enableWal(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const result = db.prepare("PRAGMA journal_mode = WAL").get();
    assert.equal(String(result.journal_mode).toLowerCase(), "wal");
  } finally {
    db.close();
  }
}

test("ProjectStore.snapshot returns the closed v1 shape, branch questions, tree-compatible nodes, and unchanged existing query results", (t) => {
  const project = temporaryProject(t, "pm-html-snapshot-shape-");
  const store = initialize(project, "Snapshot project", "One coherent published snapshot");
  try {
    applyNext(store, [
      userInput("U-CONFIRM", "Synthetic estimate confirmation and question answer"),
      { op: "input.add", id: "O-HIDDEN", kind: "observation", text: "RAW-HIDDEN-INPUT", source: "fixture" },
      { op: "fact.set", key: "hidden.fact", value: "HIDDEN-FACT-VALUE", certainty: "observed", inputId: "O-HIDDEN" },
      { op: "question.add", id: "Q-IN", text: "Question in selected branch", inputId: "U-CONFIRM" },
      { op: "question.add", id: "Q-OUT", text: "Question outside selected branch", inputId: "U-CONFIRM" },
      { op: "question.add", id: "Q-UNLINKED", text: "Unlinked open question", inputId: "U-CONFIRM" },
      { op: "question.add", id: "Q-ANSWERED", text: "Answered question", inputId: "U-CONFIRM" },
      { op: "question.answer", id: "Q-ANSWERED", answerInputId: "U-CONFIRM", decision: "answered" },
      projectNode("BRANCH-A", { title: "Branch A" }),
      projectNode("LEAF-A", { parentId: "BRANCH-A", title: "Leaf A", questionIds: ["Q-IN", "Q-ANSWERED"] }),
      projectNode("BRANCH-B", { title: "Branch B", questionIds: ["Q-OUT"] }),
      propose("W-A", "LEAF-A", 3),
      confirm("W-A"),
      propose("W-B", "BRANCH-B", 2),
      confirm("W-B"),
    ]);

    const before = {
      info: store.info(),
      tree: store.tree(),
      progress: store.progress(),
      history: store.history(),
      next: store.nextQuestion(),
    };
    const full = store.snapshot();

    assert.deepEqual(Object.keys(full).sort(), [
      "contract",
      "nodes",
      "openQuestions",
      "progress",
      "project",
      "rootId",
      "version",
    ]);
    assert.equal(full.contract, "pm.plan-snapshot");
    assert.equal(full.version, 1);
    assert.equal(full.rootId, null);
    assert.deepEqual(Object.keys(full.project).sort(), ["id", "name", "objective", "revision"]);
    assert.deepEqual(full.project, {
      id: before.info.id,
      name: before.info.name,
      objective: before.info.objective,
      revision: before.info.revision,
    });
    assert.deepEqual(stripEffectivePoints(full.nodes), before.tree);
    assert.deepEqual(full.progress, before.progress);
    assert.equal(findNode(full.nodes, "BRANCH-A").effectivePoints, null);
    assert.equal(findNode(full.nodes, "LEAF-A").effectivePoints, 3);
    assert.equal(findNode(full.nodes, "BRANCH-B").effectivePoints, 2);
    assert.deepEqual(
      full.openQuestions.map(({ id }) => id).sort(),
      ["Q-IN", "Q-OUT", "Q-UNLINKED"],
    );
    for (const question of full.openQuestions) {
      assert.deepEqual(Object.keys(question).sort(), ["id", "text"]);
    }

    const branch = store.snapshot({ rootId: "BRANCH-A" });
    assert.equal(branch.rootId, "BRANCH-A");
    assert.deepEqual(stripEffectivePoints(branch.nodes), store.tree({ rootId: "BRANCH-A" }));
    assert.deepEqual(branch.progress, store.progress({ rootId: "BRANCH-A" }));
    assert.deepEqual(branch.openQuestions, [{ id: "Q-IN", text: "Question in selected branch" }]);
    assert.throws(() => store.snapshot({ rootId: "MISSING" }), expectCode("NOT_FOUND"));

    const serialized = JSON.stringify(full);
    for (const forbidden of [
      "dbPath",
      "createdAt",
      "updatedAt",
      "RAW-HIDDEN-INPUT",
      "HIDDEN-FACT-VALUE",
      "html-view-acceptance-tester",
    ]) {
      assert.equal(serialized.includes(forbidden), false, `snapshot leaked ${forbidden}`);
    }

    assert.deepEqual(store.info(), before.info);
    assert.deepEqual(store.tree(), before.tree);
    assert.deepEqual(store.progress(), before.progress);
    assert.deepEqual(store.history(), before.history);
    assert.deepEqual(store.nextQuestion(), before.next);
  } finally {
    store.close();
  }
});

test("snapshot reads do not change database bytes, revision, history, states, progress, or directory contents", (t) => {
  const project = temporaryProject(t, "pm-html-snapshot-readonly-");
  const store = initialize(project, "Read-only snapshot", "No query side effects");
  try {
    applyNext(store, [projectNode("UNWEIGHTED", { title: "Unweighted leaf" })]);
    const dbPath = projectDatabasePath(project);
    const before = {
      bytes: readFileSync(dbPath),
      entries: readdirSync(join(project, ".pm")).sort(),
      info: store.info(),
      history: store.history(),
      tree: store.tree(),
      progress: store.progress(),
    };

    const snapshot = store.snapshot();
    assert.equal(snapshot.progress.status, "missing_weights");

    assert.deepEqual(readFileSync(dbPath), before.bytes);
    assert.deepEqual(readdirSync(join(project, ".pm")).sort(), before.entries);
    assert.deepEqual(store.info(), before.info);
    assert.deepEqual(store.history(), before.history);
    assert.deepEqual(store.tree(), before.tree);
    assert.deepEqual(store.progress(), before.progress);
  } finally {
    store.close();
  }
});

test("snapshot uses one coherent WAL read version when a writer commits between SELECT preparations", (t) => {
  const project = temporaryProject(t, "pm-html-snapshot-wal-");
  const setup = initialize(project, "WAL snapshot", "No mixed revision, tree, progress, or questions");
  applyNext(setup, [projectNode("OLD-LEAF", { title: "Old leaf" })]);
  setup.close();
  enableWal(project);

  const reader = new ProjectStore(project);
  const writer = new ProjectStore(project);
  const before = reader.snapshot();
  const originalPrepare = DatabaseSync.prototype.prepare;
  let selected = 0;
  let injected = false;
  DatabaseSync.prototype.prepare = function prepareWithConcurrentCommit(sql, ...args) {
    const text = String(sql);
    if (/^\s*SELECT\b/iu.test(text) && /pm_project_/iu.test(text)) {
      selected += 1;
      if (!injected && selected >= 2) {
        injected = true;
        DatabaseSync.prototype.prepare = originalPrepare;
        applyNext(writer, [
          userInput("U-NEW", "Concurrent question source"),
          { op: "question.add", id: "Q-NEW", text: "Concurrent open question", inputId: "U-NEW" },
          projectNode("NEW-LEAF", { title: "Concurrent leaf", questionIds: ["Q-NEW"] }),
        ]);
      }
    }
    return Reflect.apply(originalPrepare, this, [sql, ...args]);
  };

  let actual;
  try {
    actual = reader.snapshot();
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
  }
  try {
    assert.equal(injected, true, "expected a commit during snapshot reads");
    const after = writer.snapshot();
    assert.ok(
      (() => {
        try {
          assert.deepEqual(actual, before);
          return true;
        } catch {
          try {
            assert.deepEqual(actual, after);
            return true;
          } catch {
            return false;
          }
        }
      })(),
      "snapshot mixed pre-commit and post-commit data",
    );
  } finally {
    reader.close();
    writer.close();
  }
});

test("renderer distinguishes ready, missing_weights, empty, and scope_conflict without inventing percentages", (t) => {
  const ready = createStatusSnapshot(t);
  const missing = structuredClone(ready);
  const missingId = "STATUS-PLANNED";
  findNode(missing.nodes, missingId).effectivePoints = null;
  missing.progress = {
    ...missing.progress,
    status: "missing_weights",
    totalPoints: null,
    completedPoints: null,
    percentage: null,
    knownTotalPoints: 3,
    knownCompletedPoints: 1,
    missingWeightIds: [missingId],
  };
  const empty = createEmptySnapshot(t);
  const conflict = createConflictSnapshot(t);

  const readyHtml = render(ready);
  const readyText = visibleText(readyHtml);
  assert.match(readyText, /25\s*%/u);
  assert.match(readyText, /(?:1\s*点\s*\/\s*4\s*点|1\s*\/\s*4\s*点)/u);
  assert.equal(hasProgressBar(readyHtml), true);

  const missingHtml = render(missing);
  const missingText = visibleText(missingHtml);
  assert.match(missingText, /完整进度暂不可计算：1个叶子缺少确认点数/u);
  assert.doesNotMatch(missingText, /\b\d+(?:\.\d+)?\s*%/u);
  assert.equal(hasProgressBar(missingHtml), false);

  const emptyHtml = render(empty);
  assert.match(visibleText(emptyHtml), /当前范围没有纳入的叶子/u);
  assert.equal(hasProgressBar(emptyHtml), false);

  const conflictHtml = render(conflict);
  const conflictText = visibleText(conflictHtml);
  assert.match(conflictText, /范围存在冲突/u);
  assert.match(conflictText, /CONFLICT-LEAF/u);
  assert.doesNotMatch(conflictText, /\b\d+(?:\.\d+)?\s*%/u);
  assert.equal(hasProgressBar(conflictHtml), false);
});

test("status summaries use the contracted text, icons, counts, themes, colors, and no cancelled bar segment", (t) => {
  const snapshot = createStatusSnapshot(t);
  const html = render(snapshot);
  const document = parseDocument(html);
  const text = nodeText(document);
  const style = inlineContent(html, "style").toLowerCase();

  for (const [label, icon] of [
    ["已完成", "✓"],
    ["进行中", "◐"],
    ["受阻", "!"],
    ["计划中", "○"],
    ["已取消", "×"],
  ]) {
    assert.match(text, new RegExp(label, "u"));
    assert.ok(text.includes(icon), `missing icon ${icon}`);
  }

  const titles = descendants(document, (node) => node.attrs?.title !== undefined)
    .map((node) => node.attrs.title);
  for (const label of ["已完成", "进行中", "受阻", "计划中"]) {
    assert.ok(
      titles.some((title) => title.includes(label) && /\b1\b/u.test(title)),
      `missing counted bar title for ${label}`,
    );
  }
  assert.equal(
    titles.some((title) => title.includes("已取消") && /\b1\b/u.test(title)),
    false,
  );

  for (const color of [
    "#008a17",
    "#0aac23",
    "#257de0",
    "#338ced",
    "#ec4647",
    "#eb6263",
    "#b5b5b0",
    "#6b6b67",
    "#ffffff",
    "#191919",
  ]) {
    assert.ok(style.includes(color), `missing contracted color ${color}`);
  }
  assert.match(style, /prefers-color-scheme\s*:\s*dark/u);
  assert.match(style, /border(?:-style)?\s*:[^;{}]*dashed|border-style\s*:\s*dashed/u);
});

test("every free-text field is escaped, script/style endings cannot break out, controls and lone surrogates become U+FFFD, bidi text is isolated, and Markdown stays text", (t) => {
  const fixture = createRichSnapshot(t);
  const html = render(fixture.snapshot);

  assert.equal((html.match(/<script\b/giu) ?? []).length, 1);
  assert.equal((html.match(/<\/script>/giu) ?? []).length, 1);
  assert.equal((html.match(/<style\b/giu) ?? []).length, 1);
  assert.equal((html.match(/<\/style>/giu) ?? []).length, 1);

  const renderedText = visibleText(html);
  for (const [field, payload] of Object.entries(fixture.payloads)) {
    assert.equal(html.includes(payload), false, `${field} was inserted without escaping`);
    assert.ok(renderedText.includes(payload.split(" ")[0]), `${field} text disappeared`);
  }
  assert.equal(html.includes(fixture.rawSentinel), false);
  assert.equal(html.includes(fixture.factSentinel), false);
  assert.match(renderedText, /\*\*md\*\*/u);
  assert.match(renderedText, /\[x\]\(https:\/\/x\.invalid\)/u);
  const renderedDocument = parseDocument(html);
  const projectSentinels = Object.values(fixture.payloads).map((value) => value.split(" ")[0]);
  const renderedIds = new Set(
    descendants(renderedDocument, (node) => typeof node.attrs?.id === "string")
      .map((node) => node.attrs.id),
  );
  for (const anchor of descendants(renderedDocument, (node) => node.tag === "a")) {
    const href = anchor.attrs.href ?? "";
    assert.match(href, /^#[A-Za-z][A-Za-z0-9_-]*$/u, "link target is not a safe local ID");
    assert.equal(
      projectSentinels.some((sentinel) => href.includes(sentinel)),
      false,
      "project text became a link target",
    );
    assert.equal(renderedIds.has(href.slice(1)), true, "local link target is missing");
  }

  const unusual = structuredClone(fixture.snapshot);
  findNode(unusual.nodes, "RICH-NODE").title = "CTRL-A\u0001B\uD800C-😀-中文-\u202E-BIDI";
  const unusualHtml = render(unusual);
  const unusualText = visibleText(unusualHtml);
  assert.equal(unusualHtml.includes("\u0001"), false);
  assert.equal(unusualHtml.includes("\uD800"), false);
  assert.ok((unusualText.match(/�/gu) ?? []).length >= 2);
  assert.ok(unusualText.includes("😀-中文"));
  const unusualDocument = parseDocument(unusualHtml);
  const bidi = descendants(unusualDocument, (node) => node.tag === "bdi");
  assert.ok(bidi.some((node) => nodeText(node).includes("\u202E")), "bidi control was not isolated in <bdi>");

  const idPayload = "ID</script></style><img onerror=x>";
  const idVariants = [
    (candidate) => {
      candidate.project.id = idPayload;
      candidate.progress.projectId = idPayload;
    },
    (candidate) => {
      findNode(candidate.nodes, "RICH-NODE").inputId = idPayload;
    },
    (candidate) => {
      findNode(candidate.nodes, "RICH-NODE").questionIds = [idPayload];
      candidate.openQuestions[0].id = idPayload;
    },
    (candidate) => {
      const node = findNode(candidate.nodes, "RICH-NODE");
      node.id = idPayload;
      for (const key of [
        "includedLeafIds",
        "cancelledLeafIds",
        "missingWeightIds",
        "scopeConflictIds",
      ]) {
        candidate.progress[key] = candidate.progress[key].map((id) =>
          id === "RICH-NODE" ? idPayload : id,
        );
      }
    },
    (candidate) => {
      const root = findNode(candidate.nodes, "RICH-ROOT");
      root.id = idPayload;
      findNode(candidate.nodes, "RICH-NODE").parentId = idPayload;
    },
    (candidate) => {
      candidate.rootId = idPayload;
      candidate.progress.rootId = idPayload;
      findNode(candidate.nodes, "RICH-ROOT").id = idPayload;
      findNode(candidate.nodes, "RICH-NODE").parentId = idPayload;
    },
  ];
  const assertSafelyRenderedOrRejected = (operation) => {
    try {
      const candidateHtml = operation();
      assert.equal((candidateHtml.match(/<script\b/giu) ?? []).length, 1);
      assert.equal((candidateHtml.match(/<style\b/giu) ?? []).length, 1);
      assert.equal((candidateHtml.match(/<img\b/giu) ?? []).length, 0);
    } catch (error) {
      assert.equal(error?.code, "INVALID_ARGUMENT");
    }
  };
  for (const mutate of idVariants) {
    const candidate = structuredClone(fixture.snapshot);
    mutate(candidate);
    assertSafelyRenderedOrRejected(() => render(candidate));
  }
  assertSafelyRenderedOrRejected(() =>
    renderPlanHtml(fixture.snapshot, { details: true, generatedAt: idPayload }),
  );
});

test("CSP hashes match the actual fixed inline style and script, and the page has no unsafe handlers, external resources, network, storage, eval, or innerHTML", (t) => {
  const rich = createRichSnapshot(t);
  const empty = createEmptySnapshot(t);
  const richHtml = render(rich.snapshot);
  const emptyHtml = render(empty);
  const style = inlineContent(richHtml, "style");
  const script = inlineContent(richHtml, "script");

  assert.equal(style, inlineContent(emptyHtml, "style"));
  assert.equal(script, inlineContent(emptyHtml, "script"));
  for (const sentinel of Object.values(rich.payloads).map((value) => value.split(" ")[0])) {
    assert.equal(script.includes(sentinel), false, "fixed script contains project data");
  }

  const document = parseDocument(richHtml);
  const cspMeta = descendants(
    document,
    (node) => node.tag === "meta" && node.attrs["http-equiv"]?.toLowerCase() === "content-security-policy",
  );
  assert.equal(cspMeta.length, 1);
  const csp = cspMeta[0].attrs.content;
  assert.match(csp, /(?:^|;)\s*default-src\s+'none'(?:\s*;|$)/u);
  assert.ok(csp.includes(`'${sha256Source(style)}'`));
  assert.ok(csp.includes(`'${sha256Source(script)}'`));
  assert.equal(csp.includes("unsafe-inline"), false);

  for (const node of descendants(document, (candidate) => candidate.tag !== "#text")) {
    assert.equal(Object.hasOwn(node.attrs, "style"), false, "inline style attribute found");
    for (const name of Object.keys(node.attrs)) {
      assert.equal(/^on/iu.test(name), false, `inline event handler ${name} found`);
    }
  }
  assert.equal(descendants(document, (node) => ["form", "iframe", "img", "link", "object", "embed", "audio", "video", "source"].includes(node.tag)).length, 0);
  for (const anchor of descendants(document, (node) => node.tag === "a")) {
    assert.doesNotMatch(anchor.attrs.href ?? "", /^(?:https?:)?\/\//iu);
  }
  const scriptNode = descendants(document, (node) => node.tag === "script")[0];
  assert.equal(Object.hasOwn(scriptNode.attrs, "src"), false);
  assert.doesNotMatch(script, /\binnerHTML\b|\beval\s*\(|\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b|\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/iu);
});

test("details:false removes all descriptions, acceptance, evidence, source IDs, question IDs, and question text from source while retaining the task", (t) => {
  const fixture = createRichSnapshot(t);
  const withDetails = render(fixture.snapshot, true);
  const withoutDetails = render(fixture.snapshot, false);

  for (const value of [
    fixture.payloads.description,
    fixture.payloads.acceptance,
    fixture.payloads.evidence,
    fixture.sourceId,
    fixture.questionId,
    fixture.payloads.questionText,
  ]) {
    const sentinel = value.split(" ")[0];
    assert.ok(visibleText(withDetails).includes(sentinel), `details output omitted ${sentinel}`);
    assert.equal(withoutDetails.includes(sentinel), false, `no-details leaked ${sentinel}`);
  }
  assert.ok(visibleText(withoutDetails).includes("NODE-TITLE-SENTINEL"));
  assert.ok(visibleText(withoutDetails).includes("CATEGORY-SENTINEL"));
  assert.equal(inlineContent(withDetails, "script"), inlineContent(withoutDetails, "script"));
});

test("tree markup preserves order and native nesting while keeping node details separate, closed, and outside child subtrees", (t) => {
  const snapshot = createTreeSnapshot(t);
  const html = render(snapshot);
  const document = parseDocument(html);
  const text = visibleText(html);

  assert.ok(html.indexOf("树根 B 叶子") < html.indexOf("树根 A"));
  assert.ok(html.indexOf("已完成同级叶子") < html.indexOf("第一层 A1"));
  assert.match(text, /TREE-A/u);
  assert.match(text, /TREE-A1A1/u);
  assert.match(text, /父项分类/u);
  assert.match(text, /中间分类/u);
  assert.match(text, /叶子分类/u);
  assert.match(text, /独立分类/u);
  assert.match(text, /未确认/u);
  assert.match(text, /2\s*点/u);
  assert.match(text, /3\s*点/u);
  assert.match(text, /1\s*\/\s*2/u);
  assert.match(text, /A2 acceptance detail/u);
  assert.match(text, /A2 evidence detail/u);
  assert.match(text, /TREE-B description detail/u);
  assert.match(text, /无/u);
  const groupingDisclaimer = text.match(
    /(?:(?:父子|父项.{0,16}子项|父级.{0,16}子级)[\s\S]{0,400}(?:任务)?依赖|(?:任务)?依赖[\s\S]{0,400}(?:父子|父项.{0,16}子项|父级.{0,16}子级))/u,
  )?.[0];
  assert.ok(groupingDisclaimer, "missing parent/child versus dependency disclaimer");
  assert.match(
    groupingDisclaimer,
    /(?:不|非|≠|仅|只|勿|莫|避免|无关|另行|另外|另作|另设|单独|独立|显式|区别|区分|不同|分开|分离|各自|两个|两类)/u,
    "disclaimer does not distinguish grouping from task dependency",
  );

  const closestAncestor = (node, tag) => {
    let current = node?.parent ?? null;
    while (current) {
      if (current.tag === tag) return current;
      current = current.parent;
    }
    return null;
  };
  const isInside = (node, ancestor) => {
    let current = node?.parent ?? null;
    while (current) {
      if (current === ancestor) return true;
      current = current.parent;
    }
    return false;
  };
  const listItemFor = (root, id) => {
    const idPattern = new RegExp(
      `(?<![A-Za-z0-9_.:-])${escapeRegExp(id)}(?![A-Za-z0-9_.:-])`,
      "u",
    );
    const listItems = new Set(
      descendants(
        root,
        (node) => node.tag === "#text" && idPattern.test(decodeHtml(node.text)),
      )
        .map((node) => closestAncestor(node, "li"))
        .filter(Boolean),
    );
    assert.equal(listItems.size, 1, `expected one list item for ${id}`);
    return [...listItems][0];
  };
  const directSummary = (details) =>
    details.children.find((child) => child.tag === "summary") ?? null;
  const hasVisibleDetailLabel = (summary) =>
    summary?.children
      .filter((child) => child.tag === "#text")
      .map(nodeText)
      .join("")
      .replace(/\s+/gu, " ")
      .trim() === "详情";
  const ownDetailsFor = (root, id) => {
    const listItem = listItemFor(root, id);
    const controls = descendants(
      listItem,
      (node) =>
        node.tag === "details" && closestAncestor(node, "li") === listItem,
    );
    return { listItem, controls };
  };
  const detailPanelFor = (root, id) => {
    const { listItem, controls } = ownDetailsFor(root, id);
    const panels = controls.filter((details) =>
      hasVisibleDetailLabel(directSummary(details)));
    assert.equal(panels.length, 1, `expected one separate detail panel for ${id}`);
    assert.equal(
      Object.hasOwn(panels[0].attrs, "open"),
      false,
      `${id} detail panel must be closed by default`,
    );
    return { listItem, controls, panel: panels[0] };
  };

  const summaries = descendants(document, (node) => node.tag === "summary");
  const summaryFor = (id) => {
    const idPattern = new RegExp(
      `(?<![A-Za-z0-9_.:-])${escapeRegExp(id)}(?![A-Za-z0-9_.:-])`,
      "u",
    );
    const matches = summaries.filter((node) => idPattern.test(nodeText(node)));
    assert.ok(matches.length >= 1, `missing summary for ${id}`);
    return matches[0];
  };
  const detailsFor = (id) => {
    const summary = summaryFor(id);
    assert.equal(summary.parent.tag, "details");
    return summary.parent;
  };
  const rootDetails = detailsFor("TREE-A");
  const levelOneDetails = detailsFor("TREE-A1");
  const levelTwoDetails = detailsFor("TREE-A1A");
  assert.ok(Object.hasOwn(rootDetails.attrs, "open"));
  assert.ok(Object.hasOwn(levelOneDetails.attrs, "open"));
  assert.equal(Object.hasOwn(levelTwoDetails.attrs, "open"), false);

  const parentIds = ["TREE-A", "TREE-A1", "TREE-A1A"];
  const leafIds = ["TREE-A1A1", "TREE-A2", "TREE-B"];
  const detailPanels = new Map();
  for (const id of parentIds) {
    const result = detailPanelFor(document, id);
    assert.equal(result.controls.length, 2, `${id} must have tree and detail disclosures`);
    assert.notEqual(result.panel, detailsFor(id), `${id} detail panel reused the tree disclosure`);
    detailPanels.set(id, result.panel);
  }
  for (const id of leafIds) {
    const result = detailPanelFor(document, id);
    assert.equal(result.controls.length, 1, `${id} leaf must expose only its detail disclosure`);
    detailPanels.set(id, result.panel);
  }

  for (const [parentId, childIds] of [
    ["TREE-A", ["TREE-A1", "TREE-A2"]],
    ["TREE-A1", ["TREE-A1A"]],
    ["TREE-A1A", ["TREE-A1A1"]],
  ]) {
    const treeDisclosure = detailsFor(parentId);
    const detailPanel = detailPanels.get(parentId);
    for (const childId of childIds) {
      const child = listItemFor(document, childId);
      assert.equal(isInside(child, treeDisclosure), true, `${childId} is outside ${parentId}'s tree disclosure`);
      assert.equal(isInside(child, detailPanel), false, `${childId} was nested inside ${parentId}'s detail panel`);
    }
  }

  const withoutDetailsDocument = parseDocument(render(snapshot, false));
  for (const id of parentIds) {
    const { controls } = ownDetailsFor(withoutDetailsDocument, id);
    assert.equal(controls.length, 1, `${id} lost or gained a tree disclosure with details:false`);
  }
  for (const id of leafIds) {
    const { controls } = ownDetailsFor(withoutDetailsDocument, id);
    assert.equal(controls.length, 0, `${id} leaf has an empty disclosure with details:false`);
  }
  assert.equal(
    descendants(withoutDetailsDocument, (node) =>
      node.tag === "summary" && hasVisibleDetailLabel(node)).length,
    0,
    "details:false retained a detail disclosure",
  );

  for (const id of ["TREE-A", "TREE-A1", "TREE-A1A"]) {
    const summary = summaryFor(id);
    let current = summary.parent;
    let hasListItem = false;
    let hasList = false;
    while (current) {
      if (current.tag === "li") hasListItem = true;
      if (current.tag === "ul" || current.tag === "ol") hasList = true;
      current = current.parent;
    }
    assert.equal(hasListItem, true, `${id} is not in a list item`);
    assert.equal(hasList, true, `${id} is not in a native list`);
  }
});

test("static filter, accessibility, no-JavaScript, narrow-screen, and print contracts are present without relying on class names", (t) => {
  const snapshot = createStatusSnapshot(t);
  const html = render(snapshot);
  const document = parseDocument(html);
  const style = inlineContent(html, "style");
  const script = inlineContent(html, "script");
  const text = nodeText(document).replace(/\s+/gu, " ");

  const htmlNode = descendants(document, (node) => node.tag === "html")[0];
  assert.equal(htmlNode.attrs.lang, "zh-CN");
  const viewport = descendants(
    document,
    (node) => node.tag === "meta" && node.attrs.name?.toLowerCase() === "viewport",
  )[0];
  assert.match(viewport.attrs.content, /width=device-width/iu);

  const labels = descendants(document, (node) => node.tag === "label");
  const controls = descendants(
    document,
    (node) => ["input", "select", "textarea"].includes(node.tag) && node.attrs.type !== "hidden",
  );
  assert.ok(
    controls.some(
      (node) =>
        node.tag === "input" &&
        [undefined, "search", "text"].includes(node.attrs.type?.toLowerCase()),
    ),
  );
  for (const control of controls) {
    const id = control.attrs.id;
    const namedByFor = id && labels.some((label) => label.attrs.for === id);
    let ancestor = control.parent;
    let nestedInLabel = false;
    while (ancestor) {
      if (ancestor.tag === "label") nestedInLabel = true;
      ancestor = ancestor.parent;
    }
    const namedByAria = Boolean(control.attrs["aria-label"] || control.attrs["aria-labelledby"]);
    assert.ok(namedByFor || nestedInLabel || namedByAria, `unlabelled ${control.tag} control`);
  }

  const buttons = descendants(document, (node) => node.tag === "button");
  assert.ok(buttons.length >= 3);
  for (const button of buttons) {
    assert.ok(nodeText(button).trim() || button.attrs["aria-label"], "button has no accessible name");
  }
  const checkboxes = controls.filter((node) => node.attrs.type === "checkbox");
  const multiSelects = controls.filter((node) => node.tag === "select" && Object.hasOwn(node.attrs, "multiple"));
  const toggleButtons = buttons.filter((node) => Object.hasOwn(node.attrs, "aria-pressed"));
  assert.ok(multiSelects.length > 0 || checkboxes.length >= 5 || toggleButtons.length >= 5);
  assert.ok(descendants(document, (node) => node.attrs?.["aria-live"] !== undefined).length >= 1);

  assert.match(text, /搜索/u);
  assert.match(text, /状态/u);
  assert.match(text, /分类/u);
  assert.match(text, /未完成/u);
  assert.match(text, /展开/u);
  assert.match(text, /收起/u);
  assert.match(text, /清除/u);
  assert.match(text, /显示\s*\d+\s*\/\s*\d+\s*项/u);
  assert.match(text, /没有符合条件的任务/u);
  assert.match(text, /STATUS-DONE/u, "complete tree must exist before script runs");

  assert.match(style, /:focus-visible|:focus\b/iu);
  assert.match(style, /overflow-wrap\s*:\s*(?:anywhere|break-word)|word-break\s*:\s*(?:break-word|break-all)/iu);
  assert.match(style, /@media\s+print/iu);
  const printSection = style.slice(style.search(/@media\s+print/iu));
  assert.match(printSection, /details/iu);
  assert.match(printSection, /display\s*:\s*block/iu);
  assert.match(printSection, /display\s*:\s*none/iu);
  assert.match(style, /display\s*:\s*none/iu);
  assert.ok(
    /@media\s*\(\s*scripting\s*:\s*enabled\s*\)/iu.test(style) ||
      /classList|\.hidden\b|removeAttribute\s*\(\s*["']hidden["']/u.test(script),
    "filter controls have no detectable no-JavaScript hiding mechanism",
  );
});

test("renderer is deterministic and non-mutating for fixed inputs, and representative illegal inputs throw INVALID_ARGUMENT", (t) => {
  const fixture = createRichSnapshot(t);
  const snapshot = fixture.snapshot;
  const before = structuredClone(snapshot);
  const directory = temporaryProject(t, "pm-html-pure-observation-");
  const entriesBefore = readdirSync(directory);

  const first = render(snapshot);
  const second = render(structuredClone(snapshot));
  assert.equal(first, second);
  assert.deepEqual(snapshot, before);
  assert.deepEqual(readdirSync(directory), entriesBefore);
  const text = visibleText(first);
  assert.ok(text.includes(fixture.payloads.name.split(" ")[0]));
  assert.ok(text.includes(fixture.payloads.objective.split(" ")[0]));
  assert.ok(text.includes(String(snapshot.project.revision)));
  assert.match(text, /2025/u);
  assert.match(text, /只读快照/u);

  const headerSnapshot = structuredClone(snapshot);
  headerSnapshot.project.revision = 104;
  headerSnapshot.progress.revision = 104;
  const headerText = visibleText(
    renderPlanHtml(headerSnapshot, {
      details: true,
      generatedAt: "2026-12-07T05:47:00.000Z",
    }),
  );
  const headerTokens = [
    fixture.payloads.name.split(" ")[0],
    fixture.payloads.objective.split(" ")[0],
    "版本 104",
    "2026-12-07 05:47 UTC",
    "只读快照",
  ];
  let headerOffset = -1;
  for (const token of headerTokens) {
    const nextOffset = headerText.indexOf(token, headerOffset + 1);
    assert.ok(nextOffset > headerOffset, `header token is missing or out of order: ${token}`);
    headerOffset = nextOffset;
  }
  assert.equal(headerText.includes("2026-12-07T05:47"), false);
  assert.equal(headerText.includes("2026-12-07 05:47:00"), false);

  assert.throws(
    () => renderPlanHtml(snapshot, { details: "yes", generatedAt: GENERATED_AT }),
    expectCode("INVALID_ARGUMENT"),
  );
  for (const invalid of [
    null,
    {},
    { ...snapshot, contract: "wrong" },
    { ...snapshot, version: 2 },
    { ...snapshot, nodes: null },
    { ...snapshot, progress: null },
  ]) {
    assert.throws(
      () => renderPlanHtml(invalid, { details: true, generatedAt: GENERATED_AT }),
      expectCode("INVALID_ARGUMENT"),
    );
  }
});

test("renderer accepts exactly 10000 nodes and rejects 10001", { timeout: 60000 }, (t) => {
  const project = temporaryProject(t, "pm-html-limit-");
  const store = initialize(project, "Limit project", "Exercise the documented node ceiling");
  let base;
  try {
    applyNext(store, [projectNode("LIMIT-TEMPLATE")]);
    base = store.snapshot();
  } finally {
    store.close();
  }
  const template = base.nodes[0];
  const ids = Array.from({ length: 10001 }, (_, index) => `LIMIT-${String(index + 1).padStart(5, "0")}`);
  const nodes = ids.map((id) => ({
    ...structuredClone(template),
    id,
    title: id,
    parentId: null,
    children: [],
    effectivePoints: null,
  }));
  const sized = (count) => ({
    ...structuredClone(base),
    nodes: nodes.slice(0, count),
    progress: {
      ...structuredClone(base.progress),
      status: "missing_weights",
      totalPoints: null,
      completedPoints: null,
      percentage: null,
      knownTotalPoints: 0,
      knownCompletedPoints: 0,
      includedLeafIds: ids.slice(0, count),
      cancelledLeafIds: [],
      missingWeightIds: ids.slice(0, count),
      scopeConflictIds: [],
    },
  });

  const maximum = render(sized(10000), false);
  assert.ok(maximum.includes("LIMIT-00001"));
  assert.ok(maximum.includes("LIMIT-10000"));
  assert.equal(nodeCount(sized(10000).nodes), 10000);
  assert.throws(() => render(sized(10001), false), expectCode("INVALID_ARGUMENT"));
});
