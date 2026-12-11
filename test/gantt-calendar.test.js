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
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildSchedule,
  selectScheduleRoot,
} from "../src/gantt-schedule.js";
import { renderGanttHtml } from "../src/gantt-view.js";
import { planSchedule } from "../src/schedule.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const htmlCliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
const GANTT_MARKER = "<!-- pm-skill:gantt-html v1 -->";

function temporaryDirectory(t, prefix = "pm-gantt-calendar-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
  );
  return directory;
}

function setRevisionTime(project, revision, createdAt) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.prepare(
      "UPDATE pm_project_history SET created_at = ? WHERE revision = ?",
    ).run(createdAt, revision);
    if (revision === 1) {
      db.prepare(
        "UPDATE pm_project_meta SET created_at = ?, updated_at = ? WHERE id = 1",
      ).run(createdAt, createdAt);
    } else {
      db.prepare("UPDATE pm_project_meta SET updated_at = ? WHERE id = 1").run(
        createdAt,
      );
    }
  } finally {
    db.close();
  }
}

function applyAt(project, createdAt, changes) {
  const store = new ProjectStore(project);
  try {
    const result = store.apply({
      expectedRevision: store.info().revision,
      actor: "gantt-calendar-test",
      reason: "exercise the T-075 calendar contract",
      changes,
    });
    setRevisionTime(project, result.revision, createdAt);
    return result.revision;
  } finally {
    store.close();
  }
}

function createProject(t, options = {}) {
  const root = temporaryDirectory(t, options.prefix);
  const project = join(root, "project");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Synthetic Gantt calendar project",
    objective: "Verify local workweek Gantt dates",
  });
  setRevisionTime(
    project,
    1,
    options.createdAt ?? "2026-12-01T00:00:00.000Z",
  );
  applyAt(
    project,
    options.appliedAt ?? "2026-12-01T01:00:00.000Z",
    [
      {
        op: "input.add",
        id: "U-GANTT-CALENDAR",
        kind: "user",
        text: "Synthetic calendar confirmation",
        source: "synthetic T-075 fixture",
      },
      {
        op: "node.add",
        id: "ROOT",
        title: "Calendar root",
        category: "capability",
      },
      {
        op: "node.add",
        id: "A",
        parentId: "ROOT",
        title: "Task A",
        acceptance: "Synthetic acceptance A",
        evidence: "Synthetic evidence A",
      },
      {
        op: "node.add",
        id: "B",
        parentId: "ROOT",
        title: "Task B",
        acceptance: "Synthetic acceptance B",
        evidence: "Synthetic evidence B",
      },
      {
        op: "workload.propose",
        id: "W-A",
        nodeId: "A",
        points: 1,
        rationale: "Synthetic estimate A",
      },
      {
        op: "workload.confirm",
        id: "W-A",
        inputId: "U-GANTT-CALENDAR",
      },
      {
        op: "workload.propose",
        id: "W-B",
        nodeId: "B",
        points: 2,
        rationale: "Synthetic estimate B",
      },
      {
        op: "workload.confirm",
        id: "W-B",
        inputId: "U-GANTT-CALENDAR",
      },
    ],
  );
  return project;
}

function ganttInputs(project) {
  const store = new ProjectStore(project);
  try {
    const snapshot = store.snapshot();
    return {
      snapshot,
      history: store.history({ limit: 50 }),
      workloads: ["A", "B"].map((id) => store.workload(id)),
    };
  } finally {
    store.close();
  }
}

function byId(schedule, id) {
  const pending = [...schedule.nodes];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node.id === id) return node;
    for (const child of node.children) pending.push(child);
  }
  return null;
}

function frozenClockModule(t, generatedAt) {
  const path = join(temporaryDirectory(t, "pm-gantt-calendar-clock-"), "clock.mjs");
  writeFileSync(
    path,
    `const NativeDate = globalThis.Date;\nconst frozen = ${JSON.stringify(generatedAt)};\nclass FrozenDate extends NativeDate {\n  constructor(...args) {\n    if (args.length === 0) super(frozen);\n    else super(...args);\n  }\n  static now() { return NativeDate.parse(frozen); }\n}\nglobalThis.Date = FrozenDate;\n`,
  );
  return path;
}

function runCli(args, options = {}) {
  const nodeArgs = [];
  if (options.clock) nodeArgs.push("--import", pathToFileURL(options.clock).href);
  nodeArgs.push(htmlCliPath, ...args);
  return spawnSync(process.execPath, nodeArgs, {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function parseLine(text) {
  assert.equal(text.endsWith("\n"), true);
  assert.equal(text.slice(0, -1).includes("\n"), false);
  return JSON.parse(text);
}

function assertFailure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.equal(payload.error.code, code);
}

function occurrences(value, needle) {
  return value.split(needle).length - 1;
}

function stripCalendarFields(schedule) {
  const clone = structuredClone(schedule);
  delete clone.calendar;
  delete clone.timeZone;
  return clone;
}

test("buildSchedule keeps the omitted-calendar API byte contract and validates explicit calendar modes", (t) => {
  const project = createProject(t);
  const inputs = ganttInputs(project);
  const generatedAt = "2026-12-12T00:00:00.000Z";
  const legacy = buildSchedule({
    ...inputs,
    generatedAt,
    pointsPerDay: 1,
  });
  const continuous = buildSchedule({
    ...inputs,
    generatedAt,
    pointsPerDay: 1,
    calendar: "continuous",
  });
  assert.equal(Object.hasOwn(legacy, "calendar"), false);
  assert.equal(Object.hasOwn(legacy, "timeZone"), false);
  assert.deepEqual(stripCalendarFields(continuous), legacy);
  assert.equal(continuous.calendar, "continuous");
  assert.equal(continuous.timeZone, "UTC");
  assert.deepEqual(Object.keys(continuous).slice(0, 9), [
    "contract",
    "version",
    "project",
    "rootId",
    "generatedAt",
    "calendar",
    "timeZone",
    "progress",
    "velocity",
  ]);

  const workweek = buildSchedule({
    ...inputs,
    generatedAt,
    pointsPerDay: 1,
    calendar: "workweek",
    timeZone: "Asia/Tokyo",
  });
  assert.equal(workweek.calendar, "workweek");
  assert.equal(workweek.timeZone, "Asia/Tokyo");

  const store = new ProjectStore(project);
  let branchProgress;
  try {
    branchProgress = store.snapshot({ rootId: "A" }).progress;
  } finally {
    store.close();
  }
  const branch = selectScheduleRoot(workweek, {
    rootId: "A",
    progress: branchProgress,
  });
  assert.equal(branch.calendar, "workweek");
  assert.equal(branch.timeZone, "Asia/Tokyo");
  assert.equal(branch.nodes[0].start, byId(workweek, "A").start);
  assert.equal(branch.nodes[0].end, byId(workweek, "A").end);

  for (const options of [
    { calendar: null },
    { calendar: "business" },
    { calendar: "continuous", timeZone: "UTC" },
    { calendar: "workweek", timeZone: "Etc/Definitely_Not_A_Zone" },
  ]) {
    assert.throws(
      () =>
        buildSchedule({
          ...inputs,
          generatedAt,
          pointsPerDay: 1,
          ...options,
        }),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
  assert.throws(
    () =>
      buildSchedule({
        ...inputs,
        generatedAt: "1972-12-31T23:59:59.999Z",
        pointsPerDay: 1,
        calendar: "workweek",
        timeZone: "UTC",
      }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
});

test("workweek estimates match planSchedule with one worker across weekends, boundaries, and DST", (t) => {
  const project = createProject(t);
  const inputs = ganttInputs(project);
  const generatedAt = "2026-12-12T00:00:00.000Z";
  const gantt = buildSchedule({
    ...inputs,
    generatedAt,
    pointsPerDay: 1,
    calendar: "workweek",
    timeZone: "Asia/Tokyo",
  });
  const plan = planSchedule(project, {
    generatedAt,
    workers: 1,
    pointsPerDay: 1,
    calendar: "workweek",
    timeZone: "Asia/Tokyo",
  });
  for (const task of plan.tasks) {
    const node = byId(gantt, task.id);
    assert.equal(node.start, Date.parse(task.start), `${task.id} start`);
    assert.equal(node.end, Date.parse(task.end), `${task.id} end`);
  }
  assert.equal(plan.tasks[0].start, "2026-12-14T09:00:00.000+09:00");
  assert.equal(plan.tasks[0].end, "2026-12-14T17:00:00.000+09:00");
  assert.equal(plan.tasks[1].start, "2026-12-15T09:00:00.000+09:00");
  assert.equal(plan.tasks[1].end, "2026-12-16T17:00:00.000+09:00");

  const friday = buildSchedule({
    ...inputs,
    generatedAt: "2026-12-11T04:00:00.000Z",
    pointsPerDay: 1,
    calendar: "workweek",
    timeZone: "Asia/Tokyo",
  });
  assert.equal(byId(friday, "A").start, Date.parse("2026-12-11T13:00:00+09:00"));
  assert.equal(byId(friday, "A").end, Date.parse("2026-12-14T13:00:00+09:00"));

  const spring = buildSchedule({
    ...inputs,
    generatedAt: "2025-03-07T18:00:00.000Z",
    pointsPerDay: 1,
    calendar: "workweek",
    timeZone: "America/New_York",
  });
  assert.equal(byId(spring, "A").start, Date.parse("2025-03-07T13:00:00-05:00"));
  assert.equal(byId(spring, "A").end, Date.parse("2025-03-10T13:00:00-04:00"));
});

test("automatic workweek speed is calendar speed times 7/5 and agrees with planSchedule", (t) => {
  const project = createProject(t, {
    prefix: "pm-gantt-calendar-automatic-",
    createdAt: "2025-01-01T00:00:00.000Z",
    appliedAt: "2025-01-02T00:00:00.000Z",
  });
  applyAt(project, "2025-01-03T00:00:00.000Z", [
    { op: "node.update", id: "A", patch: { state: "done" } },
  ]);
  const inputs = ganttInputs(project);
  const generatedAt = "2025-01-11T00:00:00.000Z";
  const gantt = buildSchedule({
    ...inputs,
    generatedAt,
    pointsPerDay: null,
    calendar: "workweek",
    timeZone: "UTC",
  });
  const plan = planSchedule(project, {
    generatedAt,
    workers: 1,
    calendar: "workweek",
    timeZone: "UTC",
  });
  assert.ok(Math.abs(gantt.velocity.pointsPerDay - 0.14) < 1e-12);
  assert.ok(Math.abs(plan.pointsPerDay - 0.14) < 1e-12);
  assert.equal(byId(gantt, "B").start, Date.parse(plan.tasks[0].start));
  assert.equal(byId(gantt, "B").end, Date.parse(plan.tasks[0].end));
});

test("workweek rendering uses the selected zone while explicit continuous rendering stays unchanged", (t) => {
  const project = createProject(t);
  const inputs = ganttInputs(project);
  const generatedAt = "2026-12-12T00:00:00.000Z";
  const legacy = buildSchedule({
    ...inputs,
    generatedAt,
    pointsPerDay: 1,
  });
  const continuous = buildSchedule({
    ...inputs,
    generatedAt,
    pointsPerDay: 1,
    calendar: "continuous",
  });
  assert.equal(
    renderGanttHtml(continuous, { generatedAt }),
    renderGanttHtml(legacy, { generatedAt }),
  );

  const workweek = buildSchedule({
    ...inputs,
    generatedAt,
    pointsPerDay: 1,
    calendar: "workweek",
    timeZone: "Asia/Tokyo",
  });
  const html = renderGanttHtml(workweek, { generatedAt });
  assert.equal(html.includes("UTC"), false);
  assert.equal(occurrences(html, "Asia/Tokyo"), 1);
  assert.match(html, /生成于 <bdi>2026-12-12 09:00<\/bdi>/u);
  assert.match(html, /点\/工作日/u);
  assert.match(html, /当地时间轴/u);
  assert.match(html, /周一至周五、09:00–17:00[^。]*不含节假日与午休/u);
  assert.match(html, /2026-12-14 09:00/u);
  assert.match(html, /2026-12-14T17:00:00\.000\+09:00/u);
});

test("workweek rendering accepts an empty schedule at supported year 9999", () => {
  const generatedAt = "9999-12-31T09:00:00.000Z";
  const schedule = buildSchedule({
    snapshot: {
      contract: "pm.plan-snapshot",
      version: 1,
      project: { id: "P", name: "P", objective: "P", revision: 1 },
      rootId: null,
      nodes: [],
      progress: {
        projectId: "P",
        revision: 1,
        rootId: null,
        status: "empty",
        totalPoints: 0,
        completedPoints: 0,
        percentage: null,
        knownTotalPoints: 0,
        knownCompletedPoints: 0,
        includedLeafIds: [],
        cancelledLeafIds: [],
        missingWeightIds: [],
        scopeConflictIds: [],
      },
      openQuestions: [],
    },
    history: [
      {
        revision: 1,
        actor: "review",
        reason: "initialization",
        changes: [{ op: "project.initialize" }],
        createdAt: generatedAt,
      },
    ],
    workloads: [],
    generatedAt,
    calendar: "workweek",
    timeZone: "UTC",
  });

  const html = renderGanttHtml(schedule, { generatedAt });
  assert.match(html, /9999-12-31/u);
});

test("gantt CLI defaults to the local workweek, supports continuous mode, and leaves output untouched on calendar errors", (t) => {
  const project = createProject(t, { prefix: "pm-gantt-calendar-cli-" });
  const generatedAt = "2026-12-12T00:00:00.000Z";
  const clock = frozenClockModule(t, generatedAt);
  const outputRoot = temporaryDirectory(t, "pm-gantt-calendar-output-");
  const workweekOut = join(outputRoot, "workweek.html");
  const workweekResult = runCli(
    [
      "gantt",
      "--project",
      project,
      "--points-per-day",
      "1",
      "--out",
      workweekOut,
    ],
    { clock, env: { TZ: "Asia/Tokyo" } },
  );
  assert.equal(workweekResult.status, 0, workweekResult.stderr);
  assert.equal(workweekResult.stderr, "");
  const workweek = parseLine(workweekResult.stdout);
  assert.deepEqual(Object.keys(workweek), [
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
  assert.equal(workweek.calendar, "workweek");
  assert.equal(workweek.timeZone, "Asia/Tokyo");
  assert.equal(readFileSync(workweekOut, "utf8").includes("UTC"), false);

  const continuousOut = join(outputRoot, "continuous.html");
  const continuousResult = runCli(
    [
      "gantt",
      "--project",
      project,
      "--points-per-day",
      "1",
      "--continuous",
      "--out",
      continuousOut,
    ],
    { clock, env: { TZ: "Asia/Tokyo" } },
  );
  assert.equal(continuousResult.status, 0, continuousResult.stderr);
  const continuous = parseLine(continuousResult.stdout);
  assert.equal(continuous.calendar, "continuous");
  assert.equal(continuous.timeZone, "UTC");
  assert.match(readFileSync(continuousOut, "utf8"), /UTC 时间轴/u);

  const protectedOut = join(outputRoot, "protected.html");
  const protectedBytes = `${GANTT_MARKER}\nKEEP-OLD-BYTES`;
  writeFileSync(protectedOut, protectedBytes);
  assertFailure(
    runCli(
      [
        "gantt",
        "--project",
        project,
        "--continuous",
        "--time-zone",
        "UTC",
        "--out",
        protectedOut,
      ],
      { clock },
    ),
    "INVALID_ARGUMENT",
  );
  assert.equal(readFileSync(protectedOut, "utf8"), protectedBytes);

  const invalidZoneOut = join(outputRoot, "invalid-zone.html");
  assertFailure(
    runCli(
      [
        "gantt",
        "--project",
        project,
        "--time-zone",
        "Etc/Definitely_Not_A_Zone",
        "--out",
        invalidZoneOut,
      ],
      { clock },
    ),
    "INVALID_ARGUMENT",
  );
  assert.equal(existsSync(invalidZoneOut), false);

  const uninitialized = join(temporaryDirectory(t), "empty-project");
  mkdirSync(uninitialized);
  assertFailure(
    runCli(
      [
        "gantt",
        "--project",
        uninitialized,
        "--time-zone",
        "Etc/Definitely_Not_A_Zone",
      ],
      { clock },
    ),
    "INVALID_ARGUMENT",
  );
  assert.equal(existsSync(join(uninitialized, ".pm")), false);

  for (const args of [
    ["export", "--project", project, "--continuous"],
    ["repo", "--project", project, "--time-zone", "UTC"],
    ["er", "--db", "missing.sqlite", "--out", "x.html", "--continuous"],
  ]) {
    assertFailure(runCli(args, { clock }), "INVALID_ARGUMENT");
  }
});
