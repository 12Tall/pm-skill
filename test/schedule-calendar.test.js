import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { planSchedule } from "../src/schedule.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { validateBatch, validateProject } from "../src/project-validation.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const scheduleCliPath = fileURLToPath(
  new URL("../src/schedule-cli.js", import.meta.url),
);
const DAY_MS = 24 * 60 * 60 * 1000;

function temporaryDirectory(t, prefix = "pm-schedule-calendar-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function initializeProject(t, createdAt = "2025-01-01T00:00:00.000Z") {
  const parent = temporaryDirectory(t);
  const project = join(parent, "project");
  mkdirSync(project);
  ProjectStore.initialize(
    project,
    validateProject({
      name: "Synthetic calendar schedule",
      objective: "Verify workweek scheduling",
    }),
  );
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.prepare(
      "UPDATE pm_project_meta SET created_at = ?, updated_at = ? WHERE id = 1",
    ).run(createdAt, createdAt);
    db.prepare(
      "UPDATE pm_project_history SET created_at = ? WHERE revision = 1",
    ).run(createdAt);
  } finally {
    db.close();
  }
  return project;
}

function apply(project, changes) {
  const store = new ProjectStore(project);
  try {
    const revision = store.info().revision;
    return store.apply(
      validateBatch({
        expectedRevision: revision,
        actor: "schedule-calendar-test",
        reason: "exercise the T-073 work calendar contract",
        changes,
      }),
    );
  } finally {
    store.close();
  }
}

function input(id = "U-CALENDAR") {
  return {
    op: "input.add",
    id,
    kind: "user",
    text: `Synthetic calendar input ${id}`,
    source: "synthetic T-073 fixture",
  };
}

function taskNode(id, points, overrides = {}) {
  return [
    {
      op: "node.add",
      id,
      title: `Task ${id}`,
      acceptance: `Synthetic acceptance for ${id}`,
      evidence: `Synthetic evidence for ${id}`,
      ...overrides,
    },
    {
      op: "workload.propose",
      id: `W-${id}`,
      nodeId: id,
      points,
      rationale: `Synthetic estimate for ${id}`,
    },
    { op: "workload.confirm", id: `W-${id}`, inputId: "U-CALENDAR" },
  ];
}

function owner(nodeId, value) {
  return { op: "owner.set", nodeId, owner: value, inputId: "U-CALENDAR" };
}

function dependency(prerequisiteId, dependentId) {
  return {
    op: "dependency.add",
    prerequisiteId,
    dependentId,
    inputId: "U-CALENDAR",
  };
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function frozenClockModule(t, generatedAt) {
  const path = join(temporaryDirectory(t, "pm-calendar-clock-"), "clock.mjs");
  writeFileSync(
    path,
    `const NativeDate = globalThis.Date;\nconst frozen = ${JSON.stringify(generatedAt)};\nclass FrozenDate extends NativeDate {\n  constructor(...args) {\n    if (args.length === 0) super(frozen);\n    else super(...args);\n  }\n  static now() { return NativeDate.parse(frozen); }\n}\nglobalThis.Date = FrozenDate;\n`,
  );
  return path;
}

function runCli(args, clock = null) {
  const nodeArgs = [];
  if (clock !== null) nodeArgs.push("--import", pathToFileURL(clock).href);
  nodeArgs.push(scheduleCliPath, ...args);
  return spawnSync(process.execPath, nodeArgs, {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function parseLine(text) {
  assert.equal(text.endsWith("\n"), true);
  assert.equal(text.slice(0, -1).includes("\n"), false);
  return JSON.parse(text);
}

function assertCliFailure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(parseLine(result.stderr).error.code, code);
}

test("workweek is the default, fields follow generatedAt, and the Tokyo examples use weekday boundaries", (t) => {
  const project = initializeProject(t);
  apply(project, [
    input(),
    ...taskNode("A", 1),
    ...taskNode("B", 2),
    owner("A", "One owner"),
    owner("B", "One owner"),
  ]);

  const result = planSchedule(project, {
    generatedAt: "2026-12-12T00:00:00.000Z",
    timeZone: "Asia/Tokyo",
    workers: 1,
    pointsPerDay: 1,
  });
  assert.deepEqual(Object.keys(result), [
    "projectId",
    "revision",
    "rootId",
    "generatedAt",
    "calendar",
    "timeZone",
    "workers",
    "pointsPerDay",
    "velocitySource",
    "finishAt",
    "tasks",
    "unscheduled",
  ]);
  assert.equal(result.calendar, "workweek");
  assert.equal(result.timeZone, "Asia/Tokyo");
  assert.deepEqual(
    result.tasks.map(({ id, start, end }) => ({ id, start, end })),
    [
      {
        id: "A",
        start: "2026-12-14T09:00:00.000+09:00",
        end: "2026-12-14T17:00:00.000+09:00",
      },
      {
        id: "B",
        start: "2026-12-15T09:00:00.000+09:00",
        end: "2026-12-16T17:00:00.000+09:00",
      },
    ],
  );
  assert.equal(result.finishAt, "2026-12-16T17:00:00.000+09:00");

  const friday = initializeProject(t);
  apply(friday, [input(), ...taskNode("A", 1)]);
  const fridayResult = planSchedule(friday, {
    generatedAt: "2026-12-11T04:00:00.000Z",
    timeZone: "Asia/Tokyo",
    pointsPerDay: 1,
  });
  assert.equal(fridayResult.tasks[0].start, "2026-12-11T13:00:00.000+09:00");
  assert.equal(fridayResult.tasks[0].end, "2026-12-14T13:00:00.000+09:00");
});

test("before-hours and 17:00 generation normalize to 09:00 while fractional durations use eight wall hours", (t) => {
  const project = initializeProject(t);
  apply(project, [input(), ...taskNode("A", 1)]);

  const before = planSchedule(project, {
    generatedAt: "2026-12-13T23:59:00.000Z",
    timeZone: "Asia/Tokyo",
    pointsPerDay: 1,
  });
  assert.equal(before.tasks[0].start, "2026-12-14T09:00:00.000+09:00");
  assert.equal(before.tasks[0].end, "2026-12-14T17:00:00.000+09:00");

  const atClose = planSchedule(project, {
    generatedAt: "2026-12-14T08:00:00.000Z",
    timeZone: "Asia/Tokyo",
    pointsPerDay: 1,
  });
  assert.equal(atClose.tasks[0].start, "2026-12-15T09:00:00.000+09:00");
  assert.equal(atClose.tasks[0].end, "2026-12-15T17:00:00.000+09:00");

  const fractional = planSchedule(project, {
    generatedAt: "2026-12-14T00:00:00.000Z",
    timeZone: "Asia/Tokyo",
    pointsPerDay: 3,
  });
  assert.equal(fractional.tasks[0].start, "2026-12-14T09:00:00.000+09:00");
  assert.equal(fractional.tasks[0].end, "2026-12-14T11:40:00.000+09:00");
});

test("DST changes preserve eight hours of wall-clock work", (t) => {
  const project = initializeProject(t);
  apply(project, [input(), ...taskNode("A", 1)]);

  const spring = planSchedule(project, {
    generatedAt: "2025-03-07T18:00:00.000Z",
    timeZone: "America/New_York",
    pointsPerDay: 1,
  });
  assert.equal(spring.tasks[0].start, "2025-03-07T13:00:00.000-05:00");
  assert.equal(spring.tasks[0].end, "2025-03-10T13:00:00.000-04:00");

  const autumn = planSchedule(project, {
    generatedAt: "2025-10-31T17:00:00.000Z",
    timeZone: "America/New_York",
    pointsPerDay: 1,
  });
  assert.equal(autumn.tasks[0].start, "2025-10-31T13:00:00.000-04:00");
  assert.equal(autumn.tasks[0].end, "2025-11-03T13:00:00.000-05:00");
});

test("nonexistent local dates use the first post-jump instant and pre-limit generation is rejected", (t) => {
  const skipped = initializeProject(t, "2011-01-01T00:00:00.000Z");
  apply(skipped, [
    input(),
    ...taskNode("A", 1),
    ...taskNode("B", 1),
    owner("A", "One owner"),
    owner("B", "One owner"),
  ]);
  const apia = planSchedule(skipped, {
    generatedAt: "2011-12-29T19:00:00.000Z",
    timeZone: "Pacific/Apia",
    workers: 1,
    pointsPerDay: 1,
  });
  assert.deepEqual(
    apia.tasks.map(({ id, start, end }) => ({ id, start, end })),
    [
      {
        id: "A",
        start: "2011-12-29T09:00:00.000-10:00",
        end: "2011-12-29T17:00:00.000-10:00",
      },
      {
        id: "B",
        start: "2011-12-31T00:00:00.000+14:00",
        end: "2011-12-31T00:00:00.000+14:00",
      },
    ],
  );

  const repeated = initializeProject(t, "1969-01-01T00:00:00.000Z");
  apply(repeated, [input(), ...taskNode("A", 1)]);
  assert.throws(
    () =>
      planSchedule(repeated, {
        generatedAt: "1969-09-30T20:00:00.000Z",
        timeZone: "Pacific/Kwajalein",
        pointsPerDay: 1,
      }),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("the reproduced pre-1973 Monrovia workweek case is rejected", (t) => {
  const project = initializeProject(t, "1969-01-01T00:00:00.000Z");
  apply(project, [input(), ...taskNode("A", 1)]);

  for (const generatedAt of [
    "1970-01-05T17:44:01.200Z",
    "1970-01-05T08:00:00.000Z",
  ]) {
    assert.throws(
      () =>
        planSchedule(project, {
          generatedAt,
          timeZone: "Africa/Monrovia",
          pointsPerDay: 1000,
        }),
      expectCode("INVALID_ARGUMENT"),
    );
  }
});

test("workweek rejects generatedAt before 1973 while the boundary and continuous mode remain valid", (t) => {
  const project = initializeProject(t, "1972-01-01T00:00:00.000Z");
  apply(project, [input(), ...taskNode("A", 1)]);
  const beforeLimit = "1972-12-31T23:59:59.999Z";

  for (const options of [
    { generatedAt: beforeLimit, timeZone: "UTC", pointsPerDay: 1 },
    {
      generatedAt: beforeLimit,
      calendar: "workweek",
      timeZone: "UTC",
      pointsPerDay: 1,
    },
  ]) {
    assert.throws(
      () => planSchedule(project, options),
      expectCode("INVALID_ARGUMENT"),
    );
  }

  const boundary = planSchedule(project, {
    generatedAt: "1973-01-01T00:00:00.000Z",
    timeZone: "UTC",
    pointsPerDay: 1,
  });
  assert.equal(boundary.tasks[0].start, "1973-01-01T09:00:00.000+00:00");
  assert.equal(boundary.tasks[0].end, "1973-01-01T17:00:00.000+00:00");

  const continuous = planSchedule(project, {
    generatedAt: beforeLimit,
    calendar: "continuous",
    pointsPerDay: 1,
  });
  assert.equal(continuous.generatedAt, beforeLimit);
  assert.equal(continuous.tasks[0].start, beforeLimit);
  assert.equal(continuous.tasks[0].end, "1973-01-01T23:59:59.999Z");
});

test("an explicitly null calendar is rejected", (t) => {
  const project = initializeProject(t);

  assert.throws(
    () =>
      planSchedule(project, {
        generatedAt: "2025-01-06T09:00:00.000Z",
        calendar: null,
        timeZone: "UTC",
      }),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("an empty workweek plan does not reject a valid UTC year at the local boundary", (t) => {
  const project = initializeProject(t);
  const result = planSchedule(project, {
    generatedAt: "9999-12-31T23:00:00.000Z",
    timeZone: "Asia/Tokyo",
  });

  assert.deepEqual(result.tasks, []);
  assert.deepEqual(result.unscheduled, []);
  assert.equal(result.finishAt, null);
});

test("automatic per-slot speed is multiplied by 7/5 only for workweek", (t) => {
  const project = initializeProject(t);
  apply(project, [
    input(),
    ...taskNode("DONE", 5, { state: "done" }),
    ...taskNode("A", 1),
    ...taskNode("B", 1),
    owner("A", "Alice"),
    owner("B", "Bob"),
  ]);
  const generatedAt = "2025-01-11T00:00:00.000Z";
  const workweek = planSchedule(project, {
    generatedAt,
    timeZone: "UTC",
  });
  const continuous = planSchedule(project, {
    generatedAt,
    calendar: "continuous",
  });
  assert.equal(workweek.workers, 2);
  assert.equal(workweek.pointsPerDay, 0.35);
  assert.equal(workweek.velocitySource, "automatic");
  assert.equal(continuous.pointsPerDay, 0.25);
  assert.equal(continuous.calendar, "continuous");
  assert.equal(continuous.timeZone, "UTC");
  assert.match(continuous.tasks[0].start, /Z$/);
});

test("dependencies, parallel slots, and task ordering are evaluated on the work timeline", (t) => {
  const project = initializeProject(t);
  apply(project, [
    input(),
    ...taskNode("A", 1),
    ...taskNode("B", 1),
    ...taskNode("C", 1),
    owner("A", "Alice"),
    owner("B", "Bob"),
    owner("C", "Carol"),
    dependency("A", "B"),
  ]);
  const result = planSchedule(project, {
    generatedAt: "2026-12-11T04:00:00.000Z",
    timeZone: "Asia/Tokyo",
    workers: 2,
    pointsPerDay: 1,
  });
  assert.deepEqual(
    result.tasks.map(({ id, start, end, waitsFor }) => ({
      id,
      start,
      end,
      waitsFor,
    })),
    [
      {
        id: "A",
        start: "2026-12-11T13:00:00.000+09:00",
        end: "2026-12-14T13:00:00.000+09:00",
        waitsFor: [],
      },
      {
        id: "C",
        start: "2026-12-11T13:00:00.000+09:00",
        end: "2026-12-14T13:00:00.000+09:00",
        waitsFor: [],
      },
      {
        id: "B",
        start: "2026-12-14T13:00:00.000+09:00",
        end: "2026-12-15T13:00:00.000+09:00",
        waitsFor: ["A"],
      },
    ],
  );
});

test("calendar and time-zone API validation is strict and years above 9999 fail", (t) => {
  const project = initializeProject(t);
  apply(project, [input(), ...taskNode("A", 8)]);
  const generatedAt = "2025-01-06T09:00:00.000Z";
  for (const options of [
    { generatedAt, calendar: "other" },
    { generatedAt, calendar: 1 },
    { generatedAt, timeZone: "Not/A_Zone" },
    { generatedAt, timeZone: "+09:00" },
    { generatedAt, calendar: "continuous", timeZone: "UTC" },
  ]) {
    assert.throws(() => planSchedule(project, options), expectCode("INVALID_ARGUMENT"));
  }

  assert.throws(
    () =>
      planSchedule(project, {
        generatedAt: "9999-12-31T00:00:00.000Z",
        timeZone: "UTC",
        pointsPerDay: 0.001,
      }),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("workweek conversion jumps across 1600 weeks without day-by-day iteration", { timeout: 5_000 }, (t) => {
  const project = initializeProject(t);
  apply(project, [input(), ...taskNode("A", 8)]);
  const generatedAt = "2025-01-06T09:00:00.000Z";
  const result = planSchedule(project, {
    generatedAt,
    timeZone: "UTC",
    pointsPerDay: 0.001,
  });
  const nextBoundary = Date.parse(generatedAt) + 1600 * 7 * DAY_MS;
  const expectedEnd = new Date(nextBoundary - 64 * 60 * 60 * 1000)
    .toISOString()
    .replace("Z", "+00:00");
  assert.equal(result.tasks[0].start, "2025-01-06T09:00:00.000+00:00");
  assert.equal(result.tasks[0].end, expectedEnd);
});

test("CLI exposes workweek options, matches the API, and rejects invalid combinations", (t) => {
  const project = initializeProject(t);
  apply(project, [input(), ...taskNode("A", 1)]);
  const generatedAt = "2026-12-12T00:00:00.000Z";
  const clock = frozenClockModule(t, generatedAt);
  const expected = planSchedule(project, {
    rootId: null,
    workers: 1,
    pointsPerDay: 1,
    generatedAt,
    calendar: "workweek",
    timeZone: "Asia/Tokyo",
  });
  const success = runCli(
    [
      "plan",
      "--project",
      project,
      "--workers",
      "1",
      "--points-per-day",
      "1",
      "--time-zone",
      "Asia/Tokyo",
    ],
    clock,
  );
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stderr, "");
  assert.deepEqual(parseLine(success.stdout), expected);

  const continuous = runCli(
    [
      "plan",
      "--project",
      project,
      "--workers",
      "1",
      "--points-per-day",
      "1",
      "--continuous",
    ],
    clock,
  );
  assert.equal(continuous.status, 0, continuous.stderr);
  assert.equal(parseLine(continuous.stdout).calendar, "continuous");

  for (const args of [
    ["plan", "--project", project, "--time-zone"],
    ["plan", "--project", project, "--continuous", "--continuous"],
    [
      "plan",
      "--project",
      project,
      "--continuous",
      "--time-zone",
      "UTC",
    ],
    ["plan", "--project", project, "--time-zone", "Not/A_Zone"],
  ]) {
    assertCliFailure(runCli(args, clock), "INVALID_ARGUMENT");
  }
});
