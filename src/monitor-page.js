import { TASK_KINDS } from "./task-models.js";

export function sinceForWindow(nowMs, windowMs) {
  return new Date(Math.floor((nowMs - windowMs) / 60000) * 60000).toISOString();
}

export function formatLocalTime(iso) {
  if (typeof iso !== "string" || iso.length === 0) return "—";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "—";
  const two = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

export function formatRelative(iso, nowMs) {
  const time = Date.parse(iso);
  const delta = nowMs - time;
  if (!Number.isFinite(time) || !Number.isFinite(nowMs) || delta < 0) return "—";
  if (delta < 10000) return "刚刚";
  if (delta < 60000) return `${Math.floor(delta / 1000)}秒前`;
  if (delta < 3600000) return `${Math.floor(delta / 60000)}分钟前`;
  if (delta < 86400000) return `${Math.floor(delta / 3600000)}小时前`;
  return `${Math.floor(delta / 86400000)}天前`;
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined || (typeof ms === "string" && ms.trim() === "")) return "—";
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value < 1000) return `${Math.round(value)}毫秒`;
  if (value < 60000) return `${(value / 1000).toFixed(1)}秒`;
  return `${Math.floor(value / 60000)}分${Math.floor((value % 60000) / 1000)}秒`;
}

export function formatCost(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  const number = Number(value);
  if (number === 0) return "$0";
  if (number > 0 && number < 0.01) return "<$0.01";
  return `$${number.toFixed(2)}`;
}

export function rowKey(section, item) {
  if (section === "conversations") return `${item.file ?? ""}\u0000${item.ts ?? ""}`;
  return `${section}:${item.id}`;
}

export function signature(value) {
  const seen = new Set();
  function stable(item) {
    if (item === null || typeof item !== "object") return JSON.stringify(item);
    if (seen.has(item)) throw new TypeError("cyclic value");
    seen.add(item);
    const result = Array.isArray(item)
      ? `[${item.map(stable).join(",")}]`
      : `{${Object.keys(item).sort().map((key) => `${JSON.stringify(key)}:${stable(item[key])}`).join(",")}}`;
    seen.delete(item);
    return result;
  }
  return stable(value);
}

const KIND_OPTIONS = TASK_KINDS.map((kind) => `<option value="${kind}">${kind}</option>`).join("");

export const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>MCP 本机监视</title><link rel="stylesheet" href="/app.css"></head><body>
<header><div><h1>MCP 本机监视</h1><span id="refreshed">尚未刷新</span></div><div class="status">
<label>时间范围 <select id="window"><option value="1h">1小时</option><option value="24h" selected>24小时</option><option value="7d">7天</option><option value="all">全部</option></select></label>
<button id="pause" type="button">暂停</button></div></header><div id="error" role="status" hidden></div>
<nav id="tabs" role="tablist" aria-label="监视分区">
<button id="tab-overview" role="tab" aria-controls="panel-overview" aria-selected="true" data-tab="overview">总览</button>
<button id="tab-calls" role="tab" aria-controls="panel-calls" aria-selected="false" data-tab="calls">MCP调用</button>
<button id="tab-runs" role="tab" aria-controls="panel-runs" aria-selected="false" data-tab="runs">无头派工</button>
<button id="tab-conversations" role="tab" aria-controls="panel-conversations" aria-selected="false" data-tab="conversations">对话记录</button></nav>
<main>
<section id="panel-overview" role="tabpanel" aria-labelledby="tab-overview"><div id="overview-cards" class="tiles"></div><div id="charts" class="charts"></div></section>
<section id="panel-calls" role="tabpanel" aria-labelledby="tab-calls" hidden><div class="section-head"><h2>MCP调用</h2><label>搜索 <input id="calls-search" type="search" autocomplete="off"></label><span id="calls-count"></span></div>
<div class="table-wrap"><table><thead><tr><th id="calls-sort-ts" data-sort="ts">时间</th><th id="calls-sort-client" data-sort="client">客户端</th><th id="calls-sort-tool" data-sort="tool">工具</th><th id="calls-sort-project" data-sort="project">项目</th><th id="calls-sort-ok" data-sort="ok">状态</th><th id="calls-sort-duration_ms" data-sort="duration_ms" class="numeric">耗时</th><th>参数 / 结果</th></tr></thead><tbody id="calls"></tbody></table></div><p id="calls-empty" class="empty"></p></section>
<section id="panel-runs" role="tabpanel" aria-labelledby="tab-runs" hidden><div class="section-head"><h2>无头派工</h2><div class="filters"><label>搜索 <input id="runs-search" type="search" autocomplete="off"></label><label>类型 <select id="kind-filter"><option value="">全部</option>${KIND_OPTIONS}</select></label><label>来源 <select id="source-filter"><option value="">全部</option><option value="run">run</option><option value="jobs">jobs</option><option value="queue">queue</option></select></label><span id="runs-count"></span></div></div>
<div class="table-wrap"><table><thead><tr><th id="runs-sort-ts" data-sort="ts">时间</th><th id="runs-sort-source" data-sort="source">来源</th><th id="runs-sort-kind" data-sort="kind">类型</th><th id="runs-sort-model" data-sort="model">模型</th><th id="runs-sort-effort" data-sort="effort">强度</th><th id="runs-sort-mode" data-sort="mode">模式</th><th id="runs-sort-ok" data-sort="ok">状态</th><th id="runs-sort-duration_ms" data-sort="duration_ms" class="numeric">耗时</th><th id="runs-sort-cost" data-sort="cost" class="numeric">费用</th><th>摘要</th></tr></thead><tbody id="runs"></tbody></table></div><p id="runs-empty" class="empty"></p></section>
<section id="panel-conversations" role="tabpanel" aria-labelledby="tab-conversations" hidden><div class="section-head"><h2>对话记录</h2><div class="filters"><label>搜索 <input id="conversations-search" type="search" autocomplete="off"></label><label>宿主 <select id="host"><option value="">全部</option><option value="claude-code">Claude Code</option><option value="pi">pi</option></select></label><span id="conversations-count"></span></div></div>
<div class="table-wrap"><table><thead><tr><th id="conversations-sort-ts" data-sort="ts">时间</th><th id="conversations-sort-host" data-sort="host">宿主</th><th id="conversations-sort-project" data-sort="project">项目</th><th id="conversations-sort-userText" data-sort="userText">用户文本</th><th>调用</th></tr></thead><tbody id="conversations"></tbody></table></div><p id="conversations-empty" class="empty"></p><p id="skipped"></p></section>
</main><script src="/app.js" defer></script></body></html>`;

function browserApp() {
  const byId = (id) => document.getElementById(id);
  const state = {
    paused: false, timer: null, generation: 0, running: 0, lastSuccess: null,
    signatures: {}, payloads: {}, rows: { calls: new Map(), runs: new Map(), conversations: new Map() },
    sort: { calls: { key: "ts", direction: "desc" }, runs: { key: "ts", direction: "desc" }, conversations: { key: "ts", direction: "desc" } },
    trendCharts: [], trendWidths: [], resizeTimer: null,
  };
  const emptyText = {
    calls: "暂无MCP调用。注册：claude mcp add --scope user pm-skill -- node <技能目录>/src/mcp-server.js；已运行的会话需 /mcp 重连。",
    runs: "暂无派工记录。headless-cli run、jobs 或 queue 完成后出现。",
    conversations: "所选时间范围内没有用到本技能的对话。",
  };
  function attr(node, name, value) {
    if (node && typeof node.setAttribute === "function") node.setAttribute(name, String(value));
    else if (node) node[name] = String(value);
  }
  function element(name, text, className) {
    const node = document.createElement(name);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }
  function svgElement(name) {
    return typeof document.createElementNS === "function"
      ? document.createElementNS("http://www.w3.org/2000/svg", name)
      : element(name);
  }
  function clear(node) { while (node?.firstChild) node.removeChild(node.firstChild); }
  function cell(row, value, className) {
    const node = element("td", value ?? "", className);
    row.append(node);
    return node;
  }
  function detail(label, value) {
    const box = element("details");
    box.append(element("summary", label), element("pre", value ?? ""));
    return box;
  }
  function statusCell(row, ok) {
    const node = cell(row, ok ? "✓ 成功" : "✗ 失败", ok ? "status-good" : "status-critical");
    return node;
  }
  function timeCell(row, iso, nowMs) {
    const node = cell(row, formatRelative(iso, nowMs));
    attr(node, "title", `${formatLocalTime(iso)} · ${iso ?? ""}`);
    attr(node, "data-ts", iso ?? "");
    return node;
  }
  // Open <details> are keyed by summary label and occurrence, at any depth, so rebuilds keep them open.
  function openDetailKeys(root) {
    const seen = new Map(); const open = new Set();
    for (const node of root.querySelectorAll("details")) {
      const label = node.querySelector("summary")?.textContent ?? ""; const index = seen.get(label) ?? 0; seen.set(label, index + 1);
      if (node.open) open.add(`${label}#${index}`);
    }
    return open;
  }
  function restoreOpenDetails(root, open) {
    if (open.size === 0) return;
    const seen = new Map();
    for (const node of root.querySelectorAll("details")) {
      const label = node.querySelector("summary")?.textContent ?? ""; const index = seen.get(label) ?? 0; seen.set(label, index + 1);
      if (open.has(`${label}#${index}`)) node.open = true;
    }
  }
  // Relative times age even when the data does not change: update only the text that differs,
  // then re-apply any active search, since it matches the visible text.
  function refreshTimes(nowMs) {
    let changed = false;
    // Every cached row, attached or not: rows hidden by a search must age too, or it never matches them.
    for (const section of ["calls", "runs", "conversations"]) {
      for (const row of state.rows[section].values()) {
        for (const node of row.querySelectorAll("[data-ts]")) {
          const text = formatRelative(node.getAttribute("data-ts"), nowMs);
          if (node.textContent !== text) { node.textContent = text; changed = true; }
        }
      }
    }
    if (!changed) return;
    for (const section of ["calls", "runs", "conversations"]) {
      if (String(byId(`${section}-search`)?.value ?? "").trim() !== "") updateRows(section, state.payloads[section] ?? [], builderFor(section), false);
    }
  }
  function builderFor(section) { return section === "calls" ? buildCall : section === "runs" ? buildRun : buildConversation; }
  function rowText(row) {
    const parts = [];
    const visit = (node) => {
      if (!node) return;
      if (node.textContent) parts.push(String(node.textContent));
      for (const child of node.children ?? []) visit(child);
    };
    visit(row);
    return parts.join(" ").toLowerCase();
  }
  function compareValues(left, right) {
    const a = left ?? "";
    const b = right ?? "";
    if (typeof a === "number" && typeof b === "number") return a - b;
    return String(a).localeCompare(String(b), "zh-CN", { numeric: true });
  }
  function selectedRows(section, items) {
    const sort = state.sort[section];
    const search = String(byId(`${section}-search`)?.value ?? "").trim().toLowerCase();
    const ordered = items.slice().sort((a, b) => {
      const result = compareValues(a[sort.key], b[sort.key]);
      return sort.direction === "asc" ? result : -result;
    });
    if (!search) return ordered;
    return ordered.filter((item) => {
      const row = state.rows[section].get(rowKey(section, item));
      return row ? rowText(row).includes(search) : Object.values(item).join(" ").toLowerCase().includes(search);
    });
  }
  function placeRows(body, rows) {
    if (typeof body.insertBefore !== "function") {
      if (body.children.length === 0) body.append(...rows);
      return;
    }
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const current = body.children[index];
      if (current !== row) body.insertBefore(row, current ?? null);
    }
  }
  function updateRows(section, items, buildRow, force = false) {
    const body = byId(section);
    if (!body) return;
    const map = state.rows[section];
    const keys = new Set(items.map((item) => rowKey(section, item)));
    for (const [key, row] of map) {
      if (keys.has(key)) continue;
      if (row.parentNode === body) body.removeChild(row);
      map.delete(key);
    }
    for (const item of items) {
      const key = rowKey(section, item);
      const itemSignature = signature(item);
      let row = map.get(key);
      if (!row) {
        row = buildRow(item);
        row.__payloadSignature = itemSignature;
        row.__rowKey = key;
        map.set(key, row);
      } else if (force && row.__payloadSignature !== itemSignature) {
        const open = openDetailKeys(row);
        clear(row);
        const replacement = buildRow(item);
        for (const child of Array.from(replacement.children ?? [])) row.append(child);
        restoreOpenDetails(row, open);
        row.__payloadSignature = itemSignature;
      }
    }
    const visible = selectedRows(section, items);
    const visibleKeys = new Set(visible.map((item) => rowKey(section, item)));
    for (const [key, row] of map) row.hidden = !visibleKeys.has(key);
    placeRows(body, visible.map((item) => map.get(rowKey(section, item))));
    const count = byId(`${section}-count`);
    if (count) count.textContent = `显示 ${visible.length} / ${items.length}`;
    const empty = byId(`${section}-empty`);
    if (empty) empty.textContent = items.length === 0 ? emptyText[section] : "";
  }
  function buildCall(call) {
    const row = element("tr");
    timeCell(row, call.ts, Date.now());
    cell(row, call.client ?? "—"); cell(row, call.tool ?? "—"); cell(row, call.project ?? "—");
    statusCell(row, Boolean(call.ok)); cell(row, formatDuration(call.duration_ms), "numeric");
    const extra = cell(row, ""); extra.append(detail("参数", call.args_excerpt), detail("结果", call.result_excerpt));
    return row;
  }
  function buildRun(run) {
    const row = element("tr");
    timeCell(row, run.ts, Date.now());
    cell(row, `${run.source ?? "—"}${run.job_name ? `: ${run.job_name}` : ""}`);
    cell(row, run.kind ?? "—"); cell(row, run.model ?? "—"); cell(row, run.effort ?? "—"); cell(row, run.mode ?? "—");
    statusCell(row, Boolean(run.ok)); cell(row, formatDuration(run.duration_ms), "numeric"); cell(row, formatCost(run.cost), "numeric");
    const extra = cell(row, ""); extra.append(detail("提示摘要", run.prompt_excerpt), detail("输出摘要", run.output_excerpt));
    return row;
  }
  function buildConversation(turn) {
    const row = element("tr");
    timeCell(row, turn.ts, Date.now()); cell(row, turn.host ?? "—"); cell(row, turn.project ?? "—"); cell(row, turn.userText ?? "—");
    const calls = cell(row, "");
    for (const call of turn.calls ?? []) {
      const box = element("div", null, "call");
      box.append(element("strong", `${call.kind}:${call.tool}`), detail("输入", call.input), detail(call.isError ? "错误结果" : "结果", call.result));
      calls.append(box);
    }
    return row;
  }
  function renderSection(section, items, builder) {
    const next = signature(items);
    if (state.signatures[section] === next) return;
    state.signatures[section] = next;
    state.payloads[section] = items;
    updateRows(section, items, builder, true);
  }
  function card(label, total, secondary, tab) {
    const link = element("a", null, "tile card-link");
    attr(link, "href", `#${tab}`);
    link.append(element("span", label), element("strong", total), element("small", secondary));
    link.addEventListener("click", () => selectTab(tab, true));
    return link;
  }
  function renderOverview(summary, runs, conversations) {
    const payload = { summary, runSummary: runs.summary, turns: conversations.turns, total: conversations.total };
    if (state.signatures.overview === signature(payload)) return;
    state.signatures.overview = signature(payload);
    const cards = byId("overview-cards"); clear(cards);
    cards.append(
      card("MCP调用", summary.total, `失败 ${summary.failed}`, "calls"),
      card("无头派工", runs.summary.total, `失败 ${runs.summary.failed}`, "runs"),
      card("对话轮", Number.isSafeInteger(conversations.total) ? conversations.total : conversations.turns.length, "所选范围", "conversations"),
      card("费用", formatCost(runs.summary.cost), "派工合计", "runs"),
    );
  }
  function chartLabel(start, windowName) {
    const date = new Date(start);
    if (!Number.isFinite(date.getTime())) return "—";
    return windowName === "1h" || windowName === "24h"
      ? `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
      : `${date.getMonth() + 1}-${date.getDate()}`;
  }
  function bucketTitle(label, bucketMs) {
    const interval = { 300000: "每5分钟", 3600000: "每小时", 86400000: "每天" }[bucketMs] ?? "每段时间";
    return `${label}（${interval}）`;
  }
  function buildChart(title, buckets, field, windowName, formatter) {
    const box = element("article", null, "chart-card"); box.append(element("h3", title));
    const values = buckets.map((bucket) => Number(bucket[field]) || 0); const maximum = Math.max(0, ...values);
    const scale = element("div", formatter(maximum), "chart-scale");
    const plot = element("div", null, "chart-plot");
    const svg = svgElement("svg"); attr(svg, "role", "img"); attr(svg, "aria-label", title); plot.append(svg);
    const tooltip = element("div", null, "chart-tooltip"); attr(tooltip, "role", "tooltip"); tooltip.hidden = true; plot.append(tooltip);
    const labels = element("div", null, "chart-x-labels");
    for (const index of [0, Math.floor((buckets.length - 1) / 2), buckets.length - 1]) {
      labels.append(element("span", index >= 0 && buckets[index] ? chartLabel(buckets[index].start, windowName) : ""));
    }
    box.append(scale, plot, labels);
    const draw = (plotWidth) => {
      clear(svg); attr(svg, "viewBox", `0 0 ${plotWidth} 140`); attr(svg, "width", "100%"); attr(svg, "height", "140");
      const top = 1; const baselineY = 139; const plotHeight = baselineY - top;
      if (maximum > 0) { const maxline = svgElement("line"); attr(maxline, "x1", 0); attr(maxline, "x2", plotWidth); attr(maxline, "y1", top); attr(maxline, "y2", top); attr(maxline, "class", "grid"); svg.append(maxline); }
      const baseline = svgElement("line"); attr(baseline, "x1", 0); attr(baseline, "x2", plotWidth); attr(baseline, "y1", baselineY); attr(baseline, "y2", baselineY); attr(baseline, "class", "grid"); svg.append(baseline);
      const slotWidth = buckets.length ? plotWidth / buckets.length : plotWidth;
      buckets.forEach((bucket, index) => {
        const value = values[index]; const height = maximum > 0 ? value / maximum * plotHeight : 0;
        const group = svgElement("g");
        const hit = svgElement("rect"); attr(hit, "x", index * slotWidth); attr(hit, "y", top); attr(hit, "width", Math.max(1, slotWidth)); attr(hit, "height", plotHeight); attr(hit, "class", "chart-hit"); attr(hit, "tabindex", "0"); attr(hit, "aria-label", `${formatLocalTime(bucket.start)} ${formatter(value)}`);
        const bar = svgElement("rect"); const barWidth = Math.min(24, Math.max(0, slotWidth - 2));
        attr(bar, "x", index * slotWidth + (slotWidth - barWidth) / 2); attr(bar, "y", baselineY - height); attr(bar, "width", barWidth); attr(bar, "height", value ? height + 4 : 0); attr(bar, "rx", value ? 4 : 0); attr(bar, "class", "chart-bar");
        const showTooltip = () => { clear(tooltip); tooltip.append(element("strong", formatter(value)), element("span", formatLocalTime(bucket.start))); tooltip.hidden = false; };
        const hideTooltip = () => { tooltip.hidden = true; };
        hit.addEventListener("mouseenter", showTooltip); hit.addEventListener("focus", showTooltip);
        hit.addEventListener("mouseleave", hideTooltip); hit.addEventListener("blur", hideTooltip);
        group.append(hit, bar); svg.append(group);
      });
    };
    box.__chart = { plot, draw };
    if (maximum === 0) box.append(element("p", "该时间范围内没有数据", "empty chart-empty"));
    const details = element("details"); details.append(element("summary", "数据表"));
    const table = element("table"); const body = element("tbody");
    for (const bucket of buckets) { const row = element("tr"); cell(row, formatLocalTime(bucket.start)); cell(row, formatter(Number(bucket[field]) || 0), "numeric"); body.append(row); }
    table.append(body); details.append(table); box.append(details); return box;
  }
  function redrawTrendCharts(force = false) {
    const widths = state.trendCharts.map(({ plot }) => Number(plot.clientWidth) > 0 ? Number(plot.clientWidth) : 360);
    if (!force && widths.length === state.trendWidths.length && widths.every((width, index) => width === state.trendWidths[index])) return;
    state.trendWidths = widths;
    state.trendCharts.forEach((chart, index) => chart.draw(widths[index]));
  }
  function renderTrends(payload) {
    if (!payload || state.signatures.trends === signature(payload)) return;
    state.signatures.trends = signature(payload); const charts = byId("charts"); const open = openDetailKeys(charts); clear(charts);
    const cards = [
      buildChart(bucketTitle("MCP调用", payload.bucketMs), payload.buckets, "calls", payload.window, String),
      buildChart(bucketTitle("无头派工", payload.bucketMs), payload.buckets, "runs", payload.window, String),
      buildChart(bucketTitle("费用", payload.bucketMs), payload.buckets, "cost", payload.window, formatCost),
    ];
    charts.append(...cards); restoreOpenDetails(charts, open); state.trendCharts = cards.map((card) => card.__chart); redrawTrendCharts(true);
  }
  async function getJson(path) {
    const response = await fetch(path, { headers: { Accept: "application/json" } });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error?.message || "请求失败");
    return payload;
  }
  function windowSince() {
    const value = byId("window")?.value ?? "24h";
    const ms = { "1h": 3600000, "24h": 86400000, "7d": 604800000 }[value];
    return ms ? sinceForWindow(Date.now(), ms) : null;
  }
  function queryFor(path) {
    const query = new URLSearchParams({ limit: path === "conversations" ? "50" : "100" });
    const since = windowSince(); if (since) query.set("since", since);
    if (path === "runs") { const kind = byId("kind-filter")?.value; const source = byId("source-filter")?.value; if (kind) query.set("kind", kind); if (source) query.set("source", source); }
    if (path === "conversations") { const host = byId("host")?.value; if (host) query.set("host", host); }
    return query;
  }
  async function refresh() {
    if (state.paused || document.hidden) return;
    const current = ++state.generation; state.running = current;
    try {
      const summaryQuery = queryFor("runs"); summaryQuery.delete("limit"); summaryQuery.set("runs", "100");
      const requests = [getJson(`/api/summary?${summaryQuery}`), getJson(`/api/calls?${queryFor("calls")}`), getJson(`/api/conversations?${queryFor("conversations")}`)];
      const supportsFullPage = typeof window !== "undefined" && window.location;
      if (supportsFullPage) requests.push(getJson(`/api/trends?window=${byId("window")?.value ?? "24h"}`));
      const [summary, calls, conversations, trends] = await Promise.all(requests);
      if (current !== state.generation) return;
      const runs = summary.headless ?? { summary: { total: 0, ok: 0, failed: 0, cost: 0 }, runs: [] };
      renderSection("calls", calls.calls ?? [], buildCall); renderSection("runs", runs.runs ?? [], buildRun); renderSection("conversations", conversations.turns ?? [], buildConversation);
      renderOverview(summary, runs, conversations); renderTrends(trends); refreshTimes(Date.now());
      byId("skipped").textContent = conversations.skipped?.length ? `跳过文件：${conversations.skipped.length}` : "";
      state.lastSuccess = new Date().toISOString(); byId("refreshed").textContent = `最后刷新：${formatRelative(state.lastSuccess, Date.now())}`;
      const error = byId("error"); error.textContent = ""; error.hidden = true;
    } catch (failure) {
      if (current !== state.generation) return;
      const error = byId("error"); error.textContent = `刷新失败：${failure.message}；最后成功：${state.lastSuccess ? formatLocalTime(state.lastSuccess) : "—"}`; error.hidden = false;
    } finally { if (state.running === current) state.running = 0; }
  }
  function tick() { if (state.running === 0) refresh(); }
  function stopSchedule() { if (state.timer !== null) { clearInterval(state.timer); state.timer = null; } }
  function schedule() { stopSchedule(); if (!state.paused && !document.hidden) state.timer = setInterval(tick, 5000); }
  function selectTab(name, updateHash) {
    const names = ["overview", "calls", "runs", "conversations"]; if (!names.includes(name)) name = "overview";
    for (const item of names) { const active = item === name; const tab = byId(`tab-${item}`); const panel = byId(`panel-${item}`); attr(tab, "aria-selected", active); tab.tabIndex = active ? 0 : -1; panel.hidden = !active; }
    if (updateHash && typeof location !== "undefined") location.hash = `#${name}`;
  }
  function setupTabs() {
    const names = ["overview", "calls", "runs", "conversations"];
    selectTab(typeof location !== "undefined" ? location.hash.slice(1) : "overview", false);
    names.forEach((name, index) => {
      const tab = byId(`tab-${name}`); if (!tab) return;
      tab.addEventListener("click", () => selectTab(name, true));
      tab.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault?.(); selectTab(name, true); return; }
        const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0; if (!delta) return;
        event.preventDefault?.(); byId(`tab-${names[(index + delta + names.length) % names.length]}`)?.focus?.();
      });
    });
  }
  function setupSort(section, keys) {
    for (const key of keys) {
      const header = byId(`${section}-sort-${key}`); if (!header) continue;
      attr(header, "role", "button"); attr(header, "aria-sort", key === "ts" ? "descending" : "none"); header.tabIndex = 0;
      const apply = () => { const sort = state.sort[section]; sort.direction = sort.key === key && sort.direction === "asc" ? "desc" : "asc"; sort.key = key;
        for (const item of keys) attr(byId(`${section}-sort-${item}`), "aria-sort", item === key ? (sort.direction === "asc" ? "ascending" : "descending") : "none");
        updateRows(section, state.payloads[section] ?? [], section === "calls" ? buildCall : section === "runs" ? buildRun : buildConversation);
      };
      header.addEventListener("click", apply); header.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") apply(); });
    }
  }
  byId("pause")?.addEventListener("click", () => { state.paused = !state.paused; byId("pause").textContent = state.paused ? "继续" : "暂停"; if (state.paused) stopSchedule(); else { refresh(); schedule(); } });
  for (const id of ["window", "host", "kind-filter", "source-filter"]) byId(id)?.addEventListener("change", refresh);
  for (const section of ["calls", "runs", "conversations"]) byId(`${section}-search`)?.addEventListener("input", () => updateRows(section, state.payloads[section] ?? [], section === "calls" ? buildCall : section === "runs" ? buildRun : buildConversation));
  setupTabs(); setupSort("calls", ["ts", "client", "tool", "project", "ok", "duration_ms"]); setupSort("runs", ["ts", "source", "kind", "model", "effort", "mode", "ok", "duration_ms", "cost"]); setupSort("conversations", ["ts", "host", "project", "userText"]);
  if (typeof document.addEventListener === "function") document.addEventListener("visibilitychange", () => { if (document.hidden) stopSchedule(); else if (!state.paused) { refresh(); schedule(); } });
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("hashchange", () => selectTab(location.hash.slice(1), false));
    window.addEventListener("resize", () => { if (state.resizeTimer !== null) clearTimeout(state.resizeTimer); state.resizeTimer = setTimeout(() => { state.resizeTimer = null; redrawTrendCharts(); }, 150); });
  }
  refresh(); schedule();
}

const helperSource = [sinceForWindow, formatLocalTime, formatRelative, formatDuration, formatCost, rowKey, signature]
  .map((helper) => helper.toString()).join("\n");
export const APP_JS = `"use strict";\n${helperSource}\n(${browserApp.toString()})();\n`;

export const APP_CSS = `:root{color-scheme:light dark;--surface:#fff;--surface-soft:#edf3fa;--text:#17202a;--muted:#667085;--border:#d7dde5;--series-1:#257de0;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;line-height:1.45;background:#f5f7fa;color:var(--text)}*{box-sizing:border-box}body{margin:0}header,nav,main,#error{width:min(1180px,calc(100% - 32px));margin-inline:auto}header{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:24px 0 12px}h1,h2,h3{margin:0}h1{font-size:1.6rem}h2{font-size:1.15rem}h3{font-size:1rem}.status,.section-head,.filters{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.section-head{justify-content:space-between;margin-bottom:12px}#error{padding:10px 12px;border:1px solid #dc3c3d;border-radius:8px;color:#9b1c1c;font-weight:600}nav{display:flex;gap:4px;border-bottom:1px solid var(--border)}nav button{border-bottom-left-radius:0;border-bottom-right-radius:0}nav button[aria-selected="true"]{font-weight:700;border-bottom-color:var(--surface)}main{padding-bottom:48px}section{margin-top:18px;padding:18px;border:1px solid var(--border);border-radius:12px;background:var(--surface)}button,input,select{font:inherit;padding:6px 9px;border:1px solid #aab4c0;border-radius:6px;background:inherit;color:inherit}.tiles{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.tile{display:flex;flex-direction:column;align-items:flex-start;padding:14px;border-radius:8px;background:var(--surface-soft);border:0;color:inherit;text-align:left;text-decoration:none}.tile strong{font-size:clamp(1.25rem,3vw,2rem);font-variant-numeric:tabular-nums}.tile small{color:var(--muted)}.charts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:16px}.chart-card{min-width:0;padding:12px;border:1px solid var(--border);border-radius:8px}.chart-scale,.chart-x-labels{color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums}.chart-scale{margin-top:8px}.chart-plot{position:relative}.chart-card svg{display:block;width:100%;height:140px;overflow:hidden}.chart-x-labels{display:flex;justify-content:space-between}.chart-tooltip{position:absolute;z-index:1;top:8px;left:50%;min-width:9rem;padding:6px 8px;transform:translateX(-50%);border:1px solid var(--border);border-radius:6px;background:var(--surface);box-shadow:0 2px 8px rgb(0 0 0 / .18);pointer-events:none}.chart-tooltip strong,.chart-tooltip span{display:block}.grid{stroke:var(--border);stroke-width:1}.chart-bar{fill:var(--series-1);pointer-events:none}.chart-hit{fill:transparent}.chart-empty{text-align:center}.table-wrap{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:.9rem}th,td{padding:9px 8px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top;overflow-wrap:anywhere}th{white-space:nowrap}th[role="button"]{cursor:pointer}.numeric{text-align:right;font-variant-numeric:tabular-nums}.status-good{color:#0aac23;font-weight:700}.status-critical{color:#dc3c3d;font-weight:700}details{max-width:34rem}summary{cursor:pointer}pre{margin:6px 0;padding:8px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;border-radius:6px;background:var(--surface-soft)}.call+.call{margin-top:10px}.empty{color:var(--muted)}[hidden]{display:none!important}@media(prefers-color-scheme:dark){:root{--surface:#171c21;--surface-soft:#222a32;--text:#e7edf3;--muted:#aeb8c4;--border:#35404b;--series-1:#338ced;background:#101418}.status-good{color:#40d35a}.status-critical,#error{color:#ff8f86}}@media(max-width:800px){.charts{grid-template-columns:1fr}}@media(max-width:600px){header,nav,main,#error{width:min(100% - 20px,1180px)}header{align-items:flex-start;flex-direction:column}section{padding:12px}.tiles{grid-template-columns:repeat(2,minmax(0,1fr))}table{min-width:720px}}`;
