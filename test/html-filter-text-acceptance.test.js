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

const GENERATED_AT = "2034-05-06T07:08:09.000Z";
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

function temporaryDirectory(t, prefix = "pm-html-filter-text-") {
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

  if (source.includes(":root") && element !== element.ownerDocument?.documentElement) {
    return false;
  }
  if (source.includes(":checked") && !element.checked) return false;
  if (source.includes(":disabled") && !element.disabled) return false;
  if (source.includes(":enabled") && element.disabled) return false;
  if (source.includes(":first-child")) {
    if (element.parentElement?.children[0] !== element) return false;
  }
  if (source.includes(":last-child")) {
    if (element.parentElement?.children.at(-1) !== element) return false;
  }
  source = source.replace(
    /:(?:scope|root|checked|disabled|enabled|first-child|last-child|focus|focus-visible|hover|active)/gu,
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

function complexSelectorMatches(element, selector) {
  if (selector.includes("::")) return false;
  const tokens = tokenizeSelector(selector);
  if (tokens.length === 0 || !simpleSelectorMatches(element, tokens.at(-1).simple)) {
    return false;
  }
  let current = element;
  for (let index = tokens.length - 1; index > 0; index -= 1) {
    const relation = tokens[index].relation;
    const expected = tokens[index - 1].simple;
    if (relation === "child") {
      current = current.parentElement;
      if (!current || !simpleSelectorMatches(current, expected)) return false;
      continue;
    }
    let ancestor = current.parentElement;
    while (ancestor && !simpleSelectorMatches(ancestor, expected)) {
      ancestor = ancestor.parentElement;
    }
    if (!ancestor) return false;
    current = ancestor;
  }
  return true;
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
    this.textContentWrites = 0;
  }

  get parentElement() {
    return this.parentNode?.nodeType === 1 ? this.parentNode : null;
  }

  get textContent() {
    return this.text;
  }

  set textContent(value) {
    this.textContentWrites += 1;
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
    this._selected = Object.hasOwn(this.attributes, "selected");
    this.textContentWrites = 0;
    this.innerHTMLWrites = [];
    this.scrollIntoViewCalls = [];
  }

  get id() {
    return this.attributes.id ?? "";
  }

  set id(value) {
    this.setAttribute("id", value);
  }

  get className() {
    return this.attributes.class ?? "";
  }

  set className(value) {
    this.setAttribute("class", value);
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

  get previousElementSibling() {
    const siblings = this.parentElement?.children ?? [];
    const index = siblings.indexOf(this);
    return index > 0 ? siblings[index - 1] : null;
  }

  get nextElementSibling() {
    const siblings = this.parentElement?.children ?? [];
    const index = siblings.indexOf(this);
    return index >= 0 ? siblings[index + 1] ?? null : null;
  }

  get textContent() {
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this.textContentWrites += 1;
    const child = new MiniText(String(value), this.ownerDocument);
    child.parentNode = this;
    this.childNodes = [child];
  }

  get innerHTML() {
    return this.textContent;
  }

  set innerHTML(value) {
    this.innerHTMLWrites.push(String(value));
    this.textContent = String(value);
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

  get selected() {
    if (this.tagName !== "option") return this._selected;
    const select = this.closest("select");
    return select ? select.value === this.value : this._selected;
  }

  set selected(value) {
    this._selected = Boolean(value);
    if (this._selected) this.attributes.selected = "";
    else delete this.attributes.selected;
    const select = this.closest("select");
    if (select && this._selected) select.value = this.value;
  }

  get options() {
    return this.tagName === "select" ? this.querySelectorAll("option") : [];
  }

  get selectedIndex() {
    if (this.tagName !== "select") return -1;
    return this.options.findIndex((option) => option.value === this.value);
  }

  set selectedIndex(index) {
    if (this.tagName !== "select") return;
    const option = this.options[index];
    if (option) this.value = option.value;
  }

  get selectedOptions() {
    if (this.tagName !== "select") return [];
    return this.options.filter((option) => option.value === this.value);
  }

  get label() {
    return this.attributes.label ?? this.textContent;
  }

  get labels() {
    const labels = [];
    let current = this.parentElement;
    while (current) {
      if (current.tagName === "label") labels.push(current);
      current = current.parentElement;
    }
    if (this.id !== "") {
      labels.push(...this.ownerDocument.querySelectorAll(`label[for="${this.id}"]`));
    }
    return [...new Set(labels)];
  }

  get href() {
    return this.attributes.href ?? "";
  }

  get hash() {
    const index = this.href.indexOf("#");
    return index === -1 ? "" : this.href.slice(index);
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

  append(...values) {
    for (const value of values) {
      this.appendChild(
        typeof value === "string"
          ? new MiniText(value, this.ownerDocument)
          : value,
      );
    }
  }

  prepend(...values) {
    const nodes = values.map((value) =>
      typeof value === "string" ? new MiniText(value, this.ownerDocument) : value);
    for (const node of nodes) node.parentNode = this;
    this.childNodes.unshift(...nodes);
  }

  insertBefore(child, reference) {
    const index = this.childNodes.indexOf(reference);
    if (index === -1) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(index, 0, child);
    return child;
  }

  replaceChildren(...values) {
    this.childNodes = [];
    this.append(...values);
  }

  remove() {
    const siblings = this.parentNode?.childNodes;
    if (!siblings) return;
    const index = siblings.indexOf(this);
    if (index !== -1) siblings.splice(index, 1);
    this.parentNode = null;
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
    if (key === "value") this.value = stringValue;
    if (key === "checked") this._checked = true;
    if (key === "disabled") this._disabled = true;
    if (key === "hidden") this._hidden = true;
    if (key === "open") this._open = true;
    if (key === "selected") this._selected = true;
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    delete this.attributes[key];
    if (key.startsWith("data-")) delete this.dataset[dataProperty(key)];
    if (key === "checked") this._checked = false;
    if (key === "disabled") this._disabled = false;
    if (key === "hidden") this._hidden = false;
    if (key === "open") this._open = false;
    if (key === "selected") this._selected = false;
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

  createElement(tagName) {
    return new MiniElement(tagName, {}, this);
  }

  createTextNode(text) {
    return new MiniText(String(text), this);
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
    inputId: null,
    questionIds: [],
    effectivePoints: children.length > 0 || state === "cancelled" ? null : 1,
    children,
  };
}

function filterSnapshot() {
  const blocked = planNode("BLOCK", "MiXeD  Needle 阻塞任务", {
    parentId: "GROUP",
    category: "研发 <A> & B",
    state: "blocked",
  });
  const inProgress = planNode("PROGRESS", "进行中的任务", {
    parentId: "GROUP",
    category: "交付",
    state: "in_progress",
  });
  const group = planNode("GROUP", "研发分组", {
    parentId: "ROOT",
    category: "分组",
    children: [blocked, inProgress],
  });
  const done = planNode("DONE", "已经完成的任务", {
    parentId: "ROOT",
    category: "交付",
    state: "done",
  });
  const planned = planNode("PLAN", "计划中的任务", {
    parentId: "ROOT",
    category: "规划",
  });
  const cancelled = planNode("CANCEL", "已经取消的任务", {
    parentId: "ROOT",
    category: "归档",
    state: "cancelled",
  });
  const root = planNode("ROOT", "总分组", {
    category: "总览",
    children: [group, done, planned, cancelled],
  });
  return {
    contract: "pm.plan-snapshot",
    version: 1,
    project: {
      id: "project-060",
      name: "Synthetic filter text project",
      objective: "Verify T-060 filter wording",
      revision: 6,
    },
    rootId: null,
    nodes: [root],
    progress: {
      projectId: "project-060",
      revision: 6,
      rootId: null,
      status: "ready",
      totalPoints: 4,
      completedPoints: 1,
      percentage: 25,
      knownTotalPoints: 4,
      knownCompletedPoints: 1,
      includedLeafIds: ["BLOCK", "PROGRESS", "DONE", "PLAN"],
      cancelledLeafIds: ["CANCEL"],
      missingWeightIds: [],
      scopeConflictIds: [],
    },
    openQuestions: [],
  };
}

function render() {
  return renderPlanHtml(filterSnapshot(), { details: true, generatedAt: GENERATED_AT });
}

function allElements(document) {
  return document.querySelectorAll("*");
}

function descendantNodes(root) {
  const values = [];
  const visit = (node) => {
    for (const child of node.childNodes ?? []) {
      values.push(child);
      visit(child);
    }
  };
  visit(root);
  return values;
}

function inactiveConditionCandidates(document) {
  return new Set(
    allElements(document).filter(
      (element) => element.hidden && element.textContent === "",
    ),
  );
}

function findConditionElement(document, inactive, expected) {
  const matches = allElements(document).filter(
    (element) => element.textContent === expected && inactive.has(element),
  );
  assert.ok(matches.length > 0, `missing inactive-to-active condition element: ${expected}`);
  const deepest = matches.filter(
    (candidate) => !matches.some(
      (other) => other !== candidate && candidate.contains(other),
    ),
  );
  assert.equal(deepest.length, 1, `condition text is ambiguous: ${expected}`);
  const condition = deepest[0];
  assert.equal(condition.hidden, false, "active condition element remained hidden");
  return condition;
}

function assertConditionCleared(condition) {
  assert.equal(condition.hidden, true, "inactive condition element is not hidden");
  assert.equal(condition.textContent, "", "inactive condition element is not empty");
}

function searchControl(document) {
  const control = document.getElementById("task-search");
  assert.ok(control, "missing search control");
  return control;
}

function categoryControl(document) {
  const control = document.getElementById("category-filter");
  assert.ok(control, "missing category control");
  return control;
}

function statusBox(document, value) {
  const box = document.querySelectorAll("[data-status-filter]").find(
    (candidate) => candidate.value === value,
  );
  assert.ok(box, `missing ${value} status checkbox`);
  return box;
}

function unfinishedControl(document) {
  const control = document.getElementById("unfinished-filter");
  assert.ok(control, "missing unfinished control");
  return control;
}

function filterCount(document) {
  const count = document.getElementById("filter-count");
  assert.ok(count, "missing filter count");
  return count;
}

function clearButtons(document) {
  const buttons = document.querySelectorAll("[data-clear-filters]");
  assert.ok(buttons.length > 0, "missing clear buttons");
  return buttons;
}

function itemByNodeId(document, id) {
  const item = document.querySelectorAll("[data-node-id]").find(
    (candidate) => candidate.dataset.nodeId === id,
  );
  assert.ok(item, `missing rendered node ${id}`);
  return item;
}

function setCheckbox(box, checked) {
  box.checked = checked;
  box.dispatchEvent(event("change"));
}

function selectCategoryByText(document, text) {
  const select = categoryControl(document);
  const option = select.options.find(
    (candidate) => candidate.textContent === text,
  );
  assert.ok(option, `missing category option ${text}`);
  select.value = option.value;
  select.dispatchEvent(event("change"));
  return select;
}

function lowestCommonAncestor(left, right) {
  const leftAncestors = new Set();
  let current = left;
  while (current) {
    leftAncestors.add(current);
    current = current.parentElement;
  }
  current = right;
  while (current) {
    if (leftAncestors.has(current)) return current;
    current = current.parentElement;
  }
  return null;
}

function distanceTo(element, ancestor) {
  let distance = 0;
  let current = element;
  while (current && current !== ancestor) {
    distance += 1;
    current = current.parentElement;
  }
  return current === ancestor ? distance : Number.POSITIVE_INFINITY;
}

function parseDeclarations(body) {
  const values = Object.create(null);
  for (const declaration of body.split(";")) {
    const separator = declaration.indexOf(":");
    if (separator === -1) continue;
    const name = declaration.slice(0, separator).trim().toLowerCase();
    let value = declaration.slice(separator + 1).trim();
    if (name === "") continue;
    const important = /\s*!important\s*$/iu.test(value);
    value = value.replace(/\s*!important\s*$/iu, "").trim();
    values[name] = { value, important };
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
        order: output.length,
      });
    }
    cursor = close + 1;
  }
  return output;
}

function mediaApplies(media, { mode, width }) {
  for (const condition of media) {
    const isPrint = /\bprint\b/iu.test(condition);
    if (mode === "print" && !isPrint) return false;
    if (mode !== "print" && isPrint) return false;
    if (/prefers-/iu.test(condition)) return false;
    const max = condition.match(/max-width\s*:\s*(\d+(?:\.\d+)?)px/iu)?.[1];
    const min = condition.match(/min-width\s*:\s*(\d+(?:\.\d+)?)px/iu)?.[1];
    if (max !== undefined && width > Number(max)) return false;
    if (min !== undefined && width < Number(min)) return false;
  }
  return true;
}

function selectorSpecificity(selector) {
  const ids = selector.match(/#[A-Za-z0-9_-]+/gu)?.length ?? 0;
  const classes = selector.match(/\.[A-Za-z0-9_-]+|\[[^\]]+\]|:(?!:)[A-Za-z-]+/gu)?.length ?? 0;
  const tags = selector
    .replace(/#[A-Za-z0-9_-]+|\.[A-Za-z0-9_-]+|\[[^\]]+\]|:{1,2}[A-Za-z-]+(?:\([^)]*\))?/gu, " ")
    .match(/\b[A-Za-z][A-Za-z0-9-]*\b/gu)?.length ?? 0;
  return ids * 100 + classes * 10 + tags;
}

function effectiveProperty(element, rules, property, environment) {
  let winner = null;
  for (const rule of rules) {
    if (!mediaApplies(rule.media, environment)) continue;
    const declaration = rule.declarations[property];
    if (!declaration) continue;
    for (const selector of splitSelectorList(rule.selector)) {
      if (!complexSelectorMatches(element, selector)) continue;
      const candidate = {
        ...declaration,
        specificity: selectorSpecificity(selector),
        order: rule.order,
      };
      if (
        winner === null ||
        Number(candidate.important) > Number(winner.important) ||
        (
          candidate.important === winner.important &&
          (
            candidate.specificity > winner.specificity ||
            (
              candidate.specificity === winner.specificity &&
              candidate.order > winner.order
            )
          )
        )
      ) {
        winner = candidate;
      }
    }
  }
  return winner?.value ?? null;
}

function inheritedProperty(element, rules, property, environment) {
  let current = element;
  while (current) {
    const value = effectiveProperty(current, rules, property, environment);
    if (value !== null && value !== "inherit") return value;
    current = current.parentElement;
  }
  return null;
}

function runCli(args) {
  return spawnSync(process.execPath, [htmlCliPath, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 20000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

test("renderPlanHtml uses the contracted group button names and a separate non-live current-condition element beside the unchanged count", () => {
  assert.equal(typeof renderPlanHtml, "function");
  const html = render();
  const { document } = executePageScript(html);
  const expand = document.getElementById("expand-all");
  const collapse = document.getElementById("collapse-all");
  assert.ok(expand);
  assert.ok(collapse);
  assert.equal(normalizeText(expand.textContent), "展开全部分组");
  assert.equal(normalizeText(collapse.textContent), "收起全部分组");
  assert.equal(
    document.querySelectorAll("button").some((button) =>
      ["全部展开", "全部收起"].includes(normalizeText(button.textContent))),
    false,
  );

  const count = filterCount(document);
  assert.equal(count.getAttribute("aria-live"), "polite");
  assert.equal(count.textContent, "显示 7 / 7 项");
  const inactive = inactiveConditionCandidates(document);
  const search = searchControl(document);
  search.value = "  MiXeD  Needle  ";
  search.dispatchEvent(event("input"));
  const expected = "当前条件：搜索：MiXeD  Needle";
  const condition = findConditionElement(document, inactive, expected);
  assert.equal(condition.getAttribute("aria-live"), null);
  assert.equal(count.textContent, "匹配 1 / 7 项，另显示 2 个上级");

  const common = lowestCommonAncestor(count, condition);
  assert.ok(common && common !== document.body, "conditions are not placed beside the count");
  assert.ok(distanceTo(count, common) <= 3, "count is too far from conditions");
  assert.ok(distanceTo(condition, common) <= 3, "conditions are too far from count");
});

test("group buttons keep their IDs, affect tree groups, and never open or close task details", () => {
  const { document } = executePageScript(render());
  const expand = document.getElementById("expand-all");
  const collapse = document.getElementById("collapse-all");
  assert.ok(expand);
  assert.ok(collapse);
  const groups = document.querySelectorAll("details.tree-node");
  const details = document.querySelectorAll("details.node-detail");
  assert.ok(groups.length > 0);
  assert.ok(details.length > 0);

  for (const group of groups) group.open = false;
  details.forEach((detail, index) => {
    detail.open = index % 2 === 0;
  });
  const detailState = details.map((detail) => detail.open);
  expand.click();
  assert.equal(groups.every((group) => group.open), true);
  assert.deepEqual(details.map((detail) => detail.open), detailState);

  collapse.click();
  assert.equal(groups.every((group) => !group.open), true);
  assert.deepEqual(details.map((detail) => detail.open), detailState);
});

test("current conditions preserve trimmed search text, show category display text, and order search/category/status with Chinese punctuation", () => {
  const { document } = executePageScript(render());
  const inactive = inactiveConditionCandidates(document);
  const search = searchControl(document);
  search.value = "  MiXeD  Needle  ";
  search.dispatchEvent(event("input"));
  let condition = findConditionElement(
    document,
    inactive,
    "当前条件：搜索：MiXeD  Needle",
  );

  selectCategoryByText(document, "研发 <A> & B");
  condition = findConditionElement(
    document,
    inactive,
    "当前条件：搜索：MiXeD  Needle；分类：研发 <A> & B",
  );

  setCheckbox(statusBox(document, "done"), false);
  setCheckbox(statusBox(document, "planned"), false);
  const expected = "当前条件：搜索：MiXeD  Needle；分类：研发 <A> & B；状态：进行中、受阻、已取消";
  condition = findConditionElement(document, inactive, expected);
  assert.equal(condition.textContent, expected);
  assert.doesNotMatch(condition.textContent, /[✓◐!○×]/u);
  assert.equal(filterCount(document).textContent, "匹配 1 / 7 项，另显示 2 个上级");
});

test("whitespace-only search stays inactive, while category-only filtering uses display text and clears back to hidden empty text", () => {
  const { document } = executePageScript(render());
  const inactive = inactiveConditionCandidates(document);
  const search = searchControl(document);
  search.value = "  \t\n  ";
  search.dispatchEvent(event("input"));
  assert.equal(filterCount(document).textContent, "显示 7 / 7 项");

  const category = selectCategoryByText(document, "研发 <A> & B");
  const condition = findConditionElement(
    document,
    inactive,
    "当前条件：分类：研发 <A> & B",
  );
  category.value = "";
  category.dispatchEvent(event("change"));
  assertConditionCleared(condition);
});

test("status condition text covers ordinary subsets, no selection, and every only-unfinished variant in page order", () => {
  const ordinary = executePageScript(render()).document;
  const ordinaryInactive = inactiveConditionCandidates(ordinary);
  setCheckbox(statusBox(ordinary, "done"), false);
  findConditionElement(
    ordinary,
    ordinaryInactive,
    "当前条件：状态：进行中、受阻、计划中、已取消",
  );
  for (const state of ["in_progress", "blocked", "planned", "cancelled"]) {
    setCheckbox(statusBox(ordinary, state), false);
  }
  findConditionElement(ordinary, ordinaryInactive, "当前条件：状态：未选择");

  const unfinishedDocument = executePageScript(render()).document;
  const unfinishedInactive = inactiveConditionCandidates(unfinishedDocument);
  setCheckbox(unfinishedControl(unfinishedDocument), true);
  findConditionElement(
    unfinishedDocument,
    unfinishedInactive,
    "当前条件：状态：仅未完成",
  );
  setCheckbox(statusBox(unfinishedDocument, "in_progress"), false);
  setCheckbox(statusBox(unfinishedDocument, "planned"), false);
  findConditionElement(
    unfinishedDocument,
    unfinishedInactive,
    "当前条件：状态：仅未完成（受阻）",
  );
  setCheckbox(statusBox(unfinishedDocument, "blocked"), false);
  findConditionElement(
    unfinishedDocument,
    unfinishedInactive,
    "当前条件：状态：仅未完成（未选择）",
  );
  setCheckbox(unfinishedControl(unfinishedDocument), false);
  findConditionElement(
    unfinishedDocument,
    unfinishedInactive,
    "当前条件：状态：已完成、已取消",
  );
});

test("clear controls and blocked-task navigation both hide and empty current conditions while preserving count wording", () => {
  const { document } = executePageScript(render());
  const inactive = inactiveConditionCandidates(document);
  const search = searchControl(document);

  search.value = "nothing can match this search";
  search.dispatchEvent(event("input"));
  let condition = findConditionElement(
    document,
    inactive,
    "当前条件：搜索：nothing can match this search",
  );
  assert.equal(filterCount(document).textContent, "显示 0 / 7 项");
  const blockedItem = itemByNodeId(document, "BLOCK");
  assert.equal(blockedItem.hidden, true);
  const blockedLink = document.querySelectorAll("[data-blocked-task-link]").find((link) => {
    const target = document.getElementById(link.dataset.taskTarget ?? "");
    return target?.closest(".tree-item") === blockedItem;
  });
  assert.ok(blockedLink, "missing blocked-task navigation link");
  blockedLink.click();
  assert.equal(search.value, "");
  assertConditionCleared(condition);
  assert.equal(filterCount(document).textContent, "显示 7 / 7 项");

  for (const [index, button] of clearButtons(document).entries()) {
    const query = `nothing matches clear control ${index + 1}`;
    search.value = query;
    search.dispatchEvent(event("input"));
    condition = findConditionElement(
      document,
      inactive,
      `当前条件：搜索：${query}`,
    );
    button.click();
    assertConditionCleared(condition);
    assert.equal(filterCount(document).textContent, "显示 7 / 7 项");
    assert.equal(filterCount(document).getAttribute("aria-live"), "polite");
  }
});

test("current conditions are written only as textContent, so HTML-looking search text remains inert", () => {
  const { document } = executePageScript(render());
  const inactive = inactiveConditionCandidates(document);
  const beforeImages = document.querySelectorAll("img").length;
  const payload = '<img src=x onerror=alert(1)></span><script>attack()</script>';
  const search = searchControl(document);
  search.value = `  ${payload}  `;
  search.dispatchEvent(event("input"));
  const expected = `当前条件：搜索：${payload}`;
  const condition = findConditionElement(document, inactive, expected);
  assert.equal(condition.textContent, expected);
  assert.equal(document.querySelectorAll("img").length, beforeImages);
  assert.equal(document.querySelectorAll("script").length, 1);
  const conditionSubtree = [condition, ...descendantNodes(condition)];
  assert.equal(
    conditionSubtree.some((node) => node.textContentWrites > 0),
    true,
    "conditions were not written with textContent",
  );
  assert.equal(
    conditionSubtree.some((node) => (node.innerHTMLWrites?.length ?? 0) > 0),
    false,
    "conditions were written with innerHTML",
  );
});

test("category bidirectional controls stay inside their own bdi in current conditions", () => {
  const snapshot = filterSnapshot();
  const categoryText = "\u202eX";
  snapshot.nodes[0].children[0].children[0].category = categoryText;
  const html = renderPlanHtml(snapshot, { details: true, generatedAt: GENERATED_AT });
  const { document } = executePageScript(html);
  const inactive = inactiveConditionCandidates(document);

  selectCategoryByText(document, categoryText);
  const condition = findConditionElement(
    document,
    inactive,
    `当前条件：分类：${categoryText}`,
  );
  const isolatedCategory = condition.querySelectorAll("bdi").find(
    (element) => element.textContent === categoryText,
  );
  assert.ok(isolatedCategory, "category text is not isolated with bdi");
  assert.equal(
    descendantNodes(condition).some(
      (node) =>
        node.nodeType === 3 &&
        node.textContent.includes("\u202e") &&
        node.parentElement?.tagName !== "bdi",
    ),
    false,
    "a bidirectional control escaped the category bdi",
  );
});

test("long active condition text wraps at 360px, while print restores the full tree and hides the filter summary", () => {
  const html = render();
  const { document, window } = executePageScript(html);
  const inactive = inactiveConditionCandidates(document);
  const query = "长".repeat(240);
  const search = searchControl(document);
  search.value = query;
  search.dispatchEvent(event("input"));
  const condition = findConditionElement(
    document,
    inactive,
    `当前条件：搜索：${query}`,
  );
  const rules = parseCssRules(inlineContent(html, "style"));
  const narrow = { mode: "screen", width: 360 };
  const overflowWrap = inheritedProperty(condition, rules, "overflow-wrap", narrow);
  const wordBreak = inheritedProperty(condition, rules, "word-break", narrow);
  const whiteSpace = inheritedProperty(condition, rules, "white-space", narrow);
  assert.ok(
    ["anywhere", "break-word"].includes(overflowWrap) ||
      ["break-all", "break-word"].includes(wordBreak),
    "long condition text has no contracted wrapping rule",
  );
  assert.doesNotMatch(whiteSpace ?? "normal", /^(?:nowrap|pre)$/iu);
  const bodyOverflow = effectiveProperty(document.body, rules, "overflow-x", narrow);
  assert.doesNotMatch(
    bodyOverflow ?? "visible",
    /^(?:auto|scroll)$/iu,
    "360px page explicitly enables horizontal scrolling",
  );

  const filteredItem = itemByNodeId(document, "BLOCK");
  assert.equal(filteredItem.hidden, true);
  window.dispatchEvent(event("beforeprint"));
  assert.equal(condition.hidden, false);
  assert.equal(condition.textContent, `当前条件：搜索：${query}`);
  const print = { mode: "print", width: 360 };
  assert.equal(
    effectiveProperty(filteredItem, rules, "display", print),
    "list-item",
    "print does not restore a filtered tree item",
  );
  const summary = condition.closest(".filter-summary");
  assert.ok(summary, "current conditions are outside the filter summary");
  assert.equal(
    effectiveProperty(summary, rules, "display", print),
    "none",
    "print exposes filter counts and conditions above the restored full tree",
  );
  window.dispatchEvent(event("afterprint"));
});

test("HTML task-view documentation names the group controls and explains current-condition text", () => {
  const documentation = readFileSync(join(repositoryRoot, "docs/html-view.md"), "utf8");
  assert.match(documentation, /展开全部分组\/收起全部分组/u);
  assert.match(documentation, /当前条件：搜索：改期；状态：受阻/u);
  assert.match(documentation, /搜索保留原大小写，状态使用中文名/u);
  assert.match(documentation, /打印完整树时与数量一行一起隐藏/u);
  assert.match(documentation, /只控制树的分组，不控制任务详情/u);
});

test("html-cli export emits the same labels and executable current-condition behavior for a synthetic temporary project", (t) => {
  const root = temporaryDirectory(t, "pm-html-filter-text-cli-");
  const project = join(root, "project");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Synthetic T-060 CLI project",
    objective: "Verify exported filter text",
  });
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: 1,
      actor: "html-filter-text-acceptance",
      reason: "create a synthetic T-060 CLI fixture",
      changes: [
        {
          op: "node.add",
          id: "CLI-ROOT",
          title: "CLI root group",
          category: "CLI 总览",
        },
        {
          op: "node.add",
          id: "CLI-LEAF",
          parentId: "CLI-ROOT",
          title: "CLI  Needle leaf",
          category: "CLI 分类",
          state: "blocked",
        },
      ],
    });
  } finally {
    store.close();
  }

  const output = join(root, "plan.html");
  const result = runCli(["export", "--project", project, "--out", output]);
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = JSON.parse(result.stdout.trim());
  assert.equal(payload.nodes, 2);
  assert.equal(payload.out, output);

  const html = readFileSync(output, "utf8");
  const { document } = executePageScript(html);
  assert.equal(
    normalizeText(document.getElementById("expand-all")?.textContent ?? ""),
    "展开全部分组",
  );
  assert.equal(
    normalizeText(document.getElementById("collapse-all")?.textContent ?? ""),
    "收起全部分组",
  );
  const inactive = inactiveConditionCandidates(document);
  const search = searchControl(document);
  search.value = "  CLI  Needle  ";
  search.dispatchEvent(event("input"));
  findConditionElement(
    document,
    inactive,
    "当前条件：搜索：CLI  Needle",
  );
  assert.equal(filterCount(document).textContent, "匹配 1 / 2 项，另显示 1 个上级");
});
