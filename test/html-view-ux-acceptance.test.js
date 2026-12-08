import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";
import { renderPlanHtml } from "../src/html-view.js";
import { ProjectStore } from "../src/project-store.js";

const GENERATED_AT = "2032-06-07T08:09:10.000Z";
const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const htmlCliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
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

function temporaryDirectory(t, prefix = "pm-html-view-ux-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function normalizeText(value) {
  return String(value).replace(/\s+/gu, " ").trim();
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

function splitSelectorList(selector) {
  const values = [];
  let start = 0;
  let square = 0;
  let round = 0;
  let quote = null;
  for (let index = 0; index < selector.length; index += 1) {
    const character = selector[index];
    if (quote !== null) {
      if (character === quote && selector[index - 1] !== "\\") quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "[") square += 1;
    else if (character === "]") square -= 1;
    else if (character === "(") round += 1;
    else if (character === ")") round -= 1;
    else if (character === "," && square === 0 && round === 0) {
      values.push(selector.slice(start, index).trim());
      start = index + 1;
    }
  }
  values.push(selector.slice(start).trim());
  return values.filter(Boolean);
}

function tokenizeSelector(selector) {
  const tokens = [];
  let buffer = "";
  let relation = null;
  let square = 0;
  let round = 0;
  let quote = null;
  const push = () => {
    const simple = buffer.trim();
    if (simple === "") return;
    tokens.push({
      simple,
      relation: tokens.length === 0 ? null : relation ?? "descendant",
    });
    buffer = "";
    relation = null;
  };

  for (let index = 0; index < selector.length; index += 1) {
    const character = selector[index];
    if (quote !== null) {
      buffer += character;
      if (character === quote && selector[index - 1] !== "\\") quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      buffer += character;
      continue;
    }
    if (character === "[") square += 1;
    else if (character === "]") square -= 1;
    else if (character === "(") round += 1;
    else if (character === ")") round -= 1;

    if (square === 0 && round === 0 && character === ">") {
      push();
      relation = "child";
      continue;
    }
    if (square === 0 && round === 0 && /\s/u.test(character)) {
      if (buffer.trim() !== "") push();
      if (relation === null) relation = "descendant";
      continue;
    }
    buffer += character;
  }
  push();
  return tokens;
}

function attributeMatches(actual, operator, expected) {
  if (operator === undefined) return actual !== null;
  if (actual === null) return false;
  if (operator === "=") return actual === expected;
  if (operator === "^=") return actual.startsWith(expected);
  if (operator === "$=") return actual.endsWith(expected);
  if (operator === "*=") return actual.includes(expected);
  if (operator === "~=") return actual.split(/\s+/u).includes(expected);
  if (operator === "|=") return actual === expected || actual.startsWith(`${expected}-`);
  return false;
}

function simpleSelectorMatches(element, selector) {
  if (selector === ":scope") return true;
  if (element?.nodeType !== 1) return false;
  let source = selector.trim();

  const negations = [];
  source = source.replace(/:not\(([^()]*)\)/gu, (_, inner) => {
    negations.push(inner.trim());
    return "";
  });
  if (negations.some((inner) => simpleSelectorMatches(element, inner))) return false;

  if (source.includes(":checked") && !element.checked) return false;
  if (source.includes(":disabled") && !element.disabled) return false;
  if (source.includes(":first-child")) {
    if (element.parentElement?.children[0] !== element) return false;
  }
  if (source.includes(":last-child")) {
    if (element.parentElement?.children.at(-1) !== element) return false;
  }
  source = source.replace(
    /:(?:scope|checked|disabled|enabled|first-child|last-child|focus|focus-visible|hover|active)/gu,
    "",
  );

  const tag = /^(\*|[A-Za-z][A-Za-z0-9-]*)/u.exec(source)?.[1]?.toLowerCase();
  if (tag && tag !== "*" && element.tagName !== tag) return false;

  const id = /#([A-Za-z0-9_-]+)/u.exec(source)?.[1];
  if (id !== undefined && element.id !== id) return false;

  for (const match of source.matchAll(/\.([A-Za-z0-9_-]+)/gu)) {
    if (!element.classList.contains(match[1])) return false;
  }

  const attributePattern = /\[([^\]\s~|^$*!=]+)\s*(?:(\^=|\$=|\*=|~=|\|=|=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\s*\]/gu;
  for (const match of source.matchAll(attributePattern)) {
    const name = match[1].toLowerCase();
    const expected = decodeHtml(match[3] ?? match[4] ?? match[5] ?? "");
    if (!attributeMatches(element.getAttribute(name), match[2], expected)) return false;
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
  for (const branch of splitSelectorList(selector)) {
    const tokens = tokenizeSelector(branch);
    if (tokens.length === 0) continue;
    let current;
    if (tokens[0].simple === ":scope") {
      current = [root];
    } else {
      current = descendantElements(root).filter((element) =>
        simpleSelectorMatches(element, tokens[0].simple),
      );
    }
    for (const token of tokens.slice(1)) {
      const candidates = [];
      for (const node of current) {
        if (token.relation === "child") {
          candidates.push(...(node.childNodes ?? []).filter((child) => child.nodeType === 1));
        } else {
          candidates.push(...descendantElements(node));
        }
      }
      current = candidates.filter((element) =>
        simpleSelectorMatches(element, token.simple),
      );
    }
    for (const element of current) {
      if (!seen.has(element)) {
        seen.add(element);
        output.push(element);
      }
    }
  }
  return output;
}

class MiniEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles ?? true;
    this.cancelable = init.cancelable ?? true;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.immediatePropagationStopped = false;
    Object.assign(this, init);
  }

  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation() {
    this.propagationStopped = true;
  }

  stopImmediatePropagation() {
    this.immediatePropagationStopped = true;
    this.propagationStopped = true;
  }
}

class MiniClassList {
  constructor(element, initial = "") {
    this.element = element;
    this.values = new Set(String(initial).split(/\s+/u).filter(Boolean));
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

  [Symbol.iterator]() {
    return this.values[Symbol.iterator]();
  }
}

function dataProperty(name) {
  return name
    .slice(5)
    .replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase());
}

function invokeListener(listener, event) {
  if (typeof listener === "function") listener(event);
  else listener?.handleEvent?.(event);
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
    this._checked = Object.hasOwn(this.attributes, "checked");
    this._disabled = Object.hasOwn(this.attributes, "disabled");
    this._hidden = Object.hasOwn(this.attributes, "hidden");
    this._open = Object.hasOwn(this.attributes, "open");
    this.scrollIntoViewCalls = [];
  }

  get id() {
    return this.attributes.id ?? "";
  }

  get className() {
    return this.attributes.class ?? "";
  }

  get parentElement() {
    return this.parentNode?.nodeType === 1 ? this.parentNode : null;
  }

  get children() {
    return this.childNodes.filter((child) => child.nodeType === 1);
  }

  get firstElementChild() {
    return this.children[0] ?? null;
  }

  get textContent() {
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    const child = new MiniText(String(value), this.ownerDocument);
    child.parentNode = this;
    this.childNodes = [child];
  }

  get checked() {
    return this._checked;
  }

  set checked(value) {
    this._checked = Boolean(value);
  }

  get disabled() {
    return this._disabled;
  }

  set disabled(value) {
    this._disabled = Boolean(value);
    if (this._disabled) this.attributes.disabled = "";
    else delete this.attributes.disabled;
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

  get href() {
    return this.attributes.href ?? "";
  }

  get hash() {
    const href = this.href;
    const index = href.indexOf("#");
    return index === -1 ? "" : href.slice(index);
  }

  get tabIndex() {
    if (Object.hasOwn(this.attributes, "tabindex")) {
      return Number.parseInt(this.attributes.tabindex, 10);
    }
    if (
      this.tagName === "summary" ||
      this.tagName === "button" ||
      this.tagName === "input" ||
      this.tagName === "select" ||
      (this.tagName === "a" && this.href !== "")
    ) {
      return 0;
    }
    return -1;
  }

  set tabIndex(value) {
    this.attributes.tabindex = String(value);
  }

  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  contains(candidate) {
    let current = candidate;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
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
    if (key === "checked") this._checked = true;
    if (key === "disabled") this._disabled = true;
    if (key === "hidden") this._hidden = true;
    if (key === "open") this._open = true;
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    delete this.attributes[key];
    if (key.startsWith("data-")) delete this.dataset[dataProperty(key)];
    if (key === "checked") this._checked = false;
    if (key === "disabled") this._disabled = false;
    if (key === "hidden") this._hidden = false;
    if (key === "open") this._open = false;
  }

  toggleAttribute(name, force) {
    const next = force === undefined ? !this.hasAttribute(name) : Boolean(force);
    if (next) this.setAttribute(name, "");
    else this.removeAttribute(name);
    return next;
  }

  matches(selector) {
    return splitSelectorList(selector).some((branch) => {
      const tokens = tokenizeSelector(branch);
      return tokens.length === 1 && simpleSelectorMatches(this, tokens[0].simple);
    });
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
      if (current.matches(selector)) return current;
      current = current.parentElement;
    }
    return null;
  }

  addEventListener(type, listener) {
    const values = this.listeners.get(type) ?? [];
    values.push(listener);
    this.listeners.set(type, values);
  }

  removeEventListener(type, listener) {
    const values = this.listeners.get(type) ?? [];
    this.listeners.set(type, values.filter((candidate) => candidate !== listener));
  }

  dispatchEvent(input) {
    const event = input instanceof MiniEvent
      ? input
      : new MiniEvent(input.type ?? input, input);
    if (event.target === undefined || event.target === null) event.target = this;
    const path = [this];
    let current = this.parentNode;
    while (current) {
      path.push(current);
      current = current.parentNode;
    }
    if (this.ownerDocument?.defaultView) path.push(this.ownerDocument.defaultView);
    for (const target of path) {
      event.currentTarget = target;
      for (const listener of target.listeners?.get(event.type) ?? []) {
        invokeListener(listener, event);
        if (event.immediatePropagationStopped) break;
      }
      if (!event.bubbles || event.propagationStopped) break;
    }
    return !event.defaultPrevented;
  }

  click() {
    return this.dispatchEvent(new MiniEvent("click"));
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  scrollIntoView(options) {
    this.scrollIntoViewCalls.push(options);
  }
}

class MiniDocument {
  constructor() {
    this.nodeType = 9;
    this.tagName = "#document";
    this.childNodes = [];
    this.documentElement = null;
    this.activeElement = null;
    this.listeners = new Map();
    this.defaultView = null;
  }

  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    if (child.tagName === "html") this.documentElement = child;
    return child;
  }

  get body() {
    return this.querySelector("body");
  }

  querySelectorAll(selector) {
    return querySelectorAllFrom(this, selector);
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getElementById(id) {
    return descendantElements(this).find((element) => element.id === id) ?? null;
  }

  addEventListener(type, listener) {
    const values = this.listeners.get(type) ?? [];
    values.push(listener);
    this.listeners.set(type, values);
  }

  removeEventListener(type, listener) {
    const values = this.listeners.get(type) ?? [];
    this.listeners.set(type, values.filter((candidate) => candidate !== listener));
  }
}

class MiniWindow {
  constructor() {
    this.listeners = new Map();
    this.location = { hash: "" };
  }

  addEventListener(type, listener) {
    const values = this.listeners.get(type) ?? [];
    values.push(listener);
    this.listeners.set(type, values);
  }

  removeEventListener(type, listener) {
    const values = this.listeners.get(type) ?? [];
    this.listeners.set(type, values.filter((candidate) => candidate !== listener));
  }

  dispatchEvent(input) {
    const event = input instanceof MiniEvent
      ? input
      : new MiniEvent(input.type ?? input, input);
    event.target ??= this;
    event.currentTarget = this;
    for (const listener of this.listeners.get(event.type) ?? []) {
      invokeListener(listener, event);
      if (event.immediatePropagationStopped) break;
    }
    return !event.defaultPrevented;
  }
}

function parseDocument(html) {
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
    if (token !== "") {
      stack.at(-1).appendChild(new MiniText(decodeHtml(token), document));
    }
  }
  for (const select of document.querySelectorAll("select")) {
    const options = select.querySelectorAll("option");
    const selected = options.find((option) => option.hasAttribute("selected")) ?? options[0];
    if (selected) select.value = selected.getAttribute("value") ?? selected.textContent;
  }
  return document;
}

function inlineContent(html, tag) {
  const matches = [
    ...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "giu")),
  ];
  assert.equal(matches.length, 1, `expected exactly one inline ${tag}`);
  return matches[0][1];
}

function executePageScript(html) {
  const document = parseDocument(html);
  const window = new MiniWindow();
  document.defaultView = window;
  window.document = document;
  const immediate = (operation) => {
    operation();
    return 1;
  };
  const context = {
    document,
    window,
    location: window.location,
    history: { replaceState() {} },
    CSS: {
      escape(value) {
        return String(value).replace(/[^A-Za-z0-9_-]/gu, (character) =>
          `\\${character.codePointAt(0).toString(16)} `);
      },
    },
    Element: MiniElement,
    HTMLElement: MiniElement,
    Event: MiniEvent,
    queueMicrotask: (operation) => operation(),
    requestAnimationFrame: immediate,
    cancelAnimationFrame() {},
    setTimeout: immediate,
    clearTimeout() {},
  };
  window.requestAnimationFrame = immediate;
  window.cancelAnimationFrame = () => {};
  window.setTimeout = immediate;
  window.clearTimeout = () => {};
  vm.runInNewContext(inlineContent(html, "script"), context, { timeout: 5000 });
  return { document, window };
}

function event(type, extra = {}) {
  return new MiniEvent(type, extra);
}

function planNode(id, title, overrides = {}) {
  const children = overrides.children ?? [];
  const state = overrides.state ?? "planned";
  return {
    id,
    title,
    parentId: overrides.parentId ?? null,
    description: overrides.description ?? "",
    category: overrides.category ?? "综合",
    state,
    acceptance: overrides.acceptance ?? "",
    evidence: overrides.evidence ?? "",
    inputId: overrides.inputId ?? null,
    questionIds: overrides.questionIds ?? [],
    effectivePoints: children.length > 0 || state === "cancelled"
      ? null
      : overrides.effectivePoints ?? 1,
    children,
  };
}

function flattenNodes(nodes) {
  const values = [];
  const visit = (node) => {
    values.push(node);
    for (const child of node.children) visit(child);
  };
  for (const node of nodes) visit(node);
  return values;
}

function planSnapshot(nodes, openQuestions = [], rootId = null, projectOverrides = {}) {
  const flat = flattenNodes(nodes);
  const leaves = flat.filter((node) => node.children.length === 0);
  const included = leaves.filter((node) => node.state !== "cancelled");
  const done = included.filter((node) => node.state === "done");
  const total = included.reduce((sum, node) => sum + node.effectivePoints, 0);
  const completed = done.reduce((sum, node) => sum + node.effectivePoints, 0);
  return {
    contract: "pm.plan-snapshot",
    version: 1,
    project: {
      id: projectOverrides.id ?? "project-059",
      name: projectOverrides.name ?? "Synthetic UX project",
      objective: projectOverrides.objective ?? "Exercise the T-059 HTML contract",
      revision: projectOverrides.revision ?? 5,
    },
    rootId,
    nodes,
    progress: {
      projectId: projectOverrides.id ?? "project-059",
      revision: projectOverrides.revision ?? 5,
      rootId,
      status: included.length === 0 ? "empty" : "ready",
      totalPoints: included.length === 0 ? null : total,
      completedPoints: included.length === 0 ? null : completed,
      percentage: included.length === 0
        ? null
        : Number(((completed / total) * 100).toFixed(2)),
      knownTotalPoints: total,
      knownCompletedPoints: completed,
      includedLeafIds: included.map(({ id }) => id),
      cancelledLeafIds: leaves
        .filter((node) => node.state === "cancelled")
        .map(({ id }) => id),
      missingWeightIds: [],
      scopeConflictIds: [],
    },
    openQuestions,
  };
}

function detailSnapshot() {
  const title = 'Leaf <em> & "quoted"';
  const leaf = planNode("DETAIL-LEAF", title, {
    parentId: "DETAIL-ROOT",
    description: "Detail body",
  });
  const root = planNode("DETAIL-ROOT", "Parent task", {
    children: [leaf],
  });
  return { snapshot: planSnapshot([root]), titles: new Map([
    ["DETAIL-ROOT", "Parent task"],
    ["DETAIL-LEAF", title],
  ]) };
}

function actionSnapshot() {
  const blockedOne = planNode("BLOCK-1", "Blocked child one", {
    parentId: "BLOCK-PARENT",
    state: "blocked",
  });
  const blockedTwo = planNode("BLOCK-2", "Blocked child two", {
    parentId: "BLOCK-PARENT",
    state: "blocked",
  });
  const blockedParent = planNode("BLOCK-PARENT", "Blocked parent", {
    parentId: "ROOT",
    state: "blocked",
    children: [blockedOne, blockedTwo],
  });
  const blockedThree = planNode("BLOCK-3", "Blocked nested leaf", {
    parentId: "GROUP",
    state: "blocked",
  });
  const blockedFour = planNode("BLOCK-4", "Blocked nested sibling", {
    parentId: "GROUP",
    state: "blocked",
  });
  const group = planNode("GROUP", "Planned group", {
    parentId: "ROOT",
    children: [blockedThree, blockedFour],
  });
  const blockedFive = planNode("BLOCK-5", "Blocked fifth leaf", {
    parentId: "ROOT",
    state: "blocked",
  });
  const blockedSix = planNode("BLOCK-6", "Blocked sixth leaf", {
    parentId: "ROOT",
    state: "blocked",
  });
  const done = planNode("DONE", "Completed leaf", {
    parentId: "ROOT",
    state: "done",
  });
  const cancelled = planNode("CANCELLED", "Cancelled leaf", {
    parentId: "ROOT",
    state: "cancelled",
  });
  const root = planNode("ROOT", "Action root", {
    children: [
      blockedParent,
      group,
      blockedFive,
      blockedSix,
      done,
      cancelled,
    ],
  });
  return planSnapshot([root], [
    { id: "Q-FIRST", text: "QUESTION-FIRST-BODY-SENTINEL" },
    { id: "Q-SECOND", text: "QUESTION-SECOND-BODY-SENTINEL" },
  ]);
}

function pathSnapshot() {
  const match = planNode("MATCH", "Unique needle task", {
    parentId: "MID",
  });
  const mid = planNode("MID", "Middle path", {
    parentId: "ROOT",
    children: [match],
  });
  const root = planNode("ROOT", "Root path", { children: [mid] });
  const other = Array.from({ length: 6 }, (_, index) =>
    planNode(`SOLO-${index + 1}`, `Solo task ${index + 1}`));
  return planSnapshot([root, ...other]);
}

function render(snapshot, details = true) {
  return renderPlanHtml(snapshot, { details, generatedAt: GENERATED_AT });
}

function closestNodeItem(element) {
  let current = element;
  while (current?.nodeType === 1) {
    if (current.hasAttribute("data-node-id")) return current;
    current = current.parentElement;
  }
  return null;
}

function itemByNodeId(document, id) {
  const item = document.querySelectorAll("[data-node-id]").find(
    (candidate) => candidate.dataset.nodeId === id,
  );
  assert.ok(item, `missing rendered task ${id}`);
  return item;
}

function taskRow(item) {
  const explicit = item.querySelectorAll(".task-row, [data-task-row]").find(
    (candidate) => closestNodeItem(candidate) === item,
  );
  if (explicit) return explicit;
  const id = item.dataset.nodeId;
  const candidates = descendantElements(item).filter((candidate) =>
    closestNodeItem(candidate) === item &&
    ["summary", "div", "li"].includes(candidate.tagName) &&
    normalizeText(candidate.textContent).includes(id));
  candidates.sort((left, right) => left.textContent.length - right.textContent.length);
  assert.ok(candidates[0], `missing task row for ${id}`);
  return candidates[0];
}

function treeToggle(item) {
  return item.querySelectorAll("details").find((details) => {
    if (closestNodeItem(details) !== item) return false;
    const summary = details.children.find((child) => child.tagName === "summary");
    return summary === taskRow(item);
  }) ?? null;
}

function parentTaskItem(item) {
  let current = item.parentElement;
  while (current) {
    if (current.hasAttribute("data-node-id")) return current;
    current = current.parentElement;
  }
  return null;
}

function headingByText(document, text) {
  return document.querySelectorAll("h1, h2, h3, h4, h5, h6").find(
    (heading) => normalizeText(heading.textContent) === text,
  ) ?? null;
}

function containingSection(element) {
  let current = element;
  while (current) {
    if (["section", "article", "aside"].includes(current.tagName)) return current;
    current = current.parentElement;
  }
  return element?.parentElement ?? null;
}

function needsActionSection(document) {
  const heading = headingByText(document, "需要处理");
  return heading ? containingSection(heading) : null;
}

function textExcluding(node, excluded) {
  if (node === excluded) return "";
  if (node.nodeType === 3) return node.textContent;
  return (node.childNodes ?? []).map((child) => textExcluding(child, excluded)).join("");
}

function isDomVisible(element) {
  let current = element;
  while (current?.nodeType === 1) {
    if (current.hidden || current.getAttribute("aria-hidden") === "true") return false;
    current = current.parentElement;
  }
  return true;
}

function parseDeclarations(body) {
  const values = Object.create(null);
  for (const declaration of body.split(";")) {
    const separator = declaration.indexOf(":");
    if (separator === -1) continue;
    const name = declaration.slice(0, separator).trim().toLowerCase();
    const value = declaration.slice(separator + 1).trim();
    if (name !== "") values[name] = value;
  }
  return values;
}

function matchingBrace(source, openIndex) {
  let depth = 0;
  let quote = null;
  for (let index = openIndex; index < source.length; index += 1) {
    const character = source[index];
    if (quote !== null) {
      if (character === quote && source[index - 1] !== "\\") quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "{") depth += 1;
    if (character === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function parseCssRules(source, media = [], output = []) {
  const css = source.replace(/\/\*[\s\S]*?\*\//gu, "");
  let cursor = 0;
  while (cursor < css.length) {
    const open = css.indexOf("{", cursor);
    if (open === -1) break;
    const prelude = css.slice(cursor, open).trim();
    const close = matchingBrace(css, open);
    if (close === -1) break;
    const body = css.slice(open + 1, close);
    if (/^@media\b/iu.test(prelude)) {
      parseCssRules(body, [...media, prelude], output);
    } else if (/^@(?:supports|layer)\b/iu.test(prelude)) {
      parseCssRules(body, media, output);
    } else if (!prelude.startsWith("@")) {
      output.push({
        selector: prelude,
        declarations: parseDeclarations(body),
        media,
      });
    }
    cursor = close + 1;
  }
  return output;
}

function selectorTargetsDetail(selector, parentClasses, summaryClasses) {
  return splitSelectorList(selector).some((branch) => {
    const hasSummaryClass = summaryClasses.some((name) =>
      branch.includes(`.${name}`));
    const hasParentClass = parentClasses.some((name) =>
      branch.includes(`.${name}`));
    const mentionsSummary = /(^|[\s>+~])summary(?=[:.#\s>+~]|$)/u.test(branch);
    return hasSummaryClass || (hasParentClass && mentionsSummary) || branch.trim() === "summary";
  });
}

function mergeDeclarations(rules, predicate) {
  const merged = Object.create(null);
  for (const rule of rules) {
    if (!predicate(rule)) continue;
    Object.assign(merged, rule.declarations);
  }
  return merged;
}

function cssLength(value, fontSize = 16) {
  if (value === undefined) return null;
  const match = /^(-?\d+(?:\.\d+)?)(px|rem|em)?$/u.exec(value.trim());
  if (!match) return null;
  const number = Number(match[1]);
  if (match[2] === "rem") return number * 16;
  if (match[2] === "em") return number * fontSize;
  return number;
}

function boxSides(declarations, property, fontSize) {
  const sides = { top: 0, right: 0, bottom: 0, left: 0 };
  const shorthand = declarations[property];
  if (shorthand) {
    const values = shorthand.split(/\s+/u).map((value) => cssLength(value, fontSize));
    if (values.every((value) => value !== null)) {
      if (values.length === 1) {
        sides.top = sides.right = sides.bottom = sides.left = values[0];
      } else if (values.length === 2) {
        sides.top = sides.bottom = values[0];
        sides.right = sides.left = values[1];
      } else if (values.length === 3) {
        sides.top = values[0];
        sides.right = sides.left = values[1];
        sides.bottom = values[2];
      } else if (values.length >= 4) {
        [sides.top, sides.right, sides.bottom, sides.left] = values;
      }
    }
  }
  const block = cssLength(declarations[`${property}-block`], fontSize);
  if (block !== null) sides.top = sides.bottom = block;
  const inline = cssLength(declarations[`${property}-inline`], fontSize);
  if (inline !== null) sides.left = sides.right = inline;
  for (const side of ["top", "right", "bottom", "left"]) {
    const explicit = cssLength(declarations[`${property}-${side}`], fontSize);
    if (explicit !== null) sides[side] = explicit;
  }
  const blockStart = cssLength(declarations[`${property}-block-start`], fontSize);
  const blockEnd = cssLength(declarations[`${property}-block-end`], fontSize);
  if (blockStart !== null) sides.top = blockStart;
  if (blockEnd !== null) sides.bottom = blockEnd;
  return sides;
}

function borderWidth(declarations, side, fontSize) {
  const explicit = cssLength(declarations[`border-${side}-width`], fontSize);
  if (explicit !== null) return explicit;
  const blockName = side === "top" ? "border-block-start-width" : "border-block-end-width";
  const block = cssLength(declarations[blockName], fontSize);
  if (block !== null) return block;
  const width = declarations["border-width"]?.split(/\s+/u)[0];
  const parsedWidth = cssLength(width, fontSize);
  if (parsedWidth !== null) return parsedWidth;
  const border = declarations.border ?? declarations[`border-${side}`] ?? declarations[side === "top" ? "border-block-start" : "border-block-end"];
  const match = border?.match(/(?:^|\s)(\d+(?:\.\d+)?(?:px|rem|em)?)(?:\s|$)/u);
  return match ? cssLength(match[1], fontSize) ?? 0 : 0;
}

function computedControlHeight(declarations) {
  const fontSize = cssLength(declarations["font-size"], 16) ?? 16;
  const lineHeightValue = declarations["line-height"];
  let lineHeight = fontSize * 1.2;
  if (lineHeightValue) {
    const number = Number(lineHeightValue);
    lineHeight = Number.isFinite(number)
      ? fontSize * number
      : cssLength(lineHeightValue, fontSize) ?? lineHeight;
  }
  const padding = boxSides(declarations, "padding", fontSize);
  const natural = lineHeight + padding.top + padding.bottom +
    borderWidth(declarations, "top", fontSize) +
    borderWidth(declarations, "bottom", fontSize);
  const height = cssLength(declarations.height ?? declarations["block-size"], fontSize);
  const minimum = cssLength(
    declarations["min-height"] ?? declarations["min-block-size"],
    fontSize,
  );
  return Math.max(natural, height ?? 0, minimum ?? 0);
}

function hasVisibleBorder(declarations) {
  const values = [
    declarations.border,
    declarations["border-block"],
    declarations["border-inline"],
    declarations["border-top"],
    declarations["border-bottom"],
  ].filter(Boolean).join(" ");
  if (/\bnone\b|(?:^|\s)0(?:px)?(?:\s|$)/iu.test(values) && !/\b[1-9]\d*(?:\.\d+)?px\b/u.test(values)) {
    return false;
  }
  if (/\b(?:solid|dashed|dotted|double)\b/iu.test(values) && /\b(?:0\.\d*[1-9]|[1-9]\d*(?:\.\d+)?)px\b/u.test(values)) {
    return true;
  }
  const width = cssLength(declarations["border-width"]?.split(/\s+/u)[0]);
  const style = declarations["border-style"];
  return width !== null && width > 0 && style !== "none";
}

function mediaCoversWidth(media, width) {
  if (media.length === 0) return true;
  for (const condition of media) {
    if (/\bprint\b/iu.test(condition)) return false;
    const max = condition.match(/max-width\s*:\s*(\d+(?:\.\d+)?)px/iu)?.[1]
      ?? condition.match(/width\s*<=\s*(\d+(?:\.\d+)?)px/iu)?.[1];
    const min = condition.match(/min-width\s*:\s*(\d+(?:\.\d+)?)px/iu)?.[1]
      ?? condition.match(/width\s*>=\s*(\d+(?:\.\d+)?)px/iu)?.[1];
    if (max !== undefined && width > Number(max)) return false;
    if (min !== undefined && width < Number(min)) return false;
    if (/prefers-/iu.test(condition)) return false;
  }
  return true;
}

function assertVisuallyHidden(styleRules, element) {
  const classes = [...element.classList];
  assert.ok(classes.length > 0, "accessible-name suffix lacks a CSS class");
  const declarations = mergeDeclarations(styleRules, (rule) =>
    rule.media.length === 0 && classes.some((name) => rule.selector.includes(`.${name}`)));
  assert.equal(declarations.display, undefined, "accessible text uses display:none");
  assert.equal(declarations.visibility, undefined, "accessible text uses visibility hiding");
  const clipped = declarations.clip !== undefined || declarations["clip-path"] !== undefined;
  const width = cssLength(declarations.width ?? declarations["inline-size"]);
  const height = cssLength(declarations.height ?? declarations["block-size"]);
  const onePixel = width !== null && height !== null && width <= 1 && height <= 1;
  const transparent = Number(declarations.opacity) === 0;
  assert.ok(
    ["absolute", "fixed"].includes(declarations.position),
    "accessible suffix is not removed from visual layout",
  );
  assert.ok(
    clipped || transparent || (onePixel && declarations.overflow === "hidden"),
    "accessible suffix lacks a standard visually-hidden treatment",
  );
}

function statusBox(document, state, label) {
  const boxes = document.querySelectorAll("input[type=checkbox]");
  const box = boxes.find((candidate) => {
    if (candidate.value === state) return true;
    return normalizeText(candidate.closest("label")?.textContent ?? "").includes(label);
  });
  assert.ok(box, `missing ${label} status checkbox`);
  return box;
}

function searchControl(document) {
  const control = document.querySelector('input[type="search"]') ?? document.getElementById("task-search");
  assert.ok(control, "missing task search control");
  return control;
}

function unfinishedControl(document) {
  const control = document.getElementById("unfinished-filter") ??
    document.querySelectorAll('input[type="checkbox"]').find((candidate) =>
      normalizeText(candidate.closest("label")?.textContent ?? "").includes("仅未完成"));
  assert.ok(control, "missing only-unfinished control");
  return control;
}

function clearButton(document) {
  const button = document.querySelectorAll("button").find((candidate) =>
    normalizeText(candidate.textContent).startsWith("清除"));
  assert.ok(button, "missing clear button");
  return button;
}

function filterCount(document) {
  const count = document.getElementById("filter-count") ?? document.querySelector("[aria-live]");
  assert.ok(count, "missing live filter count");
  return count;
}

function actionTaskLinks(document) {
  const section = needsActionSection(document);
  assert.ok(section, "missing needs-action section");
  return section.querySelectorAll('a[href^="#"]').filter((anchor) => {
    const target = document.getElementById(anchor.hash.slice(1));
    return target && closestNodeItem(target) !== null;
  });
}

function linkForNode(document, nodeId) {
  const item = itemByNodeId(document, nodeId);
  const row = taskRow(item);
  const link = actionTaskLinks(document).find((candidate) =>
    candidate.hash === `#${row.id}`);
  assert.ok(link, `missing needs-action link for ${nodeId}`);
  return { item, row, link };
}

function runCli(args) {
  return spawnSync(process.execPath, [htmlCliPath, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function assertCliSuccess(result) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const trimmed = result.stdout.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

test("detail disclosures use real hidden text for task-specific accessible names with separate escaped bdi values", () => {
  const fixture = detailSnapshot();
  const html = render(fixture.snapshot);
  const document = parseDocument(html);
  const styleRules = parseCssRules(inlineContent(html, "style"));
  const detailSummaries = document.querySelectorAll("details").flatMap((details) => {
    const summary = details.children.find((child) => child.tagName === "summary");
    return summary && normalizeText(summary.textContent).startsWith("详情")
      ? [summary]
      : [];
  });
  assert.equal(detailSummaries.length, 2);

  for (const summary of detailSummaries) {
    const item = closestNodeItem(summary);
    assert.ok(item, "detail disclosure is not owned by a task");
    const id = item.dataset.nodeId;
    const title = fixture.titles.get(id);
    assert.ok(title, `unexpected detail owner ${id}`);
    assert.equal(summary.getAttribute("aria-label"), null, `${id} uses aria-label concatenation`);
    const suffixes = summary.querySelectorAll("span").filter((candidate) => {
      const bdis = candidate.querySelectorAll("bdi");
      return bdis.length === 2 && bdis[0].textContent === title && bdis[1].textContent === id;
    });
    assert.equal(suffixes.length, 1, `${id} lacks one real-text hidden suffix`);
    const suffix = suffixes[0];
    assert.equal(
      normalizeText(textExcluding(summary, suffix)),
      "详情",
      `${id} changed the visible label`,
    );
    assertVisuallyHidden(styleRules, suffix);
    assert.equal(suffix.getAttribute("aria-hidden"), null);
    assert.equal(suffix.hasAttribute("hidden"), false);
    const bdis = suffix.querySelectorAll("bdi");
    assert.equal(bdis.length, 2, `${id} must isolate title and ID separately`);
    assert.equal(bdis[0].textContent, title);
    assert.equal(bdis[1].textContent, id);
    assert.equal(
      normalizeText(summary.textContent).replace(/\s/gu, ""),
      `详情：${title}（${id}）`.replace(/\s/gu, ""),
    );
  }

  assert.equal(document.querySelectorAll("em").length, 0, "task title became markup");
  assert.ok(html.includes("Leaf &lt;em&gt; &amp;"));
});

test("detail controls have contracted target sizes, visible border/body color, and clear hover/focus states", () => {
  const html = render(detailSnapshot().snapshot);
  const document = parseDocument(html);
  const style = inlineContent(html, "style");
  const rules = parseCssRules(style);
  const detail = document.querySelectorAll("details").find((candidate) => {
    const summary = candidate.children.find((child) => child.tagName === "summary");
    return summary && normalizeText(summary.textContent).startsWith("详情");
  });
  assert.ok(detail);
  const summary = detail.children.find((child) => child.tagName === "summary");
  const parentClasses = [...detail.classList];
  const summaryClasses = [...summary.classList];
  const targets = (rule) => selectorTargetsDetail(
    rule.selector,
    parentClasses,
    summaryClasses,
  );
  const base = mergeDeclarations(rules, (rule) => rule.media.length === 0 && targets(rule));
  assert.ok(computedControlHeight(base) >= 24, "detail control is under 24 CSS pixels");
  assert.equal(hasVisibleBorder(base), true, "detail control lacks a visible border");

  const bodyColor = mergeDeclarations(rules, (rule) =>
    rule.media.length === 0 && splitSelectorList(rule.selector).includes("body")).color;
  assert.ok(
    base.color === undefined ||
      ["inherit", "currentcolor", "var(--text)", bodyColor?.toLowerCase()].includes(
        base.color.toLowerCase(),
      ),
    `detail foreground is not the body foreground: ${base.color}`,
  );

  const narrow = mergeDeclarations(rules, (rule) =>
    mediaCoversWidth(rule.media, 560) && targets(rule));
  assert.ok(computedControlHeight(narrow) >= 32, "detail control is under 32 CSS pixels at 560px");

  const interactiveChange = (declarations) => Object.keys(declarations).some((name) =>
    /^(?:background|background-color|border|border-color|box-shadow|color|outline|outline-color|text-decoration)/u.test(name));
  const hover = rules.some((rule) =>
    rule.media.length === 0 && rule.selector.includes(":hover") && targets(rule) &&
    interactiveChange(rule.declarations));
  const focus = rules.some((rule) => {
    const branches = splitSelectorList(rule.selector);
    const applies = branches.some((branch) =>
      branch.trim() === ":focus-visible" ||
      branch.trim() === ":focus" ||
      selectorTargetsDetail(branch, parentClasses, summaryClasses));
    return rule.media.length === 0 && /:focus(?:-visible)?/u.test(rule.selector) &&
      applies && interactiveChange(rule.declarations);
  });
  assert.equal(hover, true, "detail control has no clear hover state");
  assert.equal(focus, true, "detail control has no clear keyboard-focus state");
});

test("detail disclosures keep one decorative closed/open arrow in page CSS", () => {
  const style = inlineContent(render(detailSnapshot().snapshot), "style");
  const rules = parseCssRules(style);
  const declarationsFor = (selector) => rules
    .filter((rule) => splitSelectorList(rule.selector).includes(selector))
    .map((rule) => rule.declarations);
  const contentsFor = (selector) => declarationsFor(selector)
    .map((declarations) => declarations.content)
    .filter((value) => value !== undefined)
    .map((value) => value.replaceAll("'", '"').replace(/\s+/gu, " "));

  const closed = contentsFor(".node-detail > summary::before");
  const opened = contentsFor(".node-detail[open] > summary::before");
  assert.ok(closed.includes('"▸"'), "closed detail lacks a fallback arrow");
  assert.ok(opened.includes('"▾"'), "open detail lacks a fallback arrow");
  assert.ok(closed.includes('"▸" / ""'), "closed arrow lacks empty alternative text");
  assert.ok(opened.includes('"▾" / ""'), "open arrow lacks empty alternative text");
  assert.ok(
    closed.indexOf('"▸"') < closed.indexOf('"▸" / ""'),
    "closed fallback must precede the enhanced content syntax",
  );
  assert.ok(
    opened.indexOf('"▾"') < opened.indexOf('"▾" / ""'),
    "open fallback must precede the enhanced content syntax",
  );
  assert.match(style, /@supports\s*\(content:\s*"▸"\s*\/\s*""\)/u);

  const summary = mergeDeclarations(rules, (rule) =>
    rule.media.length === 0 &&
    splitSelectorList(rule.selector).includes(".node-detail > summary"));
  assert.equal(summary["list-style"], "none", "native marker is not suppressed");
  const webkitMarker = mergeDeclarations(rules, (rule) =>
    rule.media.length === 0 &&
    splitSelectorList(rule.selector).includes(
      ".node-detail > summary::-webkit-details-marker",
    ));
  assert.equal(webkitMarker.display, "none", "WebKit native marker is not suppressed");

  const customMarkerSelectors = new Set(
    rules
      .flatMap((rule) => rule.declarations.content === undefined
        ? []
        : splitSelectorList(rule.selector))
      .filter((selector) => selector.includes(".node-detail") && selector.includes("summary::"))
      .map((selector) => selector.match(/summary(::[A-Za-z-]+)/u)?.[1])
      .filter(Boolean),
  );
  assert.deepEqual([...customMarkerSelectors], ["::before"]);
  const markerBase = mergeDeclarations(rules, (rule) =>
    rule.media.length === 0 &&
    splitSelectorList(rule.selector).includes(".node-detail > summary::before"));
  assert.equal(markerBase.color?.toLowerCase(), "currentcolor");
  for (const rule of rules) {
    if (
      !rule.media.some((condition) => /\bprint\b|prefers-color-scheme/iu.test(condition)) ||
      !splitSelectorList(rule.selector).some((selector) =>
        selector.includes(".node-detail") && selector.includes("summary::before"))
    ) continue;
    assert.doesNotMatch(rule.declarations.display ?? "", /none/iu);
    assert.doesNotMatch(rule.declarations.visibility ?? "", /hidden/iu);
    assert.notEqual(rule.declarations.opacity, "0");
    assert.doesNotMatch(rule.declarations.content ?? "", /^none$/iu);
  }
});

test("only-unfinished temporarily disables done/cancelled while preserving prior choices and clear restores defaults", () => {
  const { document } = executePageScript(render(actionSnapshot()));
  const unfinished = unfinishedControl(document);
  const done = statusBox(document, "done", "已完成");
  const cancelled = statusBox(document, "cancelled", "已取消");
  const blocked = statusBox(document, "blocked", "受阻");

  done.checked = false;
  done.dispatchEvent(event("change"));
  assert.equal(cancelled.checked, true);
  unfinished.checked = true;
  unfinished.dispatchEvent(event("change"));
  assert.equal(done.checked, false);
  assert.equal(cancelled.checked, false);
  assert.equal(done.disabled, true);
  assert.equal(cancelled.disabled, true);
  assert.equal(itemByNodeId(document, "DONE").hidden, true);
  assert.equal(itemByNodeId(document, "CANCELLED").hidden, true);
  assert.equal(itemByNodeId(document, "BLOCK-5").hidden, false);

  unfinished.checked = false;
  unfinished.dispatchEvent(event("change"));
  assert.equal(done.checked, false, "done choice was not restored");
  assert.equal(cancelled.checked, true, "cancelled choice was not restored");
  assert.equal(done.disabled, false);
  assert.equal(cancelled.disabled, false);
  assert.equal(itemByNodeId(document, "DONE").hidden, true);
  assert.equal(itemByNodeId(document, "CANCELLED").hidden, false);

  done.checked = true;
  done.dispatchEvent(event("change"));
  cancelled.checked = false;
  cancelled.dispatchEvent(event("change"));
  unfinished.checked = true;
  unfinished.dispatchEvent(event("change"));
  unfinished.checked = false;
  unfinished.dispatchEvent(event("change"));
  assert.equal(done.checked, true);
  assert.equal(cancelled.checked, false);

  unfinished.checked = true;
  unfinished.dispatchEvent(event("change"));
  clearButton(document).dispatchEvent(event("click"));
  assert.equal(unfinished.checked, false);
  for (const [state, label] of [
    ["done", "已完成"],
    ["in_progress", "进行中"],
    ["blocked", "受阻"],
    ["planned", "计划中"],
    ["cancelled", "已取消"],
  ]) {
    const box = statusBox(document, state, label);
    assert.equal(box.checked, true, `${state} was not reset`);
    assert.equal(box.disabled, false, `${state} remained disabled`);
  }
  assert.equal(blocked.checked, true);
  assert.equal(filterCount(document).textContent, "显示 11 / 11 项");
});

test("filter counts include a separate unique-ancestor total and every path-only row visibly says 上级, including print", () => {
  const html = render(pathSnapshot());
  const { document } = executePageScript(html);
  const search = searchControl(document);
  const count = filterCount(document);

  search.value = "unique needle";
  search.dispatchEvent(event("input"));
  assert.equal(count.textContent, "匹配 1 / 9 项，另显示 2 个上级");
  const rootRow = taskRow(itemByNodeId(document, "ROOT"));
  const midRow = taskRow(itemByNodeId(document, "MID"));
  const matchRow = taskRow(itemByNodeId(document, "MATCH"));
  for (const row of [rootRow, midRow]) {
    assert.equal(
      normalizeText(row.textContent).includes("上级"),
      true,
      `${row.textContent} lacks an 上级 marker`,
    );
    const marker = descendantElements(row).find((element) =>
      normalizeText(element.textContent) === "上级");
    if (marker) assert.equal(isDomVisible(marker), true);
  }
  const directMarkers = descendantElements(matchRow).filter((element) =>
    normalizeText(element.textContent) === "上级");
  assert.equal(
    directMarkers.some((element) => isDomVisible(element)),
    false,
    "direct match is visibly labelled as an ancestor",
  );

  search.value = "solo task 1";
  search.dispatchEvent(event("input"));
  assert.equal(count.textContent, "显示 1 / 9 项");

  search.value = "unique needle";
  search.dispatchEvent(event("input"));
  const marker = descendantElements(rootRow).find((element) =>
    normalizeText(element.textContent) === "上级");
  if (marker) {
    const markerClasses = [...marker.classList];
    const printRules = parseCssRules(inlineContent(html, "style")).filter((rule) =>
      rule.media.some((condition) => /\bprint\b/iu.test(condition)) &&
      markerClasses.some((name) => rule.selector.includes(`.${name}`)));
    for (const rule of printRules) {
      assert.doesNotMatch(rule.declarations.display ?? "", /none/iu);
      assert.doesNotMatch(rule.declarations.visibility ?? "", /hidden/iu);
      assert.doesNotMatch(rule.declarations.content ?? "", /none/iu);
    }
  }
});

test("needs-action overview counts parent and leaf blockers, lists the first five in tree order, and uses safe local targets", () => {
  const html = render(actionSnapshot());
  const document = parseDocument(html);
  const section = needsActionSection(document);
  assert.ok(section);
  const sectionText = normalizeText(section.textContent);
  assert.match(sectionText, /受阻任务\s*7/u);
  assert.match(sectionText, /待答问题\s*2/u);
  assert.match(sectionText, /另有\s*2\s*个，用状态筛选查看/u);
  assert.equal(sectionText.includes("QUESTION-FIRST-BODY-SENTINEL"), false);
  assert.equal(sectionText.includes("QUESTION-SECOND-BODY-SENTINEL"), false);

  const expected = [
    ["BLOCK-PARENT", "Blocked parent"],
    ["BLOCK-1", "Blocked child one"],
    ["BLOCK-2", "Blocked child two"],
    ["BLOCK-3", "Blocked nested leaf"],
    ["BLOCK-4", "Blocked nested sibling"],
  ];
  const links = actionTaskLinks(document);
  assert.equal(links.length, 5);
  const numericTargets = [];
  let prefix = null;
  for (let index = 0; index < expected.length; index += 1) {
    const [id, title] = expected[index];
    const link = links[index];
    const text = normalizeText(link.textContent);
    assert.ok(text.includes(title), `blocked link ${index + 1} lacks its title`);
    assert.ok(text.includes(id), `blocked link ${index + 1} lacks its ID`);
    assert.match(link.getAttribute("href"), /^#[A-Za-z][A-Za-z0-9_-]*\d+$/u);
    const target = document.getElementById(link.hash.slice(1));
    assert.ok(target, `missing target for ${id}`);
    assert.equal(target, taskRow(itemByNodeId(document, id)));
    assert.equal(target.id.includes(id), false, `target ID embeds untrusted task ID ${id}`);
    assert.equal(target.id.includes(title), false, `target ID embeds task title ${title}`);
    const match = /^([A-Za-z][A-Za-z0-9_-]*?)(\d+)$/u.exec(target.id);
    assert.ok(match);
    prefix ??= match[1];
    assert.equal(match[1], prefix, "task target IDs do not share one sequence prefix");
    numericTargets.push(Number(match[2]));
  }
  assert.deepEqual([...numericTargets].sort((left, right) => left - right), numericTargets);
  assert.equal(new Set(links.map((link) => link.hash)).size, links.length);

  const allIds = document.querySelectorAll("[id]").map(({ id }) => id);
  assert.equal(new Set(allIds).size, allIds.length, "page element IDs are not unique");
  const questionLink = section.querySelectorAll('a[href^="#"]').find((anchor) =>
    normalizeText(anchor.textContent).includes("待答问题 2"));
  assert.ok(questionLink, "needs-action question count is not a link");
  const questionTarget = document.getElementById(questionLink.hash.slice(1));
  assert.ok(questionTarget, "question link target is missing");
  assert.ok(
    normalizeText(questionTarget.textContent).includes("待答问题") ||
      normalizeText(containingSection(questionTarget)?.textContent ?? "").includes("待答问题"),
    "question link does not target the lower question section",
  );
});

test("needs-action task links clear filters, expand every ancestor, focus the correct parent/leaf row, and scroll it into view", () => {
  const { document } = executePageScript(render(actionSnapshot()));
  const search = searchControl(document);

  for (const item of document.querySelectorAll("[data-node-id]")) {
    const toggle = treeToggle(item);
    if (toggle) toggle.open = false;
  }
  search.value = "no task can match this phrase";
  search.dispatchEvent(event("input"));
  const leaf = linkForNode(document, "BLOCK-3");
  assert.equal(leaf.item.hidden, true);
  assert.equal(leaf.row.getAttribute("tabindex"), "-1");
  leaf.link.dispatchEvent(event("click"));
  assert.equal(search.value, "", "blocked-task navigation did not clear filters");
  assert.equal(leaf.item.hidden, false);
  assert.equal(treeToggle(itemByNodeId(document, "ROOT")).open, true);
  assert.equal(treeToggle(itemByNodeId(document, "GROUP")).open, true);
  assert.equal(document.activeElement, leaf.row);
  assert.ok(leaf.row.scrollIntoViewCalls.length >= 1, "leaf target was not scrolled into view");

  for (const item of document.querySelectorAll("[data-node-id]")) {
    const toggle = treeToggle(item);
    if (toggle) toggle.open = false;
  }
  search.value = "still no match";
  search.dispatchEvent(event("input"));
  const parent = linkForNode(document, "BLOCK-PARENT");
  assert.equal(parent.row.tagName, "summary");
  parent.link.dispatchEvent(event("click"));
  assert.equal(treeToggle(itemByNodeId(document, "ROOT")).open, true);
  assert.equal(document.activeElement, parent.row);
  assert.ok(parent.row.scrollIntoViewCalls.length >= 1, "parent target was not scrolled into view");
});

test("needs-action is absent when empty and no-details keeps blocker information without exposing questions", () => {
  const quiet = structuredClone(actionSnapshot());
  for (const node of flattenNodes(quiet.nodes)) {
    if (node.state === "blocked") node.state = "planned";
  }
  quiet.openQuestions = [];
  const quietDocument = parseDocument(render(quiet));
  assert.equal(needsActionSection(quietDocument), null);

  const noDetailsHtml = render(actionSnapshot(), false);
  const noDetailsDocument = parseDocument(noDetailsHtml);
  const section = needsActionSection(noDetailsDocument);
  assert.ok(section, "blocked tasks disappeared with --no-details rendering");
  assert.match(normalizeText(section.textContent), /受阻任务\s*7/u);
  assert.doesNotMatch(normalizeText(section.textContent), /待答问题/u);
  for (const sentinel of [
    "Q-FIRST",
    "Q-SECOND",
    "QUESTION-FIRST-BODY-SENTINEL",
    "QUESTION-SECOND-BODY-SENTINEL",
  ]) {
    assert.equal(noDetailsHtml.includes(sentinel), false, `no-details leaked ${sentinel}`);
  }
});

test("CLI --root scopes needs-action counts and --no-details omits question handling while retaining blockers", (t) => {
  const root = temporaryDirectory(t, "pm-html-view-ux-cli-");
  const project = join(root, "project");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Synthetic CLI UX project",
    objective: "Verify T-059 branch and no-details behavior",
  });
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: 1,
      actor: "html-view-ux-acceptance",
      reason: "create a synthetic T-059 CLI fixture",
      changes: [
        {
          op: "input.add",
          id: "U-CLI-UX",
          kind: "user",
          text: "Synthetic question source",
          source: "acceptance fixture",
        },
        {
          op: "question.add",
          id: "Q-IN",
          text: "CLI-IN-QUESTION-BODY-SENTINEL",
          inputId: "U-CLI-UX",
        },
        {
          op: "question.add",
          id: "Q-OUT",
          text: "CLI-OUT-QUESTION-BODY-SENTINEL",
          inputId: "U-CLI-UX",
        },
        { op: "node.add", id: "CLI-ROOT", title: "CLI selected root" },
        {
          op: "node.add",
          id: "CLI-IN-BLOCK",
          parentId: "CLI-ROOT",
          title: "CLI inside blocker",
          state: "blocked",
          questionIds: ["Q-IN"],
        },
        {
          op: "node.add",
          id: "CLI-OUT-BLOCK",
          title: "CLI outside blocker",
          state: "blocked",
          questionIds: ["Q-OUT"],
        },
      ],
    });
  } finally {
    store.close();
  }

  const branchOut = join(root, "branch.html");
  assertCliSuccess(runCli([
    "export",
    "--project",
    project,
    "--root",
    "CLI-ROOT",
    "--out",
    branchOut,
  ]));
  const branchHtml = readFileSync(branchOut, "utf8");
  const branchDocument = parseDocument(branchHtml);
  const branchSection = needsActionSection(branchDocument);
  assert.ok(branchSection);
  assert.match(normalizeText(branchSection.textContent), /受阻任务\s*1/u);
  assert.match(normalizeText(branchSection.textContent), /待答问题\s*1/u);
  assert.equal(branchHtml.includes("CLI outside blocker"), false);
  assert.equal(branchHtml.includes("CLI-OUT-QUESTION-BODY-SENTINEL"), false);

  const privateOut = join(root, "branch-no-details.html");
  assertCliSuccess(runCli([
    "export",
    "--project",
    project,
    "--root",
    "CLI-ROOT",
    "--no-details",
    "--out",
    privateOut,
  ]));
  const privateHtml = readFileSync(privateOut, "utf8");
  const privateSection = needsActionSection(parseDocument(privateHtml));
  assert.ok(privateSection);
  assert.match(normalizeText(privateSection.textContent), /受阻任务\s*1/u);
  assert.doesNotMatch(normalizeText(privateSection.textContent), /待答问题/u);
  assert.equal(privateHtml.includes("Q-IN"), false);
  assert.equal(privateHtml.includes("CLI-IN-QUESTION-BODY-SENTINEL"), false);
});
