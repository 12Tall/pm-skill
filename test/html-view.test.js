import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { renderPlanHtml } from "../src/html-view.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));

function temporaryDirectory(t, prefix = "pm-html-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "html-view-test",
    reason: "create a synthetic HTML view fixture",
    changes,
  };
}

function createFixture(t, prefix = "pm-html-fixture-") {
  const project = temporaryDirectory(t, prefix);
  ProjectStore.initialize(project, {
    name: "Calm synthetic project",
    objective: "Show a clear read-only task hierarchy",
  });
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-SOURCE",
          kind: "user",
          text: "Synthetic confirmation for test estimates",
          source: "test fixture",
        },
        {
          op: "question.add",
          id: "Q-OPEN",
          text: "Which blocked option should be chosen?",
          inputId: "U-SOURCE",
        },
        {
          op: "question.add",
          id: "Q-OTHER",
          text: "Should the other branch proceed?",
          inputId: "U-SOURCE",
        },
        {
          op: "question.add",
          id: "Q-UNLINKED",
          text: "An unlinked whole-project question",
          inputId: "U-SOURCE",
        },
        {
          op: "node.add",
          id: "A-ROOT",
          title: "Primary branch",
          category: "产品",
          description: "Primary grouping node",
        },
        {
          op: "node.add",
          id: "A-GROUP",
          parentId: "A-ROOT",
          title: "Delivery group",
          category: "产品",
        },
        {
          op: "node.add",
          id: "A-DONE",
          parentId: "A-GROUP",
          title: "Finished leaf",
          category: "开发",
          state: "done",
          acceptance: "All synthetic assertions pass",
          evidence: "Synthetic evidence",
          inputId: "U-SOURCE",
        },
        {
          op: "node.add",
          id: "A-ACTIVE",
          parentId: "A-GROUP",
          title: "Active leaf",
          category: "开发",
          state: "in_progress",
          acceptance: "The active path is observable",
        },
        {
          op: "node.add",
          id: "A-BLOCK",
          parentId: "A-GROUP",
          title: "Blocked leaf",
          category: "研究",
          state: "blocked",
          description: "Wait for a synthetic answer",
          questionIds: ["Q-OPEN"],
        },
        {
          op: "node.add",
          id: "A-CANCEL",
          parentId: "A-GROUP",
          title: "Cancelled leaf",
          category: "研究",
          state: "cancelled",
        },
        {
          op: "node.add",
          id: "B-OTHER",
          title: "Other branch",
          category: "运营",
          acceptance: "Other branch acceptance",
          questionIds: ["Q-OTHER"],
        },
        {
          op: "workload.propose",
          id: "W-DONE",
          nodeId: "A-DONE",
          points: 2,
          rationale: "Synthetic done estimate",
        },
        { op: "workload.confirm", id: "W-DONE", inputId: "U-SOURCE" },
        {
          op: "workload.propose",
          id: "W-ACTIVE",
          nodeId: "A-ACTIVE",
          points: 3,
          rationale: "Synthetic active estimate",
        },
        { op: "workload.confirm", id: "W-ACTIVE", inputId: "U-SOURCE" },
        {
          op: "workload.propose",
          id: "W-BLOCK",
          nodeId: "A-BLOCK",
          points: 1,
          rationale: "Synthetic blocked estimate",
        },
        { op: "workload.confirm", id: "W-BLOCK", inputId: "U-SOURCE" },
        {
          op: "workload.propose",
          id: "W-OTHER",
          nodeId: "B-OTHER",
          points: 5,
          rationale: "Synthetic other estimate",
        },
        { op: "workload.confirm", id: "W-OTHER", inputId: "U-SOURCE" },
      ]),
    );
  } finally {
    store.close();
  }
  return project;
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 20000,
  });
}

function parseLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function assertCliFailure(result, code) {
  assert.notEqual(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.equal(payload.error.code, code);
  return payload;
}

function flatten(nodes) {
  const result = [];
  const pending = [...nodes].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    result.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      pending.push(node.children[index]);
    }
  }
  return result;
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function render(snapshot, details = true) {
  return renderPlanHtml(snapshot, {
    details,
    generatedAt: "2026-01-02T03:04:05.000Z",
  });
}

function exactKeys(value, expected) {
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort());
}

class FakeClassList {
  constructor() {
    this.values = new Set();
  }

  add(value) {
    this.values.add(value);
  }

  toggle(value, force) {
    if (force) this.values.add(value);
    else this.values.delete(value);
    return force;
  }

  contains(value) {
    return this.values.has(value);
  }
}

function fakeEventTarget(value = {}) {
  const listeners = new Map();
  return Object.assign(value, {
    addEventListener(type, listener) {
      const entries = listeners.get(type) ?? [];
      entries.push(listener);
      listeners.set(type, entries);
    },
    dispatch(type) {
      for (const listener of listeners.get(type) ?? []) {
        listener({ type, target: this });
      }
    },
  });
}

function createPageScriptHarness(script) {
  function makeDetail(values) {
    const body = {
      querySelectorAll(selector) {
        return selector === "dd"
          ? values.map((textContent) => ({ textContent }))
          : [];
      },
    };
    return {
      open: false,
      querySelector(selector) {
        return selector === ":scope > .node-own" ? body : null;
      },
    };
  }

  function makeItem({ parts, detailValues, parent, branch, anchorId }) {
    const matchLabel = { hidden: true };
    const pathLabel = { hidden: true };
    let item;
    const row = {
      id: anchorId,
      focused: false,
      scrollOptions: null,
      focus() {
        this.focused = true;
      },
      scrollIntoView(options) {
        this.scrollOptions = options;
      },
      closest(selector) {
        return selector === ".tree-item" ? item : null;
      },
      querySelector(selector) {
        if (selector === ".detail-match-label") return matchLabel;
        if (selector === ".path-only-label") return pathLabel;
        return null;
      },
      querySelectorAll(selector) {
        return selector === ".task-title, .task-id, .category"
          ? parts.map((textContent) => ({ textContent }))
          : [];
      },
    };
    const detail = makeDetail(detailValues);
    const node = {
      open: false,
      querySelector(selector) {
        if (selector === ":scope > summary.task-row") return branch ? row : null;
        if (selector === ":scope > .task-row") return branch ? null : row;
        if (selector === ":scope > details.node-detail") return detail;
        return null;
      },
    };
    item = {
      dataset: { state: "planned", categoryIndex: "0" },
      hidden: false,
      classList: new FakeClassList(),
      parentElement: {
        closest(selector) {
          return selector === ".tree-item" ? parent : null;
        },
      },
      querySelector(selector) {
        if (selector === ":scope > details.tree-node") return branch ? node : null;
        if (selector === ":scope > .leaf-node") return branch ? null : node;
        if (selector === ":scope > details.node-detail") return branch ? null : detail;
        return null;
      },
    };
    return { item, row, tree: branch ? node : null, detail, matchLabel, pathLabel };
  }

  const root = makeItem({
    parts: ["Root", "ROOT", "产品"],
    detailValues: ["root detail"],
    parent: null,
    branch: true,
    anchorId: "task-1",
  });
  const branch = makeItem({
    parts: ["Matching branch", "BRANCH", "产品"],
    detailValues: ["branch detail"],
    parent: root.item,
    branch: true,
    anchorId: "task-2",
  });
  const leaf = makeItem({
    parts: ["Leaf", "LEAF", "产品"],
    detailValues: ["needle only in details"],
    parent: branch.item,
    branch: false,
    anchorId: "task-3",
  });
  const items = [root.item, branch.item, leaf.item];
  const tree = {
    querySelectorAll(selector) {
      return selector === ".tree-item" ? items : [];
    },
  };
  const search = fakeEventTarget({
    value: "",
    focused: false,
    focus() {
      this.focused = true;
    },
  });
  const categoryOptions = [
    { value: "", textContent: "全部分类" },
    { value: "0", textContent: "产品" },
    { value: "1", textContent: "研究 <试验>" },
  ];
  const category = fakeEventTarget({
    value: "",
    querySelectorAll(selector) {
      return selector === "option" ? categoryOptions : [];
    },
  });
  const unfinished = fakeEventTarget({ checked: false });
  const statusLabels = {
    done: "已完成",
    in_progress: "进行中",
    blocked: "受阻",
    planned: "计划中",
    cancelled: "已取消",
  };
  const statusBoxes = ["done", "in_progress", "blocked", "planned", "cancelled"].map(
    (value) => fakeEventTarget({
      value,
      checked: true,
      disabled: false,
      dataset: { statusLabel: statusLabels[value] },
    }),
  );
  const count = { textContent: "" };
  const conditionPrefix = { textContent: "" };
  const conditionSearchLabel = { textContent: "" };
  const conditionSearch = { textContent: "" };
  const conditionCategoryLabel = { textContent: "" };
  const conditionCategory = { textContent: "" };
  const conditionStatus = { textContent: "" };
  const conditionParts = [
    conditionPrefix,
    conditionSearchLabel,
    conditionSearch,
    conditionCategoryLabel,
    conditionCategory,
    conditionStatus,
  ];
  const conditions = {
    hidden: true,
    get textContent() {
      return conditionParts.map((part) => part.textContent).join("");
    },
  };
  const empty = { hidden: true };
  const clear = fakeEventTarget();
  const expand = fakeEventTarget();
  const collapse = fakeEventTarget();
  const blockedLink = fakeEventTarget({ dataset: { taskTarget: "task-3" } });
  const controls = new Map([
    ["plan-tree", tree],
    ["task-search", search],
    ["category-filter", category],
    ["unfinished-filter", unfinished],
    ["filter-count", count],
    ["filter-conditions", conditions],
    ["filter-condition-prefix", conditionPrefix],
    ["filter-condition-search-label", conditionSearchLabel],
    ["filter-condition-search", conditionSearch],
    ["filter-condition-category-label", conditionCategoryLabel],
    ["filter-condition-category", conditionCategory],
    ["filter-condition-status", conditionStatus],
    ["empty-results", empty],
    ["expand-all", expand],
    ["collapse-all", collapse],
    ["task-1", root.row],
    ["task-2", branch.row],
    ["task-3", leaf.row],
  ]);
  const document = {
    documentElement: { classList: new FakeClassList() },
    getElementById(id) {
      return controls.get(id) ?? null;
    },
    querySelectorAll(selector) {
      if (selector === "[data-status-filter]") return statusBoxes;
      if (selector === "[data-clear-filters]") return [clear];
      if (selector === "[data-blocked-task-link]") return [blockedLink];
      return [];
    },
  };
  const window = fakeEventTarget();
  runInNewContext(script, { document, window });
  return {
    root,
    branch,
    leaf,
    search,
    category,
    unfinished,
    statusBoxes,
    count,
    conditions,
    clear,
    expand,
    collapse,
    blockedLink,
    window,
  };
}

test("snapshot returns one exact read-only project/tree/progress/question view", (t) => {
  const project = createFixture(t);
  const dbPath = projectDatabasePath(project);
  const beforeHash = hashFile(dbPath);
  const store = new ProjectStore(project);
  try {
    const beforeInfo = store.info();
    const beforeHistory = store.history();
    const whole = store.snapshot();
    exactKeys(whole, [
      "contract",
      "version",
      "project",
      "rootId",
      "nodes",
      "progress",
      "openQuestions",
    ]);
    assert.equal(whole.contract, "pm.plan-snapshot");
    assert.equal(whole.version, 1);
    exactKeys(whole.project, ["id", "name", "objective", "revision"]);
    assert.equal(Object.hasOwn(whole.project, "dbPath"), false);
    assert.deepEqual(
      whole.openQuestions.map(({ id }) => id),
      ["Q-OPEN", "Q-OTHER", "Q-UNLINKED"],
    );
    assert.equal(whole.progress.revision, whole.project.revision);
    assert.equal(whole.progress.status, "ready");
    assert.equal(whole.progress.totalPoints, 11);
    assert.equal(whole.progress.completedPoints, 2);
    assert.equal(whole.progress.percentage, 18.18);

    const wholeNodes = flatten(whole.nodes);
    assert.equal(wholeNodes.length, 7);
    for (const node of wholeNodes) {
      exactKeys(node, [
        "id",
        "title",
        "parentId",
        "description",
        "category",
        "state",
        "acceptance",
        "evidence",
        "inputId",
        "questionIds",
        "effectivePoints",
        "children",
      ]);
      if (node.children.length > 0) assert.equal(node.effectivePoints, null);
    }
    assert.equal(wholeNodes.find(({ id }) => id === "A-DONE").effectivePoints, 2);
    assert.equal(wholeNodes.find(({ id }) => id === "A-CANCEL").effectivePoints, null);

    const branch = store.snapshot({ rootId: "A-ROOT" });
    assert.equal(branch.rootId, "A-ROOT");
    assert.equal(branch.nodes.length, 1);
    assert.equal(flatten(branch.nodes).length, 6);
    assert.deepEqual(branch.openQuestions, [
      { id: "Q-OPEN", text: "Which blocked option should be chosen?" },
    ]);
    assert.equal(branch.progress.status, "ready");
    assert.equal(branch.progress.totalPoints, 6);
    assert.equal(branch.progress.completedPoints, 2);
    assert.equal(branch.progress.percentage, 33.33);
    assert.deepEqual(store.info(), beforeInfo);
    assert.deepEqual(store.history(), beforeHistory);
  } finally {
    store.close();
  }
  assert.equal(hashFile(dbPath), beforeHash);
});

test("snapshot uses one WAL read transaction and validates roots/options/closed state", (t) => {
  const project = temporaryDirectory(t, "pm-html-snapshot-wal-");
  ProjectStore.initialize(project, { name: "WAL", objective: "Snapshot consistency" });
  const setup = new ProjectStore(project);
  setup.apply(batch(1, [{ op: "node.add", id: "N-OLD", title: "Old node" }]));
  setup.close();
  const db = new DatabaseSync(projectDatabasePath(project));
  db.exec("PRAGMA journal_mode = WAL");
  db.close();

  const reader = new ProjectStore(project);
  const writer = new ProjectStore(project);
  const originalPrepare = DatabaseSync.prototype.prepare;
  let injected = false;
  DatabaseSync.prototype.prepare = function snapshotInjection(sql, ...args) {
    if (
      !injected &&
      /SELECT\s+id,\s*parent_id,\s*title[\s\S]*FROM pm_project_nodes/i.test(
        String(sql),
      )
    ) {
      injected = true;
      writer.apply(
        batch(2, [{ op: "node.add", id: "N-NEW", title: "Concurrent node" }]),
      );
    }
    return Reflect.apply(originalPrepare, this, [sql, ...args]);
  };
  try {
    const snapshot = reader.snapshot();
    assert.equal(injected, true);
    assert.equal(snapshot.project.revision, 2);
    assert.equal(snapshot.progress.revision, 2);
    assert.deepEqual(snapshot.nodes.map(({ id }) => id), ["N-OLD"]);
    assert.deepEqual(snapshot.progress.includedLeafIds, ["N-OLD"]);
    assert.equal(writer.info().revision, 3);
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
    reader.close();
    writer.close();
  }

  const store = new ProjectStore(project);
  assert.throws(() => store.snapshot({ rootId: "N-MISSING" }), (error) => error?.code === "NOT_FOUND");
  for (const options of [null, [], { extra: true }, { rootId: 1 }]) {
    assert.throws(() => store.snapshot(options), (error) => error?.code === "INVALID_ARGUMENT");
  }
  store.close();
  assert.throws(() => store.snapshot(), (error) => error?.code === "CLOSED");
});

test("rendered HTML is deterministic, calm, escaped, isolated, and hash-CSP protected", (t) => {
  const project = createFixture(t);
  const store = new ProjectStore(project);
  const snapshot = store.snapshot({ rootId: "A-ROOT" });
  store.close();
  snapshot.project.name = "<script>bad()</script> & project";
  snapshot.project.objective = "Objective\u0000 with bidi \u202e isolated";
  snapshot.nodes[0].title = "Root <em>text</em> \ud800";

  const first = render(snapshot);
  const second = render(snapshot);
  assert.equal(first, second);
  assert.ok(first.indexOf("<!-- pm-skill:plan-html v1 -->") < 512);
  assert.match(first, /<html lang="zh-CN">/);
  assert.equal(first.includes("<script>bad()</script>"), false);
  assert.match(first, /&lt;script&gt;bad\(\)&lt;\/script&gt; &amp; project/);
  assert.equal(first.includes("\u0000"), false);
  assert.ok(first.includes("\ufffd"));
  assert.ok(first.includes("\u202e"));
  assert.match(first, /<bdi>[^<]*\u202e[^<]*<\/bdi>/);
  assert.equal(first.includes("unsafe-inline"), false);
  assert.equal(/\sstyle\s*=/.test(first), false);
  assert.equal(/\son[a-z-]+\s*=/i.test(first), false);
  assert.equal(first.includes("<form"), false);
  assert.doesNotMatch(first, /href=["'](?:https?:)?\/\//iu);
  assert.match(first, /default-src 'none'/);

  const style = first.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  const script = first.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(style);
  assert.ok(script);
  const styleHash = createHash("sha256").update(style, "utf8").digest("base64");
  const scriptHash = createHash("sha256").update(script, "utf8").digest("base64");
  assert.ok(first.includes(`style-src 'sha256-${styleHash}'`));
  assert.ok(first.includes(`script-src 'sha256-${scriptHash}'`));
  assert.equal((first.match(/<style>/g) ?? []).length, 1);
  assert.equal((first.match(/<script>/g) ?? []).length, 1);
  assert.equal(script.includes("innerHTML"), false);
  assert.equal(script.includes("eval("), false);
  assert.equal(script.includes("fetch("), false);
  assert.equal(script.includes("localStorage"), false);

  for (const color of [
    "#008a17",
    "#257de0",
    "#ec4647",
    "#b5b5b0",
    "#0aac23",
    "#338ced",
    "#eb6263",
    "#6b6b67",
    "#ffffff",
    "#191919",
  ]) {
    assert.ok(style.includes(color), `missing required color ${color}`);
  }
  assert.match(first, /父子关系表示计划分组，不表示任务依赖/);
  assert.match(first, /<li>版本 2<\/li>/);
  assert.match(first, /生成于 <bdi>2026-01-02 03:04 UTC<\/bdi>/);
  assert.match(first, /<li>只读快照<\/li>/);
  const visibleText = first
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/\s+/gu, " ");
  const headerTokens = [
    "project",
    "Objective",
    "版本 2",
    "2026-01-02 03:04 UTC",
    "只读快照",
  ];
  let headerOffset = -1;
  for (const token of headerTokens) {
    const nextOffset = visibleText.indexOf(token, headerOffset + 1);
    assert.ok(nextOffset > headerOffset, `header token out of order: ${token}`);
    headerOffset = nextOffset;
  }
  assert.match(style, /\.filters\s*\{[\s\S]*?background:\s*var\(--surface\)/u);
  assert.doesNotMatch(style, /backdrop-filter|color-mix/iu);
  assert.match(style, /\.summary-meta\s*\{[\s\S]*?grid-template-columns:\s*96px 144px 176px/iu);
  assert.match(style, /details::details-content\s*\{[\s\S]*?display:\s*block\s*!important/iu);
  assert.match(first, /<\/span> <span class="task-id">/u);
  assert.match(first, /<\/span> <span class="summary-meta">/u);
  assert.match(first, /<\/span> <span class="category">/u);
  assert.match(first, /<\/span> <span class="node-metric">/u);
  assert.match(first, /<progress max="100" value="33.33">/);
  assert.match(first, /显示 6 \/ 6 项/);
  assert.match(first, /aria-live="polite"/);
  assert.match(first, /@media \(max-width: 560px\)/);
  assert.match(first, /@media print/);
});

test("tree source order is row, own detail, then children without CSS reordering", (t) => {
  const project = createFixture(t);
  const store = new ProjectStore(project);
  const snapshot = store.snapshot({ rootId: "A-ROOT" });
  store.close();
  const html = render(snapshot);
  const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  assert.ok(style);

  assert.equal((html.match(/class="tree-node"/g) ?? []).length, 2);
  assert.equal((html.match(/class="leaf-node"/g) ?? []).length, 4);
  assert.equal((html.match(/class="node-detail"/g) ?? []).length, 6);
  assert.equal(html.includes('<details class="node-detail" open'), false);
  assert.equal(html.includes('class="task-node"'), false);
  assert.doesNotMatch(style, /\.tree-node,\s*\.leaf-node\s*\{\s*display:\s*contents/iu);
  assert.doesNotMatch(style, /(?:^|\{|;)\s*order\s*:/imu);

  const rootStart = html.indexOf('data-node-id="A-ROOT"');
  const rootSummary = html.indexOf('<summary class="task-row" id="task-', rootStart);
  const rootSummaryEnd = html.indexOf("</summary>", rootSummary) + "</summary>".length;
  const rootDetail = html.indexOf('<details class="node-detail">', rootSummaryEnd);
  const rootDetailEnd = html.indexOf("</details>", rootDetail) + "</details>".length;
  const rootChildren = html.indexOf('<ul class="children">', rootStart);
  const rootDescription = html.indexOf("Primary grouping node", rootStart);
  assert.ok(rootStart >= 0);
  assert.ok(rootSummary >= rootStart);
  assert.equal(rootDetail, rootSummaryEnd);
  assert.ok(rootDescription > rootDetail && rootDescription < rootDetailEnd);
  assert.equal(rootChildren, rootDetailEnd);

  const leafStart = html.indexOf('data-node-id="A-DONE"');
  const leafDetail = html.indexOf('<details class="node-detail">', leafStart);
  const leafHtml = html.slice(leafStart, leafDetail);
  assert.match(leafHtml, /<div class="leaf-node"><div class="task-row" id="task-\d+" tabindex="-1">/u);
  assert.ok(leafDetail > leafStart);
  assert.equal(html.slice(leafDetail - "</div></div>".length, leafDetail), "</div></div>");
  assert.equal(leafHtml.includes('class="tree-node"'), false);
  assert.match(html, /A-CANCEL[\s\S]*?点数未确认/u);
});

test("T-059 renders contextual detail names, actionable overview links, and larger bordered detail controls", (t) => {
  const project = createFixture(t);
  const store = new ProjectStore(project);
  const snapshot = store.snapshot({ rootId: "A-ROOT" });
  store.close();

  const named = structuredClone(snapshot);
  named.nodes[0].title = "Primary <unsafe> branch";
  const html = render(named);
  const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  assert.ok(style);
  assert.match(
    html,
    /<summary>详情<span class="visually-hidden">：<bdi>Primary &lt;unsafe&gt; branch<\/bdi>（<bdi>A-ROOT<\/bdi>）<\/span><\/summary>/u,
  );
  assert.doesNotMatch(html, /<summary[^>]*\baria-label=/u);
  assert.match(style, /\.node-detail\s*>\s*summary\s*\{[\s\S]*?min-height:\s*24px/iu);
  assert.match(style, /\.node-detail\s*>\s*summary\s*\{[\s\S]*?border:\s*1px solid var\(--line-strong\)/iu);
  assert.match(style, /\.node-detail\s*>\s*summary\s*\{[\s\S]*?color:\s*var\(--text\)/iu);
  assert.match(style, /@media \(max-width: 560px\)[\s\S]*?\.node-detail\s*>\s*summary\s*\{[\s\S]*?min-height:\s*32px/iu);

  assert.match(html, /<h2 id="attention-heading">需要处理<\/h2>/u);
  assert.match(html, /受阻任务 1/u);
  assert.match(html, /待答问题 1/u);
  const blockedLink = /href="#(task-\d+)" data-blocked-task-link data-task-target="\1"/u.exec(html);
  assert.ok(blockedLink);
  assert.match(
    html,
    new RegExp(`class="task-row" id="${blockedLink[1]}" tabindex="-1"[^>]*>[\\s\\S]*?A-BLOCK`, "u"),
  );
  const attention = html.slice(
    html.indexOf('<section class="card attention-card"'),
    html.indexOf("</section>", html.indexOf('<section class="card attention-card"')) + "</section>".length,
  );
  assert.equal(attention.includes("Which blocked option should be chosen?"), false);

  const withoutDetails = render(snapshot, false);
  assert.match(withoutDetails, /受阻任务 1/u);
  assert.equal(withoutDetails.includes("待答问题 1"), false);
  assert.equal(withoutDetails.includes("Which blocked option should be chosen?"), false);

  const allBlocked = structuredClone(snapshot);
  for (const node of flatten(allBlocked.nodes)) node.state = "blocked";
  const allBlockedHtml = render(allBlocked);
  const allBlockedAttention = allBlockedHtml.slice(
    allBlockedHtml.indexOf('<section class="card attention-card"'),
    allBlockedHtml.indexOf("</section>", allBlockedHtml.indexOf('<section class="card attention-card"')) + "</section>".length,
  );
  assert.match(allBlockedAttention, /受阻任务 6/u);
  assert.match(allBlockedAttention, /另有 1 个，用状态筛选查看/u);
  const blockedTreeOrder = flatten(snapshot.nodes).map(({ title }) => title);
  const listedTitles = blockedTreeOrder.slice(0, 5);
  let offset = -1;
  for (const title of listedTitles) {
    const next = allBlockedAttention.indexOf(title, offset + 1);
    assert.ok(next > offset, `blocked task order is wrong for ${title}`);
    offset = next;
  }
  assert.equal(allBlockedAttention.includes(blockedTreeOrder[5]), false);

  const quiet = structuredClone(snapshot);
  for (const node of flatten(quiet.nodes)) node.state = "planned";
  quiet.openQuestions = [];
  assert.equal(render(quiet).includes('class="card attention-card"'), false);
});

test("T-060 names group controls and reports current filter conditions safely and in order", (t) => {
  const project = createFixture(t);
  const store = new ProjectStore(project);
  const snapshot = store.snapshot({ rootId: "A-ROOT" });
  store.close();
  const html = render(snapshot);
  const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(style);
  assert.ok(script);

  assert.match(html, /<button id="expand-all" type="button">展开全部分组<\/button>/u);
  assert.match(html, /<button id="collapse-all" type="button">收起全部分组<\/button>/u);
  assert.equal(html.includes(">全部展开</button>"), false);
  assert.equal(html.includes(">全部收起</button>"), false);
  assert.match(
    html,
    /<span id="filter-count" aria-live="polite">显示 6 \/ 6 项<\/span><span id="filter-conditions" class="filter-conditions" hidden><span id="filter-condition-prefix"><\/span>/u,
  );
  assert.match(html, /<bdi id="filter-condition-search"><\/bdi>/u);
  assert.match(html, /<bdi id="filter-condition-category"><\/bdi>/u);
  const conditionElement = /<span id="filter-conditions"([^>]*)>/u.exec(html);
  assert.ok(conditionElement);
  assert.equal(conditionElement[1].includes("aria-live"), false);
  assert.match(style, /\.filter-summary\s*\{[\s\S]*?flex-wrap:\s*wrap/iu);
  assert.match(style, /\.filter-conditions\s*\{[\s\S]*?overflow-wrap:\s*anywhere/iu);
  const printStyle = style.slice(style.indexOf("@media print"));
  assert.match(
    printStyle,
    /\.filters\s*,\s*\.filter-summary\s*,\s*\.empty-results\s*\{[^}]*display:\s*none\s*!important/iu,
  );

  const page = createPageScriptHarness(script);
  assert.equal(page.count.textContent, "显示 3 / 3 项");
  assert.equal(page.conditions.textContent, "");
  assert.equal(page.conditions.hidden, true);

  page.search.value = "  MiXeD <needle>  ";
  page.search.dispatch("input");
  assert.equal(page.conditions.textContent, "当前条件：搜索：MiXeD <needle>");
  assert.equal(page.conditions.hidden, false);

  page.category.value = "1";
  page.category.dispatch("change");
  assert.equal(
    page.conditions.textContent,
    "当前条件：搜索：MiXeD <needle>；分类：研究 <试验>",
  );

  const blocked = page.statusBoxes.find((box) => box.value === "blocked");
  blocked.checked = false;
  blocked.dispatch("change");
  assert.equal(
    page.conditions.textContent,
    "当前条件：搜索：MiXeD <needle>；分类：研究 <试验>；状态：已完成、进行中、计划中、已取消",
  );

  page.clear.dispatch("click");
  assert.equal(page.conditions.textContent, "");
  assert.equal(page.conditions.hidden, true);

  page.unfinished.checked = true;
  page.unfinished.dispatch("change");
  assert.equal(page.conditions.textContent, "当前条件：状态：仅未完成");
  blocked.checked = false;
  blocked.dispatch("change");
  assert.equal(page.conditions.textContent, "当前条件：状态：仅未完成（进行中、计划中）");
  const inProgress = page.statusBoxes.find((box) => box.value === "in_progress");
  const planned = page.statusBoxes.find((box) => box.value === "planned");
  inProgress.checked = false;
  inProgress.dispatch("change");
  planned.checked = false;
  planned.dispatch("change");
  assert.equal(page.conditions.textContent, "当前条件：状态：仅未完成（未选择）");

  page.unfinished.checked = false;
  page.unfinished.dispatch("change");
  assert.equal(page.conditions.textContent, "当前条件：状态：已完成、已取消");
  const done = page.statusBoxes.find((box) => box.value === "done");
  const cancelled = page.statusBoxes.find((box) => box.value === "cancelled");
  done.checked = false;
  done.dispatch("change");
  cancelled.checked = false;
  cancelled.dispatch("change");
  assert.equal(page.conditions.textContent, "当前条件：状态：未选择");

  for (const box of page.statusBoxes) {
    box.checked = true;
    box.dispatch("change");
  }
  assert.equal(page.conditions.textContent, "");
  assert.equal(page.conditions.hidden, true);

  page.search.value = "no match";
  page.search.dispatch("input");
  assert.equal(page.conditions.hidden, false);
  page.blockedLink.dispatch("click");
  assert.equal(page.conditions.textContent, "");
  assert.equal(page.conditions.hidden, true);
});

test("page script opens only matching ancestors and restores tree/detail state", (t) => {
  const project = createFixture(t);
  const store = new ProjectStore(project);
  const snapshot = store.snapshot({ rootId: "A-ROOT" });
  store.close();
  const html = render(snapshot);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const page = createPageScriptHarness(script);

  assert.equal(page.count.textContent, "显示 3 / 3 项");
  assert.equal(page.root.tree.open, false);
  assert.equal(page.branch.tree.open, false);

  page.search.value = "root detail";
  page.search.dispatch("input");
  assert.equal(page.count.textContent, "显示 1 / 3 项");
  assert.equal(page.root.matchLabel.hidden, false);
  assert.equal(page.branch.matchLabel.hidden, true);
  assert.equal(page.leaf.matchLabel.hidden, true);
  assert.equal(page.root.item.hidden, false);
  assert.equal(page.branch.item.hidden, true);
  assert.equal(page.leaf.item.hidden, true);
  page.clear.dispatch("click");
  assert.equal(page.root.tree.open, false);
  assert.equal(page.branch.tree.open, false);

  page.search.value = "needle";
  page.search.dispatch("input");
  assert.equal(page.count.textContent, "匹配 1 / 3 项，另显示 2 个上级");
  assert.equal(page.root.tree.open, true);
  assert.equal(page.branch.tree.open, true);
  assert.equal(page.root.detail.open, false);
  assert.equal(page.branch.detail.open, false);
  assert.equal(page.leaf.detail.open, false);
  assert.equal(page.leaf.matchLabel.hidden, false);
  assert.equal(page.root.item.classList.contains("path-only"), true);
  assert.equal(page.branch.item.classList.contains("path-only"), true);
  assert.equal(page.root.pathLabel.hidden, false);
  assert.equal(page.branch.pathLabel.hidden, false);
  assert.equal(page.leaf.pathLabel.hidden, true);

  page.search.value = "matching";
  page.search.dispatch("input");
  assert.equal(page.count.textContent, "匹配 1 / 3 项，另显示 1 个上级");
  assert.equal(page.root.tree.open, true);
  assert.equal(page.branch.tree.open, false);
  assert.equal(page.branch.matchLabel.hidden, true);

  page.clear.dispatch("click");
  assert.equal(page.root.tree.open, false);
  assert.equal(page.branch.tree.open, false);
  assert.equal(page.search.focused, true);

  page.expand.dispatch("click");
  assert.equal(page.root.tree.open, true);
  assert.equal(page.branch.tree.open, true);
  assert.equal(page.root.detail.open, false);
  assert.equal(page.branch.detail.open, false);
  assert.equal(page.leaf.detail.open, false);
  page.collapse.dispatch("click");
  assert.equal(page.root.tree.open, false);
  assert.equal(page.branch.tree.open, false);

  page.root.tree.open = true;
  page.branch.tree.open = false;
  page.root.detail.open = false;
  page.branch.detail.open = true;
  page.leaf.detail.open = false;
  page.window.dispatch("beforeprint");
  assert.equal(page.root.tree.open, true);
  assert.equal(page.branch.tree.open, true);
  assert.equal(page.root.detail.open, true);
  assert.equal(page.branch.detail.open, true);
  assert.equal(page.leaf.detail.open, true);
  page.window.dispatch("afterprint");
  assert.equal(page.root.tree.open, true);
  assert.equal(page.branch.tree.open, false);
  assert.equal(page.root.detail.open, false);
  assert.equal(page.branch.detail.open, true);
  assert.equal(page.leaf.detail.open, false);

  const statusPage = createPageScriptHarness(script);
  const done = statusPage.statusBoxes.find((box) => box.value === "done");
  const cancelled = statusPage.statusBoxes.find((box) => box.value === "cancelled");
  done.checked = false;
  cancelled.checked = true;
  statusPage.unfinished.checked = true;
  statusPage.unfinished.dispatch("change");
  assert.equal(done.checked, false);
  assert.equal(done.disabled, true);
  assert.equal(cancelled.checked, false);
  assert.equal(cancelled.disabled, true);
  statusPage.unfinished.checked = false;
  statusPage.unfinished.dispatch("change");
  assert.equal(done.checked, false);
  assert.equal(done.disabled, false);
  assert.equal(cancelled.checked, true);
  assert.equal(cancelled.disabled, false);
  statusPage.unfinished.checked = true;
  statusPage.unfinished.dispatch("change");
  statusPage.clear.dispatch("click");
  assert.equal(statusPage.unfinished.checked, false);
  assert.ok(statusPage.statusBoxes.every((box) => box.checked && !box.disabled));

  const linkedPage = createPageScriptHarness(script);
  linkedPage.search.value = "root detail";
  linkedPage.search.dispatch("input");
  assert.equal(linkedPage.leaf.item.hidden, true);
  linkedPage.blockedLink.dispatch("click");
  assert.equal(linkedPage.search.value, "");
  assert.equal(linkedPage.count.textContent, "显示 3 / 3 项");
  assert.equal(linkedPage.root.tree.open, true);
  assert.equal(linkedPage.branch.tree.open, true);
  assert.equal(linkedPage.leaf.row.focused, true);
  assert.equal(linkedPage.leaf.row.scrollOptions?.block, "nearest");
});

test("no-details rendering omits every detail and question sentinel from source", (t) => {
  const project = createFixture(t);
  const store = new ProjectStore(project);
  const snapshot = store.snapshot({ rootId: "A-ROOT" });
  store.close();
  const target = flatten(snapshot.nodes).find(({ id }) => id === "A-BLOCK");
  target.description = "DESCRIPTION-SECRET-030";
  target.acceptance = "ACCEPTANCE-SECRET-030";
  target.evidence = "EVIDENCE-SECRET-030";
  target.inputId = "U-SECRET-030";
  target.questionIds = ["Q-SECRET-030"];
  snapshot.openQuestions = [
    { id: "Q-SECRET-030", text: "QUESTION-TEXT-SECRET-030" },
  ];

  const html = render(snapshot, false);
  for (const sentinel of [
    "DESCRIPTION-SECRET-030",
    "ACCEPTANCE-SECRET-030",
    "EVIDENCE-SECRET-030",
    "U-SECRET-030",
    "Q-SECRET-030",
    "QUESTION-TEXT-SECRET-030",
  ]) {
    assert.equal(html.includes(sentinel), false, `${sentinel} leaked`);
  }
  assert.equal(html.includes("<dt>说明</dt>"), false);
  assert.equal(html.includes('id="questions-heading"'), false);
  assert.equal((html.match(/class="tree-node"/g) ?? []).length, 2);
  assert.equal((html.match(/class="leaf-node"/g) ?? []).length, 4);
  assert.equal(html.includes('class="node-detail"'), false);
  assert.match(html, /Finished leaf/);
  assert.match(html, /A-DONE/);
});

test("progress states render only their contractually valid messages and controls", (t) => {
  const project = createFixture(t);
  const store = new ProjectStore(project);
  const ready = store.snapshot({ rootId: "A-ROOT" });
  store.close();

  const missing = structuredClone(ready);
  missing.progress.status = "missing_weights";
  missing.progress.totalPoints = null;
  missing.progress.completedPoints = null;
  missing.progress.percentage = null;
  missing.progress.missingWeightIds = [missing.progress.includedLeafIds[0]];
  const missingHtml = render(missing);
  assert.match(missingHtml, /完整进度暂不可计算：1个叶子缺少确认点数/);
  assert.equal(missingHtml.includes("<progress "), false);

  const conflict = structuredClone(ready);
  const conflictId = conflict.progress.includedLeafIds.shift();
  conflict.progress.scopeConflictIds = [conflictId];
  conflict.progress.status = "scope_conflict";
  conflict.progress.totalPoints = null;
  conflict.progress.completedPoints = null;
  conflict.progress.percentage = null;
  const conflictHtml = render(conflict);
  assert.match(conflictHtml, /范围存在冲突/);
  assert.match(conflictHtml, new RegExp(conflictId));
  assert.equal(conflictHtml.includes("<progress "), false);

  const emptyProject = temporaryDirectory(t, "pm-html-empty-");
  ProjectStore.initialize(emptyProject, { name: "Empty", objective: "No nodes" });
  const emptyStore = new ProjectStore(emptyProject);
  const empty = emptyStore.snapshot();
  emptyStore.close();
  const emptyHtml = render(empty);
  assert.match(emptyHtml, /当前范围没有纳入的叶子/);
  assert.equal(emptyHtml.includes("<progress "), false);
});

test("renderer handles 1000 nodes and rejects malformed or oversized input", () => {
  const nodes = Array.from({ length: 1000 }, (_, index) => {
    const id = `N-${String(index).padStart(4, "0")}`;
    return {
      id,
      title: `Readable task ${index}`,
      parentId: null,
      description: "",
      category: "批量",
      state: "planned",
      acceptance: "",
      evidence: "",
      inputId: null,
      questionIds: [],
      effectivePoints: null,
      children: [],
    };
  });
  const ids = nodes.map(({ id }) => id);
  const snapshot = {
    contract: "pm.plan-snapshot",
    version: 1,
    project: { id: "synthetic-project", name: "1000 nodes", objective: "Readable at scale", revision: 1 },
    rootId: null,
    nodes,
    progress: {
      projectId: "synthetic-project",
      revision: 1,
      rootId: null,
      status: "missing_weights",
      totalPoints: null,
      completedPoints: null,
      percentage: null,
      knownTotalPoints: 0,
      knownCompletedPoints: 0,
      includedLeafIds: ids,
      cancelledLeafIds: [],
      missingWeightIds: ids,
      scopeConflictIds: [],
    },
    openQuestions: [],
  };
  const html = render(snapshot, false);
  assert.equal((html.match(/class="tree-item"/g) ?? []).length, 1000);
  assert.match(html, /显示 1000 \/ 1000 项/);
  assert.ok(Buffer.byteLength(html, "utf8") < 2_000_000);

  const nullPrototypeNodes = [...nodes];
  Object.setPrototypeOf(nullPrototypeNodes, null);
  const nullPrototypeOptions = Object.assign(Object.create(null), {
    details: false,
    generatedAt: "2026-01-02T03:04:05.000Z",
  });
  assert.match(
    renderPlanHtml({ ...snapshot, nodes: nullPrototypeNodes }, nullPrototypeOptions),
    /显示 1000 \/ 1000 项/,
  );

  assert.throws(
    () => renderPlanHtml({ ...snapshot, extra: true }, { details: true, generatedAt: "now" }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => renderPlanHtml(snapshot, { details: true }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  const oversized = { ...snapshot, nodes: new Array(10001).fill(null) };
  assert.throws(() => render(oversized), (error) => error?.code === "INVALID_ARGUMENT");
});

test("CLI help and uninitialized export do not load or create a project database", (t) => {
  const project = temporaryDirectory(t, "pm-html-uninitialized-");
  for (const args of [["--help"], ["help"], ["export", "--help"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(parseLine(result.stdout).usage, /html-cli\.js export/);
  }
  assert.equal(existsSync(join(project, ".pm")), false);
  const missing = runCli(["export", "--project", project]);
  assertCliFailure(missing, "NOT_INITIALIZED");
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("CLI default export is atomic, mode 0600, replaceable, and database-read-only", (t) => {
  const project = createFixture(t, "pm-html-cli-default-");
  const dbPath = projectDatabasePath(project);
  const beforeHash = hashFile(dbPath);
  const beforeStore = new ProjectStore(project);
  const beforeInfo = beforeStore.info();
  const beforeHistory = beforeStore.history();
  beforeStore.close();

  let result = runCli(["export", "--project", project]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  let payload = parseLine(result.stdout);
  const out = join(project, ".pm", "plan.html");
  assert.deepEqual(payload, {
    out,
    revision: 2,
    nodes: 7,
    bytes: payload.bytes,
    details: true,
    gitIgnored: null,
  });
  const html = readFileSync(out, "utf8");
  assert.equal(payload.bytes, Buffer.byteLength(html, "utf8"));
  assert.ok(html.slice(0, 512).includes("<!-- pm-skill:plan-html v1 -->"));
  assertPosixMode(lstatSync(out).mode, 0o600);
  assert.equal(hashFile(dbPath), beforeHash);
  const afterStore = new ProjectStore(project);
  assert.deepEqual(afterStore.info(), beforeInfo);
  assert.deepEqual(afterStore.history(), beforeHistory);
  afterStore.close();
  assert.deepEqual(
    readdirSync(join(project, ".pm")).filter((name) => name.includes(".tmp-")),
    [],
  );

  result = runCli(["export", "--project", project]);
  assert.equal(result.status, 0, result.stderr);
  payload = parseLine(result.stdout);
  assert.equal(payload.out, out);
  assertPosixMode(lstatSync(out).mode, 0o600);
  assert.equal(hashFile(dbPath), beforeHash);
});

test("CLI branch and no-details export resolve relative output from caller cwd", (t) => {
  const project = createFixture(t, "pm-html-cli-branch-");
  const caller = temporaryDirectory(t, "pm-html-caller-");
  const result = runCli(
    [
      "export",
      "--project",
      project,
      "--root",
      "A-ROOT",
      "--out",
      "branch.html",
      "--no-details",
    ],
    { cwd: caller },
  );
  assert.equal(result.status, 0, result.stderr);
  const payload = parseLine(result.stdout);
  assert.equal(payload.out, join(caller, "branch.html"));
  assert.equal(payload.nodes, 6);
  assert.equal(payload.details, false);
  const html = readFileSync(payload.out, "utf8");
  assert.equal(html.includes("Primary grouping node"), false);
  assert.equal(html.includes("Which blocked option should be chosen?"), false);
  assert.match(html, /Primary branch/);
});

test("CLI preserves existing files and rejects symbolic, directory, hard-linked, or missing-parent outputs", (t) => {
  const project = createFixture(t, "pm-html-cli-safety-");
  const outputRoot = temporaryDirectory(t, "pm-html-output-safety-");

  const ordinary = join(outputRoot, "ordinary.html");
  writeFileSync(ordinary, "keep this ordinary file", "utf8");
  let result = runCli(["export", "--project", project, "--out", ordinary]);
  assertCliFailure(result, "OUTPUT_EXISTS");
  assert.equal(readFileSync(ordinary, "utf8"), "keep this ordinary file");

  const directoryTarget = join(outputRoot, "directory.html");
  mkdirSync(directoryTarget);
  result = runCli(["export", "--project", project, "--out", directoryTarget]);
  assertCliFailure(result, "INVALID_ARGUMENT");

  const source = join(outputRoot, "generated.html");
  result = runCli(["export", "--project", project, "--out", source]);
  assert.equal(result.status, 0, result.stderr);
  const symbolic = join(outputRoot, "symbolic.html");
  symlinkSync(source, symbolic);
  result = runCli(["export", "--project", project, "--out", symbolic]);
  assertCliFailure(result, "INVALID_ARGUMENT");

  const hard = join(outputRoot, "hard.html");
  linkSync(source, hard);
  result = runCli(["export", "--project", project, "--out", hard]);
  assertCliFailure(result, "INVALID_ARGUMENT");
  unlinkSync(hard);

  const realParent = join(outputRoot, "real-parent");
  const linkedParent = join(outputRoot, "linked-parent");
  mkdirSync(realParent);
  symlinkSync(realParent, linkedParent, "dir");
  result = runCli([
    "export",
    "--project",
    project,
    "--out",
    join(linkedParent, "linked.html"),
  ]);
  assertCliFailure(result, "INVALID_ARGUMENT");

  result = runCli([
    "export",
    "--project",
    project,
    "--out",
    join(outputRoot, "missing", "plan.html"),
  ]);
  assertCliFailure(result, "INVALID_ARGUMENT");
  assert.deepEqual(
    readdirSync(outputRoot).filter((name) => name.includes(".tmp-")),
    [],
  );
});

test("CLI reports Git ignore status for ignored and visible outputs", (t) => {
  const project = createFixture(t, "pm-html-git-");
  const initialized = spawnSync("git", ["init", "-q", project], {
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(initialized.status, 0, initialized.stderr);
  writeFileSync(join(project, ".gitignore"), ".pm/\n", "utf8");

  let result = runCli(["export", "--project", project]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseLine(result.stdout).gitIgnored, true);

  const visible = join(project, "visible-plan.html");
  result = runCli(["export", "--project", project, "--out", visible]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseLine(result.stdout).gitIgnored, false);
});

test("CLI rejects malformed arguments and missing roots without creating output", (t) => {
  const project = createFixture(t, "pm-html-cli-errors-");
  const out = join(project, "missing-root.html");
  const invalidCases = [
    [],
    ["constructor"],
    ["export"],
    ["export", "--project"],
    ["export", "--project", project, "--unknown", "x"],
    ["export", "--project", project, "--project", project],
    ["export", "--project", project, "--no-details", "extra"],
    ["export", "--project", project, "--root", "bad id"],
  ];
  for (const args of invalidCases) {
    assertCliFailure(runCli(args), "INVALID_ARGUMENT");
  }
  const missingRoot = runCli([
    "export",
    "--project",
    project,
    "--root",
    "N-MISSING",
    "--out",
    out,
  ]);
  assertCliFailure(missingRoot, "NOT_FOUND");
  assert.equal(existsSync(out), false);
});
