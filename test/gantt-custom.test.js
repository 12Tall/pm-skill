import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildSchedule, selectScheduleRoot } from "../src/gantt-schedule.js";
import { renderGanttHtml } from "../src/gantt-view.js";
import { run as runHtmlCli } from "../src/html-cli.js";
import { ProjectStore } from "../src/project-store.js";
import { planSchedule } from "../src/schedule.js";

const GENERATED_AT = "2027-01-04T00:00:00.000Z";

function temporaryProject(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-gantt-custom-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  mkdirSync(project);
  ProjectStore.initialize(project, { name: "Custom calendar", objective: "Test custom Gantt" });
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: store.info().revision,
      actor: "test",
      reason: "synthetic custom calendar fixture",
      changes: [
        { op: "input.add", id: "U-CUSTOM", kind: "user", text: "custom", source: "synthetic" },
        { op: "node.add", id: "ROOT", title: "Root", category: "capability" },
        { op: "node.add", id: "A", parentId: "ROOT", title: "Task A", acceptance: "A", evidence: "A" },
        { op: "node.add", id: "B", parentId: "ROOT", title: "Task B", acceptance: "B", evidence: "B" },
        { op: "workload.propose", id: "W-A", nodeId: "A", points: 1, rationale: "A" },
        { op: "workload.confirm", id: "W-A", inputId: "U-CUSTOM" },
        { op: "workload.propose", id: "W-B", nodeId: "B", points: 2, rationale: "B" },
        { op: "workload.confirm", id: "W-B", inputId: "U-CUSTOM" },
        { op: "dependency.add", prerequisiteId: "A", dependentId: "B", inputId: "U-CUSTOM" },
      ],
    });
  } finally {
    store.close();
  }
  return { root, project };
}

function calendar() {
  const weekdays = Object.fromEntries(
    ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((day) => [
      day,
      ["sat", "sun"].includes(day) ? [] : [["09:00", "12:00"], ["13:00", "18:00"]],
    ]),
  );
  return {
    contract: "pm.work-calendar",
    version: 1,
    timeZone: "Asia/Shanghai",
    week: weekdays,
    dates: { "2027-01-05": [] },
    owners: {},
  };
}

function ganttInputs(project) {
  const store = new ProjectStore(project);
  try {
    return {
      snapshot: store.snapshot(),
      history: store.history({ limit: 50 }),
      workloads: ["A", "B"].map((id) => store.workload(id)),
    };
  } finally {
    store.close();
  }
}

function node(schedule, id) {
  const pending = [...schedule.nodes];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current.id === id) return current;
    pending.push(...current.children);
  }
  return null;
}

test("custom Gantt documentation distinguishes unspecified custom speed", () => {
  const document = readFileSync(new URL("../docs/gantt-view.md", import.meta.url), "utf8");
  const row = document.split("\n").find((line) => line.startsWith("| `pointsPerDay` |"));
  assert.match(row, /自定义模式.*`null`.*未指定速度/u);
  assert.match(row, /默认.*连续模式.*`0`.*`null`/u);
});

test("custom Gantt uses the closed calendar report without re-estimating", (t) => {
  const { project } = temporaryProject(t);
  const report = planSchedule(project, {
    calendar: "custom",
    workCalendar: calendar(),
    generatedAt: GENERATED_AT,
    pointsPerDay: 1,
    workers: 2,
    rootId: null,
  });
  const schedule = buildSchedule({
    ...ganttInputs(project),
    generatedAt: GENERATED_AT,
    calendar: "custom",
    calendarSchedule: report,
  });

  assert.deepEqual(Object.keys(schedule).slice(5, 8), ["calendar", "timeZone", "calendarDigest"]);
  assert.equal(schedule.calendar, "custom");
  assert.equal(schedule.timeZone, report.timeZone);
  assert.equal(schedule.calendarDigest, report.calendarDigest);
  assert.deepEqual(schedule.velocity, {
    pointsPerDay: 1,
    source: "explicit",
    completedPoints: 0,
    elapsedDays: schedule.velocity.elapsedDays,
  });
  for (const task of report.tasks) {
    assert.equal(node(schedule, task.id).start, Date.parse(task.start));
    assert.equal(node(schedule, task.id).end, Date.parse(task.end));
  }
  assert.equal(schedule.forecast.finishAt, Date.parse(report.finishAt));

  const html = renderGanttHtml(schedule, { generatedAt: GENERATED_AT });
  assert.match(html, /自定义日历/u);
  assert.match(html, new RegExp(report.calendarDigest.slice(0, 12), "u"));
  assert.match(html, /1 点\/标准工作日/u);
  assert.equal(html.includes("2027-01-05"), false);
});

test("custom Gantt rejects mismatched reports and forbidden options", (t) => {
  const { project } = temporaryProject(t);
  const inputs = ganttInputs(project);
  const report = planSchedule(project, {
    calendar: "custom",
    workCalendar: calendar(),
    generatedAt: GENERATED_AT,
    pointsPerDay: 1,
    rootId: null,
  });
  const call = (extra) => buildSchedule({
    ...inputs,
    generatedAt: GENERATED_AT,
    calendar: "custom",
    calendarSchedule: report,
    ...extra,
  });
  assert.throws(() => call({ pointsPerDay: 1 }), (error) => error?.code === "INVALID_ARGUMENT");
  assert.throws(() => call({ timeZone: "UTC" }), (error) => error?.code === "INVALID_ARGUMENT");
  assert.throws(
    () => call({ calendarSchedule: { ...report, revision: report.revision + 1 } }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => buildSchedule({ ...inputs, generatedAt: GENERATED_AT, calendarSchedule: report }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );

  const store = new ProjectStore(project);
  let progress;
  try {
    progress = store.snapshot({ rootId: "A" }).progress;
  } finally {
    store.close();
  }
  const selected = selectScheduleRoot(call({}), {
    rootId: "A",
    progress,
  });
  assert.equal(selected.forecast.finishAt, node(selected, "A").end);
});

test("custom page uses the contracted unscheduled reason text", (t) => {
  const { project } = temporaryProject(t);
  const inputs = ganttInputs(project);
  const noVelocity = planSchedule(project, {
    calendar: "custom",
    workCalendar: calendar(),
    generatedAt: GENERATED_AT,
    rootId: null,
  });
  const noVelocityHtml = renderGanttHtml(
    buildSchedule({
      ...inputs,
      generatedAt: GENERATED_AT,
      calendar: "custom",
      calendarSchedule: noVelocity,
    }),
    { generatedAt: GENERATED_AT },
  );
  assert.match(noVelocityHtml, /未指定--points-per-day，无法估算/u);

  const emptyCalendar = calendar();
  emptyCalendar.week = Object.fromEntries(
    ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((day) => [day, []]),
  );
  emptyCalendar.dates = {};
  const noTime = planSchedule(project, {
    calendar: "custom",
    workCalendar: emptyCalendar,
    generatedAt: GENERATED_AT,
    pointsPerDay: 1,
    rootId: null,
  });
  const noTimeHtml = renderGanttHtml(
    buildSchedule({
      ...inputs,
      generatedAt: GENERATED_AT,
      calendar: "custom",
      calendarSchedule: noTime,
    }),
    { generatedAt: GENERATED_AT },
  );
  assert.match(noTimeHtml, /日历内400日没有可用时间/u);
});

test("html CLI accepts --calendar-file and returns the custom summary", async (t) => {
  const { root, project } = temporaryProject(t);
  const calendarFile = join(root, "calendar.json");
  const out = join(root, "gantt.html");
  writeFileSync(calendarFile, JSON.stringify(calendar()));
  const result = await runHtmlCli([
    "gantt",
    "--project",
    project,
    "--calendar-file",
    calendarFile,
    "--points-per-day",
    "1",
    "--out",
    out,
  ]);
  assert.equal(result.calendar, "custom");
  assert.equal(result.timeZone, "Asia/Shanghai");
  assert.match(result.calendarDigest, /^[0-9a-f]{64}$/u);
  await assert.rejects(
    runHtmlCli(["gantt", "--project", project, "--calendar-file", calendarFile, "--continuous"]),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
});
