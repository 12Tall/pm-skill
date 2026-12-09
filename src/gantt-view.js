import { invalidKeysMessage } from "./key-errors.js";
import { createHash } from "node:crypto";
import { createWorkCalendar } from "./work-calendar.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_WORKWEEK_GENERATED_MS = Date.UTC(1973, 0, 1);
const MAX_NODES = 10000;
const POINTS = new Set([1, 2, 3, 5, 8]);
const STATES = ["done", "in_progress", "blocked", "planned", "cancelled"];
const STATE_SET = new Set(STATES);
const LEGACY_SCHEDULE_KEYS = [
  "contract",
  "version",
  "project",
  "rootId",
  "generatedAt",
  "progress",
  "velocity",
  "forecast",
  "summary",
  "nodes",
];
const CALENDAR_SCHEDULE_KEYS = [
  "contract",
  "version",
  "project",
  "rootId",
  "generatedAt",
  "calendar",
  "timeZone",
  "progress",
  "velocity",
  "forecast",
  "summary",
  "nodes",
];
const CUSTOM_SCHEDULE_KEYS = [
  "contract",
  "version",
  "project",
  "rootId",
  "generatedAt",
  "calendar",
  "timeZone",
  "calendarDigest",
  "progress",
  "velocity",
  "forecast",
  "summary",
  "nodes",
];
const NODE_KEYS = [
  "id",
  "title",
  "parentId",
  "category",
  "state",
  "effectivePoints",
  "depth",
  "start",
  "end",
  "startType",
  "endType",
  "estimated",
  "completionOnly",
  "unscheduledReason",
  "unscheduledDescendants",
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
const SUMMARY_KEYS = [
  "rows",
  "tasks",
  "estimated",
  "actual",
  "unscheduled",
  "blocked",
  "cancelled",
  "unestimable",
];

const STATUS = {
  done: { label: "已完成", icon: "✓" },
  in_progress: { label: "进行中", icon: "◐" },
  blocked: { label: "受阻", icon: "!" },
  planned: { label: "计划中", icon: "○" },
  cancelled: { label: "已取消", icon: "×" },
};

const UNSCHEDULED = {
  blocked: "受阻，未排期",
  cancelled: "已取消，未排期",
  missing_points: "没有有效确认点数，无法估算",
  no_velocity: "速度无法得出，无法估算",
  cycle: "依赖成环，无法排期",
  no_available_time: "没有可用时间，无法排期",
  waiting_unscheduled: "依赖任务未排期，无法排期",
};

function unscheduledText(reason, calendar) {
  if (calendar === "custom" && reason === "no_velocity") {
    return "未指定--points-per-day，无法估算";
  }
  if (calendar === "custom" && reason === "no_available_time") {
    return "日历内400日没有可用时间";
  }
  return UNSCHEDULED[reason];
}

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
  --actual: #257de0;
  --estimate-line: #7a5d00;
  --estimate-fill: #f1c84b;
  --today: #ec4647;
  --task-column: 340px;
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
button, input, select, summary, .gantt-scroll { outline-offset: 3px; }
:focus-visible { outline: 2px solid currentColor; }
bdi { unicode-bidi: isolate; }
h1, h2, h3, p { overflow-wrap: anywhere; }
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
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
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
.progress-number {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 7px;
  margin: 12px 0 8px;
}
.progress-number strong { font-size: 28px; line-height: 1; }
.progress-number span,
.progress-note,
.card-note { color: var(--muted); }
.card-note { margin: 10px 0 0; font-size: 12px; }
.metric-list {
  display: grid;
  gap: 7px;
  margin: 13px 0 0;
  padding: 0;
  list-style: none;
}
.metric-list li {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  border-bottom: 1px solid var(--line);
  padding-bottom: 6px;
}
.metric-list li:last-child { border-bottom: 0; padding-bottom: 0; }
.metric-list span { color: var(--muted); }
.metric-list strong { text-align: right; overflow-wrap: anywhere; }
progress {
  display: block;
  width: 100%;
  height: 10px;
  accent-color: var(--text);
}
.conflict-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
}
.conflict-list li {
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--surface);
  padding: 2px 7px;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 12px;
}
.legend-section {
  padding: 15px 28px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  margin: 0;
  padding: 0;
  list-style: none;
  color: var(--muted);
  font-size: 13px;
}
.legend li { display: inline-flex; align-items: center; gap: 7px; }
.legend-swatch {
  display: inline-block;
  width: 28px;
  height: 10px;
  border-radius: 3px;
}
.legend-actual { background: var(--actual); }
.legend-estimated {
  border: 1px dashed var(--estimate-line);
  background: repeating-linear-gradient(135deg, var(--estimate-fill) 0 4px, transparent 4px 8px);
}
.legend-diamond { color: var(--actual); font-size: 18px; line-height: 1; }
.legend-today {
  width: 2px;
  height: 18px;
  background: var(--today);
}
.method-note {
  display: grid;
  gap: 3px;
  margin: 11px 0 0;
  color: var(--muted);
  font-size: 12px;
}
.method-note p { margin: 0; }
.filters {
  display: none;
  position: sticky;
  top: 0;
  z-index: 8;
  grid-template-columns: minmax(180px, 1.2fr) minmax(130px, 0.45fr) minmax(140px, 0.5fr) auto;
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
.toggle-control {
  display: inline-flex;
  align-items: center;
  min-height: 38px;
  gap: 6px;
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
.gantt-scroll {
  max-width: 100%;
  overflow-x: auto;
  overscroll-behavior-inline: contain;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
}
.gantt-board {
  position: relative;
  isolation: isolate;
  width: max-content;
  min-width: 100%;
}
.axis-row,
.gantt-row {
  display: grid;
  grid-template-columns: var(--task-column) max-content;
  width: max-content;
  min-width: 100%;
}
.axis-row {
  position: sticky;
  top: 0;
  z-index: 4;
  border-bottom: 1px solid var(--line-strong);
  background: var(--surface);
}
.axis-label,
.task-cell {
  position: sticky;
  inset-inline-start: 0;
  z-index: 3;
  width: var(--task-column);
  min-width: 0;
  border-inline-end: 1px solid var(--line-strong);
  background: var(--surface);
}
.axis-label {
  display: flex;
  align-items: center;
  min-height: 48px;
  padding: 8px 12px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
}
.tree,
.children {
  min-width: 0;
  margin: 0;
  padding: 0;
  list-style: none;
}
.tree-item { min-width: 0; margin: 0; }
.gantt-row {
  min-height: 62px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
}
.tree-item:last-child > .leaf-node > .gantt-row,
.tree-item:last-child > .tree-node > summary.gantt-row { border-bottom-color: transparent; }
.tree-node { width: max-content; min-width: 100%; }
.tree-node > summary {
  cursor: pointer;
  list-style: none;
}
.tree-node > summary::-webkit-details-marker { display: none; }
.tree-node > summary:hover .task-cell,
.tree-node > summary:hover .timeline,
.leaf-node > .gantt-row:hover .task-cell,
.leaf-node > .gantt-row:hover .timeline { background-color: var(--surface-soft); }
.task-cell {
  display: grid;
  align-content: center;
  gap: 4px;
  min-height: 61px;
  padding: 7px 10px;
}
.task-primary {
  display: flex;
  align-items: baseline;
  min-width: 0;
  gap: 5px 8px;
}
.indent {
  flex: 0 0 12px;
  align-self: stretch;
  border-inline-start: 1px solid var(--line);
}
.disclosure {
  flex: 0 0 14px;
  color: var(--muted);
  line-height: 1;
}
.tree-node > summary .disclosure::before { content: "▸"; }
.tree-node[open] > summary .disclosure::before { content: "▾"; }
.leaf-spacer { flex: 0 0 14px; }
.task-title { min-width: 0; font-weight: 700; overflow-wrap: anywhere; }
.task-id {
  flex: 0 0 auto;
  color: var(--muted);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 11px;
  overflow-wrap: anywhere;
}
.task-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 7px;
  color: var(--muted);
  font-size: 11px;
}
.state-label { display: inline-flex; align-items: center; gap: 4px; color: var(--text); }
.state-icon {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  color: #ffffff;
  font-size: 11px;
  font-weight: 800;
  line-height: 1;
}
.state-done .state-icon { background: var(--done); }
.state-in-progress .state-icon { background: var(--in-progress); }
.state-blocked .state-icon { background: var(--blocked); }
.state-planned .state-icon { background: var(--planned); color: #1d1d1b; }
.state-cancelled .state-icon {
  border: 1px dashed currentColor;
  background: transparent;
  color: var(--text);
}
.category,
.task-metric,
.schedule-kind,
.unscheduled-count {
  border: 1px solid var(--line);
  border-radius: 999px;
  max-width: 100%;
  padding: 1px 6px;
  color: var(--text);
  overflow-wrap: anywhere;
}
.schedule-kind-estimated { border-style: dashed; }
.date-text {
  min-width: 0;
  overflow: hidden;
  color: var(--muted);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.timeline {
  display: block;
  background: var(--surface);
}
.today-overlay {
  position: absolute;
  inset-block-start: 48px;
  inset-inline-start: var(--task-column);
  z-index: 2;
  display: block;
  height: calc(100% - 48px);
  pointer-events: none;
  overflow: visible;
}
.today-overlay .today-line { stroke: var(--today); stroke-width: 1.4; vector-effect: non-scaling-stroke; }
.timeline .bar-actual { fill: var(--actual); }
.timeline .bar-estimated {
  fill: url(#gantt-estimated-pattern);
  stroke: var(--estimate-line);
  stroke-width: 1.5;
  stroke-dasharray: 5 3;
  vector-effect: non-scaling-stroke;
}
.timeline .completion-diamond { fill: var(--actual); stroke: var(--surface); stroke-width: 1; vector-effect: non-scaling-stroke; }
.timeline .start-marker { fill: var(--surface); stroke: var(--actual); stroke-width: 2; vector-effect: non-scaling-stroke; }
.axis-svg { display: block; background: var(--surface); }
.axis-svg .axis-line,
.axis-svg .tick-line { stroke: var(--line-strong); stroke-width: 1; vector-effect: non-scaling-stroke; }
.axis-svg .today-line { stroke: var(--today); stroke-width: 1.5; vector-effect: non-scaling-stroke; }
.axis-svg text { fill: var(--muted); font-size: 11px; }
.path-only > .tree-node > .gantt-row,
.path-only > .leaf-node > .gantt-row { opacity: 0.56; }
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
.unscheduled-list {
  display: grid;
  gap: 7px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.unscheduled-item {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(190px, 0.55fr);
  gap: 12px;
  align-items: center;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--surface-soft);
  padding: 9px 11px;
}
.unscheduled-name { min-width: 0; font-weight: 700; overflow-wrap: anywhere; }
.unscheduled-reason { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
.chart-defs { position: absolute; width: 0; height: 0; overflow: hidden; }
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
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
    --done: #0aac23;
    --in-progress: #338ced;
    --blocked: #eb6263;
    --planned: #6b6b67;
    --actual: #338ced;
    --estimate-line: #e3bd45;
    --estimate-fill: #8b7126;
    --today: #eb6263;
  }
  .state-planned .state-icon { color: #ffffff; }
}
@media (max-width: 980px) {
  .overview { grid-template-columns: 1fr 1fr; }
  .overview .card:last-child { grid-column: 1 / -1; }
  .filters { grid-template-columns: 1fr 1fr; }
  .actions { justify-content: flex-start; }
}
@media (max-width: 620px) {
  :root { --task-column: 230px; }
  .overview { grid-template-columns: 1fr; }
  .overview .card:last-child { grid-column: auto; }
  .filters { position: static; grid-template-columns: 1fr; }
  .date-text { overflow: visible; text-overflow: clip; white-space: normal; }
  .unscheduled-item { grid-template-columns: 1fr; gap: 3px; }
}
@media (max-width: 560px) {
  .page { width: 100%; margin: 0; }
  .shell { border-inline: 0; border-radius: 0; }
  .hero, .overview, .content-section, .legend-section { padding-inline: 16px; }
  .filters, .filter-summary { padding-inline: 16px; }
  .section-heading { align-items: flex-start; flex-direction: column; }
  .section-heading p { text-align: left; }
  .metric-list li { align-items: flex-start; flex-direction: column; gap: 2px; }
  .metric-list strong { text-align: left; }
}
@media print {
  @page { size: landscape; }
  :root {
    --page: #ffffff;
    --surface: #ffffff;
    --surface-soft: #ffffff;
    --text: #000000;
    --muted: #444444;
    --line: #cfcfcf;
    --line-strong: #999999;
    --shadow: none;
    --task-column: 230px;
  }
  body { overflow: visible; background: #ffffff; font-size: 9pt; }
  .page { width: 100%; margin: 0; }
  .shell { overflow: visible; border: 0; border-radius: 0; box-shadow: none; }
  .filters, .filter-summary, .empty-results { display: none !important; }
  .hero, .overview, .content-section, .legend-section { padding-inline: 0; }
  .gantt-scroll { overflow: visible; border-inline: 0; }
  .gantt-board { width: 100%; }
  .axis-row, .gantt-row { grid-template-columns: var(--task-column) minmax(0, 1fr); width: 100%; }
  .axis-label, .task-cell { position: static; }
  .axis-svg, .timeline { width: 100% !important; }
  .tree-item[hidden] { display: list-item !important; }
  .path-only > .tree-node > .gantt-row,
  .path-only > .leaf-node > .gantt-row { opacity: 1; }
  details::details-content {
    display: block !important;
    content-visibility: visible !important;
  }
  details:not([open]) > .children { display: block !important; }
  .gantt-row, .unscheduled-item { break-inside: avoid; }
}
`;

const SCRIPT = `
(() => {
  "use strict";
  document.documentElement.classList.add("js");
  const tree = document.getElementById("gantt-tree");
  const search = document.getElementById("gantt-search");
  const state = document.getElementById("gantt-state");
  const kind = document.getElementById("gantt-kind");
  const unfinished = document.getElementById("gantt-unfinished");
  const count = document.getElementById("filter-count");
  const empty = document.getElementById("empty-results");
  const clearButtons = Array.from(document.querySelectorAll("[data-clear-filters]"));
  const expand = document.getElementById("expand-all");
  const collapse = document.getElementById("collapse-all");
  if (!tree || !search || !state || !kind || !unfinished || !count || !empty) return;

  const items = Array.from(tree.querySelectorAll(".tree-item"));
  const records = items.map((item) => {
    const treeToggle = item.querySelector(":scope > details.tree-node");
    const row = treeToggle
      ? treeToggle.querySelector(":scope > summary.gantt-row")
      : item.querySelector(":scope > .leaf-node > .gantt-row");
    return {
      item,
      treeToggle,
      text: row ? row.textContent.toLowerCase() : "",
    };
  });
  const recordByItem = new Map(records.map((record) => [record.item, record]));
  const toggles = records.map((record) => record.treeToggle).filter(Boolean);
  let filtersActive = false;
  let filterOpenState = null;
  let printOpenState = null;

  function captureOpenState() {
    return new Map(toggles.map((toggle) => [toggle, toggle.open]));
  }

  function restoreOpenState(openState) {
    if (!openState) return;
    for (const [toggle, open] of openState) toggle.open = open;
  }

  function parentItem(item) {
    const list = item.parentElement;
    return list ? list.closest(".tree-item") : null;
  }

  function applyFilters() {
    const query = search.value.trim().toLowerCase();
    const selectedState = state.value;
    const selectedKind = kind.value;
    const active =
      query !== "" ||
      selectedState !== "" ||
      selectedKind !== "" ||
      unfinished.checked;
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
    for (const record of records) {
      const nodeState = record.item.dataset.state || "";
      const nodeKind = record.item.dataset.kind || "";
      const matches =
        (query === "" || record.text.includes(query)) &&
        (selectedState === "" || nodeState === selectedState) &&
        (selectedKind === "" || nodeKind === selectedKind) &&
        (!unfinished.checked || (nodeState !== "done" && nodeState !== "cancelled"));
      if (!matches) continue;
      direct.add(record.item);
      visible.add(record.item);
      let parent = parentItem(record.item);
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
      record.item.hidden = active && !isVisible;
      record.item.classList.toggle("path-only", active && isVisible && !direct.has(record.item));
    }
    count.textContent = "显示 " + direct.size + " / " + records.length + " 项";
    empty.hidden = !(active && direct.size === 0);
  }

  function clearFilters() {
    search.value = "";
    state.value = "";
    kind.value = "";
    unfinished.checked = false;
    applyFilters();
    search.focus();
  }

  search.addEventListener("input", applyFilters);
  state.addEventListener("change", applyFilters);
  kind.addEventListener("change", applyFilters);
  unfinished.addEventListener("change", applyFilters);
  for (const button of clearButtons) button.addEventListener("click", clearFilters);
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

function dataArray(value, name, maximum = MAX_NODES) {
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

function epoch(value, name, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (!Number.isSafeInteger(value) || !Number.isFinite(new Date(value).getTime())) {
    throw invalid(`${name} must be a UTC millisecond timestamp`);
  }
  return value;
}

function idArray(value, name) {
  const ids = dataArray(value, name).map((id, index) =>
    entityId(id, `${name}[${index}]`),
  );
  if (new Set(ids).size !== ids.length) {
    throw invalid(`${name} contains duplicate IDs`);
  }
  return ids;
}

function validateProgress(value, project, rootId, leafIds) {
  const progress = dataObject(value, PROGRESS_KEYS, "schedule.progress");
  if (
    textValue(progress.projectId, "schedule.progress.projectId", { empty: false }) !==
      project.id ||
    safeInteger(progress.revision, "schedule.progress.revision", { zero: false }) !==
      project.revision ||
    progress.rootId !== rootId
  ) {
    throw invalid("schedule progress does not match the schedule scope");
  }
  if (
    !["ready", "missing_weights", "empty", "scope_conflict"].includes(
      progress.status,
    )
  ) {
    throw invalid("schedule progress status is invalid");
  }
  const totalPoints = nullableSafeInteger(
    progress.totalPoints,
    "schedule.progress.totalPoints",
  );
  const completedPoints = nullableSafeInteger(
    progress.completedPoints,
    "schedule.progress.completedPoints",
  );
  if (
    progress.percentage !== null &&
    (typeof progress.percentage !== "number" ||
      !Number.isFinite(progress.percentage) ||
      progress.percentage < 0 ||
      progress.percentage > 100)
  ) {
    throw invalid("schedule progress percentage is invalid");
  }
  const knownTotalPoints = safeInteger(
    progress.knownTotalPoints,
    "schedule.progress.knownTotalPoints",
  );
  const knownCompletedPoints = safeInteger(
    progress.knownCompletedPoints,
    "schedule.progress.knownCompletedPoints",
  );
  const includedLeafIds = idArray(
    progress.includedLeafIds,
    "schedule.progress.includedLeafIds",
  );
  const cancelledLeafIds = idArray(
    progress.cancelledLeafIds,
    "schedule.progress.cancelledLeafIds",
  );
  const missingWeightIds = idArray(
    progress.missingWeightIds,
    "schedule.progress.missingWeightIds",
  );
  const scopeConflictIds = idArray(
    progress.scopeConflictIds,
    "schedule.progress.scopeConflictIds",
  );
  const partition = [includedLeafIds, cancelledLeafIds, scopeConflictIds].flat();
  if (
    new Set(partition).size !== partition.length ||
    partition.length !== leafIds.size ||
    partition.some((id) => !leafIds.has(id)) ||
    missingWeightIds.some((id) => !includedLeafIds.includes(id)) ||
    knownCompletedPoints > knownTotalPoints
  ) {
    throw invalid("schedule progress leaf sets are invalid");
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
    throw invalid("schedule progress status does not match its leaf sets");
  }
  if (progress.status === "ready") {
    if (
      totalPoints === null ||
      completedPoints === null ||
      progress.percentage === null ||
      completedPoints > totalPoints
    ) {
      throw invalid("ready schedule progress is invalid");
    }
  } else if (progress.status === "empty") {
    if (
      totalPoints !== 0 ||
      completedPoints !== 0 ||
      progress.percentage !== null
    ) {
      throw invalid("empty schedule progress is invalid");
    }
  } else if (
    totalPoints !== null ||
    completedPoints !== null ||
    progress.percentage !== null
  ) {
    throw invalid("incomplete schedule progress must not contain a percentage");
  }
  return {
    projectId: progress.projectId,
    revision: progress.revision,
    rootId,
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

function summarize(flat) {
  const result = {
    rows: flat.length,
    tasks: 0,
    estimated: 0,
    actual: 0,
    unscheduled: 0,
    blocked: 0,
    cancelled: 0,
    unestimable: 0,
  };
  for (const node of flat) {
    if (node.children.length > 0) continue;
    result.tasks += 1;
    if (node.estimated) result.estimated += 1;
    if (node.state === "done" && node.end !== null) result.actual += 1;
    if (node.unscheduledReason !== null) {
      result.unscheduled += 1;
      if (node.unscheduledReason === "blocked") result.blocked += 1;
      else if (node.unscheduledReason === "cancelled") result.cancelled += 1;
      else result.unestimable += 1;
    }
  }
  return result;
}

function validateSchedule(value) {
  const objectLike =
    value !== null && typeof value === "object" && !Array.isArray(value);
  const hasCalendar = objectLike && Object.hasOwn(value, "calendar");
  const hasTimeZone = objectLike && Object.hasOwn(value, "timeZone");
  if (hasCalendar !== hasTimeZone) {
    throw invalid("schedule calendar fields must appear together");
  }
  const custom = hasCalendar && value.calendar === "custom";
  const schedule = dataObject(
    value,
    custom
      ? CUSTOM_SCHEDULE_KEYS
      : hasCalendar
        ? CALENDAR_SCHEDULE_KEYS
        : LEGACY_SCHEDULE_KEYS,
    "schedule",
  );
  if (schedule.contract !== "pm.gantt-schedule" || schedule.version !== 1) {
    throw invalid("schedule contract is not supported");
  }
  const projectValue = dataObject(
    schedule.project,
    ["id", "name", "objective", "revision", "createdAt"],
    "schedule.project",
  );
  const project = {
    id: textValue(projectValue.id, "schedule.project.id", { empty: false }),
    name: textValue(projectValue.name, "schedule.project.name", { empty: false }),
    objective: textValue(projectValue.objective, "schedule.project.objective", {
      empty: false,
    }),
    revision: safeInteger(projectValue.revision, "schedule.project.revision", {
      zero: false,
    }),
    createdAt: epoch(projectValue.createdAt, "schedule.project.createdAt"),
  };
  const rootId = nullableEntityId(schedule.rootId, "schedule.rootId");
  const generatedAt = epoch(schedule.generatedAt, "schedule.generatedAt");
  let calendar = "continuous";
  let timeZone = "UTC";
  let workCalendar = null;
  let calendarDigest = null;
  if (hasCalendar) {
    if (!["workweek", "continuous", "custom"].includes(schedule.calendar)) {
      throw invalid("schedule calendar is invalid");
    }
    if (typeof schedule.timeZone !== "string") {
      throw invalid("schedule timeZone is invalid");
    }
    calendar = schedule.calendar;
    if (calendar === "continuous") {
      if (schedule.timeZone !== "UTC") {
        throw invalid("continuous schedule timeZone must be UTC");
      }
    } else {
      workCalendar = createWorkCalendar(schedule.timeZone);
      timeZone = workCalendar.timeZone;
      if (calendar === "workweek" && generatedAt < MIN_WORKWEEK_GENERATED_MS) {
        throw invalid("workweek schedule generation time is too early");
      }
    }
    if (calendar === "custom") {
      if (typeof schedule.calendarDigest !== "string" || !/^[0-9a-f]{64}$/.test(schedule.calendarDigest)) {
        throw invalid("schedule calendarDigest is invalid");
      }
      calendarDigest = schedule.calendarDigest;
    }
  }
  const rootValues = dataArray(schedule.nodes, "schedule.nodes", MAX_NODES);
  if (rootId !== null && rootValues.length !== 1) {
    throw invalid("a branch schedule must contain one root");
  }

  const roots = [];
  const flat = [];
  const byId = new Map();
  const pending = [];
  for (let index = rootValues.length - 1; index >= 0; index -= 1) {
    pending.push({ value: rootValues[index], parent: null, depth: 0 });
  }
  while (pending.length > 0) {
    const entry = pending.pop();
    const raw = dataObject(entry.value, NODE_KEYS, "schedule node");
    const id = entityId(raw.id, "schedule node id");
    if (byId.has(id)) throw invalid("schedule node IDs must be unique");
    const parentId = nullableEntityId(raw.parentId, "schedule node parentId");
    if (entry.parent && parentId !== entry.parent.id) {
      throw invalid("schedule child parentId does not match");
    }
    if (!entry.parent) {
      if (rootId === null && parentId !== null) {
        throw invalid("whole-project schedule roots must not have parents");
      }
      if (rootId !== null && id !== rootId) {
        throw invalid("schedule root does not match rootId");
      }
    }
    if (!STATE_SET.has(raw.state)) throw invalid("schedule node state is invalid");
    const children = dataArray(raw.children, "schedule node children", MAX_NODES);
    const effectivePoints =
      raw.effectivePoints === null
        ? null
        : POINTS.has(raw.effectivePoints)
          ? raw.effectivePoints
          : (() => {
              throw invalid("schedule effective points are invalid");
            })();
    if (children.length > 0 && effectivePoints !== null) {
      throw invalid("schedule parent nodes cannot have effective points");
    }
    const depth = safeInteger(raw.depth, "schedule node depth");
    if (depth !== entry.depth) throw invalid("schedule node depth is invalid");
    const start = epoch(raw.start, "schedule node start", { nullable: true });
    const end = epoch(raw.end, "schedule node end", { nullable: true });
    const startType = raw.startType;
    const endType = raw.endType;
    if (
      ![null, "actual", "estimated"].includes(startType) ||
      ![null, "actual", "estimated"].includes(endType) ||
      (start === null) !== (startType === null) ||
      (end === null) !== (endType === null)
    ) {
      throw invalid("schedule node date types are invalid");
    }
    if (typeof raw.estimated !== "boolean" || typeof raw.completionOnly !== "boolean") {
      throw invalid("schedule node flags are invalid");
    }
    const unscheduledReason = raw.unscheduledReason;
    if (
      ![
        null,
        "blocked",
        "cancelled",
        "missing_points",
        "no_velocity",
        "cycle",
        "no_available_time",
        "waiting_unscheduled",
      ].includes(unscheduledReason)
    ) {
      throw invalid("schedule node unscheduled reason is invalid");
    }
    const node = {
      id,
      title: textValue(raw.title, "schedule node title", { empty: false }),
      parentId,
      category: textValue(raw.category, "schedule node category", { empty: false }),
      state: raw.state,
      effectivePoints,
      depth,
      start,
      end,
      startType,
      endType,
      estimated: raw.estimated,
      completionOnly: raw.completionOnly,
      unscheduledReason,
      unscheduledDescendants: safeInteger(
        raw.unscheduledDescendants,
        "schedule node unscheduledDescendants",
      ),
      children: [],
    };
    byId.set(id, node);
    flat.push(node);
    if (flat.length > MAX_NODES) throw invalid("schedule exceeds 10000 nodes");
    if (entry.parent) entry.parent.children.push(node);
    else roots.push(node);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      pending.push({ value: children[index], parent: node, depth: depth + 1 });
    }
  }

  for (let index = flat.length - 1; index >= 0; index -= 1) {
    const node = flat[index];
    if (node.children.length === 0) {
      if (node.completionOnly !== (node.start === null && node.end !== null)) {
        throw invalid("schedule leaf completionOnly is invalid");
      }
      if (
        node.estimated !==
        (node.startType === "estimated" || node.endType === "estimated")
      ) {
        throw invalid("schedule leaf estimated flag is invalid");
      }
      if (node.unscheduledDescendants !== (node.unscheduledReason === null ? 0 : 1)) {
        throw invalid("schedule leaf unscheduled count is invalid");
      }
      if (
        (node.unscheduledReason === "blocked" && node.state !== "blocked") ||
        (node.unscheduledReason === "cancelled" && node.state !== "cancelled") ||
        ([
          "missing_points",
          "no_velocity",
          "cycle",
          "no_available_time",
          "waiting_unscheduled",
        ].includes(node.unscheduledReason) &&
          !["in_progress", "planned"].includes(node.state)) ||
        (node.unscheduledReason === null && ["blocked", "cancelled"].includes(node.state))
      ) {
        throw invalid("schedule leaf unscheduled reason does not match its state");
      }
      if (
        ["blocked", "cancelled"].includes(node.state) &&
        (node.start !== null || node.end !== null)
      ) {
        throw invalid("blocked or cancelled leaves cannot have dates");
      }
      if (
        node.state === "done" &&
        (node.end === null || node.endType !== "actual" || node.estimated)
      ) {
        throw invalid("completed leaf dates are invalid");
      }
      if (node.unscheduledReason === null && node.state === "planned") {
        if (node.startType !== "estimated" || node.endType !== "estimated") {
          throw invalid("planned leaf dates are invalid");
        }
      }
      if (node.unscheduledReason === null && node.state === "in_progress") {
        if (node.startType !== "actual" || node.endType !== "estimated") {
          throw invalid("in-progress leaf dates are invalid");
        }
      }
      continue;
    }
    if (node.unscheduledReason !== null) {
      throw invalid("schedule parent cannot have an unscheduled reason");
    }
    const expectedUnscheduled = node.children.reduce(
      (sum, child) => sum + child.unscheduledDescendants,
      0,
    );
    const expectedEstimated = node.children.some((child) => child.estimated);
    let expectedStart = null;
    let expectedStartType = null;
    let expectedEnd = null;
    let expectedEndType = null;
    for (const child of node.children) {
      if (child.start !== null && (expectedStart === null || child.start < expectedStart)) {
        expectedStart = child.start;
        expectedStartType = child.startType;
      } else if (
        child.start !== null &&
        child.start === expectedStart &&
        child.startType === "estimated"
      ) {
        expectedStartType = "estimated";
      }
      if (child.end !== null && (expectedEnd === null || child.end > expectedEnd)) {
        expectedEnd = child.end;
        expectedEndType = child.endType;
      } else if (
        child.end !== null &&
        child.end === expectedEnd &&
        child.endType === "estimated"
      ) {
        expectedEndType = "estimated";
      }
    }
    if (
      node.unscheduledDescendants !== expectedUnscheduled ||
      node.estimated !== expectedEstimated ||
      node.start !== expectedStart ||
      node.startType !== expectedStartType ||
      node.end !== expectedEnd ||
      node.endType !== expectedEndType ||
      node.completionOnly !== (node.start === null && node.end !== null)
    ) {
      throw invalid("schedule parent aggregates are invalid");
    }
  }

  const leafIds = new Set(
    flat.filter((node) => node.children.length === 0).map((node) => node.id),
  );
  const progress = validateProgress(schedule.progress, project, rootId, leafIds);
  const velocityValue = dataObject(
    schedule.velocity,
    ["pointsPerDay", "source", "completedPoints", "elapsedDays"],
    "schedule.velocity",
  );
  const pointsPerDay = velocityValue.pointsPerDay;
  if (
    pointsPerDay !== null &&
    (typeof pointsPerDay !== "number" || !Number.isFinite(pointsPerDay) || pointsPerDay < 0)
  ) {
    throw invalid("schedule velocity is invalid");
  }
  const velocitySources = calendar === "custom"
    ? [null, "explicit"]
    : ["automatic", "specified", "unavailable"];
  if (!velocitySources.includes(velocityValue.source)) {
    throw invalid("schedule velocity source is invalid");
  }
  if (
    calendar === "custom"
      ? (velocityValue.source === null) !== (pointsPerDay === null)
      : (velocityValue.source === "unavailable") !== (pointsPerDay === null) ||
        (velocityValue.source === "specified" && pointsPerDay === 0)
  ) {
    throw invalid("schedule velocity source does not match its value");
  }
  const completedVelocityPoints = safeInteger(
    velocityValue.completedPoints,
    "schedule.velocity.completedPoints",
  );
  if (
    typeof velocityValue.elapsedDays !== "number" ||
    !Number.isFinite(velocityValue.elapsedDays) ||
    velocityValue.elapsedDays < 1
  ) {
    throw invalid("schedule elapsed days are invalid");
  }
  const forecastValue = dataObject(
    schedule.forecast,
    ["finishAt", "unscheduled"],
    "schedule.forecast",
  );
  const forecast = {
    finishAt: epoch(forecastValue.finishAt, "schedule.forecast.finishAt", {
      nullable: true,
    }),
    unscheduled: safeInteger(
      forecastValue.unscheduled,
      "schedule.forecast.unscheduled",
    ),
  };
  const summaryValue = dataObject(schedule.summary, SUMMARY_KEYS, "schedule.summary");
  const expectedSummary = summarize(flat);
  const summary = {};
  for (const key of SUMMARY_KEYS) {
    summary[key] = safeInteger(summaryValue[key], `schedule.summary.${key}`);
    if (summary[key] !== expectedSummary[key]) {
      throw invalid("schedule summary does not match its nodes");
    }
  }
  if (forecast.unscheduled < summary.unscheduled) {
    throw invalid("schedule forecast omits selected unscheduled tasks");
  }
  return {
    project,
    rootId,
    generatedAt,
    calendar,
    timeZone,
    calendarDigest,
    workCalendar,
    progress,
    velocity: {
      pointsPerDay,
      source: velocityValue.source,
      completedPoints: completedVelocityPoints,
      elapsedDays: velocityValue.elapsedDays,
    },
    forecast,
    summary,
    roots,
    flat,
  };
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
  return {
    display: `${year}-${month}-${day} ${hour}:${minute} UTC`,
    milliseconds: date.getTime(),
  };
}

function validateOptions(value, scheduleGeneratedAt) {
  const options = dataObject(value, ["generatedAt"], "render options");
  const generatedAt = formatGeneratedAt(options.generatedAt);
  if (generatedAt.milliseconds !== scheduleGeneratedAt) {
    throw invalid("render generation time does not match the schedule");
  }
  return generatedAt;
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

function two(value) {
  return String(value).padStart(2, "0");
}

function formatUtc(value, withTime = false) {
  const date = new Date(value);
  const day = `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`;
  return withTime
    ? `${day} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())} UTC`
    : `${day} UTC`;
}

function localDateText(parts) {
  return `${String(parts.year).padStart(4, "0")}-${two(parts.month)}-${two(parts.day)}`;
}

function createDateDisplay(model, generatedAt) {
  if (model.calendar === "continuous") {
    return {
      generated: generatedAt.display,
      format: formatUtc,
      date: utcDate,
      clock: utcClock,
      sameDate: sameUtcDate,
      point: compactPoint,
      exact: (value) => new Date(value).toISOString(),
      exactLabel: "完整 UTC 时间",
      dateSuffix: " UTC",
      axisLabel: "UTC 时间轴",
    };
  }

  const parts = (value) => model.workCalendar.localDateParts(value);
  const date = (value) => localDateText(parts(value));
  const clock = (value) => {
    const valueParts = parts(value);
    return `${two(valueParts.hour)}:${two(valueParts.minute)}`;
  };
  return {
    generated: `${date(generatedAt.milliseconds)} ${clock(generatedAt.milliseconds)}`,
    format: (value, withTime = false) =>
      withTime ? `${date(value)} ${clock(value)}` : date(value),
    date,
    clock,
    sameDate: (first, second) => date(first) === date(second),
    point: (value) => {
      const valueParts = parts(value);
      const hasTime =
        valueParts.hour !== 0 ||
        valueParts.minute !== 0 ||
        valueParts.second !== 0 ||
        valueParts.millisecond !== 0;
      return hasTime ? `${localDateText(valueParts)} ${clock(value)}` : localDateText(valueParts);
    },
    exact: (value) => model.workCalendar.formatMilliseconds(value),
    exactLabel: "完整本地时间",
    dateSuffix: "",
    axisLabel: "当地时间轴",
  };
}

function formatDecimal(value, maximum = 3) {
  const digits = value > 0 && value < 0.01 ? Math.max(maximum, 6) : maximum;
  return value
    .toFixed(digits)
    .replace(/(?:\.0+|(?<=[0-9])0+)$/u, "")
    .replace(/\.$/u, "");
}

function dimension(value) {
  return Number(value.toFixed(6)).toString();
}

function stateLabel(state) {
  const value = STATUS[state];
  return `<span class="state-label state-${state.replace("_", "-")}"><span class="state-icon" aria-hidden="true">${value.icon}</span> <span>${value.label}</span></span>`;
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
  const ids = progress.scopeConflictIds.map((id) => `<li>${bdi(id)}</li>`).join("");
  return `<section class="card" aria-labelledby="progress-heading"><h2 id="progress-heading">加权进度</h2><p class="progress-note">范围存在冲突</p><ul class="conflict-list" aria-label="冲突任务 ID">${ids}</ul></section>`;
}

function renderVelocity(velocity, calendar) {
  if (calendar === "custom") {
    const value = velocity.pointsPerDay === null
      ? "未指定"
      : `${formatDecimal(velocity.pointsPerDay)} 点/标准工作日`;
    const source = velocity.source === "explicit" ? "指定" : "未指定";
    return `<section class="card" aria-labelledby="velocity-heading"><h2 id="velocity-heading">排程速度</h2><ul class="metric-list"><li><span>速度</span><strong>${value}</strong></li><li><span>来源</span><strong>${source}</strong></li><li><span>已完成有效点数</span><strong>${velocity.completedPoints} 点</strong></li></ul><p class="card-note">自定义日历按每个并行位置的标准工作日（480分钟）计算速度；日期直接采用同次排期结果。</p></section>`;
  }
  const source =
    velocity.source === "specified"
      ? "指定"
      : velocity.source === "automatic"
        ? "自动"
        : "无法得出";
  const unit = calendar === "workweek" ? "点/工作日" : "点/天";
  const value =
    velocity.pointsPerDay === null
      ? "无法得出"
      : `${formatDecimal(velocity.pointsPerDay)} ${unit}`;
  const availability =
    velocity.pointsPerDay === 0
      ? "当前没有完成叶子，自动速度为 0；0 不用于生成估算日期。"
      : velocity.pointsPerDay === null
        ? "已有完成叶子，但它们都没有有效确认点数；速度无法得出，不生成估算日期。"
        : "";
  const conversion = calendar === "workweek" ? " × 7/5" : "";
  return `<section class="card" aria-labelledby="velocity-heading"><h2 id="velocity-heading">排程速度</h2><ul class="metric-list"><li><span>速度</span><strong>${value}</strong></li><li><span>来源</span><strong>${source}</strong></li><li><span>已完成有效点数</span><strong>${velocity.completedPoints} 点</strong></li></ul><p class="card-note">自动公式：完成点数（已完成叶子的有效点数） ÷ max(1, 建档到生成时刻的天数)${conversion}。当前分母为 ${formatDecimal(velocity.elapsedDays, 2)} 天。${availability === "" ? "" : ` ${availability}`}</p></section>`;
}

function renderForecast(model, display) {
  const finish =
    model.forecast.finishAt === null
      ? "暂无可计算日期"
      : display.format(model.forecast.finishAt);
  const heading = model.calendar === "custom" ? "当前范围排期预计" : "全项目串行预计";
  return `<section class="card" aria-labelledby="forecast-heading"><h2 id="forecast-heading">${heading}</h2><ul class="metric-list"><li><span>预计完成</span><strong>${finish}</strong></li><li><span>当前范围叶子</span><strong>${model.summary.tasks} 项</strong></li><li><span>当前范围未排期</span><strong>${model.summary.unscheduled} 项</strong></li></ul><p class="card-note">预计完成不含全项目 ${model.forecast.unscheduled} 个未排期任务。</p></section>`;
}

function continuousAxisModel(model) {
  const values = [model.generatedAt];
  for (const node of model.flat) {
    if (node.start !== null) values.push(node.start);
    if (node.end !== null) values.push(node.end);
  }
  let minimum = Math.min(...values);
  let maximum = Math.max(...values);
  if (maximum - minimum < DAY_MS) {
    minimum -= DAY_MS / 2;
    maximum += DAY_MS / 2;
  } else {
    const padding = Math.max(DAY_MS / 2, (maximum - minimum) * 0.035);
    minimum -= padding;
    maximum += padding;
  }
  const startDate = new Date(minimum);
  const endDate = new Date(maximum);
  const start = Date.UTC(
    startDate.getUTCFullYear(),
    startDate.getUTCMonth(),
    startDate.getUTCDate(),
  );
  const endBoundary = Date.UTC(
    endDate.getUTCFullYear(),
    endDate.getUTCMonth(),
    endDate.getUTCDate() + 1,
  );
  const end = Number.isFinite(endBoundary) ? endBoundary : maximum;
  const span = Math.max(DAY_MS, end - start);
  const spanDays = span / DAY_MS;
  let unit;
  let step;
  let cursor;
  let advance;
  let label;
  if (spanDays <= 45) {
    unit = "日";
    step = Math.max(1, Math.ceil(spanDays / 12));
    cursor = start;
    advance = (value) => value + step * DAY_MS;
    label = (value) => {
      const date = new Date(value);
      return `${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`;
    };
  } else if (spanDays <= 730) {
    unit = "周";
    step = Math.max(1, Math.ceil(spanDays / 7 / 12));
    const day = new Date(start).getUTCDay();
    cursor = start - ((day + 6) % 7) * DAY_MS;
    advance = (value) => value + step * 7 * DAY_MS;
    label = (value) => {
      const date = new Date(value);
      return `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`;
    };
  } else {
    unit = "月";
    const startMonth = new Date(start);
    const endMonth = new Date(end);
    const months =
      (endMonth.getUTCFullYear() - startMonth.getUTCFullYear()) * 12 +
      endMonth.getUTCMonth() -
      startMonth.getUTCMonth() +
      1;
    step = Math.max(1, Math.ceil(months / 12));
    cursor = Date.UTC(startMonth.getUTCFullYear(), startMonth.getUTCMonth(), 1);
    advance = (value) => {
      const date = new Date(value);
      return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + step, 1);
    };
    label = (value) => {
      const date = new Date(value);
      return `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}`;
    };
  }
  const ticks = [];
  for (let guard = 0; cursor <= end && guard < 1000; guard += 1) {
    if (cursor >= start) ticks.push({ value: cursor, label: label(cursor) });
    cursor = advance(cursor);
  }
  const width = Math.min(6000, Math.max(760, ticks.length * 105));
  return { start, end, span, ticks, width, unit };
}

function shiftedMonth(year, month, offset) {
  const total = year * 12 + month - 1 + offset;
  const nextYear = Math.floor(total / 12);
  return { year: nextYear, month: total - nextYear * 12 + 1 };
}

function workweekAxisModel(model) {
  const values = [model.generatedAt];
  for (const node of model.flat) {
    if (node.start !== null) values.push(node.start);
    if (node.end !== null) values.push(node.end);
  }
  let minimum = Math.min(...values);
  let maximum = Math.max(...values);
  if (maximum - minimum < DAY_MS) {
    minimum -= DAY_MS / 2;
    maximum += DAY_MS / 2;
  } else {
    const padding = Math.max(DAY_MS / 2, (maximum - minimum) * 0.035);
    minimum -= padding;
    maximum += padding;
  }

  const calendar = model.workCalendar;
  const startParts = calendar.localDateParts(minimum);
  const endParts = calendar.localDateParts(maximum);
  const start = calendar.localDayMilliseconds(startParts.dayNumber);
  let end;
  let lastTickDayNumber = endParts.dayNumber;
  try {
    end = calendar.localDayMilliseconds(endParts.dayNumber + 1);
    lastTickDayNumber += 1;
  } catch {
    end = maximum;
  }
  if (end <= start) end = maximum;
  const span = Math.max(1, end - start);
  const spanDays = span / DAY_MS;
  const ticks = [];
  let unit;

  const addTick = (value, label) => {
    if (value < start || value > end) return;
    if (ticks.at(-1)?.value === value) return;
    ticks.push({ value, label });
  };

  if (spanDays <= 45) {
    unit = "日";
    const step = Math.max(1, Math.ceil(spanDays / 12));
    for (
      let dayNumber = startParts.dayNumber, guard = 0;
      guard < 1000;
      dayNumber += step, guard += 1
    ) {
      if (dayNumber > lastTickDayNumber) break;
      const value = calendar.localDayMilliseconds(dayNumber);
      if (value > end) break;
      const parts = calendar.localDateParts(value);
      addTick(value, `${two(parts.month)}-${two(parts.day)}`);
    }
  } else if (spanDays <= 730) {
    unit = "周";
    const step = Math.max(1, Math.ceil(spanDays / 7 / 12));
    let dayNumber = startParts.dayNumber - ((startParts.weekday + 6) % 7);
    for (let guard = 0; guard < 1000; guard += 1, dayNumber += step * 7) {
      if (dayNumber > lastTickDayNumber) break;
      const value = calendar.localDayMilliseconds(dayNumber);
      if (value > end) break;
      const parts = calendar.localDateParts(value);
      addTick(value, localDateText(parts));
    }
  } else {
    unit = "月";
    const endLocal = calendar.localDateParts(end);
    const months =
      (endLocal.year - startParts.year) * 12 +
      endLocal.month -
      startParts.month +
      1;
    const step = Math.max(1, Math.ceil(months / 12));
    let cursor = { year: startParts.year, month: startParts.month };
    for (let guard = 0; guard < 1000; guard += 1) {
      let value;
      try {
        value = calendar.localDateMilliseconds(cursor.year, cursor.month, 1);
      } catch {
        break;
      }
      if (value > end) break;
      addTick(value, `${String(cursor.year).padStart(4, "0")}-${two(cursor.month)}`);
      cursor = shiftedMonth(cursor.year, cursor.month, step);
    }
  }

  const width = Math.min(6000, Math.max(760, ticks.length * 105));
  return { start, end, span, ticks, width, unit };
}

function axisModel(model) {
  return model.calendar === "continuous"
    ? continuousAxisModel(model)
    : workweekAxisModel(model);
}

function xPosition(value, axis) {
  return ((value - axis.start) / axis.span) * 1000;
}

function renderAxis(axis, generatedAt, display) {
  const ticks = axis.ticks
    .map((tick, index) => {
      const x = xPosition(tick.value, axis);
      const anchor = index === 0 ? "start" : index === axis.ticks.length - 1 ? "end" : "middle";
      return `<line class="tick-line" x1="${dimension(x)}" y1="21" x2="${dimension(x)}" y2="45"></line><text x="${dimension(x)}" y="15" text-anchor="${anchor}">${tick.label}</text>`;
    })
    .join("");
  const today = xPosition(generatedAt, axis);
  return `<div class="axis-row"><div class="axis-label">${display.axisLabel} · ${axis.unit}刻度</div><svg class="axis-svg" width="${axis.width}" height="48" viewBox="0 0 1000 48" preserveAspectRatio="none" role="img" aria-label="${display.axisLabel}，${axis.unit}刻度"><line class="axis-line" x1="0" y1="28" x2="1000" y2="28"></line>${ticks}<line class="today-line" x1="${dimension(today)}" y1="20" x2="${dimension(today)}" y2="48"><title>今天（生成时刻）</title></line></svg></div>`;
}

function renderTodayOverlay(axis, generatedAt) {
  const today = xPosition(generatedAt, axis);
  return `<svg class="today-overlay" width="${axis.width}" viewBox="0 0 1000 1" preserveAspectRatio="none" aria-hidden="true" focusable="false"><line class="today-line" x1="${dimension(today)}" y1="0" x2="${dimension(today)}" y2="1"></line></svg>`;
}

function minimumBarWidth(axis) {
  return (4 / axis.width) * 1000;
}

function barRect(start, end, axis, className) {
  let left = xPosition(Math.min(start, end), axis);
  let right = xPosition(Math.max(start, end), axis);
  const minimum = minimumBarWidth(axis);
  if (right - left < minimum) {
    const center = (left + right) / 2;
    left = Math.max(0, center - minimum / 2);
    right = Math.min(1000, left + minimum);
    left = Math.max(0, right - minimum);
  }
  return `<rect class="${className}" x="${dimension(left)}" y="19" width="${dimension(Math.max(minimum, right - left))}" height="16" rx="3"></rect>`;
}

function dateKind(type) {
  return type === "actual" ? "实际" : type === "estimated" ? "估算" : "未知";
}

function utcDate(value) {
  const date = new Date(value);
  return `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`;
}

function utcClock(value) {
  const date = new Date(value);
  return `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}`;
}

function sameUtcDate(first, second) {
  return utcDate(first) === utcDate(second);
}

function compactPoint(value) {
  const date = new Date(value);
  const hasTime =
    date.getUTCHours() !== 0 ||
    date.getUTCMinutes() !== 0 ||
    date.getUTCSeconds() !== 0 ||
    date.getUTCMilliseconds() !== 0;
  return hasTime ? `${utcDate(value)} ${utcClock(value)} UTC` : `${utcDate(value)} UTC`;
}

function dateDescription(node, display) {
  const short =
    node.start !== null &&
    node.end !== null &&
    Math.abs(node.end - node.start) < DAY_MS;
  const start =
    node.start === null
      ? "未知"
      : `${display.format(node.start, short)}（${dateKind(node.startType)}）`;
  const end =
    node.end === null
      ? "未知"
      : `${display.format(node.end, short)}（${dateKind(node.endType)}）`;
  const reason =
    node.unscheduledReason === null
      ? ""
      : ` · ${unscheduledText(node.unscheduledReason, display.calendar)}`;
  return `开始：${start} · 结束：${end}${reason}`;
}

function exactDateDescription(node, display) {
  const start =
    node.start === null
      ? "未知"
      : `${display.exact(node.start)}（${dateKind(node.startType)}）`;
  const end =
    node.end === null
      ? "未知"
      : `${display.exact(node.end)}（${dateKind(node.endType)}）`;
  return `${display.exactLabel}：开始 ${start}；结束 ${end}`;
}

function compactDateDescription(node, display) {
  const reason =
    node.unscheduledReason === null
      ? ""
      : ` · ${unscheduledText(node.unscheduledReason, display.calendar)}`;
  if (node.start === null && node.end === null) {
    return `开始/结束：未知${reason}`;
  }
  if (node.start === null) {
    return `开始未知 · 完成：${display.point(node.end)}（${dateKind(node.endType)}）${reason}`;
  }
  if (node.end === null) {
    return `开始：${display.point(node.start)}（${dateKind(node.startType)}） · 结束未知${reason}`;
  }

  const sameDate = display.sameDate(node.start, node.end);
  const sameKind = node.startType === node.endType;
  if (sameDate && node.start === node.end) {
    const kind = sameKind
      ? dateKind(node.startType)
      : `开始${dateKind(node.startType)}，结束${dateKind(node.endType)}`;
    return `开始/结束：${display.point(node.start)}（${kind}）${reason}`;
  }
  if (sameDate && sameKind) {
    return `${display.date(node.start)}${display.dateSuffix} · ${display.clock(node.start)} → ${display.clock(node.end)}（${dateKind(node.startType)}）${reason}`;
  }
  if (sameDate) {
    return `${display.date(node.start)}${display.dateSuffix} · ${display.clock(node.start)}（${dateKind(node.startType)}） → ${display.clock(node.end)}（${dateKind(node.endType)}）${reason}`;
  }
  if (sameKind) {
    return `${display.date(node.start)} → ${display.date(node.end)}${display.dateSuffix}（${dateKind(node.startType)}）${reason}`;
  }
  return `${display.date(node.start)}（${dateKind(node.startType)}） → ${display.date(node.end)}${display.dateSuffix}（${dateKind(node.endType)}）${reason}`;
}

function renderTimeline(node, axis, generatedAt, display) {
  const title = `${dateDescription(node, display)}；${exactDateDescription(node, display)}`;
  const shapes = [];
  if (node.completionOnly && node.end !== null) {
    const x = xPosition(node.end, axis);
    const size = (6 / axis.width) * 1000;
    shapes.push(
      `<polygon class="completion-diamond" points="${dimension(x)},${dimension(27 - size)} ${dimension(x + size)},27 ${dimension(x)},${dimension(27 + size)} ${dimension(x - size)},27"></polygon>`,
    );
  } else if (node.start !== null && node.end !== null) {
    if (
      node.children.length === 0 &&
      node.state === "in_progress" &&
      node.startType === "actual" &&
      node.endType === "estimated"
    ) {
      const actualEnd = Math.min(generatedAt, node.end);
      if (actualEnd >= node.start) {
        shapes.push(barRect(node.start, actualEnd, axis, "bar-actual"));
      }
      if (node.end > generatedAt) {
        shapes.push(barRect(generatedAt, node.end, axis, "bar-estimated"));
      }
    } else {
      shapes.push(
        barRect(
          node.start,
          node.end,
          axis,
          node.estimated ? "bar-estimated" : "bar-actual",
        ),
      );
    }
  } else if (node.start !== null) {
    const x = xPosition(node.start, axis);
    const radius = Math.max((5 / axis.width) * 1000, 1.5);
    shapes.push(
      `<circle class="start-marker" cx="${dimension(x)}" cy="27" r="${dimension(radius)}"></circle>`,
    );
  }
  return `<svg class="timeline" width="${axis.width}" height="54" viewBox="0 0 1000 54" preserveAspectRatio="none" role="img" aria-label="${escapeAttribute(title)}">${shapes.join("")}</svg>`;
}

function nodeKind(node) {
  if (node.unscheduledReason !== null || (node.start === null && node.end === null)) {
    return "unscheduled";
  }
  return node.estimated ? "estimated" : "actual";
}

function kindLabel(node) {
  if (node.unscheduledReason !== null) return "未排期";
  if (node.estimated) return node.children.length > 0 ? "含估算" : "估算";
  if (node.end !== null || node.start !== null) return "实际";
  return "无日期";
}

function renderIndent(depth) {
  const visible = Math.min(depth, 8);
  const markers = '<span class="indent" aria-hidden="true"></span>'.repeat(visible);
  return depth <= visible
    ? markers
    : `${markers}<span class="task-id" title="树深度 ${depth}">…</span>`;
}

function renderTaskCell(node, stats, parent, display) {
  const disclosure = parent
    ? '<span class="disclosure" aria-hidden="true"></span>'
    : '<span class="leaf-spacer" aria-hidden="true"></span>';
  const metric =
    node.children.length === 0
      ? node.effectivePoints === null
        ? "点数未确认"
        : `${node.effectivePoints} 点`
      : `${stats.done} / ${stats.leaves} 个叶子完成`;
  const unscheduled =
    node.unscheduledDescendants > 0
      ? `<span class="unscheduled-count">${node.unscheduledDescendants} 个未排期后代</span>`
      : "";
  const fullDates = `${dateDescription(node, display)}；${exactDateDescription(node, display)}`;
  return `<div class="task-cell"><div class="task-primary">${renderIndent(node.depth)}${disclosure}<span class="task-title">${bdi(node.title)}</span> <span class="task-id">${bdi(node.id)}</span></div><div class="task-meta">${stateLabel(node.state)} <span class="category">${bdi(node.category)}</span> <span class="task-metric">${metric}</span> <span class="schedule-kind schedule-kind-${nodeKind(node)}">${kindLabel(node)}</span>${unscheduled === "" ? "" : ` ${unscheduled}`}</div><div class="date-text"><span class="date-compact" aria-hidden="true">${escapeText(compactDateDescription(node, display))}</span><span class="sr-only">${escapeText(fullDates)}</span></div></div>`;
}

function computeNodeStats(flat) {
  const stats = new Map();
  for (let index = flat.length - 1; index >= 0; index -= 1) {
    const node = flat[index];
    if (node.children.length === 0) {
      stats.set(node.id, { leaves: 1, done: node.state === "done" ? 1 : 0 });
      continue;
    }
    const value = { leaves: 0, done: 0 };
    for (const child of node.children) {
      const childStats = stats.get(child.id);
      value.leaves += childStats.leaves;
      value.done += childStats.done;
    }
    stats.set(node.id, value);
  }
  return stats;
}

function renderTree(model, axis, categoryIndexes, display) {
  const stats = computeNodeStats(model.flat);
  const output = ['<ul id="gantt-tree" class="tree" aria-label="甘特任务树">'];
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
    const parent = node.children.length > 0;
    const kind = nodeKind(node);
    const row = `${renderTaskCell(node, stats.get(node.id), parent, display)}${renderTimeline(node, axis, model.generatedAt, display)}`;
    output.push(
      `<li class="tree-item" data-node-id="${escapeAttribute(node.id)}" data-state="${node.state}" data-kind="${kind}" data-category-index="${categoryIndexes.get(node.category)}">`,
    );
    if (!parent) {
      output.push(`<div class="leaf-node"><div class="gantt-row">${row}</div></div></li>`);
      continue;
    }
    output.push(
      `<details class="tree-node"${node.depth < 2 ? " open" : ""}><summary class="gantt-row">${row}</summary><ul class="children">`,
    );
    actions.push({ type: "close", text: "</ul></details></li>" });
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      actions.push({ type: "node", node: node.children[index] });
    }
  }
  output.push("</ul>");
  if (model.flat.length === 0) {
    output.push('<p class="empty-note">当前项目还没有计划任务。</p>');
  }
  return output.join("");
}

function renderUnscheduled(model) {
  const leaves = model.flat.filter(
    (node) => node.children.length === 0 && node.unscheduledReason !== null,
  );
  const content =
    leaves.length === 0
      ? '<p class="empty-note">当前范围没有未排期任务。</p>'
      : `<ul class="unscheduled-list">${leaves
          .map(
            (node) =>
              `<li class="unscheduled-item"><span class="unscheduled-name">${bdi(node.title)} <span class="task-id">${bdi(node.id)}</span></span><span class="unscheduled-reason">${unscheduledText(node.unscheduledReason, model.calendar)}</span></li>`,
          )
          .join("")}</ul>`;
  return `<section class="content-section" aria-labelledby="unscheduled-heading"><div class="section-heading"><h2 id="unscheduled-heading">未排期任务</h2><p>受阻 ${model.summary.blocked} · 已取消 ${model.summary.cancelled} · 无法估算 ${model.summary.unestimable}</p></div>${content}</section>`;
}

export function renderGanttHtml(schedule, options) {
  const model = validateSchedule(schedule);
  const checkedOptions = validateOptions(options, model.generatedAt);
  const display = createDateDisplay(model, checkedOptions);
  const axis = axisModel(model);
  const categories = [];
  const categoryIndexes = new Map();
  for (const node of model.flat) {
    if (!categoryIndexes.has(node.category)) {
      categoryIndexes.set(node.category, String(categories.length));
      categories.push(node.category);
    }
  }
  const rootMeta =
    model.rootId === null ? "全部计划" : `只含所选分支 ${escapeText(cleanText(model.rootId))}`;
  const statusOptions = STATES.map(
    (state) => `<option value="${state}">${STATUS[state].icon} ${STATUS[state].label}</option>`,
  ).join("");
  display.calendar = model.calendar;
  const timeZoneMeta =
    model.calendar === "continuous"
      ? ""
      : `<li>时区 ${bdi(model.timeZone)}</li>`;
  const calendarMeta =
    model.calendar === "custom"
      ? `<li>自定义日历</li><li>日历摘要 ${bdi(model.calendarDigest.slice(0, 12))}</li>`
      : "";
  const methodCalendar =
    model.calendar === "custom"
      ? "自定义日历日期来自同次排期结果，已考虑依赖、负责人、并行位置、休息与暂停续做；页面统一按顶层时区显示。"
      : model.calendar === "workweek"
        ? "串行估算，未考虑依赖和并行；工作日历为周一至周五、09:00–17:00，不含节假日与午休；进行中任务按全部点数计剩余。"
        : "串行估算，未考虑依赖、并行和休息日；进行中任务按全部点数计剩余。";
  const csp = `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; script-src 'sha256-${SCRIPT_HASH}'; img-src 'none'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

  return `<!doctype html>
<!-- pm-skill:gantt-html v1 -->
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">
<title>项目甘特视图</title>
<style>${STYLE}</style>
</head>
<body>
<svg class="chart-defs" aria-hidden="true"><defs><pattern id="gantt-estimated-pattern" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(135)"><rect width="8" height="8" fill="var(--surface-soft)"></rect><rect width="4" height="8" fill="var(--estimate-fill)"></rect></pattern></defs></svg>
<main class="page">
<div class="shell">
<header class="hero">
<p class="eyebrow">自动日期甘特图</p>
<h1>${bdi(model.project.name)}</h1>
<p class="objective">${bdi(model.project.objective)}</p>
<ul class="snapshot-meta" aria-label="快照信息">
<li>版本 ${model.project.revision}</li>
<li>生成于 ${bdi(display.generated)}</li>
${timeZoneMeta}${calendarMeta}<li>只读快照</li>
<li>${rootMeta}</li>
<li>${model.summary.tasks} 个叶子任务</li>
</ul>
</header>
<div class="overview">
${renderProgress(model.progress)}
${renderVelocity(model.velocity, model.calendar)}
${renderForecast(model, display)}
</div>
<section class="legend-section" aria-label="图例与估算说明">
<ul class="legend">
<li><span class="legend-swatch legend-actual" aria-hidden="true"></span><span>实际（实心）</span></li>
<li><span class="legend-swatch legend-estimated" aria-hidden="true"></span><span>估算（斜纹、虚线边框）</span></li>
<li><span class="legend-diamond" aria-hidden="true">◆</span><span>只知完成时间</span></li>
<li><span class="legend-today" aria-hidden="true"></span><span>今天（生成时刻）</span></li>
</ul>
<div class="method-note"><p>历史日期是登记时间，可能晚于实际工作。</p><p>${methodCalendar}</p><p>估算只用于本页展示，不写回计划库，也不是承诺。</p></div>
</section>
<section class="filters" aria-label="甘特任务筛选">
<div class="control"><label for="gantt-search">搜索任务</label><input id="gantt-search" type="search" autocomplete="off" placeholder="ID、标题或分类"></div>
<div class="control"><label for="gantt-state">状态</label><bdi class="select-isolate"><select id="gantt-state"><option value="">全部状态</option>${statusOptions}</select></bdi></div>
<div class="control"><label for="gantt-kind">日期性质</label><select id="gantt-kind"><option value="">实际与估算</option><option value="actual">实际</option><option value="estimated">含估算</option><option value="unscheduled">未排期</option></select></div>
<div class="actions"><label class="toggle-control"><input id="gantt-unfinished" type="checkbox"> 只看未完成</label><button id="expand-all" type="button">全部展开</button><button id="collapse-all" type="button">全部收起</button><button type="button" data-clear-filters>清除</button></div>
</section>
<div class="filter-summary"><span id="filter-count" aria-live="polite">显示 ${model.flat.length} / ${model.flat.length} 项</span><span>筛选不改变日期、速度和上方统计</span></div>
<section class="content-section" aria-labelledby="gantt-heading">
<div class="section-heading"><h2 id="gantt-heading">任务时间轴</h2><p>父节点汇总叶子日期；父子分组不表示任务依赖。</p></div>
<div class="gantt-scroll" tabindex="0" aria-label="可横向滚动的甘特图">
<div class="gantt-board">
${renderAxis(axis, model.generatedAt, display)}
${renderTodayOverlay(axis, model.generatedAt)}
${renderTree(model, axis, categoryIndexes, display)}
</div>
</div>
<div id="empty-results" class="empty-results" hidden><p>没有符合条件的任务</p><button type="button" data-clear-filters>清除筛选</button></div>
</section>
${renderUnscheduled(model)}
</div>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
