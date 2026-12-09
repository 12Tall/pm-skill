import { invalidKeysMessage } from "./key-errors.js";
import { createHash } from "node:crypto";

const SNAPSHOT_KEYS = [
  "contract",
  "version",
  "project",
  "rootId",
  "nodes",
  "progress",
  "openQuestions",
];
const NODE_KEYS = [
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
];
const PROGRESS_KEYS = [
  "projectId",
  "revision",
  "rootId",
  "status",
  "totalPoints",
  "completedPoints",
  "percentage",
  "knownTotalPoints",
  "knownCompletedPoints",
  "includedLeafIds",
  "cancelledLeafIds",
  "missingWeightIds",
  "scopeConflictIds",
];
const NODE_STATES = [
  "done",
  "in_progress",
  "blocked",
  "planned",
  "cancelled",
];
const POINTS = new Set([1, 2, 3, 5, 8]);
const MAX_NODES = 10000;

const STATUS = {
  done: { label: "已完成", icon: "✓" },
  in_progress: { label: "进行中", icon: "◐" },
  blocked: { label: "受阻", icon: "!" },
  planned: { label: "计划中", icon: "○" },
  cancelled: { label: "已取消", icon: "×" },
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
  --done: #008a17;
  --in-progress: #257de0;
  --blocked: #ec4647;
  --planned: #b5b5b0;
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
.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  overflow: hidden;
  border: 0;
  padding: 0;
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
  white-space: nowrap;
}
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
h1, h2, p { overflow-wrap: anywhere; }
h1 {
  margin: 0;
  font-size: clamp(25px, 4vw, 38px);
  line-height: 1.16;
  letter-spacing: -0.025em;
}
.objective {
  max-width: 78ch;
  margin: 10px 0 0;
  color: var(--muted);
  font-size: 16px;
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
  grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr);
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
.attention-card { grid-column: 1 / -1; }
.attention-groups {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 22px;
  margin-top: 12px;
}
.attention-group { min-width: 0; }
.attention-group h3 {
  margin: 0 0 7px;
  font-size: 14px;
  line-height: 1.4;
}
.attention-list {
  margin: 0;
  padding-inline-start: 20px;
}
.attention-list li + li { margin-top: 4px; }
.attention-card a {
  color: var(--text);
  text-decoration-thickness: 1px;
  text-underline-offset: 3px;
}
.attention-card a:hover { text-decoration-thickness: 2px; }
.attention-task-link {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 3px 7px;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.attention-more { margin: 8px 0 0; color: var(--muted); font-size: 13px; }
.progress-number {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 7px;
  margin: 12px 0 8px;
}
.progress-number strong { font-size: 28px; line-height: 1; }
.progress-number span,
.progress-note { color: var(--muted); }
progress {
  display: block;
  width: 100%;
  height: 10px;
  accent-color: var(--text);
}
.conflict-list,
.question-id-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
}
.conflict-list li,
.question-id-list li {
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--surface);
  padding: 2px 7px;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 12px;
}
.status-bar {
  display: block;
  width: 100%;
  height: 16px;
  margin: 15px 0 12px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
}
.status-bar rect { stroke: var(--surface); stroke-width: 2px; }
.segment-done, .swatch-done { fill: var(--done); background: var(--done); }
.segment-in-progress, .swatch-in-progress { fill: var(--in-progress); background: var(--in-progress); }
.segment-blocked, .swatch-blocked { fill: var(--blocked); background: var(--blocked); }
.segment-planned, .swatch-planned { fill: var(--planned); background: var(--planned); }
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 7px 13px;
  margin: 0;
  padding: 0;
  list-style: none;
  color: var(--muted);
  font-size: 13px;
}
.legend li { display: inline-flex; align-items: center; gap: 6px; }
.swatch { width: 15px; height: 5px; border-radius: 999px; }
.cancelled-note { margin: 10px 0 0; color: var(--muted); font-size: 13px; }
.filters {
  display: none;
  position: sticky;
  top: 0;
  z-index: 5;
  grid-template-columns: minmax(180px, 1.5fr) minmax(130px, 0.7fr) minmax(250px, 1.2fr) auto;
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
.control > label,
.status-filter legend {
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
.status-filter {
  min-width: 0;
  margin: 0;
  border: 0;
  padding: 0;
}
.status-options {
  display: flex;
  flex-wrap: wrap;
  gap: 5px 9px;
  min-height: 38px;
  align-items: center;
}
.status-options label,
.unfinished-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  font-size: 13px;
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
  align-items: flex-start;
  justify-content: flex-start;
  flex-wrap: wrap;
  gap: 7px 12px;
  padding: 11px 28px;
  border-bottom: 1px solid var(--line);
  color: var(--muted);
  font-size: 13px;
}
.filter-summary > * { min-width: 0; }
.filter-conditions {
  flex: 1 1 300px;
  color: var(--text);
  overflow-wrap: anywhere;
}
.filter-progress-note { margin-inline-start: auto; }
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
.children {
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
.task-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 512px;
  gap: 10px;
  align-items: center;
  min-width: 0;
  min-height: 30px;
  padding-block: 3px;
  padding-inline: 6px 64px;
  border-radius: 6px;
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
.tree-node > summary:hover { background: var(--surface-soft); }
.leaf-node > .task-row { padding-inline-start: 22px; }
.summary-primary,
.summary-meta { min-width: 0; }
.summary-primary {
  display: flex;
  align-items: baseline;
  flex-wrap: nowrap;
  gap: 5px 9px;
}
.task-title {
  min-width: 0;
  flex: 0 1 auto;
  font-weight: 700;
  overflow-wrap: anywhere;
}
.task-id {
  flex: 0 0 auto;
  color: var(--muted);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.summary-meta {
  display: grid;
  grid-template-columns: 96px 144px 176px minmax(0, 78px);
  align-items: center;
  justify-items: start;
  gap: 6px;
  color: var(--muted);
  font-size: 12px;
  white-space: nowrap;
}
.state-label { display: inline-flex; align-items: center; gap: 5px; color: var(--text); }
.state-icon {
  display: inline-grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 6px;
  color: #ffffff;
  font-size: 12px;
  font-weight: 800;
  line-height: 1;
}
.state-done .state-icon { background: var(--done); }
.state-in-progress .state-icon { background: var(--in-progress); }
.state-blocked .state-icon { background: var(--blocked); }
.state-planned .state-icon { background: var(--planned); color: #1d1d1b; }
.state-cancelled .state-icon {
  border: 1px dashed currentColor;
  border-radius: 6px;
  background: transparent;
  color: var(--text);
}
.category,
.node-metric,
.detail-match-label,
.path-only-label {
  border: 1px solid var(--line);
  border-radius: 999px;
  max-width: 100%;
  padding: 2px 7px;
  color: var(--text);
  overflow-wrap: anywhere;
  white-space: normal;
}
.detail-match-label { color: var(--muted); }
.path-only-label { border-style: dashed; font-weight: 700; }
.node-detail {
  margin: 0 0 2px 22px;
  border: 0;
}
.node-detail:not([open]) {
  height: 0;
  margin: 0;
  overflow: visible;
}
.node-detail > summary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: max-content;
  max-width: 100%;
  min-height: 24px;
  border: 1px solid var(--line-strong);
  border-radius: 5px;
  background: var(--surface);
  padding: 1px 7px;
  color: var(--text);
  cursor: pointer;
  font-size: 12px;
  line-height: 1.5;
  list-style: none;
}
.node-detail > summary::-webkit-details-marker { display: none; }
.node-detail > summary::before {
  content: "▸";
  flex: 0 0 auto;
  margin-inline-end: 4px;
  color: currentColor;
}
.node-detail[open] > summary::before { content: "▾"; }
@supports (content: "▸" / "") {
  .node-detail > summary::before { content: "▸" / ""; }
  .node-detail[open] > summary::before { content: "▾" / ""; }
}
.node-detail > summary:hover {
  border-color: currentColor;
  background: var(--surface-soft);
}
.node-detail > summary:focus-visible {
  border-color: currentColor;
  outline: 2px solid currentColor;
  outline-offset: 2px;
}
.node-detail:not([open]) > summary {
  position: absolute;
  inset-block-start: 4px;
  inset-inline-end: 6px;
}
.node-own {
  margin: 2px 6px 6px 0;
  border-inline-start: 2px solid var(--line);
  border-radius: 0 8px 8px 0;
  background: var(--surface-soft);
}
.node-details {
  display: grid;
  grid-template-columns: minmax(90px, 0.18fr) minmax(0, 1fr);
  gap: 0;
  margin: 0;
  padding: 5px 12px 8px;
}
.node-details > div { display: contents; }
.node-details dt,
.node-details dd {
  min-width: 0;
  margin: 0;
  padding: 7px 0;
  border-bottom: 1px solid var(--line);
  overflow-wrap: anywhere;
}
.node-details dt { color: var(--muted); font-size: 12px; font-weight: 700; }
.node-details dd { white-space: pre-wrap; }
.node-details > div:last-child dt,
.node-details > div:last-child dd { border-bottom: 0; }
.related-questions { margin: 0; padding: 0 0 0 18px; }
.related-questions li + li { margin-top: 5px; }
.path-only > .tree-node > .task-row,
.path-only > .leaf-node > .task-row { opacity: 0.58; }
.empty-results {
  margin: 15px 0 0;
  border: 1px dashed var(--line-strong);
  border-radius: 10px;
  background: var(--surface-soft);
  padding: 18px;
  text-align: center;
}
.empty-results p { margin: 0 0 10px; }
.questions {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.question {
  display: grid;
  grid-template-columns: minmax(100px, 0.22fr) minmax(0, 1fr);
  gap: 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface-soft);
  padding: 11px 12px;
  overflow-wrap: anywhere;
}
.question-id { color: var(--muted); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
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
    --done: #0aac23;
    --in-progress: #338ced;
    --blocked: #eb6263;
    --planned: #6b6b67;
  }
  .state-planned .state-icon { color: #ffffff; }
}
@media (max-width: 820px) {
  .overview { grid-template-columns: 1fr; }
  .attention-groups { grid-template-columns: 1fr; }
  .filters { grid-template-columns: 1fr 1fr; }
  .actions { justify-content: flex-start; }
  .task-row { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .summary-meta {
    display: flex;
    justify-content: flex-start;
    flex-wrap: wrap;
    white-space: normal;
  }
}
@media (max-width: 560px) {
  .page { width: 100%; margin: 0; }
  .shell { border-inline: 0; border-radius: 0; }
  .hero, .overview, .content-section { padding-inline: 16px; }
  .filters { position: static; grid-template-columns: 1fr; padding-inline: 16px; }
  .filter-summary { padding-inline: 16px; }
  .filter-progress-note { margin-inline-start: 0; }
  .task-row {
    padding-block: 5px;
    padding-inline-end: 6px;
  }
  .leaf-node > .task-row { padding-inline-start: 18px; }
  .summary-primary,
  .summary-meta { flex-wrap: wrap; }
  .summary-meta { justify-content: flex-start; white-space: normal; }
  .children { margin-inline-start: 7px; padding-inline-start: 9px; }
  .children > .tree-item::before { inset-inline-start: -9px; width: 7px; top: 18px; }
  .node-detail,
  .node-detail:not([open]) {
    height: auto;
    margin: 0 0 2px 18px;
  }
  .node-detail:not([open]) > summary { position: static; }
  .node-detail > summary { min-height: 32px; }
  .node-details { grid-template-columns: 1fr; }
  .node-details dt { padding-bottom: 0; border-bottom: 0; }
  .question { grid-template-columns: 1fr; gap: 3px; }
  .section-heading { align-items: flex-start; flex-direction: column; }
  .section-heading p { text-align: left; }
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
  .path-only > .tree-node > .task-row,
  .path-only > .leaf-node > .task-row { opacity: 1; }
  .task-row { padding-inline-end: 6px; }
  .node-detail,
  .node-detail:not([open]) {
    height: auto;
    margin: 0 0 2px 22px;
  }
  .node-detail:not([open]) > summary { position: static; }
  details::details-content {
    display: block !important;
    content-visibility: visible !important;
  }
  details:not([open]) > :not(summary),
  .tree-node:not([open]) > .children,
  .node-detail:not([open]) > .node-own { display: block !important; }
  .task-row, .node-own, .question { break-inside: avoid; }
}
`;

const SCRIPT = `
(() => {
  "use strict";
  document.documentElement.classList.add("js");
  const tree = document.getElementById("plan-tree");
  const search = document.getElementById("task-search");
  const category = document.getElementById("category-filter");
  const unfinished = document.getElementById("unfinished-filter");
  const statusBoxes = Array.from(document.querySelectorAll("[data-status-filter]"));
  const completionStatusBoxes = statusBoxes.filter(
    (box) => box.value === "done" || box.value === "cancelled",
  );
  const unfinishedStatusBoxes = statusBoxes.filter(
    (box) => box.value !== "done" && box.value !== "cancelled",
  );
  const blockedLinks = Array.from(document.querySelectorAll("[data-blocked-task-link]"));
  const count = document.getElementById("filter-count");
  const conditions = document.getElementById("filter-conditions");
  const conditionPrefix = document.getElementById("filter-condition-prefix");
  const conditionSearchLabel = document.getElementById("filter-condition-search-label");
  const conditionSearch = document.getElementById("filter-condition-search");
  const conditionCategoryLabel = document.getElementById("filter-condition-category-label");
  const conditionCategory = document.getElementById("filter-condition-category");
  const conditionStatus = document.getElementById("filter-condition-status");
  const empty = document.getElementById("empty-results");
  const clearButtons = Array.from(document.querySelectorAll("[data-clear-filters]"));
  const expand = document.getElementById("expand-all");
  const collapse = document.getElementById("collapse-all");
  if (
    !tree || !search || !category || !unfinished || !count || !conditions ||
    !conditionPrefix || !conditionSearchLabel || !conditionSearch ||
    !conditionCategoryLabel || !conditionCategory || !conditionStatus || !empty
  ) return;

  const items = Array.from(tree.querySelectorAll(".tree-item"));
  const records = items.map((item) => {
    const treeToggle = item.querySelector(":scope > details.tree-node");
    const node = treeToggle || item.querySelector(":scope > .leaf-node");
    const row = treeToggle
      ? treeToggle.querySelector(":scope > summary.task-row")
      : node ? node.querySelector(":scope > .task-row") : null;
    const detail = treeToggle
      ? treeToggle.querySelector(":scope > details.node-detail")
      : item.querySelector(":scope > details.node-detail");
    const detailBody = detail ? detail.querySelector(":scope > .node-own") : null;
    const matchLabel = row ? row.querySelector(".detail-match-label") : null;
    const pathLabel = row ? row.querySelector(".path-only-label") : null;
    return {
      item,
      row,
      treeToggle,
      detail,
      matchLabel,
      pathLabel,
      summaryText: row
        ? Array.from(row.querySelectorAll(".task-title, .task-id, .category"))
            .map((element) => element.textContent)
            .join(" ")
            .toLowerCase()
        : "",
      detailText: detailBody
        ? Array.from(detailBody.querySelectorAll("dd"))
            .map((element) => element.textContent)
            .join(" ")
            .toLowerCase()
        : "",
    };
  });
  const recordByItem = new Map(records.map((record) => [record.item, record]));
  const treeToggles = records.map((record) => record.treeToggle).filter(Boolean);
  const detailToggles = records.map((record) => record.detail).filter(Boolean);
  let filtersActive = false;
  let filterOpenState = null;
  let printOpenState = null;
  let unfinishedStatusState = null;

  function parentItem(item) {
    const list = item.parentElement;
    return list ? list.closest(".tree-item") : null;
  }

  function captureOpenState(toggles) {
    return new Map(toggles.map((toggle) => [toggle, toggle.open]));
  }

  function restoreOpenState(state) {
    if (!state) return;
    for (const [toggle, open] of state) toggle.open = open;
  }

  function setUnfinishedMode(enabled) {
    if (enabled) {
      if (unfinishedStatusState === null) {
        unfinishedStatusState = new Map(
          completionStatusBoxes.map((box) => [box, box.checked]),
        );
      }
      for (const box of completionStatusBoxes) {
        box.checked = false;
        box.disabled = true;
      }
      return;
    }
    for (const box of completionStatusBoxes) {
      box.disabled = false;
      if (unfinishedStatusState !== null) {
        box.checked = unfinishedStatusState.get(box) ?? box.checked;
      }
    }
    unfinishedStatusState = null;
  }

  function statusText(boxes) {
    const labels = boxes
      .filter((box) => box.checked)
      .map((box) => box.dataset.statusLabel);
    return labels.length === 0 ? "未选择" : labels.join("、");
  }

  function clearFilterConditionText() {
    conditionPrefix.textContent = "";
    conditionSearchLabel.textContent = "";
    conditionSearch.textContent = "";
    conditionCategoryLabel.textContent = "";
    conditionCategory.textContent = "";
    conditionStatus.textContent = "";
  }

  function updateFilterConditions(active, rawQuery, selectedCategory) {
    clearFilterConditionText();
    if (!active) {
      conditions.hidden = true;
      return;
    }
    conditionPrefix.textContent = "当前条件：";
    let hasPrevious = false;
    if (rawQuery !== "") {
      conditionSearchLabel.textContent = "搜索：";
      conditionSearch.textContent = rawQuery;
      hasPrevious = true;
    }
    if (selectedCategory !== "") {
      const selectedOption = Array.from(category.querySelectorAll("option")).find(
        (option) => option.value === selectedCategory,
      );
      conditionCategoryLabel.textContent = (hasPrevious ? "；" : "") + "分类：";
      conditionCategory.textContent = selectedOption ? selectedOption.textContent : "";
      hasPrevious = true;
    }
    let status = "";
    if (unfinished.checked) {
      const allUnfinishedStates = unfinishedStatusBoxes.every((box) => box.checked);
      status = allUnfinishedStates
        ? "状态：仅未完成"
        : "状态：仅未完成（" + statusText(unfinishedStatusBoxes) + "）";
    } else if (statusBoxes.some((box) => !box.checked)) {
      status = "状态：" + statusText(statusBoxes);
    }
    if (status !== "") {
      conditionStatus.textContent = (hasPrevious ? "；" : "") + status;
    }
    conditions.hidden = false;
  }

  function applyFilters() {
    const rawQuery = search.value.trim();
    const query = rawQuery.toLowerCase();
    const selectedCategory = category.value;
    const selectedStates = new Set(
      statusBoxes.filter((box) => box.checked).map((box) => box.value),
    );
    const active =
      query !== "" ||
      selectedCategory !== "" ||
      unfinished.checked ||
      selectedStates.size !== statusBoxes.length;
    if (active && !filtersActive) filterOpenState = captureOpenState(treeToggles);
    if (!active && filtersActive) {
      restoreOpenState(filterOpenState);
      filterOpenState = null;
    } else if (active) {
      restoreOpenState(filterOpenState);
    }
    filtersActive = active;

    const direct = new Set();
    const detailOnly = new Set();
    for (const record of records) {
      const state = record.item.dataset.state || "";
      const summaryMatches = query === "" || record.summaryText.includes(query);
      const detailMatches = query !== "" && record.detailText.includes(query);
      const matches =
        (summaryMatches || detailMatches) &&
        (selectedCategory === "" || record.item.dataset.categoryIndex === selectedCategory) &&
        selectedStates.has(state) &&
        (!unfinished.checked || (state !== "done" && state !== "cancelled"));
      if (matches) {
        direct.add(record.item);
        if (!summaryMatches && detailMatches) detailOnly.add(record.item);
      }
    }

    const visible = new Set(direct);
    const ancestorsToOpen = new Set();
    for (const item of direct) {
      let parent = parentItem(item);
      while (parent) {
        visible.add(parent);
        const parentRecord = recordByItem.get(parent);
        if (parentRecord?.treeToggle) ancestorsToOpen.add(parentRecord.treeToggle);
        parent = parentItem(parent);
      }
    }
    if (active) {
      for (const toggle of ancestorsToOpen) toggle.open = true;
    }

    for (const record of records) {
      const isVisible = visible.has(record.item);
      const isPathOnly = isVisible && !direct.has(record.item);
      record.item.hidden = !isVisible;
      record.item.classList.toggle("path-only", isPathOnly);
      if (record.matchLabel) record.matchLabel.hidden = !detailOnly.has(record.item);
      if (record.pathLabel) record.pathLabel.hidden = !isPathOnly;
    }
    const ancestorCount = visible.size - direct.size;
    count.textContent = ancestorCount > 0
      ? "匹配 " + direct.size + " / " + records.length + " 项，另显示 " + ancestorCount + " 个上级"
      : "显示 " + direct.size + " / " + records.length + " 项";
    updateFilterConditions(active, rawQuery, selectedCategory);
    empty.hidden = direct.size !== 0;
  }

  function clearFilters(focusSearch = true) {
    search.value = "";
    category.value = "";
    unfinished.checked = false;
    unfinishedStatusState = null;
    for (const box of statusBoxes) {
      box.checked = true;
      box.disabled = false;
    }
    applyFilters();
    if (focusSearch) search.focus();
  }

  search.addEventListener("input", applyFilters);
  category.addEventListener("change", applyFilters);
  unfinished.addEventListener("change", () => {
    setUnfinishedMode(unfinished.checked);
    applyFilters();
  });
  for (const box of statusBoxes) box.addEventListener("change", applyFilters);
  for (const button of clearButtons) button.addEventListener("click", () => clearFilters());
  if (expand) expand.addEventListener("click", () => {
    for (const record of records) {
      if (!record.item.hidden && record.treeToggle) record.treeToggle.open = true;
    }
  });
  if (collapse) collapse.addEventListener("click", () => {
    for (const record of records) {
      if (!record.item.hidden && record.treeToggle) record.treeToggle.open = false;
    }
  });
  for (const link of blockedLinks) link.addEventListener("click", () => {
    const target = document.getElementById(link.dataset.taskTarget || "");
    const targetItem = target ? target.closest(".tree-item") : null;
    if (!target || !targetItem) return;
    if (targetItem.hidden) clearFilters(false);
    let parent = parentItem(targetItem);
    while (parent) {
      const parentRecord = recordByItem.get(parent);
      if (parentRecord?.treeToggle) parentRecord.treeToggle.open = true;
      parent = parentItem(parent);
    }
    target.focus();
    if (typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ block: "nearest" });
    }
  });
  window.addEventListener("beforeprint", () => {
    if (printOpenState) return;
    printOpenState = {
      tree: captureOpenState(treeToggles),
      details: captureOpenState(detailToggles),
    };
    for (const toggle of treeToggles) toggle.open = true;
    for (const toggle of detailToggles) toggle.open = true;
  });
  window.addEventListener("afterprint", () => {
    if (!printOpenState) return;
    restoreOpenState(printOpenState.tree);
    restoreOpenState(printOpenState.details);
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
  const ownKeys = Reflect.ownKeys(value);
  if (
    ownKeys.length !== expectedKeys.length ||
    ownKeys.some(
      (key) => typeof key !== "string" || !expectedKeys.includes(key),
    )
  ) {
    throw invalid(invalidKeysMessage(name, ownKeys, expectedKeys));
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

function dataArray(value, name, maximum = MAX_NODES) {
  if (!Array.isArray(value)) {
    throw invalid(`${name} must be an array`);
  }
  if (!Number.isSafeInteger(value.length) || value.length > maximum) {
    throw invalid(`${name} is too large`);
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== value.length + 1) {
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
    ownKeys.some(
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

function entityId(value, name) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(value)
  ) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function nullableEntityId(value, name) {
  return value === null ? null : entityId(value, name);
}

function safeInteger(value, name, { zero = true } = {}) {
  if (!Number.isSafeInteger(value) || value < (zero ? 0 : 1)) {
    throw invalid(`${name} must be a safe integer`);
  }
  return value;
}

function nullableSafeInteger(value, name) {
  return value === null ? null : safeInteger(value, name);
}

function idArray(value, name, maximum = MAX_NODES) {
  const ids = dataArray(value, name, maximum).map((id, index) =>
    entityId(id, `${name}[${index}]`),
  );
  if (new Set(ids).size !== ids.length) {
    throw invalid(`${name} contains duplicate IDs`);
  }
  return ids;
}

function validateProgress(value, project, rootId, leafIds) {
  const progress = dataObject(value, PROGRESS_KEYS, "snapshot.progress");
  textValue(progress.projectId, "snapshot.progress.projectId", { empty: false });
  if (progress.projectId !== project.id) {
    throw invalid("snapshot progress project does not match");
  }
  safeInteger(progress.revision, "snapshot.progress.revision", { zero: false });
  if (progress.revision !== project.revision || progress.rootId !== rootId) {
    throw invalid("snapshot progress revision or root does not match");
  }
  if (
    !["ready", "missing_weights", "empty", "scope_conflict"].includes(
      progress.status,
    )
  ) {
    throw invalid("snapshot progress status is invalid");
  }
  const totalPoints = nullableSafeInteger(
    progress.totalPoints,
    "snapshot.progress.totalPoints",
  );
  const completedPoints = nullableSafeInteger(
    progress.completedPoints,
    "snapshot.progress.completedPoints",
  );
  if (
    progress.percentage !== null &&
    (typeof progress.percentage !== "number" ||
      !Number.isFinite(progress.percentage) ||
      progress.percentage < 0 ||
      progress.percentage > 100)
  ) {
    throw invalid("snapshot progress percentage is invalid");
  }
  const knownTotalPoints = safeInteger(
    progress.knownTotalPoints,
    "snapshot.progress.knownTotalPoints",
  );
  const knownCompletedPoints = safeInteger(
    progress.knownCompletedPoints,
    "snapshot.progress.knownCompletedPoints",
  );
  if (knownCompletedPoints > knownTotalPoints) {
    throw invalid("snapshot progress known points are invalid");
  }
  const includedLeafIds = idArray(
    progress.includedLeafIds,
    "snapshot.progress.includedLeafIds",
  );
  const cancelledLeafIds = idArray(
    progress.cancelledLeafIds,
    "snapshot.progress.cancelledLeafIds",
  );
  const missingWeightIds = idArray(
    progress.missingWeightIds,
    "snapshot.progress.missingWeightIds",
  );
  const scopeConflictIds = idArray(
    progress.scopeConflictIds,
    "snapshot.progress.scopeConflictIds",
  );
  const partitions = [includedLeafIds, cancelledLeafIds, scopeConflictIds];
  const partitionSet = new Set(partitions.flat());
  if (
    partitionSet.size !== partitions.reduce((sum, ids) => sum + ids.length, 0) ||
    partitionSet.size !== leafIds.size ||
    [...partitionSet].some((id) => !leafIds.has(id)) ||
    missingWeightIds.some((id) => !includedLeafIds.includes(id))
  ) {
    throw invalid("snapshot progress leaf sets are invalid");
  }
  const expectedStatus =
    scopeConflictIds.length > 0
      ? "scope_conflict"
      : missingWeightIds.length > 0
        ? "missing_weights"
        : includedLeafIds.length === 0
          ? "empty"
          : "ready";
  if (progress.status !== expectedStatus) {
    throw invalid("snapshot progress status does not match its leaf sets");
  }
  if (progress.status === "ready") {
    if (
      totalPoints === null ||
      completedPoints === null ||
      progress.percentage === null ||
      completedPoints > totalPoints
    ) {
      throw invalid("ready progress values are invalid");
    }
  } else if (progress.status === "empty") {
    if (
      totalPoints !== 0 ||
      completedPoints !== 0 ||
      progress.percentage !== null
    ) {
      throw invalid("empty progress values are invalid");
    }
  } else if (
    totalPoints !== null ||
    completedPoints !== null ||
    progress.percentage !== null
  ) {
    throw invalid("incomplete progress must not contain a percentage");
  }
  return {
    projectId: progress.projectId,
    revision: progress.revision,
    rootId: progress.rootId,
    status: progress.status,
    totalPoints,
    completedPoints,
    percentage: progress.percentage,
    knownTotalPoints,
    knownCompletedPoints,
    includedLeafIds,
    cancelledLeafIds,
    missingWeightIds,
    scopeConflictIds,
  };
}

function validateSnapshot(value) {
  const snapshot = dataObject(value, SNAPSHOT_KEYS, "snapshot");
  if (snapshot.contract !== "pm.plan-snapshot" || snapshot.version !== 1) {
    throw invalid("snapshot contract is not supported");
  }
  const projectValue = dataObject(
    snapshot.project,
    ["id", "name", "objective", "revision"],
    "snapshot.project",
  );
  const project = {
    id: textValue(projectValue.id, "snapshot.project.id", { empty: false }),
    name: textValue(projectValue.name, "snapshot.project.name", { empty: false }),
    objective: textValue(projectValue.objective, "snapshot.project.objective", {
      empty: false,
    }),
    revision: safeInteger(projectValue.revision, "snapshot.project.revision", {
      zero: false,
    }),
  };
  const rootId = nullableEntityId(snapshot.rootId, "snapshot.rootId");
  const rootValues = dataArray(snapshot.nodes, "snapshot.nodes");
  if (rootId !== null && rootValues.length !== 1) {
    throw invalid("a branch snapshot must contain one root");
  }

  const roots = [];
  const flat = [];
  const byId = new Map();
  const pending = [];
  for (let index = rootValues.length - 1; index >= 0; index -= 1) {
    pending.push({ value: rootValues[index], parent: null, depth: 0, index });
  }
  while (pending.length > 0) {
    const entry = pending.pop();
    const raw = dataObject(entry.value, NODE_KEYS, "snapshot node");
    const id = entityId(raw.id, "snapshot node id");
    if (byId.has(id)) throw invalid("snapshot node IDs must be unique");
    const parentId = nullableEntityId(raw.parentId, "snapshot node parentId");
    if (entry.parent && parentId !== entry.parent.id) {
      throw invalid("snapshot child parentId does not match");
    }
    if (!entry.parent) {
      if (rootId === null && parentId !== null) {
        throw invalid("whole-project roots must not have parents");
      }
      if (rootId !== null && id !== rootId) {
        throw invalid("snapshot root does not match rootId");
      }
    }
    if (!NODE_STATES.includes(raw.state)) {
      throw invalid("snapshot node state is invalid");
    }
    const children = dataArray(raw.children, "snapshot node children");
    const effectivePoints =
      raw.effectivePoints === null
        ? null
        : POINTS.has(raw.effectivePoints)
          ? raw.effectivePoints
          : (() => {
              throw invalid("snapshot effective points are invalid");
            })();
    if (children.length > 0 && effectivePoints !== null) {
      throw invalid("parent nodes cannot have effective points");
    }
    const node = {
      id,
      title: textValue(raw.title, "snapshot node title", { empty: false }),
      parentId,
      description: textValue(raw.description, "snapshot node description"),
      category: textValue(raw.category, "snapshot node category", {
        empty: false,
      }),
      state: raw.state,
      acceptance: textValue(raw.acceptance, "snapshot node acceptance"),
      evidence: textValue(raw.evidence, "snapshot node evidence"),
      inputId: nullableEntityId(raw.inputId, "snapshot node inputId"),
      questionIds: idArray(raw.questionIds, "snapshot node questionIds", 50),
      effectivePoints,
      children: [],
      depth: entry.depth,
      stats: null,
    };
    byId.set(id, node);
    flat.push(node);
    if (flat.length > MAX_NODES) throw invalid("snapshot exceeds 10000 nodes");
    if (entry.parent) entry.parent.children.push(node);
    else roots.push(node);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      pending.push({
        value: children[index],
        parent: node,
        depth: entry.depth + 1,
        index,
      });
    }
  }

  const leafIds = new Set(
    flat.filter((node) => node.children.length === 0).map((node) => node.id),
  );
  const progress = validateProgress(snapshot.progress, project, rootId, leafIds);
  const openQuestions = dataArray(
    snapshot.openQuestions,
    "snapshot.openQuestions",
    MAX_NODES,
  ).map((value, index) => {
    const question = dataObject(
      value,
      ["id", "text"],
      `snapshot.openQuestions[${index}]`,
    );
    return {
      id: entityId(question.id, `snapshot.openQuestions[${index}].id`),
      text: textValue(
        question.text,
        `snapshot.openQuestions[${index}].text`,
        { empty: false },
      ),
    };
  });
  if (new Set(openQuestions.map(({ id }) => id)).size !== openQuestions.length) {
    throw invalid("snapshot open question IDs must be unique");
  }
  return { project, rootId, roots, flat, progress, openQuestions };
}

function formatGeneratedAt(value) {
  const source = textValue(value, "generatedAt", { empty: false });
  const iso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/.exec(source);
  const display = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) UTC$/.exec(source);
  const parts = iso ?? display;
  if (!parts) throw invalid("generatedAt must be a UTC timestamp");
  const [, year, month, day, hour, minute] = parts;
  const second = iso ? iso[6] : "00";
  const fraction = iso?.[7] ? `.${iso[7]}` : "";
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}${fraction}Z`);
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
  const options = dataObject(
    value,
    ["details", "generatedAt"],
    "render options",
  );
  if (typeof options.details !== "boolean") {
    throw invalid("details must be a boolean");
  }
  return {
    details: options.details,
    generatedAt: formatGeneratedAt(options.generatedAt),
  };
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

function shown(value) {
  return bdi(value.length === 0 ? "无" : value);
}

function computeStats(flat) {
  for (let index = flat.length - 1; index >= 0; index -= 1) {
    const node = flat[index];
    const counts = {
      done: 0,
      in_progress: 0,
      blocked: 0,
      planned: 0,
      cancelled: 0,
    };
    if (node.children.length === 0) {
      counts[node.state] = 1;
    } else {
      for (const child of node.children) {
        for (const state of NODE_STATES) counts[state] += child.stats.counts[state];
      }
    }
    node.stats = {
      counts,
      completed: counts.done,
      included:
        counts.done + counts.in_progress + counts.blocked + counts.planned,
    };
  }
}

function totalCounts(roots) {
  const counts = {
    done: 0,
    in_progress: 0,
    blocked: 0,
    planned: 0,
    cancelled: 0,
  };
  for (const root of roots) {
    for (const state of NODE_STATES) counts[state] += root.stats.counts[state];
  }
  return counts;
}

function dimension(value) {
  return Number(value.toFixed(6)).toString();
}

function renderStatusOverview(counts) {
  const states = ["done", "in_progress", "blocked", "planned"];
  const included = states.reduce((sum, state) => sum + counts[state], 0);
  let bar;
  if (included === 0) {
    bar = '<p class="progress-note">没有未取消叶子可统计</p>';
  } else {
    let used = 0;
    const segments = [];
    for (const state of states) {
      const count = counts[state];
      if (count === 0) continue;
      const x = (used / included) * 100;
      const width = (count / included) * 100;
      used += count;
      segments.push(
        `<rect class="segment-${state.replace("_", "-")}" x="${dimension(x)}" y="0" width="${dimension(width)}" height="12" vector-effect="non-scaling-stroke"><title>${STATUS[state].label}：${count}</title></rect>`,
      );
    }
    bar = `<svg class="status-bar" viewBox="0 0 100 12" preserveAspectRatio="none" role="img" aria-label="叶子任务状态分布，共 ${included} 项">${segments.join("")}</svg>`;
  }
  const legend = states
    .map(
      (state) =>
        `<li title="${STATUS[state].label}：${counts[state]}"><span class="swatch swatch-${state.replace("_", "-")}" aria-hidden="true"></span><span>${STATUS[state].label} ${counts[state]}</span></li>`,
    )
    .join("");
  const cancelled =
    counts.cancelled > 0
      ? `<p class="cancelled-note">另有 ${counts.cancelled} 个已取消叶子，不计入条形。</p>`
      : "";
  return `<section class="card" aria-labelledby="leaf-status-heading"><h2 id="leaf-status-heading">叶子任务状态</h2>${bar}<ul class="legend" aria-label="状态图例">${legend}</ul>${cancelled}</section>`;
}

function renderProgress(progress) {
  if (progress.status === "ready") {
    return `<section class="card" aria-labelledby="progress-heading"><h2 id="progress-heading">加权进度</h2><div class="progress-number"><strong>${progress.percentage}%</strong><span>${progress.completedPoints} / ${progress.totalPoints} 点已完成</span></div><progress max="100" value="${progress.percentage}">${progress.percentage}%</progress></section>`;
  }
  if (progress.status === "missing_weights") {
    return `<section class="card" aria-labelledby="progress-heading"><h2 id="progress-heading">加权进度</h2><p class="progress-note">完整进度暂不可计算：${progress.missingWeightIds.length}个叶子缺少确认点数</p></section>`;
  }
  if (progress.status === "empty") {
    return '<section class="card" aria-labelledby="progress-heading"><h2 id="progress-heading">加权进度</h2><p class="progress-note">当前范围没有纳入的叶子</p></section>';
  }
  const ids = progress.scopeConflictIds
    .map((id) => `<li>${bdi(id)}</li>`)
    .join("");
  return `<section class="card" aria-labelledby="progress-heading"><h2 id="progress-heading">加权进度</h2><p class="progress-note">范围存在冲突</p><ul class="conflict-list" aria-label="冲突任务 ID">${ids}</ul></section>`;
}

function stateLabel(state) {
  const value = STATUS[state];
  return `<span class="state-label state-${state.replace("_", "-")}"><span class="state-icon" aria-hidden="true">${value.icon}</span> <span>${value.label}</span></span>`;
}

function renderIdList(ids) {
  if (ids.length === 0) return bdi("无");
  return `<ul class="question-id-list">${ids.map((id) => `<li>${bdi(id)}</li>`).join("")}</ul>`;
}

function renderRelatedQuestions(node, questionById) {
  const related = node.questionIds
    .map((id) => questionById.get(id))
    .filter((question) => question !== undefined);
  if (related.length === 0) return bdi("无");
  return `<ul class="related-questions">${related
    .map(
      (question) =>
        `<li><span class="task-id">${bdi(question.id)}</span> · ${bdi(question.text)}</li>`,
    )
    .join("")}</ul>`;
}

function renderNodeDetails(node, questionById) {
  return `<details class="node-detail"><summary>详情<span class="visually-hidden">：${bdi(node.title)}（${bdi(node.id)}）</span></summary><div class="node-own"><dl class="node-details"><div><dt>说明</dt><dd>${shown(node.description)}</dd></div><div><dt>验收</dt><dd>${shown(node.acceptance)}</dd></div><div><dt>证据</dt><dd>${shown(node.evidence)}</dd></div><div><dt>来源 ID</dt><dd>${node.inputId === null ? bdi("无") : bdi(node.inputId)}</dd></div><div><dt>问题 ID</dt><dd>${renderIdList(node.questionIds)}</dd></div><div><dt>关联待答问题</dt><dd>${renderRelatedQuestions(node, questionById)}</dd></div></dl></div></details>`;
}

function renderTree(model, details, categoryIndexes, taskAnchors) {
  if (model.roots.length === 0) {
    return '<p class="muted">当前项目还没有计划节点。</p><ul id="plan-tree" class="tree" aria-label="计划树"></ul>';
  }
  const questionById = new Map(
    model.openQuestions.map((question) => [question.id, question]),
  );
  const output = ['<ul id="plan-tree" class="tree" aria-label="计划树">'];
  const actions = [];
  for (let index = model.roots.length - 1; index >= 0; index -= 1) {
    actions.push({ type: "node", node: model.roots[index] });
  }
  while (actions.length > 0) {
    const action = actions.pop();
    if (action.type === "close") {
      output.push(action.text);
      continue;
    }
    const node = action.node;
    const leaf = node.children.length === 0;
    const metric = leaf
      ? node.effectivePoints === null
        ? "点数未确认"
        : `${node.effectivePoints} 点`
      : `${node.stats.completed} / ${node.stats.included} 个叶子完成`;
    const anchor = taskAnchors.get(node.id);
    const detailMatchLabel = details
      ? '<span class="detail-match-label" hidden>详情中匹配</span>'
      : "";
    const pathLabel = '<span class="path-only-label" hidden>上级</span>';
    const row = `<span class="summary-primary"><span class="task-title">${bdi(node.title)}</span> <span class="task-id">${bdi(node.id)}</span></span> <span class="summary-meta">${stateLabel(node.state)} <span class="category">${bdi(node.category)}</span> <span class="node-metric">${metric}</span>${detailMatchLabel === "" ? "" : ` ${detailMatchLabel}`} ${pathLabel}</span>`;
    const nodeDetails = details ? renderNodeDetails(node, questionById) : "";
    output.push(
      `<li class="tree-item" data-node-id="${escapeAttribute(node.id)}" data-state="${node.state}" data-category-index="${categoryIndexes.get(node.category)}">`,
    );
    if (leaf) {
      output.push(`<div class="leaf-node"><div class="task-row" id="${anchor.id}" tabindex="-1">${row}</div></div>${nodeDetails}</li>`);
      continue;
    }
    output.push(
      `<details class="tree-node"${node.depth < 2 ? " open" : ""}><summary class="task-row" id="${anchor.id}">${row}</summary>${nodeDetails}<ul class="children">`,
    );
    actions.push({
      type: "close",
      text: "</ul></details></li>",
    });
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      actions.push({ type: "node", node: node.children[index] });
    }
  }
  output.push("</ul>");
  return output.join("");
}

function renderAttention(model, details, taskAnchors) {
  const blocked = model.flat.filter((node) => node.state === "blocked");
  const questionCount = details ? model.openQuestions.length : 0;
  if (blocked.length === 0 && questionCount === 0) return "";

  let blockedGroup = "";
  if (blocked.length > 0) {
    const items = blocked
      .slice(0, 5)
      .map((node) => {
        const anchor = taskAnchors.get(node.id).id;
        return `<li><a class="attention-task-link" href="#${anchor}" data-blocked-task-link data-task-target="${anchor}"><span>${bdi(node.title)}</span> <span class="task-id">${bdi(node.id)}</span></a></li>`;
      })
      .join("");
    const remaining = blocked.length - 5;
    const more = remaining > 0
      ? `<p class="attention-more">另有 ${remaining} 个，用状态筛选查看</p>`
      : "";
    blockedGroup = `<div class="attention-group"><h3>受阻任务 ${blocked.length}</h3><ul class="attention-list">${items}</ul>${more}</div>`;
  }

  const questionGroup = questionCount > 0
    ? `<div class="attention-group"><h3><a href="#questions-heading">待答问题 ${questionCount}</a></h3></div>`
    : "";
  return `<section class="card attention-card" aria-labelledby="attention-heading"><h2 id="attention-heading">需要处理</h2><div class="attention-groups">${blockedGroup}${questionGroup}</div></section>`;
}

function renderQuestions(questions) {
  const content =
    questions.length === 0
      ? '<p class="muted">无待答问题。</p>'
      : `<ul class="questions">${questions
          .map(
            (question) =>
              `<li class="question"><span class="question-id">${bdi(question.id)}</span><span>${bdi(question.text)}</span></li>`,
          )
          .join("")}</ul>`;
  return `<section class="content-section" aria-labelledby="questions-heading"><div class="section-heading"><h2 id="questions-heading">待答问题</h2><p>${questions.length} 项</p></div>${content}</section>`;
}

export function renderPlanHtml(snapshot, options) {
  const model = validateSnapshot(snapshot);
  const checkedOptions = validateOptions(options);
  computeStats(model.flat);
  const counts = totalCounts(model.roots);
  const categories = [];
  const categoryIndexes = new Map();
  for (const node of model.flat) {
    if (!categoryIndexes.has(node.category)) {
      categoryIndexes.set(node.category, String(categories.length));
      categories.push(node.category);
    }
  }
  const taskAnchors = new Map(
    model.flat.map((node, index) => [
      node.id,
      { id: `task-${index + 1}` },
    ]),
  );
  const categoryOptions = categories
    .map(
      (category, index) =>
        `<option value="${index}">${escapeText(category)}</option>`,
    )
    .join("");
  const statusControls = NODE_STATES.map(
    (state) =>
      `<label><input type="checkbox" value="${state}" data-status-filter data-status-label="${STATUS[state].label}" checked> ${STATUS[state].icon} ${STATUS[state].label}</label>`,
  ).join("");
  const rootMeta =
    model.rootId === null
      ? "全部计划"
      : `只含所选分支 ${escapeText(cleanText(model.rootId))}`;
  const questions = checkedOptions.details
    ? renderQuestions(model.openQuestions)
    : "";
  const csp = `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; script-src 'sha256-${SCRIPT_HASH}'; img-src 'none'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

  return `<!doctype html>
<!-- pm-skill:plan-html v1 -->
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">
<title>计划任务视图</title>
<style>${STYLE}</style>
</head>
<body>
<main class="page">
<div class="shell">
<header class="hero">
<h1>${bdi(model.project.name)}</h1>
<p class="objective">${bdi(model.project.objective)}</p>
<ul class="snapshot-meta" aria-label="快照信息">
<li>版本 ${model.project.revision}</li>
<li>生成于 ${bdi(checkedOptions.generatedAt)}</li>
<li>只读快照</li>
<li>${rootMeta}</li>
<li>${model.flat.length} 个节点</li>
</ul>
</header>
<div class="overview">
${renderProgress(model.progress)}
${renderStatusOverview(counts)}
${renderAttention(model, checkedOptions.details, taskAnchors)}
</div>
<section class="filters" aria-label="任务筛选">
<div class="control"><label for="task-search">搜索任务</label><input id="task-search" type="search" autocomplete="off" placeholder="ID、标题、分类或详情"></div>
<div class="control"><label for="category-filter">分类</label><bdi class="select-isolate"><select id="category-filter"><option value="">全部分类</option>${categoryOptions}</select></bdi></div>
<fieldset class="status-filter"><legend>状态（可多选）</legend><div class="status-options">${statusControls}<label class="unfinished-toggle"><input id="unfinished-filter" type="checkbox"> 仅未完成</label></div></fieldset>
<div class="actions"><button id="expand-all" type="button">展开全部分组</button><button id="collapse-all" type="button">收起全部分组</button><button type="button" data-clear-filters>清除</button></div>
</section>
<div class="filter-summary"><span id="filter-count" aria-live="polite">显示 ${model.flat.length} / ${model.flat.length} 项</span><span id="filter-conditions" class="filter-conditions" hidden><span id="filter-condition-prefix"></span><span id="filter-condition-search-label"></span><bdi id="filter-condition-search"></bdi><span id="filter-condition-category-label"></span><bdi id="filter-condition-category"></bdi><span id="filter-condition-status"></span></span><span class="filter-progress-note">筛选不改变上方进度</span></div>
<section class="content-section" aria-labelledby="tree-heading">
<div class="section-heading"><h2 id="tree-heading">计划树</h2><p>父子关系表示计划分组，不表示任务依赖。</p></div>
${renderTree(model, checkedOptions.details, categoryIndexes, taskAnchors)}
<div id="empty-results" class="empty-results" hidden><p>没有符合条件的任务</p><button type="button" data-clear-filters>清除筛选</button></div>
</section>
${questions}
</div>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
