import assert from "node:assert/strict";
import { POSIX_MODES } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { renderErHtml } from "../src/er-view.js";
import { renderGanttHtml } from "../src/gantt-view.js";
import { renderPlanHtml } from "../src/html-view.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { renderRepoHtml } from "../src/repo-view.js";
import { RuntimeStore } from "../src/store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const htmlCliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
const GENERATED_AT = "2031-04-05T06:07:08.000Z";
const GENERATED_MS = Date.parse(GENERATED_AT);
const DAY = 24 * 60 * 60 * 1000;
const MARKERS = {
  plan: "<!-- pm-skill:plan-html v1 -->",
  repo: "<!-- pm-skill:repo-html v1 -->",
  er: "<!-- pm-skill:er-html v1 -->",
  gantt: "<!-- pm-skill:gantt-html v1 -->",
};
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

function temporaryDirectory(t, prefix = "pm-html-suite-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function decodeHtml(value) {
  return value.replace(
    /&(amp|lt|gt|quot|apos|#39|#x[0-9a-f]+|#[0-9]+);/giu,
    (match, entity) => {
      const normalized = entity.toLowerCase();
      if (normalized === "amp") return "&";
      if (normalized === "lt") return "<";
      if (normalized === "gt") return ">";
      if (normalized === "quot") return '"';
      if (normalized === "apos" || normalized === "#39") return "'";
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

function inlineContents(html, tag) {
  return [
    ...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "giu")),
  ].map((match) => match[1]);
}

function inlineContent(html, tag) {
  const values = inlineContents(html, tag);
  assert.equal(values.length, 1, `expected exactly one inline ${tag}`);
  return values[0];
}

function sha256Source(value) {
  return `sha256-${createHash("sha256").update(value, "utf8").digest("base64")}`;
}

class MiniText {
  constructor(text, ownerDocument) {
    this.nodeType = 3;
    this.tagName = "#text";
    this.text = text;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
  }

  get parentElement() {
    return this.parentNode?.nodeType === 1 ? this.parentNode : null;
  }

  get textContent() {
    return this.text;
  }

  set textContent(value) {
    this.text = String(value);
  }
}

class MiniClassList {
  constructor(element, initial = "") {
    this.element = element;
    this.values = new Set(initial.split(/\s+/u).filter(Boolean));
  }

  #sync() {
    if (this.values.size === 0) delete this.element.attributes.class;
    else this.element.attributes.class = [...this.values].join(" ");
  }

  add(...tokens) {
    for (const token of tokens) this.values.add(token);
    this.#sync();
  }

  remove(...tokens) {
    for (const token of tokens) this.values.delete(token);
    this.#sync();
  }

  contains(token) {
    return this.values.has(token);
  }

  toggle(token, force) {
    const next = force === undefined ? !this.values.has(token) : Boolean(force);
    if (next) this.values.add(token);
    else this.values.delete(token);
    this.#sync();
    return next;
  }

  toString() {
    return [...this.values].join(" ");
  }
}

function dataProperty(name) {
  return name
    .slice(5)
    .replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase());
}

function simpleSelectorMatches(element, selector) {
  if (element?.nodeType !== 1) return false;
  const source = selector.trim();
  if (source === "*") return true;
  if (source === ":scope") return true;

  const tag = /^[A-Za-z][A-Za-z0-9-]*/u.exec(source)?.[0]?.toLowerCase() ?? null;
  if (tag !== null && element.tagName !== tag) return false;

  const id = /#([A-Za-z0-9_-]+)/u.exec(source)?.[1] ?? null;
  if (id !== null && element.id !== id) return false;

  for (const match of source.matchAll(/\.([A-Za-z0-9_-]+)/gu)) {
    if (!element.classList.contains(match[1])) return false;
  }

  for (const match of source.matchAll(/\[([^\]=\s]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\]/gu)) {
    const name = match[1].toLowerCase();
    if (!element.hasAttribute(name)) return false;
    const expected = match[2] ?? match[3] ?? match[4];
    if (expected !== undefined && element.getAttribute(name) !== decodeHtml(expected)) {
      return false;
    }
  }
  return true;
}

function descendantElements(root) {
  const values = [];
  const visit = (node) => {
    for (const child of node.childNodes ?? []) {
      if (child.nodeType === 1) {
        values.push(child);
        visit(child);
      }
    }
  };
  visit(root);
  return values;
}

function querySelectorAllFrom(root, selector) {
  const output = [];
  const seen = new Set();
  for (const branch of selector.split(",").map((value) => value.trim()).filter(Boolean)) {
    let matches;
    if (branch.startsWith(":scope")) {
      const parts = branch.split(/\s*>\s*/u).map((value) => value.trim());
      assert.equal(parts[0], ":scope", `unsupported scoped selector ${branch}`);
      let current = [root];
      for (const part of parts.slice(1)) {
        current = current.flatMap((node) =>
          (node.childNodes ?? []).filter(
            (child) => child.nodeType === 1 && simpleSelectorMatches(child, part),
          ),
        );
      }
      matches = current;
    } else {
      assert.equal(branch.includes(">"), false, `unsupported selector ${branch}`);
      matches = descendantElements(root).filter((element) =>
        simpleSelectorMatches(element, branch),
      );
    }
    for (const element of matches) {
      if (!seen.has(element)) {
        seen.add(element);
        output.push(element);
      }
    }
  }
  return output;
}

class MiniElement {
  constructor(tagName, attributes, ownerDocument) {
    this.nodeType = 1;
    this.tagName = tagName.toLowerCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this.attributes = { ...attributes };
    this.classList = new MiniClassList(this, this.attributes.class ?? "");
    this.dataset = Object.create(null);
    for (const [name, value] of Object.entries(this.attributes)) {
      if (name.startsWith("data-")) this.dataset[dataProperty(name)] = value;
    }
    this.listeners = new Map();
    this.value = this.attributes.value ?? "";
    this.checked = Object.hasOwn(this.attributes, "checked");
    this._hidden = Object.hasOwn(this.attributes, "hidden");
    this._open = Object.hasOwn(this.attributes, "open");
    this._disabled = Object.hasOwn(this.attributes, "disabled");
  }

  get id() {
    return this.attributes.id ?? "";
  }

  get parentElement() {
    return this.parentNode?.nodeType === 1 ? this.parentNode : null;
  }

  get children() {
    return this.childNodes.filter((child) => child.nodeType === 1);
  }

  get textContent() {
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    const child = new MiniText(String(value), this.ownerDocument);
    child.parentNode = this;
    this.childNodes = [child];
  }

  get hidden() {
    return this._hidden;
  }

  set hidden(value) {
    this._hidden = Boolean(value);
    if (this._hidden) this.attributes.hidden = "";
    else delete this.attributes.hidden;
  }

  get open() {
    return this._open;
  }

  set open(value) {
    this._open = Boolean(value);
    if (this._open) this.attributes.open = "";
    else delete this.attributes.open;
  }

  get disabled() {
    return this._disabled;
  }

  set disabled(value) {
    this._disabled = Boolean(value);
    if (this._disabled) this.attributes.disabled = "";
    else delete this.attributes.disabled;
  }

  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  hasAttribute(name) {
    return Object.hasOwn(this.attributes, String(name).toLowerCase());
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this.hasAttribute(key) ? this.attributes[key] : null;
  }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const stringValue = String(value);
    this.attributes[key] = stringValue;
    if (key === "class") this.classList = new MiniClassList(this, stringValue);
    if (key.startsWith("data-")) this.dataset[dataProperty(key)] = stringValue;
    if (key === "hidden") this._hidden = true;
    if (key === "open") this._open = true;
    if (key === "disabled") this._disabled = true;
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    delete this.attributes[key];
    if (key.startsWith("data-")) delete this.dataset[dataProperty(key)];
    if (key === "hidden") this._hidden = false;
    if (key === "open") this._open = false;
    if (key === "disabled") this._disabled = false;
  }

  querySelectorAll(selector) {
    return querySelectorAllFrom(this, selector);
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  closest(selector) {
    let current = this;
    while (current?.nodeType === 1) {
      if (simpleSelectorMatches(current, selector)) return current;
      current = current.parentElement;
    }
    return null;
  }

  addEventListener(type, listener) {
    const values = this.listeners.get(type) ?? [];
    values.push(listener);
    this.listeners.set(type, values);
  }

  dispatchEvent(event) {
    const value = typeof event === "string" ? { type: event } : { ...event };
    value.target ??= this;
    value.currentTarget = this;
    value.defaultPrevented = false;
    value.preventDefault ??= () => {
      value.defaultPrevented = true;
    };
    for (const listener of this.listeners.get(value.type) ?? []) listener(value);
    return !value.defaultPrevented;
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }
}

class MiniDocument {
  constructor() {
    this.nodeType = 9;
    this.tagName = "#document";
    this.childNodes = [];
    this.documentElement = null;
    this.activeElement = null;
  }

  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    if (child.tagName === "html") this.documentElement = child;
    return child;
  }

  querySelectorAll(selector) {
    return querySelectorAllFrom(this, selector);
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getElementById(id) {
    return this.querySelectorAll(`#${id}`)[0] ?? null;
  }
}

class MiniWindow {
  constructor() {
    this.listeners = new Map();
  }

  addEventListener(type, listener) {
    const values = this.listeners.get(type) ?? [];
    values.push(listener);
    this.listeners.set(type, values);
  }

  dispatchEvent(event) {
    const value = typeof event === "string" ? { type: event } : event;
    for (const listener of this.listeners.get(value.type) ?? []) listener(value);
  }
}

function parseMiniDocument(html) {
  const scrubbed = html
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/giu, "$1$2")
    .replace(/(<style\b[^>]*>)[\s\S]*?(<\/style>)/giu, "$1$2");
  const document = new MiniDocument();
  const stack = [document];
  const tokens = scrubbed.match(/<!--[\s\S]*?-->|<![^>]*>|<\/?[A-Za-z][^>]*>|[^<]+/gu) ?? [];
  for (const token of tokens) {
    if (token.startsWith("<!--") || /^<!/u.test(token)) continue;
    if (token.startsWith("</")) {
      const tag = token.match(/^<\/\s*([^\s>]+)/u)?.[1]?.toLowerCase();
      while (stack.length > 1) {
        const current = stack.pop();
        if (current.tagName === tag) break;
      }
      continue;
    }
    if (token.startsWith("<")) {
      const tag = token.match(/^<\s*([^\s/>]+)/u)?.[1]?.toLowerCase();
      if (!tag) continue;
      const element = new MiniElement(tag, parseAttributes(token), document);
      stack.at(-1).appendChild(element);
      if (!VOID_ELEMENTS.has(tag) && !token.endsWith("/>")) stack.push(element);
      continue;
    }
    if (token !== "") stack.at(-1).appendChild(new MiniText(decodeHtml(token), document));
  }
  for (const select of document.querySelectorAll("select")) {
    const options = select.querySelectorAll("option");
    const selected = options.find((option) => option.hasAttribute("selected")) ?? options[0];
    if (selected) select.value = selected.getAttribute("value") ?? selected.textContent;
  }
  return document;
}

function visibleText(html) {
  const document = parseMiniDocument(html);
  return document.documentElement.textContent.replace(/\s+/gu, " ").trim();
}

function executeInlineScript(html) {
  const document = parseMiniDocument(html);
  const window = new MiniWindow();
  vm.runInNewContext(inlineContent(html, "script"), {
    document,
    window,
    queueMicrotask: (operation) => operation(),
  }, { timeout: 5000 });
  return { document, window };
}

function event(type, extra = {}) {
  return { type, ...extra };
}

function elementByDataset(document, selector, key, value) {
  const element = document.querySelectorAll(selector).find(
    (candidate) => candidate.dataset[key] === value,
  );
  assert.ok(element, `missing ${selector} with data ${key}=${value}`);
  return element;
}

function optionValue(select, label) {
  const option = select.querySelectorAll("option").find((candidate) =>
    candidate.textContent.replace(/\s+/gu, " ").trim().includes(label));
  assert.ok(option, `missing option ${label}`);
  return option.getAttribute("value") ?? option.textContent;
}

function progress({ rootId = null, leaves, done = [], blocked = [] }) {
  const total = leaves.length;
  return {
    projectId: "project-041",
    revision: 7,
    rootId,
    status: total === 0 ? "empty" : "ready",
    totalPoints: total,
    completedPoints: done.length,
    percentage: total === 0 ? null : (done.length / total) * 100,
    knownTotalPoints: total,
    knownCompletedPoints: done.length,
    includedLeafIds: leaves,
    cancelledLeafIds: [],
    missingWeightIds: [],
    scopeConflictIds: [],
  };
}

function planNode(id, title, overrides = {}) {
  return {
    id,
    title,
    parentId: overrides.parentId ?? null,
    description: overrides.description ?? "",
    category: overrides.category ?? "general",
    state: overrides.state ?? "planned",
    acceptance: overrides.acceptance ?? "",
    evidence: overrides.evidence ?? "",
    inputId: overrides.inputId ?? null,
    questionIds: overrides.questionIds ?? [],
    effectivePoints: Object.hasOwn(overrides, "effectivePoints")
      ? overrides.effectivePoints
      : 1,
    children: overrides.children ?? [],
  };
}

function planSnapshot({ branch = false } = {}) {
  const match = planNode("MATCH", "Needle task", {
    parentId: "DEEP",
    description: "DETAIL-ONLY-NEEDLE",
    category: "needle-category",
  });
  const deep = planNode("DEEP", "Deep parent", {
    parentId: "MID",
    effectivePoints: null,
    children: [match],
  });
  const mid = planNode("MID", "Middle parent", {
    parentId: "ROOT",
    effectivePoints: null,
    children: [deep],
  });
  const other = planNode("OTHER", "Other completed task", {
    parentId: "ROOT",
    category: "other-category",
    state: "done",
    acceptance: "accepted",
    evidence: "verified",
  });
  const root = planNode("ROOT", "Root parent", {
    effectivePoints: null,
    children: [mid, other],
  });
  const outside = planNode("OUTSIDE", "Outside blocked task", {
    category: "outside-category",
    state: "blocked",
  });
  const leaves = branch ? ["MATCH", "OTHER"] : ["MATCH", "OTHER", "OUTSIDE"];
  return {
    contract: "pm.plan-snapshot",
    version: 1,
    project: {
      id: "project-041",
      name: "Synthetic plan suite",
      objective: "Exercise the unified HTML contract",
      revision: 7,
    },
    rootId: branch ? "ROOT" : null,
    nodes: branch ? [root] : [root, outside],
    progress: progress({ rootId: branch ? "ROOT" : null, leaves, done: ["OTHER"] }),
    openQuestions: [],
  };
}

function repoSnapshot() {
  return {
    contract: "pm.repo-snapshot",
    version: 1,
    name: "synthetic-repository",
    commit: "0123456789abcdef0123456789abcdef01234567",
    excluded: 0,
    entries: [
      { path: "root.md", kind: "file", size: 4 },
      { path: "src/deep/needle.Js", kind: "file", size: 12 },
      { path: "src/deep/other.txt", kind: "file", size: 8 },
    ],
    changes: [
      { path: "modified.txt", from: null, index: "M", worktree: " " },
      { path: "untracked.txt", from: null, index: "?", worktree: "?" },
    ],
  };
}

function column(name, overrides = {}) {
  return {
    name,
    type: overrides.type ?? "INTEGER",
    nullable: overrides.nullable ?? true,
    primaryKey: overrides.primaryKey ?? null,
    generated: overrides.generated ?? false,
  };
}

function tableValue(name, columns, overrides = {}) {
  return {
    name,
    kind: overrides.kind ?? "table",
    columns,
    uniques: overrides.uniques ?? [],
  };
}

function erSnapshot() {
  return {
    contract: "pm.er-snapshot",
    version: 1,
    name: "synthetic.sqlite",
    excluded: 0,
    views: [],
    tables: [
      tableValue("a_parent", [column("id", { nullable: false, primaryKey: 1 })]),
      tableValue("b_child", [
        column("id", { nullable: false, primaryKey: 1 }),
        column("needle_column"),
      ]),
      tableValue("c_logical", [
        column("id", { nullable: false, primaryKey: 1 }),
        column("parent_id"),
      ]),
    ],
    foreignKeys: [{
      from: "b_child",
      columns: ["needle_column"],
      to: "a_parent",
      toColumns: ["id"],
      resolved: true,
      nullable: true,
      childUnique: false,
      onUpdate: "NO ACTION",
      onDelete: "NO ACTION",
    }],
    logicalRelations: [{
      from: "c_logical",
      columns: ["parent_id"],
      to: "a_parent",
      toColumns: ["id"],
      label: "logical parent",
    }],
  };
}

function ganttLeaf(id, title, overrides = {}) {
  const supplied = (name, fallback) =>
    Object.hasOwn(overrides, name) ? overrides[name] : fallback;
  return {
    id,
    title,
    parentId: supplied("parentId", null),
    category: supplied("category", "general"),
    state: supplied("state", "planned"),
    effectivePoints: supplied("effectivePoints", 1),
    depth: supplied("depth", 0),
    start: supplied("start", GENERATED_MS),
    end: supplied("end", GENERATED_MS + DAY),
    startType: supplied("startType", "estimated"),
    endType: supplied("endType", "estimated"),
    estimated: supplied("estimated", true),
    completionOnly: supplied("completionOnly", false),
    unscheduledReason: supplied("unscheduledReason", null),
    unscheduledDescendants: supplied("unscheduledDescendants", 0),
    children: [],
  };
}

function ganttParent(id, title, children, overrides = {}) {
  return {
    id,
    title,
    parentId: overrides.parentId ?? null,
    category: overrides.category ?? "group",
    state: overrides.state ?? "planned",
    effectivePoints: null,
    depth: overrides.depth ?? 0,
    start: overrides.start,
    end: overrides.end,
    startType: overrides.startType,
    endType: overrides.endType,
    estimated: overrides.estimated,
    completionOnly: overrides.completionOnly ?? false,
    unscheduledReason: null,
    unscheduledDescendants: overrides.unscheduledDescendants ?? 0,
    children,
  };
}

function ganttSchedule({ branch = false } = {}) {
  const match = ganttLeaf("MATCH", "Needle task", {
    parentId: "DEEP",
    category: "needle-category",
    depth: 3,
  });
  const deep = ganttParent("DEEP", "Deep parent", [match], {
    parentId: "MID",
    depth: 2,
    start: match.start,
    end: match.end,
    startType: "estimated",
    endType: "estimated",
    estimated: true,
  });
  const mid = ganttParent("MID", "Middle parent", [deep], {
    parentId: "ROOT",
    depth: 1,
    start: match.start,
    end: match.end,
    startType: "estimated",
    endType: "estimated",
    estimated: true,
  });
  const other = ganttLeaf("OTHER", "Other completed task", {
    parentId: "ROOT",
    category: "other-category",
    state: "done",
    depth: 1,
    start: GENERATED_MS - 4 * DAY,
    end: GENERATED_MS - 3 * DAY,
    startType: "actual",
    endType: "actual",
    estimated: false,
  });
  const root = ganttParent("ROOT", "Root parent", [mid, other], {
    depth: 0,
    start: other.start,
    end: match.end,
    startType: "actual",
    endType: "estimated",
    estimated: true,
  });
  const outside = ganttLeaf("OUTSIDE", "Outside blocked task", {
    category: "outside-category",
    state: "blocked",
    depth: 0,
    start: null,
    end: null,
    startType: null,
    endType: null,
    estimated: false,
    unscheduledReason: "blocked",
    unscheduledDescendants: 1,
  });
  const leaves = branch ? ["MATCH", "OTHER"] : ["MATCH", "OTHER", "OUTSIDE"];
  return {
    contract: "pm.gantt-schedule",
    version: 1,
    project: {
      id: "project-041",
      name: "Synthetic Gantt suite",
      objective: "Exercise the unified HTML contract",
      revision: 7,
      createdAt: GENERATED_MS - 10 * DAY,
    },
    rootId: branch ? "ROOT" : null,
    generatedAt: GENERATED_MS,
    progress: progress({ rootId: branch ? "ROOT" : null, leaves, done: ["OTHER"] }),
    velocity: {
      pointsPerDay: 1,
      source: "specified",
      completedPoints: 1,
      elapsedDays: 10,
    },
    forecast: {
      finishAt: match.end,
      unscheduled: 1,
    },
    summary: branch
      ? {
          rows: 5,
          tasks: 2,
          estimated: 1,
          actual: 1,
          unscheduled: 0,
          blocked: 0,
          cancelled: 0,
          unestimable: 0,
        }
      : {
          rows: 6,
          tasks: 3,
          estimated: 1,
          actual: 1,
          unscheduled: 1,
          blocked: 1,
          cancelled: 0,
          unestimable: 0,
        },
    nodes: branch ? [root] : [root, outside],
  };
}

function renderedPages() {
  return {
    plan: renderPlanHtml(planSnapshot(), { details: true, generatedAt: GENERATED_AT }),
    repo: renderRepoHtml(repoSnapshot(), { generatedAt: GENERATED_AT }),
    er: renderErHtml(erSnapshot(), { generatedAt: GENERATED_AT }),
    gantt: renderGanttHtml(ganttSchedule(), { generatedAt: GENERATED_AT }),
  };
}

function cspFor(document) {
  const meta = document.querySelectorAll("meta").find((element) =>
    element.getAttribute("http-equiv")?.toLowerCase() === "content-security-policy");
  assert.ok(meta, "missing Content-Security-Policy meta tag");
  return meta.getAttribute("content");
}

function assertAccessibleControls(document) {
  const labels = document.querySelectorAll("label");
  const controls = document.querySelectorAll("input, select, button");
  assert.ok(controls.some((control) => control.tagName === "input" && control.getAttribute("type") === "search"));
  for (const control of controls) {
    if (control.tagName === "button") {
      assert.ok(
        control.textContent.trim() !== "" || control.getAttribute("aria-label"),
        "button lacks an accessible name",
      );
      continue;
    }
    const id = control.id;
    const associated = id !== "" && labels.some((label) => label.getAttribute("for") === id);
    let nested = false;
    let parent = control.parentElement;
    while (parent) {
      if (parent.tagName === "label") nested = true;
      parent = parent.parentElement;
    }
    assert.ok(
      associated || nested || control.getAttribute("aria-label") || control.getAttribute("aria-labelledby"),
      `unlabelled ${control.tagName}#${id}`,
    );
  }
}

function assertSelfContainedPage(name, html) {
  assert.ok(html.indexOf(MARKERS[name]) >= 0 && html.indexOf(MARKERS[name]) < 512);
  const styles = inlineContents(html, "style");
  const scripts = inlineContents(html, "script");
  assert.equal(styles.length, 1);
  assert.equal(scripts.length, 1);
  const style = styles[0];
  const script = scripts[0];
  const document = parseMiniDocument(html);
  assert.equal(document.documentElement.getAttribute("lang"), "zh-CN");
  const viewport = document.querySelectorAll("meta").find((element) =>
    element.getAttribute("name")?.toLowerCase() === "viewport");
  assert.match(viewport?.getAttribute("content") ?? "", /width=device-width/iu);

  const csp = cspFor(document);
  assert.match(csp, /(?:^|;)\s*default-src\s+'none'(?:\s*;|$)/u);
  assert.ok(csp.includes(`'${sha256Source(style)}'`));
  assert.ok(csp.includes(`'${sha256Source(script)}'`));
  assert.equal(csp.includes("unsafe-inline"), false);
  assert.match(csp, /connect-src\s+'none'/u);

  for (const element of descendantElements(document)) {
    assert.equal(element.hasAttribute("style"), false, "inline style attribute found");
    for (const attribute of Object.keys(element.attributes)) {
      assert.equal(/^on/iu.test(attribute), false, `inline event handler ${attribute} found`);
    }
    for (const attribute of ["src", "href", "xlink:href", "action", "formaction", "poster"]) {
      const value = element.getAttribute(attribute);
      if (value !== null) assert.match(value, /^#/u, `external ${attribute}=${value}`);
    }
  }
  assert.doesNotMatch(style, /@import\b/iu);
  for (const match of style.matchAll(/url\(\s*([^)]+?)\s*\)/giu)) {
    const value = match[1].trim().replace(/^['"]|['"]$/gu, "");
    assert.match(value, /^#/u, `external CSS url(${value})`);
  }
  assert.doesNotMatch(
    script,
    /\binnerHTML\b|\beval\s*\(|\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b|\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/iu,
  );

  assertAccessibleControls(document);
  assert.ok(document.querySelectorAll("[aria-live]").some((element) => /显示\s*\d+\s*\/\s*\d+/u.test(element.textContent)));
  assert.match(visibleText(html), /清除/u);
  assert.match(visibleText(html), /没有符合条件/u);
  assert.match(visibleText(html), /筛选不改变/u);
  assert.match(style, /\.filters\s*\{[^{}]*display\s*:\s*none/iu);
  assert.match(style, /\.js\s+\.filters\s*\{[^{}]*display\s*:\s*(?:grid|flex|block)/iu);
  assert.match(style, /:focus-visible|:focus\b/iu);
  assert.match(style, /@media\s+print/iu);
  assert.match(script, /beforeprint/u);
  assert.match(script, /afterprint/u);
}

function assertHostileText(html, sentinel) {
  assert.equal((html.match(/<script\b/giu) ?? []).length, 1);
  assert.equal((html.match(/<\/script>/giu) ?? []).length, 1);
  assert.equal((html.match(/<style\b/giu) ?? []).length, 1);
  assert.equal((html.match(/<\/style>/giu) ?? []).length, 1);
  assert.equal((html.match(/<img\b/giu) ?? []).length, 0);
  assert.equal(html.includes("\u0001"), false);
  assert.equal(html.includes("\uD800"), false);
  const document = parseMiniDocument(html);
  const text = document.documentElement.textContent;
  assert.ok(text.includes(sentinel));
  assert.ok(text.includes('"</script><img onerror=x>'));
  assert.ok(text.includes("�"));
  const bidiText = descendantElements(document).filter((element) =>
    element.textContent.includes("\u202E"));
  assert.ok(
    bidiText.some((element) =>
      element.tagName === "bdi" || element.classList.contains("isolate") ||
      element.querySelectorAll("bdi, .isolate").some((child) => child.textContent.includes("\u202E"))),
    "bidi control is not isolated in visible text",
  );
  for (const element of descendantElements(document)) {
    for (const attribute of Object.keys(element.attributes)) {
      assert.equal(/^on/iu.test(attribute), false, `hostile text created ${attribute}`);
    }
  }
}

function hostilePages() {
  const attack = 'HOSTILE-SENTINEL "</script><img onerror=x> \u0001\uD800 \u202E';

  const plan = planSnapshot();
  plan.project.name = attack;
  plan.project.objective = attack;
  plan.nodes[0].children[0].children[0].children[0].title = attack;
  plan.nodes[0].children[0].children[0].children[0].category = attack;
  plan.nodes[0].children[0].children[0].children[0].description = attack;

  const repo = {
    contract: "pm.repo-snapshot",
    version: 1,
    name: attack,
    commit: "0123456789abcdef0123456789abcdef01234567",
    excluded: 0,
    entries: [{
      path: `folder/${attack}.js`,
      kind: "file",
      size: 1,
    }],
    changes: [{ path: `changed-${attack}`, from: null, index: "?", worktree: "?" }],
  };

  const hostileTable = attack;
  const hostileColumn = `column-${attack}`;
  const er = {
    contract: "pm.er-snapshot",
    version: 1,
    name: `${attack}.sqlite`,
    excluded: 0,
    views: [],
    tables: [
      tableValue(hostileTable, [column(hostileColumn, { type: `TYPE-${attack}` })]),
      tableValue("safe_target", [column("id", { nullable: false, primaryKey: 1 })]),
    ],
    foreignKeys: [],
    logicalRelations: [{
      from: hostileTable,
      columns: [hostileColumn],
      to: "safe_target",
      toColumns: ["id"],
      label: `LABEL-${attack}`,
    }],
  };

  const gantt = ganttSchedule();
  gantt.project.name = attack;
  gantt.project.objective = attack;
  gantt.nodes[0].children[0].children[0].children[0].title = attack;
  gantt.nodes[0].children[0].children[0].children[0].category = attack;

  return {
    attack,
    pages: {
      plan: renderPlanHtml(plan, { details: true, generatedAt: GENERATED_AT }),
      repo: renderRepoHtml(repo, { generatedAt: GENERATED_AT }),
      er: renderErHtml(er, { generatedAt: GENERATED_AT }),
      gantt: renderGanttHtml(gantt, { generatedAt: GENERATED_AT }),
    },
  };
}

function runGit(repo, env, args, options = {}) {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env,
    input: options.input,
    timeout: options.timeout ?? 30000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, options.status ?? 0, result.stderr);
  return result;
}

function frozenClockModule(root, generatedAt = "2099-01-02T03:04:05.000Z") {
  const path = join(root, "freeze-date.mjs");
  writeFileSync(
    path,
    `const NativeDate = globalThis.Date;\nconst frozen = ${JSON.stringify(generatedAt)};\nclass FrozenDate extends NativeDate {\n  constructor(...args) { if (args.length === 0) super(frozen); else super(...args); }\n  static now() { return NativeDate.parse(frozen); }\n}\nglobalThis.Date = FrozenDate;\n`,
  );
  return path;
}

function runHtmlCli(args, options = {}) {
  const nodeArgs = [];
  if (options.clock) nodeArgs.push("--import", pathToFileURL(options.clock).href);
  nodeArgs.push(htmlCliPath, ...args);
  return spawnSync(process.execPath, nodeArgs, {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    env: { ...process.env, ...(options.env ?? {}) },
    timeout: options.timeout ?? 30000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function assertCliSuccess(result) {
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal(result.stderr, "");
  return parseSingleJsonLine(result.stdout);
}

function assertCliFailure(result, code) {
  assert.equal(result.status, 1, result.stderr || result.error?.message);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr);
  assert.equal(payload.error.code, code);
  return payload;
}

function createCliFixture(t) {
  const root = temporaryDirectory(t, "pm-html-suite-cli-");
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  const globalConfig = join(home, "gitconfig");
  writeFileSync(globalConfig, "");
  const gitEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    LC_ALL: "C",
    LANG: "C",
  };
  runGit(project, gitEnv, ["init", "-q"]);
  runGit(project, gitEnv, ["config", "user.name", "REPO-AUTHOR-MUST-NOT-LEAK"]);
  runGit(project, gitEnv, ["config", "user.email", "repo-author-secret@example.invalid"]);
  writeFileSync(join(project, ".gitignore"), ".pm/\n");
  mkdirSync(join(project, "src"));
  const repoContent = "REPO-FILE-CONTENT-MUST-NOT-LEAK";
  writeFileSync(join(project, "src", "visible.js"), repoContent);
  runGit(project, gitEnv, ["add", ".gitignore", "src/visible.js"]);
  runGit(project, gitEnv, ["commit", "-q", "-m", "REPO-COMMIT-MESSAGE-MUST-NOT-LEAK"], {
    input: undefined,
  });
  runGit(project, gitEnv, ["remote", "add", "origin", "https://REPO-REMOTE-MUST-NOT-LEAK.invalid/private.git"]);

  ProjectStore.initialize(project, {
    name: "CLI suite project",
    objective: "Generate all four offline pages",
  });
  const rawInput = "PLAN-RAW-USER-TEXT-MUST-NOT-LEAK";
  const factValue = "PLAN-FACT-VALUE-MUST-NOT-LEAK";
  const auditActor = "PLAN-AUDIT-ACTOR-MUST-NOT-LEAK";
  const auditReason = "PLAN-AUDIT-REASON-MUST-NOT-LEAK";
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: 1,
      actor: auditActor,
      reason: auditReason,
      changes: [
        {
          op: "input.add",
          id: "U-SUITE-CONFIRM",
          kind: "user",
          text: rawInput,
          source: "synthetic suite fixture",
        },
        {
          op: "fact.set",
          key: "hidden.fact",
          value: factValue,
          certainty: "confirmed",
          inputId: "U-SUITE-CONFIRM",
        },
        { op: "node.add", id: "ROOT", title: "CLI root" },
        { op: "node.add", id: "MID", parentId: "ROOT", title: "CLI middle" },
        { op: "node.add", id: "DEEP", parentId: "MID", title: "CLI deep" },
        {
          op: "node.add",
          id: "MATCH",
          parentId: "DEEP",
          title: "CLI needle task",
          description: "CLI detail needle",
          category: "needle-category",
        },
        {
          op: "node.add",
          id: "OTHER",
          parentId: "ROOT",
          title: "CLI other task",
          category: "other-category",
        },
        {
          op: "node.add",
          id: "OUTSIDE",
          title: "CLI outside task",
          category: "outside-category",
        },
        {
          op: "workload.propose",
          id: "W-MATCH",
          nodeId: "MATCH",
          points: 1,
          rationale: "synthetic",
        },
        { op: "workload.confirm", id: "W-MATCH", inputId: "U-SUITE-CONFIRM" },
        {
          op: "workload.propose",
          id: "W-OTHER",
          nodeId: "OTHER",
          points: 2,
          rationale: "synthetic",
        },
        { op: "workload.confirm", id: "W-OTHER", inputId: "U-SUITE-CONFIRM" },
        {
          op: "workload.propose",
          id: "W-OUTSIDE",
          nodeId: "OUTSIDE",
          points: 3,
          rationale: "synthetic",
        },
        { op: "workload.confirm", id: "W-OUTSIDE", inputId: "U-SUITE-CONFIRM" },
      ],
    });
  } finally {
    store.close();
  }

  const runtimeSentinel = "RUNTIME-CONFIG-MUST-NOT-LEAK";
  const runtime = new RuntimeStore(projectDatabasePath(project));
  try {
    runtime.propose({
      schemaVersion: 1,
      host: "manual",
      dispatchMode: "manual",
      scheduler: { provider: "synthetic", model: runtimeSentinel },
      implementer: { provider: "synthetic", model: runtimeSentinel },
      tester: { provider: "synthetic", model: runtimeSentinel },
      compaction: { threshold: 0.7, capability: "unknown" },
    });
  } finally {
    runtime.close();
  }

  const dbFile = join(root, "fixture.sqlite");
  const erSecrets = {
    row: "ER-ROW-DATA-MUST-NOT-LEAK",
    defaultValue: "ER-DEFAULT-MUST-NOT-LEAK",
    check: "ER-CHECK-MUST-NOT-LEAK",
    trigger: "ER-TRIGGER-MUST-NOT-LEAK",
    viewSql: "ER-VIEW-SQL-MUST-NOT-LEAK",
  };
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE parent (
        id INTEGER PRIMARY KEY,
        value TEXT DEFAULT '${erSecrets.defaultValue}'
          CHECK (value <> '${erSecrets.check}')
      );
      CREATE TABLE child (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER REFERENCES parent(id)
      );
      INSERT INTO parent(id, value) VALUES (1, '${erSecrets.row}');
      CREATE TRIGGER secret_trigger AFTER INSERT ON child BEGIN
        SELECT '${erSecrets.trigger}';
      END;
      CREATE VIEW visible_view AS SELECT '${erSecrets.viewSql}' AS hidden FROM parent;
    `);
  } finally {
    db.close();
  }

  return {
    root,
    project,
    dbFile,
    gitEnv,
    clock: frozenClockModule(root),
    secrets: {
      rawInput,
      factValue,
      auditActor,
      auditReason,
      runtimeSentinel,
      repoContent,
      repoAuthor: "REPO-AUTHOR-MUST-NOT-LEAK",
      repoEmail: "repo-author-secret@example.invalid",
      repoMessage: "REPO-COMMIT-MESSAGE-MUST-NOT-LEAK",
      repoRemote: "REPO-REMOTE-MUST-NOT-LEAK",
      er: erSecrets,
    },
  };
}

function commandArguments(fixture, page, out, extra = []) {
  if (page === "plan") {
    return ["export", "--project", fixture.project, ...extra, "--out", out];
  }
  if (page === "repo") {
    return ["repo", "--project", fixture.project, ...extra, "--out", out];
  }
  if (page === "gantt") {
    return [
      "gantt",
      "--project",
      fixture.project,
      "--points-per-day",
      "1",
      ...extra,
      "--out",
      out,
    ];
  }
  return ["er", "--db", fixture.dbFile, ...extra, "--out", out];
}

function generateCliPages(fixture, outputDirectory) {
  mkdirSync(outputDirectory);
  const pages = {};
  for (const page of Object.keys(MARKERS)) {
    const out = join(outputDirectory, `${page}.html`);
    const result = runHtmlCli(commandArguments(fixture, page, out), {
      clock: fixture.clock,
      env: fixture.gitEnv,
      timeout: 60000,
    });
    const payload = assertCliSuccess(result);
    const bytes = readFileSync(out);
    assert.equal(payload.bytes, bytes.byteLength);
    pages[page] = { out, payload, bytes, html: bytes.toString("utf8") };
  }
  return pages;
}

function mode(path) {
  return statSync(path).mode & 0o777;
}

function explicitBranchScope(text, id) {
  if (!text.includes(id)) return false;
  return [
    /(?:仅|只)(?!读)(?:包含|含|显示|展示|导出|列出|保留)[^。；\n]{0,30}(?:所选|该|此|这个)?分支/u,
    /(?:所选|该|此|这个)?分支[^。；\n]{0,30}(?:仅|只)(?!读)(?:包含|含|显示|展示|导出|列出|保留)/u,
  ].some((pattern) => pattern.test(text));
}

test("all four pages satisfy the shared static offline, CSP, filter-label, no-JavaScript, and print-hook contract", async (t) => {
  const pages = renderedPages();
  for (const [name, html] of Object.entries(pages)) {
    await t.test(name, () => assertSelfContainedPage(name, html));
  }
});

test("status, schedule nature, and relationship kinds have textual equivalents rather than color alone", () => {
  const pages = renderedPages();
  const planText = visibleText(pages.plan);
  for (const label of ["已完成", "计划中", "受阻"]) assert.match(planText, new RegExp(label, "u"));
  const repoText = visibleText(pages.repo);
  for (const label of ["修改", "未跟踪", "文件", "目录"]) assert.match(repoText, new RegExp(label, "u"));
  const erText = visibleText(pages.er);
  assert.match(erText, /物理外键/u);
  assert.match(erText, /逻辑关系/u);
  const ganttText = visibleText(pages.gantt);
  assert.match(ganttText, /实际/u);
  assert.match(ganttText, /估算/u);
  assert.match(ganttText, /未排期/u);
});

test("hostile accepted text is rendered as inert text with control replacement and bidi isolation on every page", async (t) => {
  const { pages } = hostilePages();
  for (const [name, html] of Object.entries(pages)) {
    await t.test(name, () => assertHostileText(html, "HOSTILE-SENTINEL"));
  }
});

test("hostile plan and Gantt IDs expose the documented T-041 versus closed-ID page-contract conflict", () => {
  const hostileId = 'ID"</script>\u0001\u202E';
  const plan = planSnapshot();
  const planLeaf = plan.nodes[0].children[0].children[0].children[0];
  planLeaf.id = hostileId;
  for (const key of ["includedLeafIds", "missingWeightIds", "scopeConflictIds", "cancelledLeafIds"]) {
    plan.progress[key] = plan.progress[key].map((id) => id === "MATCH" ? hostileId : id);
  }
  assert.throws(
    () => renderPlanHtml(plan, { details: true, generatedAt: GENERATED_AT }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );

  const gantt = ganttSchedule();
  const ganttLeafValue = gantt.nodes[0].children[0].children[0].children[0];
  ganttLeafValue.id = hostileId;
  for (const key of ["includedLeafIds", "missingWeightIds", "scopeConflictIds", "cancelledLeafIds"]) {
    gantt.progress[key] = gantt.progress[key].map((id) => id === "MATCH" ? hostileId : id);
  }
  assert.throws(
    () => renderGanttHtml(gantt, { generatedAt: GENERATED_AT }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
});

test("plan filters apply immediately, intersect controls, retain/open ancestors, count direct matches, explain zero results, and clear to the initial state", () => {
  const html = renderPlanHtml(planSnapshot(), { details: true, generatedAt: GENERATED_AT });
  const { document } = executeInlineScript(html);
  const search = document.getElementById("task-search");
  const category = document.getElementById("category-filter");
  const unfinished = document.getElementById("unfinished-filter");
  const count = document.getElementById("filter-count");
  const empty = document.getElementById("empty-results");
  const match = elementByDataset(document, ".tree-item", "nodeId", "MATCH");
  const deep = elementByDataset(document, ".tree-item", "nodeId", "DEEP");
  const root = elementByDataset(document, ".tree-item", "nodeId", "ROOT");
  const outside = elementByDataset(document, ".tree-item", "nodeId", "OUTSIDE");
  const deepToggle = deep.querySelector(":scope > details.tree-node");
  const detailToggle = match.querySelector(":scope > details.node-detail");
  const detailLabel = match.querySelector(".detail-match-label");
  assert.equal(deepToggle.open, false);
  assert.equal(detailToggle.open, false);
  const overviewBefore = document.querySelector(".overview").textContent;

  search.value = "detail-only-needle";
  search.dispatchEvent(event("input"));
  assert.equal(count.textContent, "匹配 1 / 6 项，另显示 3 个上级");
  assert.equal(match.hidden, false);
  assert.equal(deep.hidden, false);
  assert.equal(root.hidden, false);
  assert.equal(outside.hidden, true);
  assert.equal(deepToggle.open, true);
  assert.equal(deep.classList.contains("path-only"), true);
  assert.equal(detailLabel.hidden, false);
  assert.equal(detailToggle.open, false, "filtering must not open task details");
  assert.equal(document.querySelector(".overview").textContent, overviewBefore);
  assert.ok(document.documentElement.textContent.includes("Outside blocked task"), "filtered content was removed from the file DOM");

  category.value = optionValue(category, "other-category");
  category.dispatchEvent(event("change"));
  assert.equal(count.textContent, "显示 0 / 6 项");
  assert.equal(empty.hidden, false);
  category.value = "";
  category.dispatchEvent(event("change"));
  assert.equal(count.textContent, "匹配 1 / 6 项，另显示 3 个上级");

  const planned = document.querySelectorAll("[data-status-filter]").find((box) => box.value === "planned");
  planned.checked = false;
  planned.dispatchEvent(event("change"));
  assert.equal(count.textContent, "显示 0 / 6 项");
  planned.checked = true;
  planned.dispatchEvent(event("change"));

  search.value = "other completed task";
  search.dispatchEvent(event("input"));
  assert.equal(count.textContent, "匹配 1 / 6 项，另显示 1 个上级");
  unfinished.checked = true;
  unfinished.dispatchEvent(event("change"));
  assert.equal(count.textContent, "显示 0 / 6 项");

  const clear = document.querySelector("[data-clear-filters]");
  clear.dispatchEvent(event("click"));
  assert.equal(search.value, "");
  assert.equal(category.value, "");
  assert.equal(unfinished.checked, false);
  assert.ok(document.querySelectorAll("[data-status-filter]").every((box) => box.checked));
  assert.equal(count.textContent, "显示 6 / 6 项");
  assert.equal(empty.hidden, true);
  assert.equal(deepToggle.open, false, "clear did not restore the pre-filter disclosure state");
  assert.equal(document.activeElement, search);
});

test("repository filters apply immediately, intersect extension, retain/open directory ancestors, count files only, and clear to the initial state", () => {
  const html = renderRepoHtml(repoSnapshot(), { generatedAt: GENERATED_AT });
  const { document } = executeInlineScript(html);
  const search = document.getElementById("path-search");
  const extension = document.getElementById("extension-filter");
  const count = document.getElementById("filter-count");
  const empty = document.getElementById("empty-results");
  const needle = elementByDataset(document, ".file-item", "path", "src/deep/needle.Js");
  const other = elementByDataset(document, ".file-item", "path", "src/deep/other.txt");
  const deepDirectory = needle.parentElement.closest(".directory-item");
  const srcDirectory = deepDirectory.parentElement.closest(".directory-item");
  const deepToggle = deepDirectory.querySelector(":scope > details.tree-node");
  const srcToggle = srcDirectory.querySelector(":scope > details.tree-node");
  assert.equal(deepToggle.open, false);
  assert.equal(srcToggle.open, false);
  const overviewBefore = document.querySelector(".overview").textContent;

  search.value = "needle";
  search.dispatchEvent(event("input"));
  assert.equal(count.textContent, "显示 1 / 3 个文件");
  assert.equal(needle.hidden, false);
  assert.equal(other.hidden, true);
  assert.equal(deepDirectory.hidden, false);
  assert.equal(srcDirectory.hidden, false);
  assert.equal(deepToggle.open, true);
  assert.equal(srcToggle.open, true);
  assert.equal(document.querySelector(".overview").textContent, overviewBefore);
  assert.ok(document.documentElement.textContent.includes("other.txt"), "filtered path was removed from the file DOM");

  extension.value = optionValue(extension, ".txt");
  extension.dispatchEvent(event("change"));
  assert.equal(count.textContent, "显示 0 / 3 个文件");
  assert.equal(empty.hidden, false);
  extension.value = "";
  extension.dispatchEvent(event("change"));
  assert.equal(count.textContent, "显示 1 / 3 个文件");

  search.value = "not-present";
  search.dispatchEvent(event("input"));
  assert.equal(count.textContent, "显示 0 / 3 个文件");
  assert.equal(empty.hidden, false);

  document.querySelector("[data-clear-filters]").dispatchEvent(event("click"));
  assert.equal(search.value, "");
  assert.equal(extension.value, "");
  assert.equal(count.textContent, "显示 3 / 3 个文件");
  assert.equal(empty.hidden, true);
  assert.equal(deepToggle.open, false);
  assert.equal(srcToggle.open, false);
  assert.equal(document.activeElement, search);
});

test("Gantt filters apply immediately, intersect state/nature/unfinished, retain/open ancestors, preserve dates/statistics, and clear to the initial state", () => {
  const html = renderGanttHtml(ganttSchedule(), { generatedAt: GENERATED_AT });
  const { document } = executeInlineScript(html);
  const search = document.getElementById("gantt-search");
  const state = document.getElementById("gantt-state");
  const kind = document.getElementById("gantt-kind");
  const unfinished = document.getElementById("gantt-unfinished");
  const count = document.getElementById("filter-count");
  const empty = document.getElementById("empty-results");
  const match = elementByDataset(document, ".tree-item", "nodeId", "MATCH");
  const deep = elementByDataset(document, ".tree-item", "nodeId", "DEEP");
  const outside = elementByDataset(document, ".tree-item", "nodeId", "OUTSIDE");
  const deepToggle = deep.querySelector(":scope > details.tree-node");
  assert.equal(deepToggle.open, false);
  const overviewBefore = document.querySelector(".overview").textContent;
  const timelineBefore = match.querySelector(".timeline").getAttribute("aria-label");

  search.value = "needle task";
  search.dispatchEvent(event("input"));
  assert.equal(count.textContent, "显示 1 / 6 项");
  assert.equal(match.hidden, false);
  assert.equal(deep.hidden, false);
  assert.equal(outside.hidden, true);
  assert.equal(deepToggle.open, true);
  assert.equal(deep.classList.contains("path-only"), true);
  assert.equal(document.querySelector(".overview").textContent, overviewBefore);
  assert.equal(match.querySelector(".timeline").getAttribute("aria-label"), timelineBefore);
  assert.ok(document.documentElement.textContent.includes("Outside blocked task"), "filtered task was removed from the file DOM");

  kind.value = "actual";
  kind.dispatchEvent(event("change"));
  assert.equal(count.textContent, "显示 0 / 6 项");
  kind.value = "";
  kind.dispatchEvent(event("change"));
  state.value = "done";
  state.dispatchEvent(event("change"));
  assert.equal(count.textContent, "显示 0 / 6 项");
  state.value = "";
  state.dispatchEvent(event("change"));

  search.value = "other completed task";
  search.dispatchEvent(event("input"));
  assert.equal(count.textContent, "显示 1 / 6 项");
  unfinished.checked = true;
  unfinished.dispatchEvent(event("change"));
  assert.equal(count.textContent, "显示 0 / 6 项");
  assert.equal(empty.hidden, false);

  document.querySelector("[data-clear-filters]").dispatchEvent(event("click"));
  assert.equal(search.value, "");
  assert.equal(state.value, "");
  assert.equal(kind.value, "");
  assert.equal(unfinished.checked, false);
  assert.equal(count.textContent, "显示 6 / 6 项");
  assert.equal(empty.hidden, true);
  assert.equal(deepToggle.open, false);
  assert.equal(document.activeElement, search);
});

test("ER filters keep graph/list results consistent, filter relation kinds, support selected neighborhoods, report hidden relations, and clear to the initial state", () => {
  const html = renderErHtml(erSnapshot(), { generatedAt: GENERATED_AT });
  const { document } = executeInlineScript(html);
  const search = document.getElementById("er-search");
  const relationType = document.getElementById("relation-type");
  const neighborhood = document.getElementById("selected-neighborhood");
  const count = document.getElementById("filter-count");
  const empty = document.getElementById("empty-results");
  const graphEmpty = document.getElementById("graph-empty");
  const details = Object.fromEntries(document.querySelectorAll("details.table-item").map((detail) => [detail.dataset.tableName, detail]));
  const nodes = Object.fromEntries(document.querySelectorAll(".er-node[data-table-index]").map((node) => {
    const detail = document.querySelectorAll("details.table-item").find((candidate) => candidate.dataset.tableIndex === node.dataset.tableIndex);
    return [detail.dataset.tableName, node];
  }));
  const physical = document.querySelectorAll(".er-edge[data-relation-id]").find((edge) => edge.dataset.kind === "physical");
  const logical = document.querySelectorAll(".er-edge[data-relation-id]").find((edge) => edge.dataset.kind === "logical");
  details.b_child.open = false;
  const overviewBefore = document.querySelector(".overview").textContent;

  search.value = "needle_column";
  search.dispatchEvent(event("input"));
  assert.equal(count.textContent, "显示 1 / 3 张表 · 隐藏 2 条关系");
  assert.equal(details.b_child.hidden, false);
  assert.equal(nodes.b_child.hidden, false);
  assert.equal(details.a_parent.hidden, true);
  assert.equal(nodes.a_parent.hidden, true);
  assert.equal(details.c_logical.hidden, true);
  assert.equal(nodes.c_logical.hidden, true);
  assert.equal(details.b_child.open, true);
  assert.equal(empty.hidden, true);
  assert.equal(graphEmpty.hidden, true);
  assert.equal(document.querySelector(".overview").textContent, overviewBefore);
  assert.ok(document.documentElement.textContent.includes("c_logical"), "filtered table was removed from the file DOM");

  search.value = "not-present";
  search.dispatchEvent(event("input"));
  assert.equal(count.textContent, "显示 0 / 3 张表 · 隐藏 2 条关系");
  assert.equal(empty.hidden, false);
  assert.equal(graphEmpty.hidden, false);

  document.querySelector("[data-clear-filters]").dispatchEvent(event("click"));
  assert.equal(details.b_child.open, false, "clear did not restore pre-filter detail state");
  relationType.value = "physical";
  relationType.dispatchEvent(event("change"));
  assert.equal(physical.hidden, false);
  assert.equal(logical.hidden, true);
  assert.equal(count.textContent, "显示 3 / 3 张表 · 隐藏 1 条关系");

  nodes.b_child.dispatchEvent(event("click"));
  assert.equal(neighborhood.disabled, false);
  assert.equal(details.b_child.open, true);
  neighborhood.checked = true;
  neighborhood.dispatchEvent(event("change"));
  assert.equal(details.b_child.hidden, false);
  assert.equal(details.a_parent.hidden, false);
  assert.equal(details.c_logical.hidden, true);
  assert.equal(count.textContent, "显示 2 / 3 张表 · 隐藏 1 条关系");

  document.querySelector("[data-clear-filters]").dispatchEvent(event("click"));
  assert.equal(search.value, "");
  assert.equal(relationType.value, "all");
  assert.equal(neighborhood.checked, false);
  assert.equal(neighborhood.disabled, true);
  assert.equal(count.textContent, "显示 3 / 3 张表 · 隐藏 0 条关系");
  assert.equal(empty.hidden, true);
  assert.equal(graphEmpty.hidden, true);
  assert.equal(document.activeElement, search);
});

test("user-facing documentation for every page states that filtering hides content and is not access control", async (t) => {
  const docs = {
    plan: "docs/html-view.md",
    repo: "docs/repo-view.md",
    er: "docs/er-view.md",
    gantt: "docs/gantt-view.md",
  };
  for (const [name, path] of Object.entries(docs)) {
    await t.test(name, () => {
      const text = readFileSync(path, "utf8");
      assert.match(text, /筛选只是隐藏，不是权限控制/u);
    });
  }
});

test("CLI pages omit each source class that the unified contract forbids", { timeout: 120000 }, async (t) => {
  const fixture = createCliFixture(t);
  const pages = generateCliPages(fixture, join(fixture.root, "forbidden-output"));

  await t.test("plan", () => {
    for (const forbidden of [
      fixture.secrets.rawInput,
      fixture.secrets.factValue,
      fixture.secrets.auditActor,
      fixture.secrets.auditReason,
      fixture.secrets.runtimeSentinel,
      projectDatabasePath(fixture.project),
    ]) {
      assert.equal(pages.plan.html.includes(forbidden), false, `plan leaked ${forbidden}`);
    }
    assert.ok(pages.plan.html.includes("CLI needle task"));
  });

  await t.test("gantt", () => {
    for (const forbidden of [
      fixture.secrets.rawInput,
      fixture.secrets.factValue,
      fixture.secrets.auditActor,
      fixture.secrets.auditReason,
      fixture.secrets.runtimeSentinel,
      projectDatabasePath(fixture.project),
    ]) {
      assert.equal(pages.gantt.html.includes(forbidden), false, `gantt leaked ${forbidden}`);
    }
    assert.ok(pages.gantt.html.includes("CLI needle task"));
  });

  await t.test("repo", () => {
    for (const forbidden of [
      fixture.secrets.repoContent,
      fixture.secrets.repoAuthor,
      fixture.secrets.repoEmail,
      fixture.secrets.repoMessage,
      fixture.secrets.repoRemote,
      fixture.project,
    ]) {
      assert.equal(pages.repo.html.includes(forbidden), false, `repo leaked ${forbidden}`);
    }
    assert.ok(pages.repo.html.includes("src"));
    assert.ok(pages.repo.html.includes("visible.js"));
  });

  await t.test("er", () => {
    for (const forbidden of Object.values(fixture.secrets.er)) {
      assert.equal(pages.er.html.includes(forbidden), false, `ER leaked ${forbidden}`);
    }
    assert.ok(pages.er.html.includes("parent"));
    assert.ok(pages.er.html.includes("visible_view"));
  });
});

test("the four CLI writers coexist, use 0600, replace only their own type, reject all cross-type overwrites, and leave no temporary files", { timeout: 180000 }, (t) => {
  const fixture = createCliFixture(t);
  const outputDirectory = join(fixture.root, "writer-output");
  const pages = generateCliPages(fixture, outputDirectory);
  assert.equal(new Set(Object.values(pages).map(({ out }) => out)).size, 4);
  for (const [page, value] of Object.entries(pages)) {
    if (POSIX_MODES) assert.equal(mode(value.out), 0o600, `${page} mode`);
    assert.ok(value.bytes.subarray(0, 512).toString("utf8").includes(MARKERS[page]));
  }

  for (const source of Object.keys(MARKERS)) {
    for (const target of Object.keys(MARKERS)) {
      if (source === target) continue;
      const before = readFileSync(pages[target].out);
      const result = runHtmlCli(commandArguments(fixture, source, pages[target].out), {
        clock: fixture.clock,
        env: fixture.gitEnv,
        timeout: 60000,
      });
      assertCliFailure(result, "OUTPUT_EXISTS");
      assert.deepEqual(readFileSync(pages[target].out), before, `${source} changed ${target}`);
    }
  }

  for (const [page, value] of Object.entries(pages)) {
    chmodSync(value.out, 0o644);
    const result = runHtmlCli(commandArguments(fixture, page, value.out), {
      clock: fixture.clock,
      env: fixture.gitEnv,
      timeout: 60000,
    });
    assertCliSuccess(result);
    if (POSIX_MODES) assert.equal(mode(value.out), 0o600, `${page} replacement mode`);
    assert.ok(readFileSync(value.out).subarray(0, 512).toString("utf8").includes(MARKERS[page]));
  }
  assert.deepEqual(
    readdirSync(outputDirectory).filter((name) => name.includes(".tmp-")),
    [],
  );
});

test("fixed input and generation time produce byte-identical CLI pages for all four commands", { timeout: 120000 }, (t) => {
  const fixture = createCliFixture(t);
  const first = generateCliPages(fixture, join(fixture.root, "repro-first"));
  const second = generateCliPages(fixture, join(fixture.root, "repro-second"));
  for (const page of Object.keys(MARKERS)) {
    assert.deepEqual(second[page].bytes, first[page].bytes, `${page} output is not reproducible`);
  }
});

test("a plan --root page explicitly says it contains only the selected branch", () => {
  const html = renderPlanHtml(planSnapshot({ branch: true }), {
    details: true,
    generatedAt: GENERATED_AT,
  });
  const text = visibleText(html);
  assert.ok(
    explicitBranchScope(text, "ROOT"),
    `branch scope is not explicit in page text: ${text.slice(0, 500)}`,
  );
});

test("a Gantt --root page explicitly says it contains only the selected branch", () => {
  const html = renderGanttHtml(ganttSchedule({ branch: true }), {
    generatedAt: GENERATED_AT,
  });
  const text = visibleText(html);
  assert.ok(
    explicitBranchScope(text, "ROOT"),
    `branch scope is not explicit in page text: ${text.slice(0, 500)}`,
  );
});
