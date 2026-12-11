import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { parseWorkCalendar, getUtcIntervals } from "../src/custom-calendar.js";
import { planSchedule } from "../src/schedule.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { validateBatch, validateProject } from "../src/project-validation.js";

const scheduleCli = fileURLToPath(new URL("../src/schedule-cli.js", import.meta.url));
const root = fileURLToPath(new URL("..", import.meta.url));

function temp(t) {
  const directory = mkdtempSync(join(tmpdir(), "pm-custom-calendar-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function project(t) {
  const directory = join(temp(t), "project");
  mkdirSync(directory);
  ProjectStore.initialize(directory, validateProject({ name: "Calendar", objective: "Synthetic" }));
  const db = new DatabaseSync(projectDatabasePath(directory));
  db.prepare("UPDATE pm_project_meta SET created_at = ?, updated_at = ? WHERE id = 1").run("2027-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z");
  db.close();
  return directory;
}

function apply(directory, changes) {
  const store = new ProjectStore(directory);
  try {
    store.apply(validateBatch({ expectedRevision: store.info().revision, actor: "calendar-test", reason: "T-083", changes }));
  } finally { store.close(); }
}

function input() {
  return { op: "input.add", id: "U-CAL", kind: "user", text: "calendar", source: "synthetic" };
}

function task(id, points, extra = {}) {
  return [
    { op: "node.add", id, title: id, acceptance: "ok", evidence: "synthetic", ...extra },
    { op: "workload.propose", id: `W-${id}`, nodeId: id, points, rationale: "synthetic" },
    { op: "workload.confirm", id: `W-${id}`, inputId: "U-CAL" },
  ];
}

function calendar(overrides = {}) {
  return {
    contract: "pm.work-calendar", version: 1, timeZone: "Asia/Shanghai",
    week: {
      mon: [["09:00", "12:00"], ["13:00", "18:00"]],
      tue: [["09:00", "12:00"], ["13:00", "18:00"]],
      wed: [["09:00", "12:00"], ["13:00", "18:00"]],
      thu: [["09:00", "12:00"], ["13:00", "18:00"]],
      fri: [["09:00", "12:00"], ["13:00", "18:00"]], sat: [], sun: [],
    }, ...overrides,
  };
}

function expectCode(code) { return (error) => error?.code === code; }

test("calendar validation is closed and UTC interval conversion rejects ambiguous boundaries", () => {
  const parsed = parseWorkCalendar(calendar());
  assert.deepEqual(getUtcIntervals(parsed, null, "2027-01-04"), [
    [Date.parse("2027-01-04T01:00:00.000Z"), Date.parse("2027-01-04T04:00:00.000Z")],
    [Date.parse("2027-01-04T05:00:00.000Z"), Date.parse("2027-01-04T10:00:00.000Z")],
  ]);
  const historical = parseWorkCalendar(calendar({ timeZone: "UTC" }));
  assert.deepEqual(getUtcIntervals(historical, null, "1972-01-03"), [
    [Date.parse("1972-01-03T09:00:00.000Z"), Date.parse("1972-01-03T12:00:00.000Z")],
    [Date.parse("1972-01-03T13:00:00.000Z"), Date.parse("1972-01-03T18:00:00.000Z")],
  ]);
  assert.throws(() => parseWorkCalendar({ ...calendar(), extra: true }), expectCode("INVALID_ARGUMENT"));
  assert.throws(() => parseWorkCalendar(calendar({ week: { ...calendar().week, mon: [["12:00", "11:00"]] } })), expectCode("INVALID_ARGUMENT"));
  assert.throws(
    () => parseWorkCalendar(calendar({ week: { ...calendar().week, mon: new Array(1) } })),
    (error) => error?.code === "INVALID_ARGUMENT" && error.message.includes("calendar.week.mon[0]"),
  );
  const dst = parseWorkCalendar(calendar({ timeZone: "America/New_York", dates: { "2027-03-14": [["02:30", "03:30"]] } }));
  assert.throws(() => getUtcIntervals(dst, null, "2027-03-14"), expectCode("INVALID_ARGUMENT"));
});

test("legacy invalid calendar values keep their exact error text", (t) => {
  const directory = project(t);
  assert.throws(
    () => planSchedule(directory, { generatedAt: "2027-01-04T00:00:00.000Z", calendar: "other" }),
    (error) => error?.code === "INVALID_ARGUMENT" && error.message === 'calendar must be "workweek" or "continuous"',
  );
});

test("custom scheduling follows lunch, dependencies, holidays, and the closed output", (t) => {
  const directory = project(t);
  apply(directory, [input(), ...task("A", 1), ...task("B", 2), { op: "dependency.add", prerequisiteId: "A", dependentId: "B", inputId: "U-CAL" }]);
  const result = planSchedule(directory, { calendar: "custom", workCalendar: calendar({ dates: { "2027-01-05": [] } }), generatedAt: "2027-01-04T03:00:00.000Z", workers: 1, pointsPerDay: 2 });
  assert.deepEqual(Object.keys(result), ["contract", "version", "projectId", "revision", "rootId", "generatedAt", "calendar", "calendarDigest", "timeZone", "workers", "pointsPerDay", "velocitySource", "finishAt", "tasks", "unscheduled"]);
  assert.equal(result.velocitySource, "explicit");
  assert.deepEqual(result.tasks.map(({ id, start, end, workMinutes }) => ({ id, start, end, workMinutes })), [
    { id: "A", start: "2027-01-04T11:00:00.000+08:00", end: "2027-01-04T16:00:00.000+08:00", workMinutes: 240 },
    { id: "B", start: "2027-01-04T16:00:00.000+08:00", end: "2027-01-06T16:00:00.000+08:00", workMinutes: 480 },
  ]);
});

test("personal calendars run concurrently in their own time zones", (t) => {
  const directory = project(t);
  apply(directory, [input(), ...task("A", 1), ...task("B", 1), { op: "owner.set", nodeId: "A", owner: "Shanghai", inputId: "U-CAL" }, { op: "owner.set", nodeId: "B", owner: "Berlin", inputId: "U-CAL" }]);
  const workCalendar = calendar({ owners: { Berlin: { timeZone: "Europe/Berlin" } } });
  const result = planSchedule(directory, { calendar: "custom", workCalendar, generatedAt: "2027-01-04T00:00:00.000Z", workers: 2, pointsPerDay: 2 });
  assert.deepEqual(result.tasks.map(({ id, timeZone, start }) => ({ id, timeZone, start })), [
    { id: "A", timeZone: "Asia/Shanghai", start: "2027-01-04T09:00:00.000+08:00" },
    { id: "B", timeZone: "Europe/Berlin", start: "2027-01-04T09:00:00.000+01:00" },
  ]);
});

test("one owner cannot start multiple tasks at the same time", (t) => {
  const directory = project(t);
  apply(directory, [
    input(), ...task("A", 1), ...task("B", 1),
    { op: "owner.set", nodeId: "A", owner: "Alice", inputId: "U-CAL" },
    { op: "owner.set", nodeId: "B", owner: "Alice", inputId: "U-CAL" },
  ]);
  const week = Object.fromEntries(["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((day) => [day, [["09:00", "17:00"]]]));
  const result = planSchedule(directory, {
    calendar: "custom", workCalendar: calendar({ timeZone: "UTC", week }),
    generatedAt: "2027-01-04T09:00:00.000Z", workers: 2, pointsPerDay: 2,
  });
  assert.deepEqual(result.tasks.map(({ id, start, end }) => [id, start.slice(11, 16), end.slice(11, 16)]), [
    ["A", "09:00", "13:00"], ["B", "13:00", "17:00"],
  ]);
});

test("adjacent intervals do not allow a running task to be preempted", (t) => {
  const directory = project(t);
  apply(directory, [
    input(), ...task("A", 1), ...task("B", 1),
    { op: "owner.set", nodeId: "A", owner: "Alice", inputId: "U-CAL" },
    { op: "owner.set", nodeId: "B", owner: "Bob", inputId: "U-CAL" },
  ]);
  const week = (mon) => ({ mon, tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] });
  const result = planSchedule(directory, {
    calendar: "custom",
    workCalendar: calendar({
      timeZone: "UTC",
      week: week([["09:00", "12:00"], ["12:00", "18:00"]]),
      owners: { Alice: { week: week([["09:00", "10:00"], ["12:00", "18:00"]]) } },
    }),
    generatedAt: "2027-01-04T09:00:00.000Z", workers: 1, pointsPerDay: 2,
  });
  assert.deepEqual(result.tasks.map(({ id, start, end }) => [id, start.slice(11, 16), end.slice(11, 16)]), [
    ["A", "09:00", "17:00"], ["B", "10:00", "14:00"],
  ]);
});

test("missing velocity and empty calendars use the contracted reasons", (t) => {
  const directory = project(t);
  apply(directory, [input(), ...task("A", 1)]);
  const noVelocity = planSchedule(directory, { calendar: "custom", workCalendar: calendar(), generatedAt: "2027-01-04T00:00:00.000Z" });
  assert.equal(noVelocity.velocitySource, null);
  assert.equal(noVelocity.unscheduled[0].reason, "no_velocity");
  const emptyWeek = Object.fromEntries(["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((day) => [day, []]));
  const noTime = planSchedule(directory, { calendar: "custom", workCalendar: calendar({ week: emptyWeek }), generatedAt: "2027-01-04T00:00:00.000Z", pointsPerDay: 1 });
  assert.equal(noTime.unscheduled[0].reason, "no_available_time");
});

test("calendar digest is stable and CLI reads an explicit calendar file", (t) => {
  const directory = project(t);
  apply(directory, [input(), ...task("A", 1)]);
  const first = planSchedule(directory, { calendar: "custom", workCalendar: calendar(), generatedAt: "2027-01-04T00:00:00.000Z", pointsPerDay: 1 });
  const reordered = { week: calendar().week, timeZone: "Asia/Shanghai", version: 1, contract: "pm.work-calendar", owners: {}, dates: {} };
  const second = planSchedule(directory, { calendar: "custom", workCalendar: reordered, generatedAt: "2027-01-04T00:00:00.000Z", pointsPerDay: 1 });
  assert.equal(first.calendarDigest, second.calendarDigest);
  const file = join(temp(t), "calendar.json");
  writeFileSync(file, JSON.stringify(calendar()));
  const clock = join(temp(t), "clock.mjs");
  writeFileSync(clock, "const D=Date;globalThis.Date=class extends D{constructor(...a){super(...(a.length?a:['2027-01-04T00:00:00.000Z']))}static now(){return D.parse('2027-01-04T00:00:00.000Z')}};");
  const cli = spawnSync(process.execPath, ["--import", pathToFileURL(clock).href, scheduleCli, "plan", "--project", directory, "--calendar-file", file, "--points-per-day", "1"], { cwd: root, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).calendar, "custom");
});
