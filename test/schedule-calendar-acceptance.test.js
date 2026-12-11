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

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCliPath = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const scheduleCliPath = fileURLToPath(
  new URL("../src/schedule-cli.js", import.meta.url),
);
const scheduleModuleUrl = new URL("../src/schedule.js", import.meta.url).href;

let scheduleModulePromise;

function scheduleApi() {
  scheduleModulePromise ??= import(scheduleModuleUrl);
  return scheduleModulePromise;
}

function temporaryDirectory(t, prefix = "pm-schedule-calendar-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
  );
  return directory;
}

function frozenClockModule(directory, generatedAt, index) {
  const path = join(directory, `frozen-clock-${index}.mjs`);
  writeFileSync(
    path,
    `const NativeDate = globalThis.Date;\nconst frozen = ${JSON.stringify(generatedAt)};\nclass FrozenDate extends NativeDate {\n  constructor(...args) {\n    if (args.length === 0) super(frozen);\n    else super(...args);\n  }\n  static now() { return NativeDate.parse(frozen); }\n}\nglobalThis.Date = FrozenDate;\n`,
  );
  return path;
}

function runProgram(path, args, options = {}) {
  const nodeArgs = [];
  if (options.clock) nodeArgs.push("--import", pathToFileURL(options.clock).href);
  nodeArgs.push(path, ...args);
  return spawnSync(process.execPath, nodeArgs, {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 30_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function runProjectCli(args, options = {}) {
  return runProgram(projectCliPath, args, options);
}

function runScheduleCli(args, options = {}) {
  return runProgram(scheduleCliPath, args, options);
}

function parseSingleJsonLine(text, label) {
  assert.equal(typeof text, "string", `${label}: output must be text`);
  assert.equal(text.endsWith("\n"), true, `${label}: missing final newline`);
  const line = text.slice(0, -1);
  assert.notEqual(line, "", `${label}: output must not be empty`);
  assert.equal(line.includes("\n"), false, `${label}: expected one line`);
  assert.equal(line.includes("\r"), false, `${label}: unexpected CR`);
  return JSON.parse(line);
}

function assertProgramSuccess(result, label) {
  assert.equal(result.error, undefined, `${label}: ${result.error?.message}`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  return parseSingleJsonLine(result.stdout, `${label} stdout`);
}

function assertCliFailure(result, code, label) {
  assert.equal(result.error, undefined, `${label}: ${result.error?.message}`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, `${label} stderr`);
  assert.deepEqual(Object.keys(payload), ["error"], `${label}: outer fields`);
  assert.deepEqual(
    Object.keys(payload.error),
    ["code", "message"],
    `${label}: error fields`,
  );
  assert.equal(payload.error.code, code, `${label}: error code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
}

function createSyntheticProject(
  t,
  {
    prefix = "pm-schedule-calendar-project-",
    createdAt = "2025-01-01T00:00:00.000Z",
  } = {},
) {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "project");
  mkdirSync(project);
  let clockIndex = 0;
  let batchIndex = 0;
  const clock = (at) => frozenClockModule(root, at, ++clockIndex);
  const initialized = assertProgramSuccess(
    runProjectCli(
      [
        "init",
        "--project",
        project,
        "--name",
        "Synthetic calendar schedule project",
        "--objective",
        "Verify the T-073 workweek scheduling contract",
      ],
      { clock: clock(createdAt) },
    ),
    "project init",
  );

  const fixture = {
    root,
    project,
    revision: initialized.revision,
    clock,
  };

  fixture.apply = (changes, at = createdAt) => {
    const file = join(root, `batch-${++batchIndex}.json`);
    writeFileSync(
      file,
      `${JSON.stringify({
        expectedRevision: fixture.revision,
        actor: "independent-calendar-schedule-tester",
        reason: "exercise the published T-073 calendar schedule contract",
        changes,
      })}\n`,
    );
    const result = assertProgramSuccess(
      runProjectCli(["apply", "--project", project, "--file", file], {
        clock: clock(at),
      }),
      `project apply r${fixture.revision + 1}`,
    );
    fixture.revision = result.revision;
    return result;
  };

  return fixture;
}

function sourceInput(id = "U-CALENDAR") {
  return {
    op: "input.add",
    id,
    kind: "user",
    text: `Synthetic calendar scheduling source ${id}`,
    source: "synthetic T-073 acceptance fixture",
  };
}

function taskNode(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Task ${id}`,
    acceptance: `Synthetic acceptance for ${id}`,
    evidence: `Synthetic evidence for ${id}`,
    ...overrides,
  };
}

function weightChanges(nodeId, points, inputId = "U-CALENDAR") {
  const proposalId = `W-${nodeId}`;
  return [
    {
      op: "workload.propose",
      id: proposalId,
      nodeId,
      points,
      rationale: `Synthetic estimate for ${nodeId}`,
    },
    { op: "workload.confirm", id: proposalId, inputId },
  ];
}

function ownerSet(nodeId, owner, inputId = "U-CALENDAR") {
  return { op: "owner.set", nodeId, owner, inputId };
}

function dependencyAdd(prerequisiteId, dependentId, inputId = "U-CALENDAR") {
  return { op: "dependency.add", prerequisiteId, dependentId, inputId };
}

function assertScheduleFieldOrder(value) {
  assert.deepEqual(Object.keys(value), [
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
}

function assertWorkweekTimestamp(value, expected, label) {
  assert.equal(value, expected, label);
  assert.match(
    value,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/u,
    `${label}: local timestamp format`,
  );
}

function assertApiFailure(operation, code, label) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, code, `${label}: error code`);
    return true;
  });
}

function byId(entries) {
  return new Map(entries.map((entry) => [entry.id, entry]));
}

test("the public module and CLI help expose only the contracted calendar surface", async () => {
  const module = await scheduleApi();
  assert.deepEqual(Object.keys(module), ["planSchedule"]);
  assert.equal(typeof module.planSchedule, "function");

  for (const [index, args] of [["--help"], ["plan", "--help"]].entries()) {
    const help = assertProgramSuccess(
      runScheduleCli(args),
      `schedule help ${index}`,
    );
    const text = JSON.stringify(help);
    for (const fragment of [
      "schedule-cli.js",
      "plan",
      "--project",
      "--root",
      "--workers",
      "--points-per-day",
      "--continuous",
      "--time-zone",
    ]) {
      assert.ok(text.includes(fragment), `help is missing ${fragment}`);
    }
  }
});

test("workweek defaults, weekend examples, output fields, local-zone default, and continuous compatibility agree across API and CLI", async (t) => {
  const fixture = createSyntheticProject(t, {
    prefix: "pm-schedule-calendar-modes-",
  });
  fixture.apply([
    sourceInput(),
    taskNode("A"),
    taskNode("B"),
    ...weightChanges("A", 1),
    ...weightChanges("B", 2),
  ]);

  const { planSchedule } = await scheduleApi();
  const generatedAt = "2025-01-04T03:00:00.000Z";
  const workweek = planSchedule(fixture.project, {
    workers: 1,
    pointsPerDay: 1,
    timeZone: "Asia/Tokyo",
    generatedAt,
  });
  assertScheduleFieldOrder(workweek);
  assert.equal(workweek.calendar, "workweek");
  assert.equal(workweek.timeZone, "Asia/Tokyo");
  assert.equal(workweek.generatedAt, generatedAt);
  assert.equal(workweek.finishAt, "2025-01-08T17:00:00.000+09:00");
  assert.deepEqual(
    workweek.tasks.map(({ id, start, end }) => ({ id, start, end })),
    [
      {
        id: "A",
        start: "2025-01-06T09:00:00.000+09:00",
        end: "2025-01-06T17:00:00.000+09:00",
      },
      {
        id: "B",
        start: "2025-01-07T09:00:00.000+09:00",
        end: "2025-01-08T17:00:00.000+09:00",
      },
    ],
  );
  assert.deepEqual(workweek.unscheduled, []);
  assert.deepEqual(
    planSchedule(fixture.project, {
      calendar: "workweek",
      workers: 1,
      pointsPerDay: 1,
      timeZone: "Asia/Tokyo",
      generatedAt,
    }),
    workweek,
  );

  const cliWorkweek = assertProgramSuccess(
    runScheduleCli(
      [
        "plan",
        "--project",
        fixture.project,
        "--workers",
        "1",
        "--points-per-day",
        "1",
        "--time-zone",
        "Asia/Tokyo",
      ],
      { clock: fixture.clock(generatedAt) },
    ),
    "explicit workweek CLI",
  );
  assert.deepEqual(cliWorkweek, workweek);

  const defaultZoneCli = assertProgramSuccess(
    runScheduleCli(
      [
        "plan",
        "--project",
        fixture.project,
        "--workers",
        "1",
        "--points-per-day",
        "1",
      ],
      { clock: fixture.clock(generatedAt), env: { TZ: "Asia/Tokyo" } },
    ),
    "default-zone workweek CLI",
  );
  assert.deepEqual(defaultZoneCli, workweek);

  const hostDefault = planSchedule(fixture.project, {
    workers: 1,
    pointsPerDay: 1,
    generatedAt,
  });
  assert.equal(hostDefault.calendar, "workweek");
  assert.equal(
    hostDefault.timeZone,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  );

  const continuous = planSchedule(fixture.project, {
    calendar: "continuous",
    workers: 1,
    pointsPerDay: 1,
    generatedAt,
  });
  assertScheduleFieldOrder(continuous);
  assert.equal(continuous.calendar, "continuous");
  assert.equal(continuous.timeZone, "UTC");
  assert.deepEqual(
    continuous.tasks.map(({ id, start, end }) => ({ id, start, end })),
    [
      {
        id: "A",
        start: "2025-01-04T03:00:00.000Z",
        end: "2025-01-05T03:00:00.000Z",
      },
      {
        id: "B",
        start: "2025-01-05T03:00:00.000Z",
        end: "2025-01-07T03:00:00.000Z",
      },
    ],
  );
  assert.equal(continuous.finishAt, "2025-01-07T03:00:00.000Z");
  assert.deepEqual(
    assertProgramSuccess(
      runScheduleCli(
        [
          "plan",
          "--project",
          fixture.project,
          "--workers",
          "1",
          "--points-per-day",
          "1",
          "--continuous",
        ],
        { clock: fixture.clock(generatedAt) },
      ),
      "continuous CLI",
    ),
    continuous,
  );
});

test("workweek snapping uses 09:00-17:00 Monday-Friday without lunch or holidays", async (t) => {
  const fixture = createSyntheticProject(t, {
    prefix: "pm-schedule-calendar-hours-",
  });
  fixture.apply([
    sourceInput(),
    taskNode("A"),
    ...weightChanges("A", 1),
  ]);
  const { planSchedule } = await scheduleApi();
  const schedule = (generatedAt, pointsPerDay = 1) =>
    planSchedule(fixture.project, {
      calendar: "workweek",
      workers: 1,
      pointsPerDay,
      timeZone: "Asia/Tokyo",
      generatedAt,
    }).tasks[0];

  const partialFriday = schedule("2025-01-03T04:00:00.000Z");
  assertWorkweekTimestamp(
    partialFriday.start,
    "2025-01-03T13:00:00.000+09:00",
    "Friday partial start",
  );
  assertWorkweekTimestamp(
    partialFriday.end,
    "2025-01-06T13:00:00.000+09:00",
    "Friday partial end",
  );

  const beforeOpening = schedule("2025-01-05T23:00:00.000Z");
  assert.equal(beforeOpening.start, "2025-01-06T09:00:00.000+09:00");
  assert.equal(beforeOpening.end, "2025-01-06T17:00:00.000+09:00");

  const exactlyClosing = schedule("2025-01-03T08:00:00.000Z");
  assert.equal(exactlyClosing.start, "2025-01-06T09:00:00.000+09:00");
  assert.equal(exactlyClosing.end, "2025-01-06T17:00:00.000+09:00");

  const noLunch = schedule("2025-01-06T00:00:00.000Z", 2);
  assert.equal(noLunch.start, "2025-01-06T09:00:00.000+09:00");
  assert.equal(noLunch.end, "2025-01-06T13:00:00.000+09:00");

  const noHolidayCalendar = schedule("2025-12-25T00:00:00.000Z");
  assert.equal(
    noHolidayCalendar.start,
    "2025-12-25T09:00:00.000+09:00",
  );
  assert.equal(noHolidayCalendar.end, "2025-12-25T17:00:00.000+09:00");
});

test("dependencies, owners, parallel slots, workday boundaries, task order, and DST gaps and repeats are evaluated on the work timeline", async (t) => {
  const fixture = createSyntheticProject(t, {
    prefix: "pm-schedule-calendar-dependencies-",
  });
  fixture.apply([
    sourceInput(),
    taskNode("A", { state: "in_progress" }),
    taskNode("B"),
    taskNode("C"),
    taskNode("D"),
    ...weightChanges("A", 1),
    ...weightChanges("B", 2),
    ...weightChanges("C", 1),
    ...weightChanges("D", 1),
    ownerSet("A", "Alice"),
    ownerSet("B", "Bob"),
    ownerSet("C", "Alice"),
    dependencyAdd("A", "C"),
    dependencyAdd("A", "D"),
  ]);
  const { planSchedule } = await scheduleApi();
  const options = {
    calendar: "workweek",
    workers: 2,
    pointsPerDay: 1,
    timeZone: "America/New_York",
  };

  const spring = planSchedule(fixture.project, {
    ...options,
    generatedAt: "2025-03-07T14:00:00.000Z",
  });
  assert.deepEqual(spring.tasks.map(({ id }) => id), ["A", "B", "C", "D"]);
  assert.deepEqual(
    spring.tasks.map(({ id, start, end, waitsFor }) => ({
      id,
      start,
      end,
      waitsFor,
    })),
    [
      {
        id: "A",
        start: "2025-03-07T09:00:00.000-05:00",
        end: "2025-03-07T17:00:00.000-05:00",
        waitsFor: [],
      },
      {
        id: "B",
        start: "2025-03-07T09:00:00.000-05:00",
        end: "2025-03-10T17:00:00.000-04:00",
        waitsFor: [],
      },
      {
        id: "C",
        start: "2025-03-10T09:00:00.000-04:00",
        end: "2025-03-10T17:00:00.000-04:00",
        waitsFor: ["A"],
      },
      {
        id: "D",
        start: "2025-03-11T09:00:00.000-04:00",
        end: "2025-03-11T17:00:00.000-04:00",
        waitsFor: ["A"],
      },
    ],
  );
  assert.equal(spring.finishAt, "2025-03-11T17:00:00.000-04:00");

  const fall = planSchedule(fixture.project, {
    ...options,
    generatedAt: "2025-10-31T13:00:00.000Z",
  });
  const fallTasks = byId(fall.tasks);
  assert.equal(fallTasks.get("A").end, "2025-10-31T17:00:00.000-04:00");
  assert.equal(fallTasks.get("B").end, "2025-11-03T17:00:00.000-05:00");
  assert.equal(fallTasks.get("C").start, "2025-11-03T09:00:00.000-05:00");
  assert.equal(fallTasks.get("C").end, "2025-11-03T17:00:00.000-05:00");
  assert.equal(fallTasks.get("D").start, "2025-11-04T09:00:00.000-05:00");
});

test("automatic workweek velocity multiplies calendar-day capacity by 7/5 per worker while specified and continuous speeds are unchanged", async (t) => {
  const fixture = createSyntheticProject(t, {
    prefix: "pm-schedule-calendar-velocity-",
    createdAt: "2025-01-06T09:00:00.000Z",
  });
  fixture.apply([
    sourceInput(),
    taskNode("DONE", { state: "done" }),
    taskNode("A"),
    taskNode("B"),
    ...weightChanges("DONE", 5),
    ...weightChanges("A", 1),
    ...weightChanges("B", 1),
    ownerSet("A", "Alice"),
    ownerSet("B", "Bob"),
  ]);
  const { planSchedule } = await scheduleApi();
  const generatedAt = "2025-01-13T09:00:00.000Z";

  const automaticWorkweek = planSchedule(fixture.project, {
    calendar: "workweek",
    timeZone: "UTC",
    generatedAt,
  });
  assert.equal(automaticWorkweek.workers, 2);
  assert.equal(automaticWorkweek.velocitySource, "automatic");
  assert.equal(automaticWorkweek.pointsPerDay, 0.5);
  assert.deepEqual(
    automaticWorkweek.tasks.map(({ start, end }) => ({ start, end })),
    [
      {
        start: "2025-01-13T09:00:00.000+00:00",
        end: "2025-01-14T17:00:00.000+00:00",
      },
      {
        start: "2025-01-13T09:00:00.000+00:00",
        end: "2025-01-14T17:00:00.000+00:00",
      },
    ],
  );

  const automaticContinuous = planSchedule(fixture.project, {
    calendar: "continuous",
    generatedAt,
  });
  assert.equal(automaticContinuous.workers, 2);
  assert.equal(automaticContinuous.velocitySource, "automatic");
  assert.equal(automaticContinuous.pointsPerDay, 5 / 14);
  assert.ok(
    automaticContinuous.tasks.every(
      ({ start, end }) =>
        start === "2025-01-13T09:00:00.000Z" &&
        end === "2025-01-16T04:12:00.000Z",
    ),
  );

  const specifiedWorkweek = planSchedule(fixture.project, {
    calendar: "workweek",
    workers: 2,
    pointsPerDay: 1,
    timeZone: "UTC",
    generatedAt,
  });
  assert.ok(
    specifiedWorkweek.tasks.every(
      ({ end }) => end === "2025-01-13T17:00:00.000+00:00",
    ),
  );

  const specifiedContinuous = planSchedule(fixture.project, {
    calendar: "continuous",
    workers: 2,
    pointsPerDay: 1,
    generatedAt,
  });
  assert.ok(
    specifiedContinuous.tasks.every(
      ({ end }) => end === "2025-01-14T09:00:00.000Z",
    ),
  );
});

test("public API and CLI reject workweek generation before 1973 without changing continuous mode", async (t) => {
  const fixture = createSyntheticProject(t, {
    prefix: "pm-schedule-calendar-lower-bound-",
    createdAt: "1972-01-01T00:00:00.000Z",
  });
  fixture.apply([
    sourceInput(),
    taskNode("A"),
    ...weightChanges("A", 1),
  ]);
  const { planSchedule } = await scheduleApi();
  const beforeLimit = "1972-12-31T23:59:59.999Z";

  assertCliFailure(
    runScheduleCli(
      [
        "plan",
        "--project",
        fixture.project,
        "--points-per-day",
        "1",
        "--time-zone",
        "Africa/Monrovia",
      ],
      { clock: fixture.clock(beforeLimit) },
    ),
    "INVALID_ARGUMENT",
    "pre-1973 workweek CLI",
  );
  assertApiFailure(
    () =>
      planSchedule(fixture.project, {
        pointsPerDay: 1,
        timeZone: "Africa/Monrovia",
        generatedAt: beforeLimit,
      }),
    "INVALID_ARGUMENT",
    "pre-1973 workweek API",
  );

  const continuous = planSchedule(fixture.project, {
    calendar: "continuous",
    pointsPerDay: 1,
    generatedAt: beforeLimit,
  });
  assert.equal(continuous.tasks[0].start, beforeLimit);
  assert.equal(continuous.tasks[0].end, "1973-01-01T23:59:59.999Z");
  assert.deepEqual(
    assertProgramSuccess(
      runScheduleCli(
        [
          "plan",
          "--project",
          fixture.project,
          "--points-per-day",
          "1",
          "--continuous",
        ],
        { clock: fixture.clock(beforeLimit) },
      ),
      "pre-1973 continuous CLI",
    ),
    continuous,
  );
});

test("API and CLI reject invalid calendars, invalid IANA zones, and continuous time-zone conflicts", async (t) => {
  const fixture = createSyntheticProject(t, {
    prefix: "pm-schedule-calendar-invalid-",
  });
  const { planSchedule } = await scheduleApi();
  const generatedAt = "2025-01-06T09:00:00.000Z";

  for (const [index, operation] of [
    () =>
      planSchedule(fixture.project, {
        calendar: "business",
        timeZone: "UTC",
        generatedAt,
      }),
    () =>
      planSchedule(fixture.project, {
        calendar: 1,
        timeZone: "UTC",
        generatedAt,
      }),
    () =>
      planSchedule(fixture.project, {
        calendar: "workweek",
        timeZone: "Etc/Definitely_Not_A_Zone",
        generatedAt,
      }),
    () =>
      planSchedule(fixture.project, {
        calendar: "continuous",
        timeZone: "UTC",
        generatedAt,
      }),
  ].entries()) {
    assertApiFailure(operation, "INVALID_ARGUMENT", `invalid API ${index}`);
  }

  const invalidCliArguments = [
    ["plan", "--project", fixture.project, "--time-zone"],
    [
      "plan",
      "--project",
      fixture.project,
      "--time-zone",
      "Etc/Definitely_Not_A_Zone",
    ],
    [
      "plan",
      "--project",
      fixture.project,
      "--continuous",
      "--time-zone",
      "UTC",
    ],
    [
      "plan",
      "--project",
      fixture.project,
      "--continuous",
      "--continuous",
    ],
    ["plan", "--project", fixture.project, "--continuous", "true"],
    ["plan", "--project", fixture.project, "--calendar", "workweek"],
  ];
  for (const [index, args] of invalidCliArguments.entries()) {
    assertCliFailure(
      runScheduleCli(args, { clock: fixture.clock(generatedAt) }),
      "INVALID_ARGUMENT",
      `invalid CLI ${index}`,
    );
  }
});

test("long work durations use week-scale calendar arithmetic and any result beyond year 9999 is rejected", { timeout: 30_000 }, async (t) => {
  const fixture = createSyntheticProject(t, {
    prefix: "pm-schedule-calendar-range-",
  });
  fixture.apply([
    sourceInput(),
    taskNode("A"),
    ...weightChanges("A", 8),
  ]);
  const { planSchedule } = await scheduleApi();
  const generatedAt = "2022-01-03T09:00:00.000Z";
  const longSchedule = planSchedule(fixture.project, {
    calendar: "workweek",
    workers: 1,
    pointsPerDay: 0.001,
    timeZone: "UTC",
    generatedAt,
  });
  assert.equal(longSchedule.tasks[0].start, "2022-01-03T09:00:00.000+00:00");
  assert.equal(longSchedule.tasks[0].end, "2052-08-30T17:00:00.000+00:00");
  assert.equal(longSchedule.finishAt, "2052-08-30T17:00:00.000+00:00");
  assert.deepEqual(
    assertProgramSuccess(
      runScheduleCli(
        [
          "plan",
          "--project",
          fixture.project,
          "--workers",
          "1",
          "--points-per-day",
          "0.001",
          "--time-zone",
          "UTC",
        ],
        { clock: fixture.clock(generatedAt), timeout: 10_000 },
      ),
      "long-duration CLI",
    ),
    longSchedule,
  );

  const beyondRange = "9999-12-31T17:00:00.000Z";
  assertApiFailure(
    () =>
      planSchedule(fixture.project, {
        calendar: "workweek",
        workers: 1,
        pointsPerDay: 1,
        timeZone: "UTC",
        generatedAt: beyondRange,
      }),
    "INVALID_ARGUMENT",
    "API year overflow",
  );
  assertCliFailure(
    runScheduleCli(
      [
        "plan",
        "--project",
        fixture.project,
        "--workers",
        "1",
        "--points-per-day",
        "1",
        "--time-zone",
        "UTC",
      ],
      { clock: fixture.clock(beyondRange), timeout: 10_000 },
    ),
    "INVALID_ARGUMENT",
    "CLI year overflow",
  );
});
