import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { ProjectStore } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCli = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const scheduleCli = fileURLToPath(new URL("../src/schedule-cli.js", import.meta.url));
const htmlCli = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
const generatedAt = "2027-01-04T00:00:00.000Z";
let modulesPromise;

function modules() {
  modulesPromise ??= Promise.all([
    import("../src/gantt-schedule.js"),
    import("../src/gantt-view.js"),
    import("../src/schedule.js"),
  ]).then(([gantt, view, schedule]) => ({
    buildSchedule: gantt.buildSchedule,
    selectScheduleRoot: gantt.selectScheduleRoot,
    renderGanttHtml: view.renderGanttHtml,
    planSchedule: schedule.planSchedule,
  }));
  return modulesPromise;
}

function temporary(t, prefix = "pm-gantt-custom-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function frozenClock(directory, instant, index) {
  const path = join(directory, `clock-${index}.mjs`);
  writeFileSync(path, `const D=Date;class F extends D{constructor(...a){super(...(a.length?a:[${JSON.stringify(instant)}]))}static now(){return D.parse(${JSON.stringify(instant)})}}globalThis.Date=F;\n`);
  return path;
}

function run(path, args, { clock = null, timeout = 30_000 } = {}) {
  const nodeArgs = clock === null ? [path, ...args] : ["--import", pathToFileURL(clock).href, path, ...args];
  return spawnSync(process.execPath, nodeArgs, {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function oneJsonLine(text, label) {
  assert.equal(text.endsWith("\n"), true, `${label}: final newline`);
  assert.equal(text.slice(0, -1).includes("\n"), false, `${label}: one line`);
  return JSON.parse(text);
}

function success(result, label) {
  assert.equal(result.error, undefined, `${label}: ${result.error?.message}`);
  assert.equal(result.signal, null, `${label}: signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr`);
  return oneJsonLine(result.stdout, `${label} stdout`);
}

function failure(result, code, label) {
  assert.equal(result.error, undefined, `${label}: ${result.error?.message}`);
  assert.equal(result.signal, null, `${label}: signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout`);
  const payload = oneJsonLine(result.stderr, `${label} stderr`);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message, "");
  return payload.error.message;
}

function fixture(t, prefix = "pm-gantt-custom-project-") {
  const directory = temporary(t, prefix);
  const project = join(directory, "project");
  mkdirSync(project);
  let clockIndex = 0;
  let fileIndex = 0;
  const at = (instant) => frozenClock(directory, instant, ++clockIndex);
  const initialized = success(run(projectCli, [
    "init", "--project", project, "--name", "Synthetic custom Gantt", "--objective", "Accept T-084",
  ], { clock: at("2027-01-01T00:00:00.000Z") }), "project init");
  const value = { directory, project, revision: initialized.revision, at };
  value.apply = (changes, instant = "2027-01-01T01:00:00.000Z") => {
    const file = join(directory, `batch-${++fileIndex}.json`);
    writeFileSync(file, `${JSON.stringify({
      expectedRevision: value.revision,
      actor: "independent-gantt-custom-acceptance",
      reason: "exercise T-084",
      changes,
    })}\n`);
    value.revision = success(run(projectCli, ["apply", "--project", project, "--file", file], {
      clock: at(instant),
    }), "project apply").revision;
  };
  value.calendarFile = (calendar, name = `calendar-${++fileIndex}.json`) => {
    const path = join(directory, name);
    writeFileSync(path, `${JSON.stringify(calendar)}\n`);
    return path;
  };
  return value;
}

function input() {
  return { op: "input.add", id: "U-CUSTOM", kind: "user", text: "Synthetic custom calendar", source: "acceptance fixture" };
}

function node(id, points = null, overrides = {}) {
  const changes = [{
    op: "node.add", id, title: `Task ${id}`, acceptance: `Accept ${id}`, evidence: `Evidence ${id}`, ...overrides,
  }];
  if (points !== null) changes.push(
    { op: "workload.propose", id: `W-${id}`, nodeId: id, points, rationale: `Estimate ${id}` },
    { op: "workload.confirm", id: `W-${id}`, inputId: "U-CUSTOM" },
  );
  return changes;
}

function owner(nodeId, name) {
  return { op: "owner.set", nodeId, owner: name, inputId: "U-CUSTOM" };
}

function dependency(prerequisiteId, dependentId) {
  return { op: "dependency.add", prerequisiteId, dependentId, inputId: "U-CUSTOM" };
}

const week = {
  mon: [["09:00", "12:00"], ["13:00", "18:00"]],
  tue: [["09:00", "12:00"], ["13:00", "18:00"]],
  wed: [["09:00", "12:00"], ["13:00", "18:00"]],
  thu: [["09:00", "12:00"], ["13:00", "18:00"]],
  fri: [["09:00", "12:00"], ["13:00", "18:00"]],
  sat: [], sun: [],
};

function workCalendar(overrides = {}) {
  return {
    contract: "pm.work-calendar",
    version: 1,
    timeZone: "UTC",
    week: structuredClone(week),
    dates: {},
    owners: {},
    ...overrides,
  };
}

function populate(value) {
  value.apply([
    input(),
    ...node("ROOT", null, { title: "All custom work" }),
    ...node("BRANCH", null, { parentId: "ROOT", title: "Selected branch" }),
    ...node("ACTIVE", 1, { parentId: "ROOT", title: "Active actual-start task" }),
    ...node("PAUSED", 2, { parentId: "BRANCH", title: "Paused and resumed Alice task" }),
    ...node("PARALLEL", 1, { parentId: "ROOT", title: "Parallel Berlin task" }),
    ...node("DEPENDENT", 1, { parentId: "BRANCH", title: "Dependent task" }),
    ...node("DONE", 1, { parentId: "ROOT", title: "Completed actual task" }),
    ...node("BLOCKED", 1, { parentId: "ROOT", title: "Blocked task", state: "blocked" }),
    ...node("CANCELLED", null, { parentId: "ROOT", title: "Cancelled task", state: "cancelled" }),
    owner("ACTIVE", "Carol"), owner("PAUSED", "Alice"), owner("PARALLEL", "Bob"), owner("DEPENDENT", "Alice"),
    dependency("PAUSED", "DEPENDENT"),
  ]);
  value.apply([
    { op: "node.update", id: "ACTIVE", patch: { state: "in_progress" } },
    { op: "node.update", id: "DONE", patch: { state: "in_progress" } },
  ], "2027-01-03T12:00:00.000Z");
  value.apply([
    { op: "node.update", id: "DONE", patch: { state: "done" } },
  ], "2027-01-03T18:00:00.000Z");
}

function calendarFixture() {
  return workCalendar({
    owners: {
      Alice: {
        timeZone: "Asia/Shanghai",
        dates: {
          "2027-01-04": [["09:00", "12:00"], ["13:00", "14:00"]],
          "2027-12-31": [["10:17", "10:19"]],
        },
      },
      Bob: { timeZone: "Europe/Berlin" },
      Carol: { timeZone: "America/New_York" },
    },
  });
}

function readBuildInputs(project) {
  const store = new ProjectStore(project);
  try {
    const snapshot = store.snapshot();
    const history = [];
    let after = 0;
    while (after < snapshot.project.revision) {
      const page = store.history({ after, limit: 50 });
      assert.notEqual(page.length, 0);
      history.push(...page);
      after = page.at(-1).revision;
    }
    const leaves = [];
    const pending = [...snapshot.nodes];
    while (pending.length > 0) {
      const current = pending.pop();
      if (current.children.length === 0) leaves.push(current.id);
      else pending.push(...current.children);
    }
    return { snapshot, history, workloads: leaves.map((id) => store.workload(id)) };
  } finally {
    store.close();
  }
}

function flatten(nodes) {
  const result = [];
  const pending = [...nodes].reverse();
  while (pending.length > 0) {
    const current = pending.pop();
    result.push(current);
    for (let index = current.children.length - 1; index >= 0; index -= 1) pending.push(current.children[index]);
  }
  return result;
}

function byId(entries) {
  return new Map(entries.map((entry) => [entry.id, entry]));
}

function scheduleNodes(schedule) {
  return byId(flatten(schedule.nodes));
}

function visibleText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
    .replace(/<!--[^]*?-->/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&amp;/gu, "&").replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, "\"").replace(/&#39;/gu, "'")
    .replace(/\s+/gu, " ").trim();
}

function assertInvalid(operation, fragment = null) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, "INVALID_ARGUMENT");
    if (fragment !== null) assert.ok(error.message.includes(fragment), error.message);
    return true;
  });
}

function clone(value) {
  return structuredClone(value);
}

function expectedMoment(reportEntry, field) {
  return Date.parse(reportEntry[field]);
}

function pageDates(text, report, ids) {
  for (const id of ids) {
    const task = report.tasks.find((entry) => entry.id === id);
    assert.ok(task, `missing report task ${id}`);
    for (const field of ["start", "end"]) {
      const date = task[field].slice(0, 10);
      assert.ok(text.includes(date), `page missing ${id} ${field} date ${date}`);
    }
  }
}

test("public exports and Gantt help publish custom calendar without widening exports", async () => {
  const [gantt, view, schedule] = await Promise.all([
    import("../src/gantt-schedule.js"), import("../src/gantt-view.js"), import("../src/schedule.js"),
  ]);
  assert.deepEqual(Object.keys(gantt), ["buildSchedule", "selectScheduleRoot"]);
  assert.deepEqual(Object.keys(view), ["renderGanttHtml"]);
  assert.deepEqual(Object.keys(schedule), ["planSchedule"]);
  for (const args of [["--help"], ["gantt", "--help"]]) {
    const text = JSON.stringify(success(run(htmlCli, args), "Gantt help"));
    for (const token of ["gantt", "--project", "--calendar-file", "--out", "--root", "--points-per-day", "--time-zone", "--continuous"]) {
      assert.ok(text.includes(token), `help missing ${token}`);
    }
  }
});

test("buildSchedule consumes the closed full-project calendar report and preserves every leaf rule", async (t) => {
  const value = fixture(t, "pm-gantt-custom-build-");
  populate(value);
  const calendar = calendarFixture();
  const { planSchedule, buildSchedule } = await modules();
  const report = planSchedule(value.project, {
    calendar: "custom", workCalendar: calendar, generatedAt, rootId: null, workers: 3, pointsPerDay: 2,
  });
  const schedule = buildSchedule({
    ...readBuildInputs(value.project), generatedAt, calendar: "custom", calendarSchedule: report,
  });
  assert.deepEqual(Object.keys(schedule).slice(0, 9), [
    "contract", "version", "project", "rootId", "generatedAt", "calendar", "timeZone", "calendarDigest", "progress",
  ]);
  assert.equal(schedule.calendar, "custom");
  assert.equal(schedule.timeZone, report.timeZone);
  assert.equal(schedule.calendarDigest, report.calendarDigest);
  assert.deepEqual(schedule.velocity, {
    pointsPerDay: report.pointsPerDay,
    source: report.velocitySource,
    completedPoints: 1,
    elapsedDays: schedule.velocity.elapsedDays,
  });
  assert.equal(schedule.velocity.source, "explicit");
  assert.equal(Number.isFinite(schedule.velocity.elapsedDays), true);
  const reportTasks = byId(report.tasks);
  const reportUnscheduled = byId(report.unscheduled);
  const nodes = scheduleNodes(schedule);
  for (const id of ["PAUSED", "PARALLEL", "DEPENDENT"]) {
    assert.equal(nodes.get(id).start, expectedMoment(reportTasks.get(id), "start"), `${id} start`);
    assert.equal(nodes.get(id).end, expectedMoment(reportTasks.get(id), "end"), `${id} end`);
    assert.equal(nodes.get(id).startType, "estimated");
    assert.equal(nodes.get(id).endType, "estimated");
  }
  assert.equal(nodes.get("ACTIVE").start, Date.parse("2027-01-03T12:00:00.000Z"));
  assert.equal(nodes.get("ACTIVE").startType, "actual");
  assert.equal(nodes.get("ACTIVE").end, expectedMoment(reportTasks.get("ACTIVE"), "end"));
  assert.equal(nodes.get("ACTIVE").endType, "estimated");
  assert.equal(nodes.get("DONE").start, Date.parse("2027-01-03T12:00:00.000Z"));
  assert.equal(nodes.get("DONE").end, Date.parse("2027-01-03T18:00:00.000Z"));
  assert.equal(nodes.get("BLOCKED").unscheduledReason, "blocked");
  assert.equal(nodes.get("CANCELLED").unscheduledReason, "cancelled");
  assert.equal(reportUnscheduled.has("BLOCKED"), true);
  assert.equal(schedule.forecast.finishAt, Math.max(...report.tasks.map((entry) => Date.parse(entry.end))));
  assert.equal(schedule.forecast.finishAt, Date.parse(report.finishAt));
  for (const value of [schedule.generatedAt, schedule.forecast.finishAt, ...flatten(schedule.nodes).flatMap((entry) => [entry.start, entry.end])]) {
    if (value !== null) assert.equal(Number.isSafeInteger(value), true);
  }
});

test("dependency, two owner zones, parallel work, pause/resume, and actual start equal planSchedule instants", async (t) => {
  const value = fixture(t, "pm-gantt-custom-events-");
  populate(value);
  const { planSchedule, buildSchedule } = await modules();
  const report = planSchedule(value.project, {
    calendar: "custom", workCalendar: calendarFixture(), generatedAt, workers: 3, pointsPerDay: 2,
  });
  const schedule = buildSchedule({ ...readBuildInputs(value.project), generatedAt, calendar: "custom", calendarSchedule: report });
  const tasks = byId(report.tasks);
  const nodes = scheduleNodes(schedule);
  assert.equal(tasks.get("PAUSED").timeZone, "Asia/Shanghai");
  assert.equal(tasks.get("PARALLEL").timeZone, "Europe/Berlin");
  assert.equal(tasks.get("ACTIVE").timeZone, "America/New_York");
  assert.ok(Date.parse(tasks.get("PAUSED").start) < Date.parse(tasks.get("PAUSED").end));
  assert.ok(Date.parse(tasks.get("PARALLEL").start) < Date.parse(tasks.get("PAUSED").end), "owners should overlap");
  assert.ok(Date.parse(tasks.get("DEPENDENT").start) >= Date.parse(tasks.get("PAUSED").end));
  assert.deepEqual(tasks.get("DEPENDENT").waitsFor, ["PAUSED"]);
  assert.equal(nodes.get("DEPENDENT").start, Date.parse(tasks.get("DEPENDENT").start));
  assert.equal(nodes.get("ACTIVE").start, Date.parse("2027-01-03T12:00:00.000Z"));
  assert.equal(nodes.get("ACTIVE").end, Date.parse(tasks.get("ACTIVE").end));
});

test("custom report mismatches and option combinations are rejected; old modes reject reports", async (t) => {
  const value = fixture(t, "pm-gantt-custom-validation-");
  populate(value);
  const { planSchedule, buildSchedule } = await modules();
  const calendarSchedule = planSchedule(value.project, {
    calendar: "custom", workCalendar: calendarFixture(), generatedAt, workers: 3, pointsPerDay: 2,
  });
  const base = { ...readBuildInputs(value.project), generatedAt, calendar: "custom", calendarSchedule };
  assertInvalid(() => buildSchedule({ ...readBuildInputs(value.project), generatedAt, calendar: "custom" }), "calendarSchedule");
  assertInvalid(() => buildSchedule({ ...base, timeZone: "UTC" }), "timeZone");
  assertInvalid(() => buildSchedule({ ...base, pointsPerDay: 2 }), "pointsPerDay");
  for (const [field, replacement, messageFragment] of [
    ["projectId", "other-project", null],
    ["revision", calendarSchedule.revision + 1, null],
    ["generatedAt", "2027-01-04T00:00:00.001Z", "generatedAt"],
    ["rootId", "BRANCH", "rootId"],
  ]) {
    const changed = clone(calendarSchedule);
    changed[field] = replacement;
    assertInvalid(() => buildSchedule({ ...base, calendarSchedule: changed }), messageFragment);
  }
  for (const calendar of [undefined, "workweek", "continuous"]) {
    const input = { ...readBuildInputs(value.project), generatedAt, calendarSchedule };
    if (calendar !== undefined) input.calendar = calendar;
    assertInvalid(() => buildSchedule(input), "calendarSchedule");
  }
});

test("no velocity and no available time propagate report reasons and render contracted Chinese text", async (t) => {
  const value = fixture(t, "pm-gantt-custom-unscheduled-");
  value.apply([input(), ...node("A", 1), ...node("B", 1), dependency("A", "B")]);
  const { planSchedule, buildSchedule, renderGanttHtml } = await modules();
  const inputs = readBuildInputs(value.project);
  const noVelocity = planSchedule(value.project, {
    calendar: "custom", workCalendar: workCalendar(), generatedAt, workers: 1,
  });
  const noVelocitySchedule = buildSchedule({ ...inputs, generatedAt, calendar: "custom", calendarSchedule: noVelocity });
  assert.equal(noVelocitySchedule.velocity.pointsPerDay, null);
  assert.equal(noVelocitySchedule.velocity.source, null);
  assert.deepEqual(flatten(noVelocitySchedule.nodes).filter((entry) => entry.children.length === 0).map(({ id, unscheduledReason }) => ({ id, unscheduledReason })), [
    { id: "A", unscheduledReason: "no_velocity" }, { id: "B", unscheduledReason: "no_velocity" },
  ]);
  assert.match(visibleText(renderGanttHtml(noVelocitySchedule, { generatedAt })), /未指定--points-per-day，无法估算/u);

  const empty = workCalendar({ week: { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] } });
  const unavailable = planSchedule(value.project, {
    calendar: "custom", workCalendar: empty, generatedAt, workers: 1, pointsPerDay: 1,
  });
  const unavailableSchedule = buildSchedule({ ...inputs, generatedAt, calendar: "custom", calendarSchedule: unavailable });
  assert.deepEqual(unavailable.unscheduled.map(({ id, reason }) => ({ id, reason })), [
    { id: "A", reason: "no_available_time" }, { id: "B", reason: "waiting_unscheduled" },
  ]);
  const text = visibleText(renderGanttHtml(unavailableSchedule, { generatedAt }));
  assert.match(text, /日历内400日没有可用时间/u);
  assert.match(text, /等待未排期依赖|依赖.*未排期/u);
});

test("custom page uses only the top-level zone and digest, standard-workday wording, and stays offline and text-safe", async (t) => {
  const value = fixture(t, "pm-gantt-custom-view-");
  populate(value);
  const { planSchedule, buildSchedule, renderGanttHtml } = await modules();
  const report = planSchedule(value.project, {
    calendar: "custom", workCalendar: calendarFixture(), generatedAt, workers: 3, pointsPerDay: 2,
  });
  const schedule = buildSchedule({ ...readBuildInputs(value.project), generatedAt, calendar: "custom", calendarSchedule: report });
  const html = renderGanttHtml(schedule, { generatedAt });
  const text = visibleText(html);
  assert.match(text, /自定义日历/u);
  assert.ok(text.includes(report.timeZone));
  assert.ok(text.includes(report.calendarDigest.slice(0, 12)));
  assert.match(text, /2\s*点\s*[/／]\s*标准工作日/u);
  assert.equal(text.includes("Asia/Shanghai"), false);
  assert.equal(text.includes("Europe/Berlin"), false);
  assert.equal(text.includes("America/New_York"), false);
  assert.equal(text.includes("2027-12-31"), false);
  assert.equal(html.includes("10:17"), false);
  assert.doesNotMatch(html, /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\blocalStorage\b|\bsessionStorage\b/iu);
  assert.doesNotMatch(html, /\b(?:src|href)=["']https?:/iu);
  assert.match(html, /Content-Security-Policy[^>]*default-src(?:\s|&quot;|')+'none'/iu);
});

test("Gantt CLI reuses the calendar plan, reports custom fields, and --root only filters display", async (t) => {
  const value = fixture(t, "pm-gantt-custom-cli-");
  populate(value);
  const calendar = calendarFixture();
  const calendarFile = value.calendarFile(calendar);
  const report = success(run(scheduleCli, [
    "plan", "--project", value.project, "--calendar-file", calendarFile, "--workers", "1", "--points-per-day", "2",
  ], { clock: value.at(generatedAt) }), "schedule CLI");
  const output = join(value.directory, "full.html");
  const payload = success(run(htmlCli, [
    "gantt", "--project", value.project, "--calendar-file", calendarFile, "--points-per-day", "2", "--out", output,
  ], { clock: value.at(generatedAt) }), "custom Gantt CLI");
  assert.deepEqual(Object.keys(payload), [
    "out", "revision", "tasks", "estimated", "unscheduled", "pointsPerDay", "calendar", "timeZone", "calendarDigest", "bytes", "gitIgnored",
  ]);
  assert.equal(payload.calendar, "custom");
  assert.equal(payload.timeZone, report.timeZone);
  assert.equal(payload.calendarDigest, report.calendarDigest);
  assert.equal(payload.pointsPerDay, 2);
  assert.equal(existsSync(output), true);
  const html = readFileSync(output, "utf8");
  assert.equal(payload.bytes, Buffer.byteLength(html));
  pageDates(visibleText(html), report, ["ACTIVE", "PAUSED", "PARALLEL", "DEPENDENT"]);

  const branchOutput = join(value.directory, "branch.html");
  const branch = success(run(htmlCli, [
    "gantt", "--project", value.project, "--calendar-file", calendarFile, "--points-per-day", "2", "--root", "BRANCH", "--out", branchOutput,
  ], { clock: value.at(generatedAt) }), "root custom Gantt CLI");
  assert.equal(branch.calendarDigest, report.calendarDigest);
  const branchText = visibleText(readFileSync(branchOutput, "utf8"));
  assert.ok(branchText.includes("Paused and resumed Alice task"));
  assert.ok(branchText.includes("Dependent task"));
  assert.equal(branchText.includes("Parallel Berlin task"), false);
  assert.equal(branchText.includes("Active actual-start task"), false);

  const noSpeedOutput = join(value.directory, "no-speed.html");
  const noSpeed = success(run(htmlCli, [
    "gantt", "--project", value.project, "--calendar-file", calendarFile, "--out", noSpeedOutput,
  ], { clock: value.at(generatedAt) }), "no-speed custom Gantt CLI");
  assert.equal(noSpeed.pointsPerDay, null);
  assert.match(visibleText(readFileSync(noSpeedOutput, "utf8")), /速度[^。；;]{0,20}未指定|未指定[^。；;]{0,20}标准工作日/u);
});

test("Gantt CLI rejects conflicts and calendar file failures without creating output", (t) => {
  const value = fixture(t, "pm-gantt-custom-cli-errors-");
  const valid = value.calendarFile(calendarFixture(), "valid.json");
  for (const extra of [["--time-zone", "UTC"], ["--continuous"], ["--calendar-file", valid]]) {
    const out = join(value.directory, `conflict-${extra.join("-").replaceAll("/", "_")}.html`);
    failure(run(htmlCli, ["gantt", "--project", value.project, "--calendar-file", valid, ...extra, "--out", out], {
      clock: value.at(generatedAt),
    }), "INVALID_ARGUMENT", `conflict ${extra.join(" ")}`);
    assert.equal(existsSync(out), false);
  }
  const missing = join(value.directory, "missing.json");
  failure(run(htmlCli, ["gantt", "--project", value.project, "--calendar-file", missing], { clock: value.at(generatedAt) }), "INVALID_ARGUMENT", "missing file");
  const malformed = join(value.directory, "malformed.json");
  writeFileSync(malformed, "{SECRET-CALENDAR-CONTENT\n");
  const message = failure(run(htmlCli, ["gantt", "--project", value.project, "--calendar-file", malformed], { clock: value.at(generatedAt) }), "INVALID_ARGUMENT", "malformed file");
  assert.equal(message.includes("SECRET-CALENDAR-CONTENT"), false);
  const oversized = join(value.directory, "oversized.json");
  writeFileSync(oversized, " ".repeat(1024 * 1024 + 1));
  failure(run(htmlCli, ["gantt", "--project", value.project, "--calendar-file", oversized], { clock: value.at(generatedAt) }), "INVALID_ARGUMENT", "oversized file");
});

test("legacy omitted, workweek, and continuous outputs retain their shapes and never gain calendarDigest", async (t) => {
  const value = fixture(t, "pm-gantt-custom-regression-");
  value.apply([input(), ...node("A", 1)]);
  const { buildSchedule } = await modules();
  const inputs = readBuildInputs(value.project);
  const omitted = buildSchedule({ ...inputs, generatedAt, pointsPerDay: 1 });
  assert.deepEqual(Object.keys(omitted), [
    "contract", "version", "project", "rootId", "generatedAt", "progress", "velocity", "forecast", "summary", "nodes",
  ]);
  const continuous = buildSchedule({ ...inputs, generatedAt, pointsPerDay: 1, calendar: "continuous" });
  assert.equal(continuous.calendar, "continuous");
  assert.equal(continuous.timeZone, "UTC");
  assert.equal(Object.hasOwn(continuous, "calendarDigest"), false);
  assert.equal(scheduleNodes(continuous).get("A").start, Date.parse(generatedAt));
  assert.equal(scheduleNodes(continuous).get("A").end, Date.parse("2027-01-05T00:00:00.000Z"));
  const workweek = buildSchedule({ ...inputs, generatedAt, pointsPerDay: 1, calendar: "workweek", timeZone: "UTC" });
  assert.equal(workweek.calendar, "workweek");
  assert.equal(workweek.timeZone, "UTC");
  assert.equal(Object.hasOwn(workweek, "calendarDigest"), false);
  assert.equal(scheduleNodes(workweek).get("A").start, Date.parse("2027-01-04T09:00:00.000Z"));
  assert.equal(scheduleNodes(workweek).get("A").end, Date.parse("2027-01-04T17:00:00.000Z"));
});
