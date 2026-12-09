import { invalidKeysMessage } from "./key-errors.js";
import { createHash } from "node:crypto";

const SNAPSHOT_KEYS = [
  "contract",
  "version",
  "name",
  "commit",
  "excluded",
  "entries",
  "changes",
];
const ENTRY_KEYS = ["path", "kind", "size"];
const CHANGE_KEYS = ["path", "from", "index", "worktree"];
const ENTRY_KINDS = ["file", "executable", "symlink", "submodule"];
const STATUS_VALUES = new Set([..." MADRCUT?!"]);
const MAX_ENTRIES = 20000;

const KIND_LABELS = {
  file: "文件",
  executable: "可执行",
  symlink: "符号链接",
  submodule: "子模块",
};

const CHANGE_LABELS = {
  M: "修改",
  A: "新增",
  D: "删除",
  R: "重命名",
  C: "复制",
  T: "类型变更",
  U: "冲突",
  "?": "未跟踪",
  "!": "已忽略",
};

const STYLE = `
:root {
  color-scheme: light dark;
  --page: #f5f5f2;
  --surface: #ffffff;
  --surface-soft: #f8f8f5;
  --text: #222220;
  --muted: #676762;
  --line: #ddddda;
  --line-strong: #c7c7c2;
  --shadow: 0 12px 34px rgba(24, 24, 22, 0.08);
  --accent: #257de0;
}
* { box-sizing: border-box; }
html { background: var(--page); }
body {
  margin: 0;
  min-width: 0;
  overflow-x: hidden;
  background: var(--page);
  color: var(--text);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 15px;
  line-height: 1.55;
}
button, input, select { font: inherit; }
button, input, select, summary { outline-offset: 3px; }
:focus-visible { outline: 2px solid currentColor; }
bdi { unicode-bidi: isolate; }
h1, h2, p { overflow-wrap: anywhere; }
.page {
  width: min(1180px, calc(100% - 32px));
  margin: 28px auto 56px;
}
.shell {
  overflow: clip;
  border: 1px solid var(--line);
  border-radius: 18px;
  background: var(--surface);
  box-shadow: var(--shadow);
}
.hero {
  padding: 26px 28px 22px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
}
.eyebrow {
  margin: 0 0 5px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.09em;
  text-transform: uppercase;
}
h1 {
  margin: 0;
  font-size: clamp(25px, 4vw, 38px);
  line-height: 1.16;
  letter-spacing: -0.025em;
}
.snapshot-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin: 18px 0 0;
  padding: 0;
  list-style: none;
}
.snapshot-meta li,
.meta-pill {
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface-soft);
  color: var(--muted);
  padding: 4px 10px;
  font-size: 12px;
}
.overview {
  display: grid;
  grid-template-columns: minmax(0, 0.72fr) minmax(0, 1.28fr);
  gap: 18px;
  padding: 20px 28px 24px;
  border-bottom: 1px solid var(--line);
}
.card {
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 13px;
  background: var(--surface-soft);
  padding: 16px 17px;
}
.card h2,
.section-heading h2 {
  margin: 0;
  font-size: 16px;
  line-height: 1.3;
}
.repo-totals {
  display: grid;
  gap: 9px;
  margin: 14px 0 0;
  padding: 0;
  list-style: none;
}
.repo-totals li {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--line);
  padding-bottom: 7px;
}
.repo-totals li:last-child { border-bottom: 0; padding-bottom: 0; }
.repo-totals span { color: var(--muted); }
.repo-totals strong { text-align: right; overflow-wrap: anywhere; }
.size-chart {
  display: grid;
  gap: 8px;
  margin-top: 13px;
}
.size-bar {
  display: grid;
  grid-template-columns: minmax(90px, 0.36fr) minmax(100px, 1fr) minmax(72px, auto);
  gap: 10px;
  align-items: center;
  min-width: 0;
  font-size: 13px;
}
.size-bar-name { min-width: 0; font-weight: 700; overflow-wrap: anywhere; }
.size-track {
  display: block;
  width: 100%;
  height: 10px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
}
.size-track rect { fill: var(--accent); }
.size-bar-value { color: var(--muted); text-align: right; white-space: nowrap; }
.filters {
  display: none;
  position: sticky;
  top: 0;
  z-index: 5;
  grid-template-columns: minmax(180px, 1fr) minmax(150px, 0.42fr) auto;
  gap: 12px;
  align-items: end;
  padding: 15px 28px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
}
.js .filters { display: grid; }
.js .filter-summary { display: flex; }
.control { min-width: 0; }
.select-isolate { display: block; }
.control > label {
  display: block;
  margin: 0 0 5px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
}
.control input[type="search"],
.control select {
  width: 100%;
  min-width: 0;
  height: 38px;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  padding: 7px 10px;
}
.actions { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
button {
  min-height: 36px;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  padding: 6px 10px;
  cursor: pointer;
}
button:hover { background: var(--surface-soft); }
.filter-summary {
  display: none;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 28px;
  border-bottom: 1px solid var(--line);
  color: var(--muted);
  font-size: 13px;
}
.content-section { padding: 22px 28px 28px; }
.content-section + .content-section { border-top: 1px solid var(--line); }
.section-heading {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 13px;
}
.section-heading p { margin: 0; color: var(--muted); font-size: 13px; text-align: right; }
.tree,
.children,
.change-list {
  min-width: 0;
  margin: 0;
  padding: 0;
  list-style: none;
}
.children {
  margin-inline-start: 13px;
  padding-inline-start: 15px;
  border-inline-start: 1px solid var(--line);
}
.tree-item {
  position: relative;
  min-width: 0;
  margin: 0;
}
.children > .tree-item::before {
  content: "";
  position: absolute;
  inset-inline-start: -15px;
  top: 15px;
  width: 12px;
  border-top: 1px solid var(--line);
}
.repo-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 390px;
  gap: 10px;
  align-items: center;
  min-width: 0;
  min-height: 30px;
  border-radius: 6px;
  padding-block: 3px;
  padding-inline: 6px;
}
.tree-node > summary {
  position: relative;
  padding-inline-start: 22px;
  cursor: pointer;
  list-style: none;
}
.tree-node > summary::-webkit-details-marker { display: none; }
.tree-node > summary::before {
  content: "▸";
  position: absolute;
  inset-inline-start: 6px;
  color: var(--muted);
}
.tree-node[open] > summary::before { content: "▾"; }
.tree-node > summary:hover,
.file-row:hover { background: var(--surface-soft); }
.file-row { padding-inline-start: 22px; }
.entry-primary,
.entry-meta { min-width: 0; }
.entry-primary {
  display: flex;
  align-items: baseline;
  gap: 8px;
  overflow-wrap: anywhere;
}
.entry-name { min-width: 0; font-weight: 700; overflow-wrap: anywhere; }
.entry-meta {
  display: grid;
  grid-template-columns: 100px 126px minmax(90px, 1fr);
  align-items: center;
  justify-items: start;
  gap: 8px;
  color: var(--muted);
  font-size: 12px;
  white-space: nowrap;
}
.entry-extension,
.entry-kind,
.entry-size {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  white-space: normal;
}
.entry-extension,
.entry-kind {
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 2px 7px;
  color: var(--text);
}
.empty-results,
.empty-note {
  margin: 15px 0 0;
  border: 1px dashed var(--line-strong);
  border-radius: 10px;
  background: var(--surface-soft);
  padding: 18px;
  text-align: center;
}
.empty-results p,
.empty-note { margin-block: 0; }
.empty-results p { margin: 0 0 10px; }
.change-note { margin: 0 0 13px; color: var(--muted); font-size: 13px; }
.change-list { display: grid; gap: 3px; }
.change-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(260px, 0.72fr);
  gap: 12px;
  align-items: center;
  min-width: 0;
  border-radius: 7px;
  padding: 5px 7px;
}
.change-row:hover { background: var(--surface-soft); }
.change-path { min-width: 0; font-weight: 700; overflow-wrap: anywhere; }
.change-from { display: block; color: var(--muted); font-size: 12px; font-weight: 400; }
.change-statuses { display: flex; flex-wrap: wrap; gap: 5px 8px; color: var(--muted); font-size: 12px; }
.change-status {
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 2px 7px;
  color: var(--text);
}
.muted { color: var(--muted); }
[hidden] { display: none !important; }
@media (prefers-color-scheme: dark) {
  :root {
    --page: #111111;
    --surface: #191919;
    --surface-soft: #202020;
    --text: #eeeeeb;
    --muted: #aaa9a3;
    --line: #353533;
    --line-strong: #4a4a47;
    --shadow: 0 14px 40px rgba(0, 0, 0, 0.3);
    --accent: #338ced;
  }
}
@media (max-width: 820px) {
  .overview { grid-template-columns: 1fr; }
  .repo-row { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .entry-meta { display: flex; flex-wrap: wrap; white-space: normal; }
  .change-row { grid-template-columns: minmax(0, 1fr); gap: 4px; }
}
@media (max-width: 620px) {
  .filters { grid-template-columns: 1fr; }
  .actions { justify-content: flex-start; }
  .size-bar { grid-template-columns: minmax(74px, 0.45fr) minmax(70px, 1fr); }
  .size-bar-value { grid-column: 2; text-align: left; }
}
@media (max-width: 560px) {
  .page { width: 100%; margin: 0; }
  .shell { border-inline: 0; border-radius: 0; }
  .hero, .overview, .content-section { padding-inline: 16px; }
  .filters { position: static; padding-inline: 16px; }
  .filter-summary { padding-inline: 16px; }
  .repo-row { padding-block: 5px; padding-inline-end: 4px; }
  .file-row { padding-inline-start: 18px; }
  .children { margin-inline-start: 7px; padding-inline-start: 9px; }
  .children > .tree-item::before { inset-inline-start: -9px; width: 7px; top: 18px; }
  .section-heading { align-items: flex-start; flex-direction: column; }
  .section-heading p { text-align: left; }
  .repo-totals li { align-items: flex-start; flex-direction: column; gap: 2px; }
  .repo-totals strong { text-align: left; }
}
@media print {
  :root {
    --page: #ffffff;
    --surface: #ffffff;
    --surface-soft: #ffffff;
    --text: #000000;
    --muted: #444444;
    --line: #cfcfcf;
    --line-strong: #999999;
    --shadow: none;
  }
  body { overflow: visible; background: #ffffff; font-size: 10pt; }
  .page { width: 100%; margin: 0; }
  .shell { overflow: visible; border: 0; border-radius: 0; box-shadow: none; }
  .filters, .filter-summary, .empty-results { display: none !important; }
  .hero, .overview, .content-section { padding-inline: 0; }
  .tree-item[hidden] { display: list-item !important; }
  details::details-content {
    display: block !important;
    content-visibility: visible !important;
  }
  details:not([open]) > .children { display: block !important; }
  .repo-row, .change-row, .size-bar { break-inside: avoid; }
}
`;

const SCRIPT = `
(() => {
  "use strict";
  document.documentElement.classList.add("js");
  const tree = document.getElementById("repo-tree");
  const search = document.getElementById("path-search");
  const extension = document.getElementById("extension-filter");
  const count = document.getElementById("filter-count");
  const empty = document.getElementById("empty-results");
  const clearButtons = Array.from(document.querySelectorAll("[data-clear-filters]"));
  const expand = document.getElementById("expand-all");
  const collapse = document.getElementById("collapse-all");
  if (!tree || !search || !extension || !count || !empty) return;

  const fileItems = Array.from(tree.querySelectorAll(".file-item"));
  const directoryItems = Array.from(tree.querySelectorAll(".directory-item"));
  const toggles = directoryItems
    .map((item) => item.querySelector(":scope > details.tree-node"))
    .filter(Boolean);
  const files = fileItems.map((item) => ({
    item,
    path: (item.dataset.path || "").toLowerCase(),
    extension: item.dataset.extensionIndex || "",
  }));
  let filtersActive = false;
  let filterOpenState = null;
  let printOpenState = null;

  function captureOpenState() {
    return new Map(toggles.map((toggle) => [toggle, toggle.open]));
  }

  function restoreOpenState(state) {
    if (!state) return;
    for (const [toggle, open] of state) toggle.open = open;
  }

  function parentDirectory(item) {
    const list = item.parentElement;
    return list ? list.closest(".directory-item") : null;
  }

  function applyFilters() {
    const query = search.value.trim().toLowerCase();
    const selectedExtension = extension.value;
    const active = query !== "" || selectedExtension !== "";
    if (active && !filtersActive) filterOpenState = captureOpenState();
    if (!active && filtersActive) {
      restoreOpenState(filterOpenState);
      filterOpenState = null;
    } else if (active) {
      restoreOpenState(filterOpenState);
    }
    filtersActive = active;

    const direct = new Set();
    const visible = new Set();
    const ancestorsToOpen = new Set();
    for (const file of files) {
      if (
        (query === "" || file.path.includes(query)) &&
        (selectedExtension === "" || file.extension === selectedExtension)
      ) {
        direct.add(file.item);
        visible.add(file.item);
        let parent = parentDirectory(file.item);
        while (parent) {
          visible.add(parent);
          const toggle = parent.querySelector(":scope > details.tree-node");
          if (toggle) ancestorsToOpen.add(toggle);
          parent = parentDirectory(parent);
        }
      }
    }
    if (active) {
      for (const toggle of ancestorsToOpen) toggle.open = true;
    }

    for (const item of fileItems) item.hidden = active && !visible.has(item);
    for (const item of directoryItems) item.hidden = active && !visible.has(item);
    count.textContent = "显示 " + direct.size + " / " + files.length + " 个文件";
    empty.hidden = !(active && direct.size === 0);
  }

  function clearFilters() {
    search.value = "";
    extension.value = "";
    applyFilters();
    search.focus();
  }

  search.addEventListener("input", applyFilters);
  extension.addEventListener("change", applyFilters);
  for (const button of clearButtons) button.addEventListener("click", clearFilters);
  if (expand) expand.addEventListener("click", () => {
    for (const item of directoryItems) {
      const toggle = item.querySelector(":scope > details.tree-node");
      if (!item.hidden && toggle) toggle.open = true;
    }
  });
  if (collapse) collapse.addEventListener("click", () => {
    for (const item of directoryItems) {
      const toggle = item.querySelector(":scope > details.tree-node");
      if (!item.hidden && toggle) toggle.open = false;
    }
  });
  window.addEventListener("beforeprint", () => {
    if (printOpenState) return;
    printOpenState = captureOpenState();
    for (const toggle of toggles) toggle.open = true;
  });
  window.addEventListener("afterprint", () => {
    if (!printOpenState) return;
    restoreOpenState(printOpenState);
    printOpenState = null;
  });
  applyFilters();
})();
`;

const STYLE_HASH = createHash("sha256").update(STYLE, "utf8").digest("base64");
const SCRIPT_HASH = createHash("sha256").update(SCRIPT, "utf8").digest("base64");

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function dataObject(value, expectedKeys, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key) => typeof key !== "string" || !expectedKeys.includes(key))
  ) {
    throw invalid(invalidKeysMessage(name, keys, expectedKeys));
  }
  const result = {};
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} has invalid properties`);
    }
    result[key] = descriptor.value;
  }
  return result;
}

function dataArray(value, name, maximum = MAX_ENTRIES) {
  if (!Array.isArray(value)) throw invalid(`${name} must be an array`);
  if (!Number.isSafeInteger(value.length) || value.length > maximum) {
    throw invalid(`${name} is too large`);
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) {
    throw invalid(`${name} must be a dense array`);
  }
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} must be a dense data array`);
    }
    result.push(descriptor.value);
  }
  if (
    keys.some(
      (key) =>
        typeof key === "symbol" ||
        (key !== "length" &&
          (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)),
    )
  ) {
    throw invalid(`${name} has invalid properties`);
  }
  return result;
}

function textValue(value, name, { empty = true } = {}) {
  if (typeof value !== "string" || (!empty && value.length === 0)) {
    throw invalid(`${name} must be a string`);
  }
  return value;
}

function safeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function pathValue(value, name) {
  const path = textValue(value, name, { empty: false });
  const segments = path.split("/");
  if (
    path.startsWith("/") ||
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    throw invalid(`${name} is invalid`);
  }
  return path;
}

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function validateSnapshot(value) {
  const snapshot = dataObject(value, SNAPSHOT_KEYS, "snapshot");
  if (snapshot.contract !== "pm.repo-snapshot" || snapshot.version !== 1) {
    throw invalid("snapshot contract is not supported");
  }
  const name = textValue(snapshot.name, "snapshot.name", { empty: false });
  const commit = textValue(snapshot.commit, "snapshot.commit", { empty: false });
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
    throw invalid("snapshot.commit is invalid");
  }
  const excluded = safeInteger(snapshot.excluded, "snapshot.excluded");
  const entries = dataArray(snapshot.entries, "snapshot.entries").map(
    (value, index) => {
      const entry = dataObject(
        value,
        ENTRY_KEYS,
        `snapshot.entries[${index}]`,
      );
      const path = pathValue(entry.path, `snapshot.entries[${index}].path`);
      if (!ENTRY_KINDS.includes(entry.kind)) {
        throw invalid(`snapshot.entries[${index}].kind is invalid`);
      }
      const size =
        entry.kind === "submodule"
          ? entry.size === null
            ? null
            : (() => {
                throw invalid(`snapshot.entries[${index}].size is invalid`);
              })()
          : safeInteger(entry.size, `snapshot.entries[${index}].size`);
      return { path, kind: entry.kind, size };
    },
  );
  if (new Set(entries.map(({ path }) => path)).size !== entries.length) {
    throw invalid("snapshot entry paths must be unique");
  }
  entries.sort((left, right) => compareUtf8(left.path, right.path));

  let changes = null;
  if (snapshot.changes !== null) {
    changes = dataArray(snapshot.changes, "snapshot.changes").map(
      (value, index) => {
        const change = dataObject(
          value,
          CHANGE_KEYS,
          `snapshot.changes[${index}]`,
        );
        const path = pathValue(change.path, `snapshot.changes[${index}].path`);
        if (
          typeof change.index !== "string" ||
          change.index.length !== 1 ||
          !STATUS_VALUES.has(change.index) ||
          typeof change.worktree !== "string" ||
          change.worktree.length !== 1 ||
          !STATUS_VALUES.has(change.worktree) ||
          (change.index === " " && change.worktree === " ")
        ) {
          throw invalid(`snapshot.changes[${index}] status is invalid`);
        }
        const renamed = [change.index, change.worktree].some((status) =>
          ["R", "C"].includes(status),
        );
        const from =
          change.from === null
            ? null
            : pathValue(change.from, `snapshot.changes[${index}].from`);
        if ((renamed && from === null) || (!renamed && from !== null)) {
          throw invalid(`snapshot.changes[${index}].from is invalid`);
        }
        return { path, from, index: change.index, worktree: change.worktree };
      },
    );
    if (new Set(changes.map(({ path }) => path)).size !== changes.length) {
      throw invalid("snapshot change paths must be unique");
    }
    changes.sort((left, right) => {
      const order = compareUtf8(left.path, right.path);
      return order === 0
        ? compareUtf8(left.from ?? "", right.from ?? "")
        : order;
    });
  }
  return { name, commit, excluded, entries, changes };
}

function formatGeneratedAt(value) {
  const source = textValue(value, "generatedAt", { empty: false });
  const iso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/.exec(
    source,
  );
  const display = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) UTC$/.exec(
    source,
  );
  const parts = iso ?? display;
  if (!parts) throw invalid("generatedAt must be a UTC timestamp");
  const [, year, month, day, hour, minute] = parts;
  const second = iso ? iso[6] : "00";
  const fraction = iso?.[7] ? `.${iso[7]}` : "";
  const date = new Date(
    `${year}-${month}-${day}T${hour}:${minute}:${second}${fraction}Z`,
  );
  if (
    !Number.isFinite(date.getTime()) ||
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() + 1 !== Number(month) ||
    date.getUTCDate() !== Number(day) ||
    date.getUTCHours() !== Number(hour) ||
    date.getUTCMinutes() !== Number(minute) ||
    date.getUTCSeconds() !== Number(second)
  ) {
    throw invalid("generatedAt must be a valid UTC timestamp");
  }
  return `${year}-${month}-${day} ${hour}:${minute} UTC`;
}

function validateOptions(value) {
  const options = dataObject(value, ["generatedAt"], "render options");
  return { generatedAt: formatGeneratedAt(options.generatedAt) };
}

function cleanText(value) {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[index] + value[index + 1];
        index += 1;
      } else {
        result += "\ufffd";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += "\ufffd";
    } else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      result += "\ufffd";
    } else {
      result += value[index];
    }
  }
  return result;
}

function escapeText(value) {
  return cleanText(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeAttribute(value) {
  return escapeText(value).replaceAll('"', "&quot;");
}

function bdi(value) {
  return `<bdi>${escapeText(value)}</bdi>`;
}

function addSize(left, right, name = "repository size") {
  const result = left + right;
  if (!Number.isSafeInteger(result)) throw invalid(`${name} is too large`);
  return result;
}

function formatBytes(value) {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let amount = value;
  let unit = -1;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  const rounded = Math.round(amount * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} ${units[unit]}`;
}

function sizeText(size) {
  return `<span class="entry-size" title="${size} 字节">${formatBytes(size)}</span>`;
}

function extensionOf(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

function extensionLabel(extension) {
  return extension === "" ? "无扩展名" : `.${extension}`;
}

function buildTree(entries) {
  const root = {
    name: "",
    path: "",
    dirs: new Map(),
    files: new Map(),
    count: 0,
    size: 0,
  };
  const directories = [root];

  for (const entry of entries) {
    const segments = entry.path.split("/");
    let directory = root;
    let currentPath = "";
    for (let index = 0; index < segments.length - 1; index += 1) {
      const segment = segments[index];
      currentPath = currentPath === "" ? segment : `${currentPath}/${segment}`;
      if (directory.files.has(segment)) {
        throw invalid("snapshot paths contain a file/directory conflict");
      }
      let child = directory.dirs.get(segment);
      if (!child) {
        child = {
          name: segment,
          path: currentPath,
          dirs: new Map(),
          files: new Map(),
          count: 0,
          size: 0,
        };
        directory.dirs.set(segment, child);
        directories.push(child);
      }
      directory = child;
    }
    const name = segments.at(-1);
    if (directory.dirs.has(name) || directory.files.has(name)) {
      throw invalid("snapshot paths contain a file/directory conflict");
    }
    directory.files.set(name, {
      ...entry,
      name,
      extension: extensionOf(entry.path),
    });
  }

  for (let index = directories.length - 1; index >= 0; index -= 1) {
    const directory = directories[index];
    let count = directory.files.size;
    let size = 0;
    for (const file of directory.files.values()) {
      if (file.size !== null) size = addSize(size, file.size);
    }
    for (const child of directory.dirs.values()) {
      count += child.count;
      size = addSize(size, child.size);
    }
    directory.count = count;
    directory.size = size;
  }
  return root;
}

function sortedValues(map) {
  return [...map.values()].sort((left, right) =>
    compareUtf8(left.name, right.name),
  );
}

function renderTree(root, extensionIndexes) {
  const output = ['<ul id="repo-tree" class="tree" aria-label="仓库文件树">'];
  const actions = [];
  const roots = [
    ...sortedValues(root.dirs).map((directory) => ({ type: "directory", directory })),
    ...sortedValues(root.files).map((file) => ({ type: "file", file })),
  ];
  for (let index = roots.length - 1; index >= 0; index -= 1) {
    actions.push(roots[index]);
  }

  while (actions.length > 0) {
    const action = actions.pop();
    if (action.type === "close") {
      output.push(action.text);
      continue;
    }
    if (action.type === "file") {
      const file = action.file;
      const extension = extensionLabel(file.extension);
      const size =
        file.size === null
          ? '<span class="entry-size" title="子模块不计入大小">子模块</span>'
          : sizeText(file.size);
      output.push(
        `<li class="tree-item file-item" data-path="${escapeAttribute(file.path)}" data-extension-index="${extensionIndexes.get(file.extension)}"><div class="repo-row file-row repo-file"><span class="entry-primary" title="${escapeAttribute(file.path)}"><span class="entry-name">${bdi(file.name)}</span></span> <span class="entry-meta"><span class="entry-extension">${bdi(extension)}</span> <span class="entry-kind">${KIND_LABELS[file.kind]}</span> ${size}</span></div></li>`,
      );
      continue;
    }

    const directory = action.directory;
    output.push(
      `<li class="tree-item directory-item"><details class="tree-node"><summary class="repo-row"><span class="entry-primary" title="${escapeAttribute(directory.path)}"><span class="entry-name">${bdi(`${directory.name}/`)}</span></span> <span class="entry-meta"><span class="entry-extension">目录</span> <span class="entry-kind">${directory.count} 个文件</span> ${sizeText(directory.size)}</span></summary><ul class="children">`,
    );
    actions.push({ type: "close", text: "</ul></details></li>" });
    const children = [
      ...sortedValues(directory.dirs).map((child) => ({
        type: "directory",
        directory: child,
      })),
      ...sortedValues(directory.files).map((file) => ({ type: "file", file })),
    ];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      actions.push(children[index]);
    }
  }
  output.push("</ul>");
  if (root.count === 0) {
    output.push('<p class="empty-note">此提交没有文件。</p>');
  }
  return output.join("");
}

function topLevelGroups(entries) {
  const groups = new Map();
  const add = (name, size) => {
    const current = groups.get(name) ?? { name, size: 0, count: 0 };
    current.count += 1;
    if (size !== null) current.size = addSize(current.size, size);
    groups.set(name, current);
  };
  for (const entry of entries) {
    const slash = entry.path.indexOf("/");
    if (slash >= 0) {
      add(entry.path.slice(0, slash), entry.size);
    } else if (entry.kind === "submodule") {
      add(entry.path, null);
    } else {
      add("根目录文件", entry.size);
    }
  }
  const sorted = [...groups.values()].sort((left, right) => {
    if (left.size !== right.size) return right.size - left.size;
    return compareUtf8(left.name, right.name);
  });
  if (sorted.length <= 8) return sorted;
  const remaining = sorted.slice(8).reduce(
    (result, group) => ({
      name: "其他",
      size: addSize(result.size, group.size),
      count: result.count + group.count,
    }),
    { name: "其他", size: 0, count: 0 },
  );
  return [...sorted.slice(0, 8), remaining];
}

function dimension(value) {
  return Number(value.toFixed(6)).toString();
}

function renderSizeChart(entries) {
  const groups = topLevelGroups(entries);
  if (groups.length === 0) {
    return '<p class="muted">此提交没有可统计的顶层条目。</p>';
  }
  const maximum = Math.max(...groups.map(({ size }) => size));
  const rows = groups
    .map((group) => {
      const width = maximum === 0 ? 0 : (group.size / maximum) * 100;
      return `<div class="size-bar"><span class="size-bar-name">${bdi(group.name)}</span><svg class="size-track" viewBox="0 0 100 8" preserveAspectRatio="none" role="img" aria-label="大小条"><rect x="0" y="0" width="${dimension(width)}" height="8"><title>${escapeText(group.name)}：${formatBytes(group.size)}</title></rect></svg><span class="size-bar-value" title="${group.size} 字节">${formatBytes(group.size)}</span></div>`;
    })
    .join("");
  return `<div class="size-chart">${rows}</div>`;
}

function isConflict(index, worktree) {
  return (
    index === "U" ||
    worktree === "U" ||
    ["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(
      `${index}${worktree}`,
    )
  );
}

function renderChangeStatuses(change) {
  const values = [];
  if (isConflict(change.index, change.worktree)) {
    values.push("暂存：冲突", "未暂存：冲突");
  } else if (change.index === "?" && change.worktree === "?") {
    values.push("未跟踪");
  } else if (change.index === "!" && change.worktree === "!") {
    values.push("未暂存：已忽略");
  } else {
    if (change.index !== " ") {
      values.push(`暂存：${CHANGE_LABELS[change.index]}`);
    }
    if (change.worktree !== " ") {
      values.push(`未暂存：${CHANGE_LABELS[change.worktree]}`);
    }
  }
  return values
    .map((value) => `<span class="change-status">${value}</span>`)
    .join(" ");
}

function renderWorktree(changes) {
  if (changes === null) return "";
  const content =
    changes.length === 0
      ? '<p class="empty-note">工作区没有改动。</p>'
      : `<ul class="change-list">${changes
          .map((change) => {
            const from =
              change.from === null
                ? ""
                : `<span class="change-from">${bdi(change.from)} → ${bdi(change.path)}</span>`;
            return `<li class="change-row"><span class="change-path">${bdi(change.path)}${from}</span> <span class="change-statuses">${renderChangeStatuses(change)}</span></li>`;
          })
          .join("")}</ul>`;
  return `<section class="content-section" aria-labelledby="worktree-heading"><div class="section-heading"><h2 id="worktree-heading">工作区改动（仅 --worktree）</h2><p>${changes.length} 项</p></div><p class="change-note">状态相对当前 HEAD 与暂存区，不一定对应上方所选提交。</p>${content}</section>`;
}

export function renderRepoHtml(snapshot, options) {
  const model = validateSnapshot(snapshot);
  const checkedOptions = validateOptions(options);
  const root = buildTree(model.entries);
  const totalSize = root.size;
  const extensions = [...new Set(model.entries.map(({ path }) => extensionOf(path)))].sort(
    (left, right) => compareUtf8(extensionLabel(left), extensionLabel(right)),
  );
  const extensionIndexes = new Map(
    extensions.map((extension, index) => [extension, String(index)]),
  );
  const extensionOptions = extensions
    .map(
      (extension, index) =>
        `<option value="${index}">${escapeText(extensionLabel(extension))}</option>`,
    )
    .join("");
  const csp = `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; script-src 'sha256-${SCRIPT_HASH}'; img-src 'none'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

  return `<!doctype html>
<!-- pm-skill:repo-html v1 -->
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">
<title>仓库结构视图</title>
<style>${STYLE}</style>
</head>
<body>
<main class="page">
<div class="shell">
<header class="hero">
<p class="eyebrow">仓库结构</p>
<h1>${bdi(model.name)}</h1>
<ul class="snapshot-meta" aria-label="快照信息">
<li>提交 <bdi title="${model.commit}">${model.commit.slice(0, 12)}</bdi></li>
<li>生成于 ${bdi(checkedOptions.generatedAt)}</li>
<li>只读快照</li>
</ul>
</header>
<div class="overview">
<section class="card" aria-labelledby="repo-summary-heading">
<h2 id="repo-summary-heading">提交概览</h2>
<ul class="repo-totals">
<li><span>提交内容</span><strong>${model.entries.length} 个文件</strong></li>
<li><span>文件总大小</span><strong title="${totalSize} 字节">${formatBytes(totalSize)}</strong></li>
<li><span>已排除</span><strong>${model.excluded} 个</strong></li>
</ul>
</section>
<section class="card" aria-labelledby="size-chart-heading">
<h2 id="size-chart-heading">顶层大小</h2>
${renderSizeChart(model.entries)}
</section>
</div>
<section class="filters" aria-label="仓库文件筛选">
<div class="control"><label for="path-search">搜索路径</label><input id="path-search" type="search" autocomplete="off" placeholder="匹配完整仓库路径"></div>
<div class="control"><label for="extension-filter">扩展名</label><bdi class="select-isolate"><select id="extension-filter"><option value="">全部扩展名</option>${extensionOptions}</select></bdi></div>
<div class="actions"><button id="expand-all" type="button">全部展开</button><button id="collapse-all" type="button">全部收起</button><button type="button" data-clear-filters>清除</button></div>
</section>
<div class="filter-summary"><span id="filter-count" aria-live="polite">显示 ${model.entries.length} / ${model.entries.length} 个文件</span><span>筛选不改变上方统计</span></div>
<section class="content-section" aria-labelledby="tree-heading">
<div class="section-heading"><h2 id="tree-heading">文件树</h2><p>目录在前，文件在后；大小来自所选提交。</p></div>
${renderTree(root, extensionIndexes)}
<div id="empty-results" class="empty-results" hidden><p>没有符合条件的文件</p><button type="button" data-clear-filters>清除筛选</button></div>
</section>
${renderWorktree(model.changes)}
</div>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
