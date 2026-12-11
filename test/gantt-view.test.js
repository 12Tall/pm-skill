import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildSchedule,
  selectScheduleRoot,
} from "../src/gantt-schedule.js";
import { renderGanttHtml } from "../src/gantt-view.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
const GENERATED_AT = "2026-01-11T00:00:00.000Z";
const GANTT_MARKER = "<!-- pm-skill:gantt-html v1 -->";
const PLAN_MARKER = "<!-- pm-skill:plan-html v1 -->";

function temporaryDirectory(t, prefix = "pm-gantt-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function exactKeys(value, keys) {
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort());
}

function node(id, overrides = {}) {
  return {
    id,
    title: `Task ${id}`,
    parentId: null,
    description: "",
    category: "delivery",
    state: "planned",
    acceptance: "synthetic acceptance",
    evidence: "synthetic evidence",
    inputId: null,
    questionIds: [],
    effectivePoints: null,
    children: [],
    ...overrides,
  };
}

function progress({
  rootId = null,
  included,
  cancelled = [],
  missing = [],
  total = null,
  completed = null,
  percentage = null,
  status = "ready",
}) {
  const known = included.filter((id) => !missing.includes(id));
  return {
    projectId: "synthetic-project",
    revision: 10,
    rootId,
    status,
    totalPoints: total,
    completedPoints: completed,
    percentage,
    knownTotalPoints: status === "ready" ? total : known.length === 0 ? 0 : 3,
    knownCompletedPoints: status === "ready" ? completed : 0,
    includedLeafIds: included,
    cancelledLeafIds: cancelled,
    missingWeightIds: missing,
    scopeConflictIds: [],
  };
}

function historyEntry(revision, createdAt, changes) {
  return {
    revision,
    actor: "synthetic-test",
    reason: `synthetic revision ${revision}`,
    changes,
    createdAt,
  };
}

function workload(nodeId, effectivePoints) {
  return { nodeId, proposal: null, confirmed: null, effectivePoints };
}

function complexInput() {
  const leaves = [
    node("DONE-ROUND", {
      parentId: "ROOT",
      state: "done",
      effectivePoints: 5,
    }),
    node("DONE-DIRECT", {
      parentId: "ROOT",
      state: "done",
      effectivePoints: 3,
    }),
    node("ACTIVE", {
      parentId: "ROOT",
      state: "in_progress",
      effectivePoints: 2,
    }),
    node("PLAN", {
      parentId: "ROOT",
      effectivePoints: 5,
    }),
    node("BLOCK", {
      parentId: "ROOT",
      state: "blocked",
      effectivePoints: 1,
    }),
    node("CANCEL", {
      parentId: "ROOT",
      state: "cancelled",
    }),
  ];
  const root = node("ROOT", {
    title: "Capability root",
    category: "capability",
    children: leaves,
  });
  const included = ["DONE-ROUND", "DONE-DIRECT", "ACTIVE", "PLAN", "BLOCK"];
  const snapshot = {
    contract: "pm.plan-snapshot",
    version: 1,
    project: {
      id: "synthetic-project",
      name: "Synthetic Gantt project",
      objective: "Verify deterministic automatic dates",
      revision: 10,
    },
    rootId: null,
    nodes: [root],
    progress: progress({
      included,
      cancelled: ["CANCEL"],
      total: 16,
      completed: 8,
      percentage: 50,
    }),
    openQuestions: [],
  };
  const addChanges = [
    { op: "node.add", id: "ROOT", state: "planned" },
    ...leaves.map((leaf) => ({ op: "node.add", id: leaf.id, state: "planned" })),
  ];
  const history = [
    historyEntry(1, "2026-01-01T00:00:00.000Z", [
      { op: "project.initialize", name: "Synthetic Gantt project" },
    ]),
    historyEntry(2, "2026-01-01T12:00:00.000Z", addChanges),
    historyEntry(3, "2026-01-02T00:00:00.000Z", [
      { op: "node.update", id: "DONE-ROUND", patch: { state: "in_progress" } },
    ]),
    historyEntry(4, "2026-01-03T00:00:00.000Z", [
      { op: "node.update", id: "DONE-ROUND", patch: { state: "blocked" } },
    ]),
    historyEntry(5, "2026-01-04T00:00:00.000Z", [
      { op: "node.update", id: "DONE-ROUND", patch: { state: "in_progress" } },
    ]),
    historyEntry(6, "2026-01-05T00:00:00.000Z", [
      { op: "node.update", id: "DONE-ROUND", patch: { state: "done" } },
    ]),
    historyEntry(7, "2026-01-06T00:00:00.000Z", [
      { op: "node.update", id: "DONE-DIRECT", patch: { state: "done" } },
    ]),
    historyEntry(8, "2026-01-07T00:00:00.000Z", [
      { op: "node.update", id: "ACTIVE", patch: { state: "in_progress" } },
    ]),
    historyEntry(9, "2026-01-08T00:00:00.000Z", [
      { op: "node.update", id: "BLOCK", patch: { state: "blocked" } },
    ]),
    historyEntry(10, "2026-01-09T00:00:00.000Z", [
      { op: "node.update", id: "CANCEL", patch: { state: "cancelled" } },
    ]),
  ];
  const workloads = leaves.map((leaf) => workload(leaf.id, leaf.effectivePoints));
  return { snapshot, history, workloads };
}

function complexSchedule(pointsPerDay = null) {
  return buildSchedule({
    ...complexInput(),
    generatedAt: GENERATED_AT,
    pointsPerDay,
  });
}

function flatten(nodes) {
  const result = [];
  const pending = [...nodes].reverse();
  while (pending.length > 0) {
    const current = pending.pop();
    result.push(current);
    for (let index = current.children.length - 1; index >= 0; index -= 1) {
      pending.push(current.children[index]);
    }
  }
  return result;
}

function byId(schedule, id) {
  return flatten(schedule.nodes).find((item) => item.id === id);
}

function visibleText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
    .replace(/<!--[^]*?-->/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function compactDateText(html, id) {
  const offset = html.indexOf(`data-node-id="${id}"`);
  assert.ok(offset >= 0, `missing node ${id}`);
  const match = /<span class="date-compact"[^>]*>([\s\S]*?)<\/span>/u.exec(
    html.slice(offset),
  );
  assert.ok(match, `missing compact date text for ${id}`);
  return visibleText(match[1]);
}

function occurrences(value, needle) {
  return value.split(needle).length - 1;
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 30000,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function parseLine(text) {
  const value = text.trim();
  assert.notEqual(value, "");
  assert.equal(value.split("\n").length, 1);
  return JSON.parse(value);
}

function assertFailure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.equal(payload.error.code, code);
  return payload;
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "gantt-view-test",
    reason: "synthetic Gantt fixture",
    changes,
  };
}

function createCliProject(t) {
  const root = temporaryDirectory(t, "pm-gantt-cli-");
  const project = join(root, "project");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "CLI Gantt synthetic project",
    objective: "Export a deterministic read-only Gantt page",
  });
  const leaves = [
    ["DONE-ROUND", 5],
    ["DONE-DIRECT", 3],
    ["ACTIVE", 2],
    ["PLAN", 5],
    ["BLOCK", 1],
    ["CANCEL", 1],
  ];
  const changes = [
    {
      op: "input.add",
      id: "U-GANTT-YES",
      kind: "user",
      text: "synthetic workload confirmation",
      source: "synthetic test",
    },
    { op: "node.add", id: "ROOT", title: "CLI root", category: "capability" },
  ];
  for (const [id, points] of leaves) {
    changes.push({
      op: "node.add",
      id,
      parentId: "ROOT",
      title: `CLI ${id}`,
      category: "delivery",
      acceptance: "synthetic acceptance",
      evidence: "synthetic evidence",
    });
    changes.push({
      op: "workload.propose",
      id: `W-${id}`,
      nodeId: id,
      points,
      rationale: "synthetic estimate",
    });
    changes.push({ op: "workload.confirm", id: `W-${id}`, inputId: "U-GANTT-YES" });
  }
  const store = new ProjectStore(project);
  try {
    store.apply(batch(1, changes));
    store.apply(batch(2, [
      { op: "node.update", id: "DONE-ROUND", patch: { state: "in_progress" } },
    ]));
    store.apply(batch(3, [
      { op: "node.update", id: "DONE-ROUND", patch: { state: "blocked" } },
    ]));
    store.apply(batch(4, [
      { op: "node.update", id: "DONE-ROUND", patch: { state: "in_progress" } },
    ]));
    store.apply(batch(5, [
      { op: "node.update", id: "DONE-ROUND", patch: { state: "done" } },
    ]));
    store.apply(batch(6, [
      { op: "node.update", id: "DONE-DIRECT", patch: { state: "done" } },
    ]));
    store.apply(batch(7, [
      { op: "node.update", id: "ACTIVE", patch: { state: "in_progress" } },
    ]));
    store.apply(batch(8, [
      { op: "node.update", id: "BLOCK", patch: { state: "blocked" } },
    ]));
    store.apply(batch(9, [
      { op: "node.update", id: "CANCEL", patch: { state: "cancelled" } },
    ]));
  } finally {
    store.close();
  }

  const now = Date.now();
  const db = new DatabaseSync(projectDatabasePath(project));
  const update = db.prepare("UPDATE pm_project_history SET created_at = ? WHERE revision = ?");
  for (let revision = 1; revision <= 10; revision += 1) {
    update.run(new Date(now - (11 - revision) * 24 * 60 * 60 * 1000).toISOString(), revision);
  }
  db.close();
  return project;
}

test("buildSchedule reconstructs rounds, automatic velocity, serial estimates, completion-only dates, and parent aggregates", () => {
  const schedule = complexSchedule();
  exactKeys(schedule, [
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
  ]);
  assert.equal(schedule.contract, "pm.gantt-schedule");
  assert.equal(schedule.velocity.source, "automatic");
  assert.equal(schedule.velocity.pointsPerDay, 0.8);
  assert.equal(schedule.velocity.completedPoints, 8);
  assert.equal(schedule.velocity.elapsedDays, 10);
  assert.deepEqual(schedule.summary, {
    rows: 7,
    tasks: 6,
    estimated: 2,
    actual: 2,
    unscheduled: 2,
    blocked: 1,
    cancelled: 1,
    unestimable: 0,
  });

  const doneRound = byId(schedule, "DONE-ROUND");
  assert.equal(doneRound.start, Date.parse("2026-01-02T00:00:00.000Z"));
  assert.equal(doneRound.end, Date.parse("2026-01-05T00:00:00.000Z"));
  assert.equal(doneRound.startType, "actual");
  assert.equal(doneRound.endType, "actual");

  const direct = byId(schedule, "DONE-DIRECT");
  assert.equal(direct.start, null);
  assert.equal(direct.end, Date.parse("2026-01-06T00:00:00.000Z"));
  assert.equal(direct.completionOnly, true);

  const active = byId(schedule, "ACTIVE");
  assert.equal(active.start, Date.parse("2026-01-07T00:00:00.000Z"));
  assert.equal(active.end, Date.parse("2026-01-13T12:00:00.000Z"));
  assert.equal(active.startType, "actual");
  assert.equal(active.endType, "estimated");

  const planned = byId(schedule, "PLAN");
  assert.equal(planned.start, active.end);
  assert.equal(planned.end, Date.parse("2026-01-19T18:00:00.000Z"));
  assert.equal(schedule.forecast.finishAt, planned.end);
  assert.equal(schedule.forecast.unscheduled, 2);

  assert.equal(byId(schedule, "BLOCK").unscheduledReason, "blocked");
  assert.equal(byId(schedule, "CANCEL").unscheduledReason, "cancelled");
  const root = byId(schedule, "ROOT");
  assert.equal(root.start, doneRound.start);
  assert.equal(root.end, planned.end);
  assert.equal(root.estimated, true);
  assert.equal(root.unscheduledDescendants, 2);
});

test("specified speed overrides automatic velocity and root selection preserves full-project dates while counting selected leaves", () => {
  const full = complexSchedule(2);
  assert.equal(full.velocity.source, "specified");
  assert.equal(full.velocity.pointsPerDay, 2);
  assert.equal(byId(full, "ACTIVE").end, Date.parse("2026-01-12T00:00:00.000Z"));
  assert.equal(byId(full, "PLAN").start, Date.parse("2026-01-12T00:00:00.000Z"));
  assert.equal(byId(full, "PLAN").end, Date.parse("2026-01-14T12:00:00.000Z"));

  const branchProgress = {
    projectId: "synthetic-project",
    revision: 10,
    rootId: "PLAN",
    status: "ready",
    totalPoints: 5,
    completedPoints: 0,
    percentage: 0,
    knownTotalPoints: 5,
    knownCompletedPoints: 0,
    includedLeafIds: ["PLAN"],
    cancelledLeafIds: [],
    missingWeightIds: [],
    scopeConflictIds: [],
  };
  const branch = selectScheduleRoot(full, {
    rootId: "PLAN",
    progress: branchProgress,
  });
  assert.equal(branch.nodes.length, 1);
  assert.equal(branch.nodes[0].depth, 0);
  assert.equal(branch.nodes[0].start, byId(full, "PLAN").start);
  assert.equal(branch.nodes[0].end, byId(full, "PLAN").end);
  assert.equal(branch.summary.tasks, 1);
  assert.equal(branch.summary.estimated, 1);
  assert.equal(branch.summary.unscheduled, 0);
  assert.deepEqual(branch.forecast, full.forecast);

  const parentBranch = selectScheduleRoot(full, {
    rootId: "ROOT",
    progress: { ...full.progress, rootId: "ROOT" },
  });
  assert.equal(parentBranch.summary.rows, 7);
  assert.equal(parentBranch.summary.tasks, 6);
  assert.equal(parentBranch.summary.estimated, 2);
  assert.equal(parentBranch.summary.unscheduled, 2);
});

test("automatic velocity distinguishes zero completed leaves from completed leaves without valid points", () => {
  const base = complexInput();
  const planned = base.snapshot.nodes[0].children.find((leaf) => leaf.id === "PLAN");
  base.snapshot.nodes = [structuredClone(planned)];
  base.snapshot.nodes[0].parentId = null;
  base.snapshot.project.revision = 2;
  base.snapshot.progress = {
    projectId: "synthetic-project",
    revision: 2,
    rootId: null,
    status: "ready",
    totalPoints: 5,
    completedPoints: 0,
    percentage: 0,
    knownTotalPoints: 5,
    knownCompletedPoints: 0,
    includedLeafIds: ["PLAN"],
    cancelledLeafIds: [],
    missingWeightIds: [],
    scopeConflictIds: [],
  };
  base.history = [
    historyEntry(1, "2026-01-01T00:00:00.000Z", [{ op: "project.initialize" }]),
    historyEntry(2, "2026-01-02T00:00:00.000Z", [
      { op: "node.add", id: "PLAN", state: "planned" },
    ]),
  ];
  base.workloads = [workload("PLAN", 5)];

  const zero = buildSchedule({
    ...base,
    generatedAt: "2026-01-03T00:00:00.000Z",
    pointsPerDay: null,
  });
  assert.equal(zero.velocity.pointsPerDay, 0);
  assert.equal(zero.velocity.source, "automatic");
  assert.equal(zero.nodes[0].start, null);
  assert.equal(zero.nodes[0].end, null);
  assert.equal(zero.nodes[0].unscheduledReason, "no_velocity");
  assert.equal(zero.summary.unestimable, 1);
  const zeroText = visibleText(
    renderGanttHtml(zero, { generatedAt: "2026-01-03T00:00:00.000Z" }),
  );
  assert.match(zeroText, /0 点\/天/u);
  assert.match(zeroText, /没有完成叶子/u);

  base.snapshot.nodes[0].effectivePoints = null;
  base.snapshot.progress.status = "missing_weights";
  base.snapshot.progress.totalPoints = null;
  base.snapshot.progress.completedPoints = null;
  base.snapshot.progress.percentage = null;
  base.snapshot.progress.knownTotalPoints = 0;
  base.snapshot.progress.missingWeightIds = ["PLAN"];
  base.workloads = [workload("PLAN", null)];
  const missing = buildSchedule({
    ...base,
    generatedAt: "2026-01-03T00:00:00.000Z",
    pointsPerDay: 1,
  });
  assert.equal(missing.nodes[0].unscheduledReason, "missing_points");
  assert.equal(missing.nodes[0].start, null);
  assert.equal(missing.nodes[0].end, null);

  const noValidDonePoints = {
    snapshot: {
      contract: "pm.plan-snapshot",
      version: 1,
      project: {
        id: "synthetic-project",
        name: "Synthetic Gantt project",
        objective: "Distinguish unavailable automatic velocity",
        revision: 3,
      },
      rootId: null,
      nodes: [
        node("DONE-NO-POINTS", { state: "done" }),
        node("FUTURE-WITH-POINTS", { effectivePoints: 2 }),
      ],
      progress: {
        projectId: "synthetic-project",
        revision: 3,
        rootId: null,
        status: "missing_weights",
        totalPoints: null,
        completedPoints: null,
        percentage: null,
        knownTotalPoints: 2,
        knownCompletedPoints: 0,
        includedLeafIds: ["DONE-NO-POINTS", "FUTURE-WITH-POINTS"],
        cancelledLeafIds: [],
        missingWeightIds: ["DONE-NO-POINTS"],
        scopeConflictIds: [],
      },
      openQuestions: [],
    },
    history: [
      historyEntry(1, "2026-01-01T00:00:00.000Z", [
        { op: "project.initialize" },
      ]),
      historyEntry(2, "2026-01-02T00:00:00.000Z", [
        { op: "node.add", id: "DONE-NO-POINTS", state: "planned" },
        { op: "node.add", id: "FUTURE-WITH-POINTS", state: "planned" },
      ]),
      historyEntry(3, "2026-01-03T00:00:00.000Z", [
        { op: "node.update", id: "DONE-NO-POINTS", patch: { state: "done" } },
      ]),
    ],
    workloads: [
      workload("DONE-NO-POINTS", null),
      workload("FUTURE-WITH-POINTS", 2),
    ],
  };
  const unavailable = buildSchedule({
    ...noValidDonePoints,
    generatedAt: "2026-01-04T00:00:00.000Z",
    pointsPerDay: null,
  });
  assert.equal(unavailable.velocity.pointsPerDay, null);
  assert.equal(unavailable.velocity.source, "unavailable");
  assert.equal(byId(unavailable, "FUTURE-WITH-POINTS").unscheduledReason, "no_velocity");
  const unavailableText = visibleText(
    renderGanttHtml(unavailable, { generatedAt: "2026-01-04T00:00:00.000Z" }),
  );
  assert.match(unavailableText, /速度 无法得出/u);
  assert.match(unavailableText, /已有完成叶子，但它们都没有有效确认点数/u);
});

test("schedule builders reject incomplete history, mismatched workloads, excessive precision, and unknown roots", () => {
  const input = complexInput();
  assert.throws(
    () =>
      buildSchedule({
        ...input,
        history: input.history.slice(1),
        generatedAt: GENERATED_AT,
        pointsPerDay: null,
      }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  const mismatched = structuredClone(input.workloads);
  mismatched.find((entry) => entry.nodeId === "PLAN").effectivePoints = 3;
  assert.throws(
    () =>
      buildSchedule({
        ...input,
        workloads: mismatched,
        generatedAt: GENERATED_AT,
        pointsPerDay: null,
      }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () =>
      buildSchedule({
        ...input,
        generatedAt: GENERATED_AT,
        pointsPerDay: 1.2345,
      }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  const schedule = complexSchedule();
  assert.throws(
    () =>
      selectScheduleRoot(schedule, {
        rootId: "MISSING",
        progress: schedule.progress,
      }),
    (error) => error?.code === "NOT_FOUND",
  );
});

test("rendered Gantt HTML is deterministic, text-equivalent, escaped, isolated, and hash-CSP protected", () => {
  const schedule = complexSchedule();
  schedule.project.name = "Hostile </script><img> \u0000 \ud800 \u202e";
  byId(schedule, "PLAN").title = "Plan </style><svg data-bad=bad> \u0001 \udfff \u202e";
  const first = renderGanttHtml(schedule, { generatedAt: GENERATED_AT });
  const second = renderGanttHtml(schedule, { generatedAt: GENERATED_AT });
  assert.equal(first, second);
  assert.match(first, /<!-- pm-skill:gantt-html v1 -->/u);
  assert.match(first, /<html\b[^>]*lang="zh-CN"/u);
  assert.equal(first.includes("</script><img>"), false);
  assert.equal(first.includes("<svg data-bad=bad>"), false);
  assert.equal(first.includes("\u0000"), false);
  assert.ok(first.includes("\ufffd"));
  assert.ok(first.includes("\u202e"));
  assert.match(first, /<bdi>[^<]*\u202e[^<]*<\/bdi>/u);
  assert.equal(first.includes("unsafe-inline"), false);
  assert.equal(/\sstyle\s*=/.test(first), false);
  assert.equal(/\son[a-z-]+\s*=/iu.test(first), false);
  assert.equal(first.includes("<form"), false);

  const style = first.match(/<style>([\s\S]*?)<\/style>/u)[1];
  const script = first.match(/<script>([\s\S]*?)<\/script>/u)[1];
  const styleHash = createHash("sha256").update(style, "utf8").digest("base64");
  const scriptHash = createHash("sha256").update(script, "utf8").digest("base64");
  assert.ok(first.includes(`style-src 'sha256-${styleHash}'`));
  assert.ok(first.includes(`script-src 'sha256-${scriptHash}'`));
  assert.equal(script.includes("innerHTML"), false);
  assert.equal(script.includes("eval("), false);
  assert.equal(script.includes("fetch("), false);
  assert.equal(script.includes("localStorage"), false);
  assert.match(style, /@media \(max-width: 560px\)/u);
  assert.match(style, /@media print/u);
  assert.match(style, /details::details-content/u);
  assert.match(style, /\.date-text\s*\{[\s\S]*?white-space:\s*nowrap/u);
  assert.match(style, /\.today-overlay\s*\{[\s\S]*?height:\s*calc\(100% - 48px\)/u);
  assert.match(first, /aria-live="polite"/u);
  assert.equal((first.match(/<line class="today-line"/gu) ?? []).length, 2);
  for (const timeline of first.match(/<svg class="timeline"[\s\S]*?<\/svg>/gu) ?? []) {
    assert.equal(timeline.includes("today-line"), false);
  }

  const text = visibleText(first);
  assert.match(text, /0\.8 点\/天/u);
  assert.match(text, /自动公式/u);
  assert.match(text, /登记时间，可能晚于实际工作/u);
  assert.match(text, /串行估算，未考虑依赖、并行和休息日/u);
  assert.match(text, /开始：2026-01-02 UTC（实际） · 结束：2026-01-05 UTC（实际）/u);
  assert.match(text, /开始：未知 · 结束：2026-01-06 UTC（实际）/u);
  assert.match(text, /受阻 1 · 已取消 1 · 无法估算 0/u);
  assert.match(first, /class="bar-actual"/u);
  assert.match(first, /class="bar-estimated"/u);
  assert.match(first, /class="completion-diamond"/u);
  assert.match(text, /完整 UTC 时间：开始 2026-01-02T00:00:00\.000Z/u);
});

test("desktop date rows de-duplicate matching kinds and same-day dates while retaining exact UTC text", () => {
  const html = renderGanttHtml(complexSchedule(24), { generatedAt: GENERATED_AT });

  const actual = compactDateText(html, "DONE-ROUND");
  assert.equal(actual, "2026-01-02 → 2026-01-05 UTC（实际）");
  assert.equal(occurrences(actual, "实际"), 1);

  const sameDayEstimate = compactDateText(html, "PLAN");
  assert.equal(sameDayEstimate, "2026-01-11 UTC · 02:00 → 07:00（估算）");
  assert.equal(occurrences(sameDayEstimate, "2026-01-11"), 1);
  assert.equal(occurrences(sameDayEstimate, "估算"), 1);

  const mixed = compactDateText(html, "ACTIVE");
  assert.equal(mixed, "2026-01-07（实际） → 2026-01-11 UTC（估算）");
  assert.equal(occurrences(mixed, "实际"), 1);
  assert.equal(occurrences(mixed, "估算"), 1);

  assert.match(html, /完整 UTC 时间：开始 2026-01-11T02:00:00\.000Z（估算）；结束 2026-01-11T07:00:00\.000Z（估算）/u);
  assert.equal((html.match(/class="today-overlay"/gu) ?? []).length, 1);
});

test("renderer rejects malformed schedules and a generation time that differs from scheduling time", () => {
  const schedule = complexSchedule();
  assert.throws(
    () => renderGanttHtml({ ...schedule, extra: true }, { generatedAt: GENERATED_AT }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => renderGanttHtml(schedule, { generatedAt: "2026-01-11T00:00:01.000Z" }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  const malformed = structuredClone(schedule);
  malformed.nodes[0].unscheduledDescendants = 999;
  assert.throws(
    () => renderGanttHtml(malformed, { generatedAt: GENERATED_AT }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  const impossibleOverride = structuredClone(schedule);
  impossibleOverride.velocity.pointsPerDay = 0;
  impossibleOverride.velocity.source = "specified";
  assert.throws(
    () => renderGanttHtml(impossibleOverride, { generatedAt: GENERATED_AT }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
});

test("gantt CLI writes exact metadata and mode without changing the synthetic project database", (t) => {
  const project = createCliProject(t);
  const dbPath = projectDatabasePath(project);
  const beforeBytes = readFileSync(dbPath);
  const beforeStore = new ProjectStore(project);
  const before = {
    info: beforeStore.info(),
    tree: beforeStore.tree(),
    history: beforeStore.history(),
    progress: beforeStore.progress(),
  };
  beforeStore.close();

  const result = runCli([
    "gantt",
    "--project",
    project,
    "--points-per-day",
    "2",
    "--continuous",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseLine(result.stdout);
  exactKeys(payload, [
    "out",
    "revision",
    "tasks",
    "estimated",
    "unscheduled",
    "pointsPerDay",
    "calendar",
    "timeZone",
    "bytes",
    "gitIgnored",
  ]);
  assert.equal(payload.out, join(project, ".pm", "gantt.html"));
  assert.equal(payload.revision, 10);
  assert.equal(payload.tasks, 6);
  assert.equal(payload.estimated, 2);
  assert.equal(payload.unscheduled, 2);
  assert.equal(payload.pointsPerDay, 2);
  assert.equal(payload.calendar, "continuous");
  assert.equal(payload.timeZone, "UTC");
  assert.equal(payload.gitIgnored, null);
  const html = readFileSync(payload.out, "utf8");
  assert.equal(payload.bytes, Buffer.byteLength(html));
  assert.ok(html.slice(0, 512).includes(GANTT_MARKER));
  assertPosixMode(statSync(payload.out).mode, 0o600);
  assert.match(html, /CLI Gantt synthetic project/u);
  assert.match(html, /2 点\/天/u);
  assert.deepEqual(readFileSync(dbPath), beforeBytes);

  const afterStore = new ProjectStore(project);
  assert.deepEqual(afterStore.info(), before.info);
  assert.deepEqual(afterStore.tree(), before.tree);
  assert.deepEqual(afterStore.history(), before.history);
  assert.deepEqual(afterStore.progress(), before.progress);
  afterStore.close();
});

test("gantt CLI root scope keeps only the selected subtree and validates points-per-day syntax", (t) => {
  const project = createCliProject(t);
  const output = join(temporaryDirectory(t, "pm-gantt-root-out-"), "branch.html");
  const result = runCli([
    "gantt",
    "--project",
    project,
    "--root",
    "PLAN",
    "--points-per-day",
    "1.25",
    "--continuous",
    "--out",
    output,
  ]);
  assert.equal(result.status, 0, result.stderr);
  const payload = parseLine(result.stdout);
  assert.equal(payload.tasks, 1);
  assert.equal(payload.estimated, 1);
  assert.equal(payload.unscheduled, 0);
  assert.equal(payload.pointsPerDay, 1.25);
  const html = readFileSync(output, "utf8");
  assert.match(html, /CLI PLAN/u);
  assert.equal(html.includes("CLI ACTIVE"), false);
  assert.match(html, /只含所选分支 PLAN/u);

  for (const value of ["0", "-1", ".5", "1.2345", "1000.001", "Infinity", "01"]) {
    assertFailure(
      runCli(["gantt", "--project", project, "--points-per-day", value, "--out", join(temporaryDirectory(t), "bad.html")]),
      "INVALID_ARGUMENT",
    );
  }
  assertFailure(
    runCli(["gantt", "--project", project, "--root", "MISSING", "--out", join(temporaryDirectory(t), "missing.html")]),
    "NOT_FOUND",
  );
});

test("gantt help is side-effect free and command-specific markers prevent cross-page overwrite", (t) => {
  const empty = temporaryDirectory(t, "pm-gantt-empty-");
  for (const args of [["--help"], ["help"], ["gantt", "--help"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    const help = parseLine(result.stdout);
    assert.match(help.usage, /html-cli\.js gantt/u);
    assert.ok(help.command.gantt);
  }
  assert.equal(existsSync(join(empty, ".pm")), false);
  assertFailure(runCli(["gantt", "--project", empty]), "NOT_INITIALIZED");
  assert.equal(existsSync(join(empty, ".pm")), false);

  const project = createCliProject(t);
  const outputRoot = temporaryDirectory(t, "pm-gantt-marker-");
  const output = join(outputRoot, "shared.html");
  writeFileSync(output, `${PLAN_MARKER}\nPLAN-BYTES-MUST-STAY`);
  assertFailure(
    runCli(["gantt", "--project", project, "--out", output]),
    "OUTPUT_EXISTS",
  );
  assert.match(readFileSync(output, "utf8"), /PLAN-BYTES-MUST-STAY/u);

  writeFileSync(output, `${GANTT_MARKER}\nOLD-GANTT-BYTES`);
  chmodSync(output, 0o644);
  const replaced = runCli([
    "gantt",
    "--project",
    project,
    "--points-per-day",
    "2",
    "--continuous",
    "--out",
    output,
  ]);
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.equal(readFileSync(output, "utf8").includes("OLD-GANTT-BYTES"), false);
  assertPosixMode(lstatSync(output).mode, 0o600);
});
