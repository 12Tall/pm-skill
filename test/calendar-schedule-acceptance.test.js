import assert from "node:assert/strict";
import { UNREADABLE_SKIP } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const projectCli = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const scheduleCli = fileURLToPath(new URL("../src/schedule-cli.js", import.meta.url));
const scheduleUrl = new URL("../src/schedule.js", import.meta.url).href;
let schedulePromise;

function scheduleApi() {
  schedulePromise ??= import(scheduleUrl);
  return schedulePromise;
}

function temp(t, prefix = "pm-calendar-acceptance-") {
  const path = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 5 }));
  return path;
}

function clockFile(directory, instant, index) {
  const path = join(directory, `clock-${index}.mjs`);
  writeFileSync(path, `const D=Date;class F extends D{constructor(...a){super(...(a.length?a:[${JSON.stringify(instant)}]))}static now(){return D.parse(${JSON.stringify(instant)})}}globalThis.Date=F;\n`);
  return path;
}

function run(path, args, { clock = null, timeout = 30_000 } = {}) {
  const nodeArgs = clock === null ? [path, ...args] : ["--import", pathToFileURL(clock).href, path, ...args];
  return spawnSync(process.execPath, nodeArgs, {
    cwd: root,
    encoding: "utf8",
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function jsonLine(text, label) {
  assert.equal(text.endsWith("\n"), true, `${label}: final newline`);
  assert.equal(text.slice(0, -1).includes("\n"), false, `${label}: one line`);
  return JSON.parse(text);
}

function success(result, label) {
  assert.equal(result.error, undefined, `${label}: ${result.error?.message}`);
  assert.equal(result.signal, null, `${label}: signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr`);
  return jsonLine(result.stdout, `${label} stdout`);
}

function failure(result, code, label) {
  assert.equal(result.error, undefined, `${label}: ${result.error?.message}`);
  assert.equal(result.signal, null, `${label}: signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout`);
  const payload = jsonLine(result.stderr, `${label} stderr`);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message, "");
  return payload.error.message;
}

function project(t, prefix = "pm-calendar-project-") {
  const directory = temp(t, prefix);
  const path = join(directory, "project");
  mkdirSync(path);
  let clockIndex = 0;
  let fileIndex = 0;
  const at = (instant) => clockFile(directory, instant, ++clockIndex);
  const initialized = success(
    run(projectCli, ["init", "--project", path, "--name", "Synthetic calendar", "--objective", "Test T-083"], {
      clock: at("2027-01-01T00:00:00.000Z"),
    }),
    "project init",
  );
  const fixture = { directory, path, revision: initialized.revision, at };
  fixture.apply = (changes) => {
    const file = join(directory, `batch-${++fileIndex}.json`);
    writeFileSync(file, `${JSON.stringify({
      expectedRevision: fixture.revision,
      actor: "independent-calendar-acceptance",
      reason: "exercise T-083",
      changes,
    })}\n`);
    const result = success(
      run(projectCli, ["apply", "--project", path, "--file", file], {
        clock: at("2027-01-01T01:00:00.000Z"),
      }),
      "project apply",
    );
    fixture.revision = result.revision;
  };
  fixture.calendarFile = (calendar, name = `calendar-${++fileIndex}.json`) => {
    const file = join(directory, name);
    writeFileSync(file, `${JSON.stringify(calendar)}\n`);
    return file;
  };
  return fixture;
}

function input() {
  return { op: "input.add", id: "U-CALENDAR", kind: "user", text: "Synthetic T-083 source", source: "acceptance fixture" };
}

function node(id, points = null, overrides = {}) {
  const changes = [{
    op: "node.add",
    id,
    title: `Task ${id}`,
    acceptance: `Accept ${id}`,
    evidence: `Evidence ${id}`,
    ...overrides,
  }];
  if (points !== null) {
    changes.push(
      { op: "workload.propose", id: `W-${id}`, nodeId: id, points, rationale: `Estimate ${id}` },
      { op: "workload.confirm", id: `W-${id}`, inputId: "U-CALENDAR" },
    );
  }
  return changes;
}

function owner(nodeId, value) {
  return { op: "owner.set", nodeId, owner: value, inputId: "U-CALENDAR" };
}

function dependency(prerequisiteId, dependentId) {
  return { op: "dependency.add", prerequisiteId, dependentId, inputId: "U-CALENDAR" };
}

const weekdays = {
  mon: [["09:00", "12:00"], ["13:00", "18:00"]],
  tue: [["09:00", "12:00"], ["13:00", "18:00"]],
  wed: [["09:00", "12:00"], ["13:00", "18:00"]],
  thu: [["09:00", "12:00"], ["13:00", "18:00"]],
  fri: [["09:00", "12:00"], ["13:00", "18:00"]],
  sat: [],
  sun: [],
};

function calendar(overrides = {}) {
  return {
    contract: "pm.work-calendar",
    version: 1,
    timeZone: "Asia/Shanghai",
    week: structuredClone(weekdays),
    dates: {},
    owners: {},
    ...overrides,
  };
}

function compareCodePoints(left, right) {
  const a = [...left].map((part) => part.codePointAt(0));
  const b = [...right].map((part) => part.codePointAt(0));
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return a.length - b.length;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort(compareCodePoints).map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  const normalized = {
    ...value,
    dates: value.dates ?? {},
    owners: value.owners ?? {},
  };
  return createHash("sha256").update(canonical(normalized)).digest("hex");
}

function apiError(operation, path = null) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, "INVALID_ARGUMENT");
    if (path !== null) assert.match(error.message, new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    return true;
  });
}

function customOptions(workCalendar, overrides = {}) {
  return {
    calendar: "custom",
    workCalendar,
    generatedAt: "2027-01-04T00:00:00.000Z",
    workers: 1,
    pointsPerDay: 1,
    ...overrides,
  };
}

function byId(entries) {
  return new Map(entries.map((entry) => [entry.id, entry]));
}

test("public API and help expose custom calendar without widening module exports", async () => {
  const module = await scheduleApi();
  assert.deepEqual(Object.keys(module), ["planSchedule"]);
  for (const args of [["--help"], ["plan", "--help"]]) {
    const text = JSON.stringify(success(run(scheduleCli, args), "schedule help"));
    for (const token of ["plan", "--project", "--calendar-file", "--root", "--workers", "--points-per-day", "--continuous", "--time-zone"]) {
      assert.ok(text.includes(token), `help missing ${token}`);
    }
  }
});

test("the four published examples, lunch, output closure, formula, and CLI/API equality", async (t) => {
  const fixture = project(t, "pm-calendar-examples-");
  fixture.apply([input(), ...node("A", 1), ...node("B", 2), dependency("A", "B")]);
  const workCalendar = calendar();
  const { planSchedule } = await scheduleApi();
  const report = planSchedule(fixture.path, customOptions(workCalendar));
  assert.deepEqual(Object.keys(report), [
    "contract", "version", "projectId", "revision", "rootId", "generatedAt", "calendar", "calendarDigest", "timeZone", "workers", "pointsPerDay", "velocitySource", "finishAt", "tasks", "unscheduled",
  ]);
  assert.equal(report.contract, "pm.calendar-schedule");
  assert.equal(report.version, 1);
  assert.equal(report.calendar, "custom");
  assert.equal(report.calendarDigest, digest(workCalendar));
  assert.equal(report.timeZone, "Asia/Shanghai");
  assert.equal(report.velocitySource, "explicit");
  assert.deepEqual(report.unscheduled, []);
  assert.deepEqual(report.tasks.map(({ id, start, end, workMinutes }) => ({ id, start, end, workMinutes })), [
    { id: "A", start: "2027-01-04T09:00:00.000+08:00", end: "2027-01-04T18:00:00.000+08:00", workMinutes: 480 },
    { id: "B", start: "2027-01-05T09:00:00.000+08:00", end: "2027-01-06T18:00:00.000+08:00", workMinutes: 960 },
  ]);
  const half = planSchedule(fixture.path, customOptions(workCalendar, {
    rootId: "A",
    generatedAt: "2027-01-04T03:00:00.000Z",
    pointsPerDay: 2,
  }));
  assert.equal(half.tasks[0].start, "2027-01-04T11:00:00.000+08:00");
  assert.equal(half.tasks[0].end, "2027-01-04T16:00:00.000+08:00");
  assert.equal(half.tasks[0].workMinutes, 240);

  const file = fixture.calendarFile(workCalendar);
  const cli = success(run(scheduleCli, [
    "plan", "--project", fixture.path, "--calendar-file", file, "--workers", "1", "--points-per-day", "1",
  ], { clock: fixture.at("2027-01-04T00:00:00.000Z") }), "custom CLI");
  assert.deepEqual(cli, report);
});

test("date and owner override priority covers holiday, weekend makeup day, half-day leave, inheritance, and 24:00", async (t) => {
  const fixture = project(t, "pm-calendar-overrides-");
  fixture.apply([
    input(),
    ...node("A", 1), ...node("B", 1), ...node("C", 1),
    owner("A", "Alice"), owner("B", "Alice"), owner("C", "Alice"),
  ]);
  const workCalendar = calendar({
    dates: {
      "2027-01-04": [],
      "2027-01-09": [["09:00", "18:00"]],
      "2027-01-11": [["09:00", "18:00"]],
    },
    owners: {
      Alice: {
        week: structuredClone(weekdays),
        dates: { "2027-01-11": [["13:00", "17:00"]] },
      },
    },
  });
  const { planSchedule } = await scheduleApi();
  const result = planSchedule(fixture.path, customOptions(workCalendar));
  assert.deepEqual(result.tasks.map(({ id, start, end }) => ({ id, start, end })), [
    { id: "A", start: "2027-01-05T09:00:00.000+08:00", end: "2027-01-05T18:00:00.000+08:00" },
    { id: "B", start: "2027-01-06T09:00:00.000+08:00", end: "2027-01-06T18:00:00.000+08:00" },
    { id: "C", start: "2027-01-07T09:00:00.000+08:00", end: "2027-01-07T18:00:00.000+08:00" },
  ]);

  const weekend = planSchedule(fixture.path, customOptions(workCalendar, {
    rootId: "A",
    generatedAt: "2027-01-08T10:00:00.000Z",
  }));
  assert.equal(weekend.tasks[0].start, "2027-01-09T09:00:00.000+08:00");
  assert.equal(weekend.tasks[0].end, "2027-01-09T17:00:00.000+08:00");

  const halfDay = planSchedule(fixture.path, customOptions(workCalendar, {
    rootId: "A",
    generatedAt: "2027-01-11T00:00:00.000Z",
  }));
  assert.equal(halfDay.tasks[0].start, "2027-01-11T13:00:00.000+08:00");
  assert.equal(halfDay.tasks[0].end, "2027-01-12T14:00:00.000+08:00");

  const late = calendar({ timeZone: "UTC", week: {
    mon: [["16:00", "24:00"]], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [],
  } });
  const midnight = planSchedule(fixture.path, customOptions(late, { rootId: "A", generatedAt: "2027-01-04T15:00:00.000Z" }));
  assert.equal(midnight.tasks[0].end, "2027-01-05T00:00:00.000+00:00");
});

test("two owners in different time zones run concurrently and owner timezone is reported", async (t) => {
  const fixture = project(t, "pm-calendar-zones-");
  fixture.apply([input(), ...node("A", 1), ...node("B", 1), owner("A", "Shanghai"), owner("B", "Berlin")]);
  const workCalendar = calendar({
    week: { mon: [["09:00", "17:00"]], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] },
    owners: { Berlin: { timeZone: "Europe/Berlin" } },
  });
  const { planSchedule } = await scheduleApi();
  const result = planSchedule(fixture.path, customOptions(workCalendar, { workers: 2 }));
  const tasks = byId(result.tasks);
  assert.deepEqual({ start: tasks.get("A").start, end: tasks.get("A").end, timeZone: tasks.get("A").timeZone }, {
    start: "2027-01-04T09:00:00.000+08:00", end: "2027-01-04T17:00:00.000+08:00", timeZone: "Asia/Shanghai",
  });
  assert.deepEqual({ start: tasks.get("B").start, end: tasks.get("B").end, timeZone: tasks.get("B").timeZone }, {
    start: "2027-01-04T09:00:00.000+01:00", end: "2027-01-04T17:00:00.000+01:00", timeZone: "Europe/Berlin",
  });
});

test("dependencies cross local days and inherited owners serialize exactly", async (t) => {
  const fixture = project(t, "pm-calendar-dependencies-");
  fixture.apply([
    input(), ...node("PARENT", null), ...node("A", 1, { parentId: "PARENT" }), ...node("B", 1),
    owner("PARENT", "Alice"), dependency("A", "B"),
  ]);
  const { planSchedule } = await scheduleApi();
  const result = planSchedule(fixture.path, customOptions(calendar(), { generatedAt: "2027-01-04T07:00:00.000Z" }));
  assert.deepEqual(result.tasks.map(({ id, owner: taskOwner, start, end, waitsFor }) => ({ id, owner: taskOwner, start, end, waitsFor })), [
    { id: "A", owner: "Alice", start: "2027-01-04T15:00:00.000+08:00", end: "2027-01-05T15:00:00.000+08:00", waitsFor: [] },
    { id: "B", owner: null, start: "2027-01-05T15:00:00.000+08:00", end: "2027-01-06T15:00:00.000+08:00", waitsFor: ["A"] },
  ]);
});

test("paused tasks release a slot, running work is not preempted, and started work resumes before new work", async (t) => {
  const fixture = project(t, "pm-calendar-events-");
  fixture.apply([
    input(), ...node("A", 1, { state: "in_progress" }), ...node("B", 1), ...node("C", 1),
    owner("A", "Alice"), owner("B", "Bob"), owner("C", "Carol"),
  ]);
  const workCalendar = calendar({
    timeZone: "UTC",
    week: { mon: [["09:00", "12:00"], ["13:00", "18:00"]], tue: [["09:00", "18:00"]], wed: [], thu: [], fri: [], sat: [], sun: [] },
    owners: {
      Bob: { week: { mon: [["12:00", "14:00"]], tue: [["09:00", "18:00"]], wed: [], thu: [], fri: [], sat: [], sun: [] } },
    },
  });
  const { planSchedule } = await scheduleApi();
  const result = planSchedule(fixture.path, customOptions(workCalendar, {
    generatedAt: "2027-01-04T11:00:00.000Z", pointsPerDay: 2,
  }));
  assert.deepEqual(result.tasks.map(({ id, start, end }) => ({ id, start, end })), [
    { id: "A", start: "2027-01-04T11:00:00.000+00:00", end: "2027-01-04T17:00:00.000+00:00" },
    { id: "B", start: "2027-01-04T12:00:00.000+00:00", end: "2027-01-05T11:00:00.000+00:00" },
    { id: "C", start: "2027-01-04T17:00:00.000+00:00", end: "2027-01-05T14:00:00.000+00:00" },
  ]);
});

test("missing velocity, empty calendars, and dependent propagation use contracted reasons", async (t) => {
  const fixture = project(t, "pm-calendar-unscheduled-");
  fixture.apply([input(), ...node("A", 1), ...node("B", 1), dependency("A", "B")]);
  const { planSchedule } = await scheduleApi();
  const noVelocity = planSchedule(fixture.path, customOptions(calendar(), { pointsPerDay: null }));
  assert.equal(noVelocity.pointsPerDay, null);
  assert.equal(noVelocity.velocitySource, null);
  assert.deepEqual(noVelocity.unscheduled.map(({ id, reason }) => ({ id, reason })), [
    { id: "A", reason: "no_velocity" }, { id: "B", reason: "no_velocity" },
  ]);

  const empty = calendar({ week: { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] } });
  const unavailable = planSchedule(fixture.path, customOptions(empty));
  assert.deepEqual(unavailable.unscheduled.map(({ id, reason }) => ({ id, reason })), [
    { id: "A", reason: "no_available_time" }, { id: "B", reason: "waiting_unscheduled" },
  ]);
});

test("nonexistent and repeated DST boundaries reject the entire schedule with identity, date, and boundary", async (t) => {
  const fixture = project(t, "pm-calendar-dst-");
  fixture.apply([input(), ...node("A", 1), owner("A", "New York")]);
  const { planSchedule } = await scheduleApi();
  for (const [date, interval, boundary] of [
    ["2027-03-14", [["02:30", "03:30"]], "02:30"],
    ["2027-11-07", [["01:30", "02:30"]], "01:30"],
  ]) {
    const workCalendar = calendar({ owners: { "New York": { timeZone: "America/New_York", dates: { [date]: interval } } } });
    assert.throws(() => planSchedule(fixture.path, customOptions(workCalendar, {
      generatedAt: `${date}T00:00:00.000Z`,
    })), (error) => {
      assert.equal(error?.code, "INVALID_ARGUMENT");
      assert.ok(error.message.includes("New York"));
      assert.ok(error.message.includes(date));
      assert.ok(error.message.includes(boundary));
      return true;
    });
  }
});

test("calendar normalization makes omitted empty maps and reordered keys digest-identical", async (t) => {
  const fixture = project(t, "pm-calendar-digest-");
  fixture.apply([input(), ...node("A", 1)]);
  const first = { contract: "pm.work-calendar", version: 1, timeZone: "UTC", week: { mon: [["09:00", "17:00"]], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] } };
  const second = { owners: {}, dates: {}, week: { sun: [], sat: [], fri: [], thu: [], wed: [], tue: [], mon: [["09:00", "17:00"]] }, timeZone: "UTC", version: 1, contract: "pm.work-calendar" };
  const { planSchedule } = await scheduleApi();
  const a = planSchedule(fixture.path, customOptions(first));
  const b = planSchedule(fixture.path, customOptions(second));
  assert.equal(a.calendarDigest, b.calendarDigest);
  assert.equal(a.calendarDigest, digest(first));
  assert.deepEqual(a, b);
});

test("API validates the closed calendar schema, ranges, ordering, dates, zones, owners, and option combinations", async (t) => {
  const fixture = project(t, "pm-calendar-validation-");
  const { planSchedule } = await scheduleApi();
  const invoke = (workCalendar, options = {}) => () => planSchedule(fixture.path, customOptions(workCalendar, options));
  const cases = [
    [{ ...calendar(), extra: true }, "calendar.extra"],
    [{ ...calendar(), contract: "other" }, "contract"],
    [{ ...calendar(), version: 2 }, "version"],
    [{ ...calendar(), timeZone: "Not/A_Zone" }, "timeZone"],
    [{ ...calendar(), timeZone: "+01:00" }, "timeZone"],
    [{ ...calendar(), week: { ...weekdays, holiday: [] } }, "week"],
    [{ ...calendar(), week: { ...weekdays, mon: [["09:00", "09:00"]] } }, "week.mon[0]"],
    [{ ...calendar(), week: { ...weekdays, mon: [["09:00", "12:00"], ["11:59", "13:00"]] } }, "week.mon[1]"],
    [{ ...calendar(), week: { ...weekdays, mon: [["13:00", "14:00"], ["09:00", "12:00"]] } }, "week.mon[1]"],
    [{ ...calendar(), week: { ...weekdays, mon: [["24:00", "24:00"]] } }, "week.mon[0]"],
    [{ ...calendar(), dates: { "2027-02-30": [] } }, "dates.2027-02-30"],
    [{ ...calendar(), dates: { "1972-12-31": [] } }, "dates.1972-12-31"],
    [{ ...calendar(), owners: { "": {} } }, "owners"],
    [{ ...calendar(), owners: { ["x".repeat(201)]: {} } }, "owners"],
    [{ ...calendar(), owners: { Alice: { extra: true } } }, "owners.Alice"],
    [{ ...calendar(), owners: { Alice: { week: { mon: [] } } } }, "owners.Alice.week"],
  ];
  for (const [value, path] of cases) apiError(invoke(value), path);

  const tooManyIntervals = Array.from({ length: 25 }, (_, index) => [`${String(index % 24).padStart(2, "0")}:00`, `${String((index % 24) + 1).padStart(2, "0")}:00`]);
  apiError(invoke({ ...calendar(), week: { ...weekdays, mon: tooManyIntervals } }), "week.mon");
  apiError(invoke(calendar(), { timeZone: "UTC" }), "timeZone");
  apiError(() => planSchedule(fixture.path, { calendar: "workweek", workCalendar: calendar(), generatedAt: "2027-01-04T00:00:00.000Z" }), "workCalendar");
  apiError(() => planSchedule(fixture.path, { calendar: "custom", generatedAt: "2027-01-04T00:00:00.000Z" }), "workCalendar");
});

test("large date and owner maps enforce their limits", async (t) => {
  const fixture = project(t, "pm-calendar-limits-");
  const { planSchedule } = await scheduleApi();
  const dates = {};
  for (let index = 0; index < 5001; index += 1) {
    const year = 3000 + Math.floor(index / 365);
    const day = index % 365;
    dates[new Date(Date.UTC(year, 0, day + 1)).toISOString().slice(0, 10)] = [];
  }
  apiError(() => planSchedule(fixture.path, customOptions(calendar({ dates }))), "dates");
  const owners = Object.fromEntries(Array.from({ length: 1001 }, (_, index) => [`Owner ${index}`, {}]));
  apiError(() => planSchedule(fixture.path, customOptions(calendar({ owners }))), "owners");
});

test("CLI rejects file errors, malformed/oversized input, and conflicting old options without echoing content", { skip: UNREADABLE_SKIP }, async (t) => {
  const fixture = project(t, "pm-calendar-cli-errors-");
  const generatedAt = fixture.at("2027-01-04T00:00:00.000Z");
  const missing = join(fixture.directory, "missing.json");
  failure(run(scheduleCli, ["plan", "--project", fixture.path, "--calendar-file", missing], { clock: generatedAt }), "INVALID_ARGUMENT", "missing calendar");

  const malformed = join(fixture.directory, "malformed.json");
  writeFileSync(malformed, "{SECRET-CALENDAR-CONTENT\n");
  const malformedMessage = failure(run(scheduleCli, ["plan", "--project", fixture.path, "--calendar-file", malformed], { clock: generatedAt }), "INVALID_ARGUMENT", "malformed calendar");
  assert.equal(malformedMessage.includes("SECRET-CALENDAR-CONTENT"), false);

  const oversized = join(fixture.directory, "oversized.json");
  writeFileSync(oversized, " ".repeat(1024 * 1024 + 1));
  failure(run(scheduleCli, ["plan", "--project", fixture.path, "--calendar-file", oversized], { clock: generatedAt }), "INVALID_ARGUMENT", "oversized calendar");

  const unreadable = fixture.calendarFile(calendar(), "unreadable.json");
  chmodSync(unreadable, 0o000);
  const unreadableResult = run(scheduleCli, ["plan", "--project", fixture.path, "--calendar-file", unreadable], { clock: generatedAt });
  if (process.getuid?.() !== 0) failure(unreadableResult, "INVALID_ARGUMENT", "unreadable calendar");

  const valid = fixture.calendarFile(calendar(), "valid.json");
  for (const extra of [["--continuous"], ["--time-zone", "UTC"], ["--calendar-file", valid]]) {
    failure(run(scheduleCli, ["plan", "--project", fixture.path, "--calendar-file", valid, ...extra], { clock: generatedAt }), "INVALID_ARGUMENT", `calendar conflict ${extra.join(" ")}`);
  }
});

test("empty selection is closed and custom years beyond 9999 are rejected", async (t) => {
  const fixture = project(t, "pm-calendar-empty-");
  const { planSchedule } = await scheduleApi();
  const empty = planSchedule(fixture.path, customOptions(calendar()));
  assert.deepEqual(empty.tasks, []);
  assert.deepEqual(empty.unscheduled, []);
  assert.equal(empty.finishAt, null);
  assert.equal(empty.calendarDigest, digest(calendar()));

  fixture.apply([input(), ...node("A", 8)]);
  apiError(() => planSchedule(fixture.path, customOptions(calendar({ timeZone: "UTC" }), {
    generatedAt: "9999-12-31T00:00:00.000Z", pointsPerDay: 0.001,
  })));
});

test("legacy workweek and continuous reports retain their exact public shapes and values", async (t) => {
  const fixture = project(t, "pm-calendar-regression-");
  fixture.apply([input(), ...node("A", 1)]);
  const { planSchedule } = await scheduleApi();
  const workweek = planSchedule(fixture.path, {
    generatedAt: "2027-01-04T00:00:00.000Z", calendar: "workweek", timeZone: "UTC", workers: 1, pointsPerDay: 1,
  });
  assert.deepEqual(Object.keys(workweek), ["projectId", "revision", "rootId", "generatedAt", "calendar", "timeZone", "workers", "pointsPerDay", "velocitySource", "finishAt", "tasks", "unscheduled"]);
  assert.deepEqual(workweek.tasks.map(({ id, start, end }) => ({ id, start, end })), [
    { id: "A", start: "2027-01-04T09:00:00.000+00:00", end: "2027-01-04T17:00:00.000+00:00" },
  ]);
  assert.equal(workweek.velocitySource, "specified");

  const continuous = planSchedule(fixture.path, {
    generatedAt: "2027-01-04T00:00:00.000Z", calendar: "continuous", workers: 1, pointsPerDay: 1,
  });
  assert.deepEqual(continuous.tasks.map(({ id, start, end }) => ({ id, start, end })), [
    { id: "A", start: "2027-01-04T00:00:00.000Z", end: "2027-01-05T00:00:00.000Z" },
  ]);
  assert.equal(continuous.velocitySource, "specified");
});
