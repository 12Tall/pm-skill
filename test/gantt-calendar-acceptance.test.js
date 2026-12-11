import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const htmlCliPath = fileURLToPath(
  new URL("../src/html-cli.js", import.meta.url),
);
const projectCliPath = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const ganttScheduleUrl = new URL(
  "../src/gantt-schedule.js",
  import.meta.url,
).href;
const ganttViewUrl = new URL("../src/gantt-view.js", import.meta.url).href;
const scheduleUrl = new URL("../src/schedule.js", import.meta.url).href;

const GENERATED_AT = "2025-03-10T13:00:00.000Z";
const GANTT_MARKER = "<!-- pm-skill:gantt-html v1 -->";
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
const GANTT_OUTPUT_KEYS = [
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
];

let contractModulesPromise;

function contractModules() {
  contractModulesPromise ??= Promise.all([
    import(ganttScheduleUrl),
    import(ganttViewUrl),
    import(scheduleUrl),
  ]).then(([ganttSchedule, ganttView, schedule]) => ({
    buildSchedule: ganttSchedule.buildSchedule,
    selectScheduleRoot: ganttSchedule.selectScheduleRoot,
    renderGanttHtml: ganttView.renderGanttHtml,
    planSchedule: schedule.planSchedule,
  }));
  return contractModulesPromise;
}

function temporaryDirectory(t, prefix = "pm-gantt-calendar-") {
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
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 30_000,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function runHtmlCli(args, options = {}) {
  return runProgram(htmlCliPath, args, options);
}

function runProjectCli(args, options = {}) {
  return runProgram(projectCliPath, args, options);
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
  assert.equal(typeof payload.error.message, "string", `${label}: message`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  return payload;
}

function assertGanttPayload(result, label) {
  const payload = assertProgramSuccess(result, label);
  assert.deepEqual(
    Object.keys(payload),
    GANTT_OUTPUT_KEYS,
    `${label}: output field order`,
  );
  assert.equal(typeof payload.out, "string");
  assert.ok(Number.isSafeInteger(payload.revision) && payload.revision > 0);
  for (const name of ["tasks", "estimated", "unscheduled", "bytes"]) {
    assert.ok(Number.isSafeInteger(payload[name]) && payload[name] >= 0, name);
  }
  assert.ok(
    payload.pointsPerDay === null ||
      (typeof payload.pointsPerDay === "number" &&
        Number.isFinite(payload.pointsPerDay) &&
        payload.pointsPerDay >= 0),
  );
  assert.ok(["workweek", "continuous"].includes(payload.calendar));
  assert.equal(typeof payload.timeZone, "string");
  assert.ok(
    payload.gitIgnored === null || typeof payload.gitIgnored === "boolean",
  );
  return payload;
}

function createCalendarProject(
  t,
  {
    prefix = "pm-gantt-calendar-project-",
    createdAt = "2025-03-03T13:00:00.000Z",
    branchId = "Z-BRANCH",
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
        "Synthetic Gantt calendar project",
        "--objective",
        "Verify local workweek Gantt dates",
      ],
      { clock: clock(createdAt) },
    ),
    "project init",
  );

  const fixture = {
    root,
    project,
    revision: initialized.revision,
    branchId,
    clock,
  };

  fixture.apply = (changes, at = "2025-03-03T14:00:00.000Z") => {
    const file = join(root, `batch-${++batchIndex}.json`);
    writeFileSync(
      file,
      `${JSON.stringify({
        expectedRevision: fixture.revision,
        actor: "independent-gantt-calendar-tester",
        reason: "exercise the published T-075 Gantt calendar contract",
        changes,
      })}\n`,
    );
    const applied = assertProgramSuccess(
      runProjectCli(["apply", "--project", project, "--file", file], {
        clock: clock(at),
      }),
      `project apply r${fixture.revision + 1}`,
    );
    fixture.revision = applied.revision;
    return applied;
  };

  fixture.apply([
    {
      op: "input.add",
      id: "U-GANTT-CALENDAR",
      kind: "user",
      text: "Synthetic Gantt calendar confirmation",
      source: "synthetic T-075 acceptance fixture",
    },
    taskChange("ROOT", { title: "Calendar root" }),
    taskChange("DONE", {
      parentId: "ROOT",
      title: "Completed velocity source",
      state: "done",
    }),
    taskChange("ACTIVE", {
      parentId: "ROOT",
      title: "Active local-time task",
      state: "in_progress",
    }),
    taskChange("PLAN-A", {
      parentId: "ROOT",
      title: "First planned local-time task",
    }),
    taskChange(branchId, {
      parentId: "ROOT",
      title: "Selected branch",
    }),
    taskChange("PLAN-B", {
      parentId: branchId,
      title: "Selected planned local-time task",
    }),
    ...weightChanges("DONE", 5),
    ...weightChanges("ACTIVE", 1),
    ...weightChanges("PLAN-A", 1),
    ...weightChanges("PLAN-B", 2),
  ]);
  return fixture;
}

function taskChange(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Task ${id}`,
    acceptance: `Synthetic acceptance for ${id}`,
    evidence: `Synthetic evidence for ${id}`,
    ...overrides,
  };
}

function weightChanges(nodeId, points) {
  const id = `W-${nodeId}`;
  return [
    {
      op: "workload.propose",
      id,
      nodeId,
      points,
      rationale: `Synthetic estimate for ${nodeId}`,
    },
    { op: "workload.confirm", id, inputId: "U-GANTT-CALENDAR" },
  ];
}

function snapshotNode(id, overrides = {}) {
  return {
    id,
    title: `Task ${id}`,
    parentId: null,
    description: "",
    category: "delivery",
    state: "planned",
    acceptance: `Synthetic acceptance for ${id}`,
    evidence: `Synthetic evidence for ${id}`,
    inputId: null,
    questionIds: [],
    effectivePoints: null,
    children: [],
    ...overrides,
  };
}

function historyEntry(revision, createdAt, changes) {
  return {
    revision,
    actor: "independent-gantt-calendar-tester",
    reason: `synthetic revision ${revision}`,
    changes,
    createdAt,
  };
}

function workload(nodeId, effectivePoints) {
  return { nodeId, effectivePoints };
}

function fullProgress(rootId = null) {
  return {
    projectId: "synthetic-gantt-calendar",
    revision: 5,
    rootId,
    status: "ready",
    totalPoints: rootId === "BRANCH" ? 2 : 9,
    completedPoints: rootId === "BRANCH" ? 0 : 5,
    percentage: rootId === "BRANCH" ? 0 : (5 / 9) * 100,
    knownTotalPoints: rootId === "BRANCH" ? 2 : 9,
    knownCompletedPoints: rootId === "BRANCH" ? 0 : 5,
    includedLeafIds:
      rootId === "BRANCH"
        ? ["PLAN-B"]
        : ["DONE", "ACTIVE", "PLAN-A", "PLAN-B"],
    cancelledLeafIds: [],
    missingWeightIds: [],
    scopeConflictIds: [],
  };
}

function baseBuildInput() {
  const done = snapshotNode("DONE", {
    title: "Completed weekend actual task",
    parentId: "ROOT",
    state: "done",
    effectivePoints: 5,
  });
  const active = snapshotNode("ACTIVE", {
    title: "Active night actual task",
    parentId: "ROOT",
    state: "in_progress",
    effectivePoints: 1,
  });
  const first = snapshotNode("PLAN-A", {
    title: "First planned local task",
    parentId: "ROOT",
    effectivePoints: 1,
  });
  const selected = snapshotNode("PLAN-B", {
    title: "Selected planned local task",
    parentId: "BRANCH",
    effectivePoints: 2,
  });
  const branch = snapshotNode("BRANCH", {
    title: "Selected branch",
    parentId: "ROOT",
    category: "capability",
    children: [selected],
  });
  const root = snapshotNode("ROOT", {
    title: "Calendar root",
    category: "capability",
    children: [done, active, first, branch],
  });
  return {
    snapshot: {
      contract: "pm.plan-snapshot",
      version: 1,
      project: {
        id: "synthetic-gantt-calendar",
        name: "Synthetic Gantt calendar",
        objective: "Verify local dates without changing real instants",
        revision: 5,
      },
      rootId: null,
      nodes: [root],
      progress: fullProgress(),
      openQuestions: [],
    },
    history: [
      historyEntry(1, "2025-03-03T13:00:00.000Z", [
        { op: "project.initialize" },
      ]),
      historyEntry(2, "2025-03-03T14:00:00.000Z", [
        { op: "node.add", id: "ROOT", state: "planned" },
        { op: "node.add", id: "DONE", state: "planned" },
        { op: "node.add", id: "ACTIVE", state: "planned" },
        { op: "node.add", id: "PLAN-A", state: "planned" },
        { op: "node.add", id: "BRANCH", state: "planned" },
        { op: "node.add", id: "PLAN-B", state: "planned" },
      ]),
      historyEntry(3, "2025-03-07T23:00:00.000Z", [
        { op: "node.update", id: "DONE", patch: { state: "in_progress" } },
      ]),
      historyEntry(4, "2025-03-08T02:30:00.000Z", [
        {
          op: "node.update",
          id: "ACTIVE",
          patch: { state: "in_progress" },
        },
      ]),
      historyEntry(5, "2025-03-09T07:30:00.000Z", [
        { op: "node.update", id: "DONE", patch: { state: "done" } },
      ]),
    ],
    workloads: [
      workload("DONE", 5),
      workload("ACTIVE", 1),
      workload("PLAN-A", 1),
      workload("PLAN-B", 2),
    ],
  };
}

function minimalPlannedInput({
  createdAt = "2025-01-01T00:00:00.000Z",
  points = 1,
  title = "Single planned task",
} = {}) {
  const addedAt = new Date(Date.parse(createdAt) + 1000).toISOString();
  return {
    snapshot: {
      contract: "pm.plan-snapshot",
      version: 1,
      project: {
        id: "synthetic-minimal-gantt",
        name: "Minimal synthetic Gantt",
        objective: "Exercise work-calendar boundaries",
        revision: 2,
      },
      rootId: null,
      nodes: [
        snapshotNode("ONLY", {
          title,
          effectivePoints: points,
        }),
      ],
      progress: {
        projectId: "synthetic-minimal-gantt",
        revision: 2,
        rootId: null,
        status: "ready",
        totalPoints: points,
        completedPoints: 0,
        percentage: 0,
        knownTotalPoints: points,
        knownCompletedPoints: 0,
        includedLeafIds: ["ONLY"],
        cancelledLeafIds: [],
        missingWeightIds: [],
        scopeConflictIds: [],
      },
      openQuestions: [],
    },
    history: [
      historyEntry(1, createdAt, [{ op: "project.initialize" }]),
      historyEntry(2, addedAt, [
        { op: "node.add", id: "ONLY", state: "planned" },
      ]),
    ],
    workloads: [workload("ONLY", points)],
  };
}

function saoPauloAxisInput() {
  return {
    snapshot: {
      contract: "pm.plan-snapshot",
      version: 1,
      project: {
        id: "synthetic-sao-paulo-axis",
        name: "Sao Paulo midnight transition",
        objective: "Verify a missing local midnight uses the first instant",
        revision: 4,
      },
      rootId: null,
      nodes: [
        snapshotNode("DONE", {
          title: "DST transition actual task",
          state: "done",
          effectivePoints: 1,
        }),
      ],
      progress: {
        projectId: "synthetic-sao-paulo-axis",
        revision: 4,
        rootId: null,
        status: "ready",
        totalPoints: 1,
        completedPoints: 1,
        percentage: 100,
        knownTotalPoints: 1,
        knownCompletedPoints: 1,
        includedLeafIds: ["DONE"],
        cancelledLeafIds: [],
        missingWeightIds: [],
        scopeConflictIds: [],
      },
      openQuestions: [],
    },
    history: [
      historyEntry(1, "2018-11-01T12:00:00.000Z", [
        { op: "project.initialize" },
      ]),
      historyEntry(2, "2018-11-02T00:00:00.000Z", [
        { op: "node.add", id: "DONE", state: "planned" },
      ]),
      historyEntry(3, "2018-11-02T12:00:00.000Z", [
        { op: "node.update", id: "DONE", patch: { state: "in_progress" } },
      ]),
      historyEntry(4, "2018-11-05T20:00:00.000Z", [
        { op: "node.update", id: "DONE", patch: { state: "done" } },
      ]),
    ],
    workloads: [workload("DONE", 1)],
  };
}

function flatten(nodes) {
  const result = [];
  const pending = [...nodes].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    result.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      pending.push(node.children[index]);
    }
  }
  return result;
}

function nodeById(schedule, id) {
  const found = flatten(schedule.nodes).find((node) => node.id === id);
  assert.ok(found, `missing schedule node ${id}`);
  return found;
}

function stripOptionalCalendar(schedule) {
  const { calendar: _calendar, timeZone: _timeZone, ...legacy } = schedule;
  return legacy;
}

function assertCode(operation, code, label) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, code, `${label}: error code`);
    return true;
  });
}

function assertClose(actual, expected, epsilon = 1e-12) {
  assert.equal(typeof actual, "number");
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} != ${expected}`);
}

function decodeHtml(value) {
  return value.replace(
    /&(amp|lt|gt|quot|#39|#x[0-9a-f]+|#[0-9]+);/giu,
    (match, entity) => {
      const normalized = entity.toLowerCase();
      if (normalized === "amp") return "&";
      if (normalized === "lt") return "<";
      if (normalized === "gt") return ">";
      if (normalized === "quot") return '"';
      if (normalized === "#39") return "'";
      if (normalized.startsWith("#x")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(2), 16));
      }
      if (normalized.startsWith("#")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(1), 10));
      }
      return match;
    },
  );
}

function visibleText(html) {
  return decodeHtml(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
      .replace(/<!--[\s\S]*?-->/gu, " ")
      .replace(/<[^>]+>/gu, " ")
      .replace(/\s+/gu, " ")
      .trim(),
  );
}

function inlineScript(html) {
  const matches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)];
  assert.equal(matches.length, 1, "expected one inline script");
  return matches[0][1];
}

function occurrences(value, needle) {
  return value.split(needle).length - 1;
}

function taskText(text, title, titles) {
  const start = text.indexOf(title);
  assert.ok(start >= 0, `missing task title ${title}`);
  let end = text.length;
  for (const candidate of titles) {
    if (candidate === title) continue;
    const offset = text.indexOf(candidate, start + title.length);
    if (offset >= 0 && offset < end) end = offset;
  }
  for (const heading of ["未排期任务", "Unscheduled tasks"]) {
    const offset = text.indexOf(heading, start + title.length);
    if (offset >= 0 && offset < end) end = offset;
  }
  return text.slice(start, end);
}

function axisTicks(html) {
  const axis = /<svg\b[^>]*class=(['"])[^'"]*\baxis-svg\b[^'"]*\1[^>]*>([\s\S]*?)<\/svg>/u.exec(
    html,
  );
  assert.ok(axis, "missing static Gantt axis SVG");
  const result = [];
  for (const match of axis[2].matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/gu)) {
    const x = /\bx\s*=\s*(['"])(-?\d+(?:\.\d+)?)\1/u.exec(match[1]);
    if (!x) continue;
    result.push({ x: Number(x[2]), label: visibleText(match[2]) });
  }
  assert.ok(result.length > 0, "axis has no text ticks");
  return result;
}

function tickEnding(ticks, suffix) {
  const tick = ticks.find(({ label }) => label === suffix || label.endsWith(suffix));
  assert.ok(tick, `missing axis tick ${suffix}: ${JSON.stringify(ticks)}`);
  return tick;
}

function assertTwentyFourThenTwentyThreeHourTicks(html, labels, label) {
  const ticks = axisTicks(html);
  const first = tickEnding(ticks, labels[0]);
  const second = tickEnding(ticks, labels[1]);
  const third = tickEnding(ticks, labels[2]);
  const before = second.x - first.x;
  const after = third.x - second.x;
  assert.ok(before > 0 && after > 0, `${label}: ticks must be ordered`);
  assert.ok(before > after, `${label}: DST day should be shorter`);
  assert.ok(
    Math.abs(before / after - 24 / 23) < 0.02,
    `${label}: ${before} / ${after} is not 24 / 23`,
  );
}

function assertIntegerScheduleTimes(schedule) {
  for (const value of [schedule.generatedAt, schedule.forecast.finishAt]) {
    if (value !== null) assert.ok(Number.isSafeInteger(value));
  }
  for (const node of flatten(schedule.nodes)) {
    if (node.start !== null) assert.ok(Number.isSafeInteger(node.start));
    if (node.end !== null) assert.ok(Number.isSafeInteger(node.end));
  }
}

function readPage(payload) {
  assert.equal(existsSync(payload.out), true, `missing ${payload.out}`);
  const html = readFileSync(payload.out, "utf8");
  assert.equal(payload.bytes, Buffer.byteLength(html, "utf8"));
  assert.ok(html.slice(0, 512).includes(GANTT_MARKER));
  return html;
}

test("contracted exports exist, omitted calendar preserves the legacy continuous result, and API calendar validation is closed", async () => {
  const { buildSchedule, selectScheduleRoot, renderGanttHtml, planSchedule } =
    await contractModules();
  assert.equal(typeof buildSchedule, "function");
  assert.equal(typeof selectScheduleRoot, "function");
  assert.equal(typeof renderGanttHtml, "function");
  assert.equal(typeof planSchedule, "function");

  const legacy = buildSchedule({
    ...baseBuildInput(),
    generatedAt: GENERATED_AT,
    pointsPerDay: 1,
  });
  assert.deepEqual(Object.keys(legacy), LEGACY_SCHEDULE_KEYS);
  assert.equal(Object.hasOwn(legacy, "calendar"), false);
  assert.equal(Object.hasOwn(legacy, "timeZone"), false);

  const explicitContinuous = buildSchedule({
    ...baseBuildInput(),
    generatedAt: GENERATED_AT,
    pointsPerDay: 1,
    calendar: "continuous",
  });
  assert.deepEqual(stripOptionalCalendar(explicitContinuous), legacy);
  if (Object.hasOwn(explicitContinuous, "calendar")) {
    assert.equal(explicitContinuous.calendar, "continuous");
    assert.equal(explicitContinuous.timeZone, "UTC");
  }
  const legacyHtml = renderGanttHtml(legacy, { generatedAt: GENERATED_AT });
  assert.match(visibleText(legacyHtml), /UTC/u);

  const defaultWorkweek = buildSchedule({
    ...baseBuildInput(),
    generatedAt: GENERATED_AT,
    pointsPerDay: 1,
    calendar: "workweek",
  });
  assert.equal(defaultWorkweek.calendar, "workweek");
  assert.equal(
    defaultWorkweek.timeZone,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  );

  const invalidCalls = [
    [
      () =>
        buildSchedule({
          ...baseBuildInput(),
          generatedAt: GENERATED_AT,
          pointsPerDay: 1,
          calendar: "business",
        }),
      "invalid calendar",
    ],
    [
      () =>
        buildSchedule({
          ...baseBuildInput(),
          generatedAt: GENERATED_AT,
          pointsPerDay: 1,
          calendar: "workweek",
          timeZone: "Etc/Definitely_Not_A_Zone",
        }),
      "invalid time zone",
    ],
    [
      () =>
        buildSchedule({
          ...baseBuildInput(),
          generatedAt: GENERATED_AT,
          pointsPerDay: 1,
          calendar: "continuous",
          timeZone: "UTC",
        }),
      "continuous time-zone conflict",
    ],
  ];
  for (const [operation, label] of invalidCalls) {
    assertCode(operation, "INVALID_ARGUMENT", label);
  }
});

test("workweek scheduling preserves actual instants, converts automatic speed, serializes at boundaries, retains root metadata, and matches planSchedule", async (t) => {
  const { buildSchedule, selectScheduleRoot, planSchedule } =
    await contractModules();
  const schedule = buildSchedule({
    ...baseBuildInput(),
    generatedAt: GENERATED_AT,
    pointsPerDay: null,
    calendar: "workweek",
    timeZone: "America/New_York",
  });
  assert.equal(schedule.calendar, "workweek");
  assert.equal(schedule.timeZone, "America/New_York");
  assert.equal(schedule.velocity.source, "automatic");
  assert.equal(schedule.velocity.pointsPerDay, 1);
  assertIntegerScheduleTimes(schedule);

  const done = nodeById(schedule, "DONE");
  const active = nodeById(schedule, "ACTIVE");
  const first = nodeById(schedule, "PLAN-A");
  const selected = nodeById(schedule, "PLAN-B");
  assert.equal(done.start, Date.parse("2025-03-07T23:00:00.000Z"));
  assert.equal(done.end, Date.parse("2025-03-09T07:30:00.000Z"));
  assert.equal(active.start, Date.parse("2025-03-08T02:30:00.000Z"));
  assert.equal(active.end, Date.parse("2025-03-10T17:00:00.000-04:00"));
  assert.equal(first.start, Date.parse("2025-03-11T09:00:00.000-04:00"));
  assert.equal(first.end, Date.parse("2025-03-11T17:00:00.000-04:00"));
  assert.equal(selected.start, Date.parse("2025-03-12T09:00:00.000-04:00"));
  assert.equal(selected.end, Date.parse("2025-03-13T17:00:00.000-04:00"));
  assert.equal(schedule.forecast.finishAt, selected.end);

  const branch = selectScheduleRoot(schedule, {
    rootId: "BRANCH",
    progress: fullProgress("BRANCH"),
  });
  assert.equal(branch.calendar, "workweek");
  assert.equal(branch.timeZone, "America/New_York");
  assert.equal(branch.summary.tasks, 1);
  assert.equal(nodeById(branch, "PLAN-B").start, selected.start);
  assert.equal(nodeById(branch, "PLAN-B").end, selected.end);

  const fixture = createCalendarProject(t, {
    prefix: "pm-gantt-calendar-consistency-",
  });
  const planned = planSchedule(fixture.project, {
    workers: 1,
    generatedAt: GENERATED_AT,
    calendar: "workweek",
    timeZone: "America/New_York",
  });
  assert.equal(planned.calendar, "workweek");
  assert.equal(planned.timeZone, "America/New_York");
  assert.equal(planned.pointsPerDay, 1);
  assert.deepEqual(
    planned.tasks.map((entry) => entry.id),
    ["ACTIVE", "PLAN-A", "PLAN-B"],
  );
  const plannedById = new Map(planned.tasks.map((entry) => [entry.id, entry]));
  for (const id of ["ACTIVE", "PLAN-A", "PLAN-B"]) {
    assert.equal(
      nodeById(schedule, id).end,
      Date.parse(plannedById.get(id).end),
      `${id}: estimated end differs from planSchedule`,
    );
  }
  for (const id of ["PLAN-A", "PLAN-B"]) {
    assert.equal(
      nodeById(schedule, id).start,
      Date.parse(plannedById.get(id).start),
      `${id}: planned start differs from planSchedule`,
    );
  }

  const plannedBranch = planSchedule(fixture.project, {
    rootId: fixture.branchId,
    workers: 1,
    generatedAt: GENERATED_AT,
    calendar: "workweek",
    timeZone: "America/New_York",
  });
  assert.deepEqual(plannedBranch.tasks, [plannedById.get("PLAN-B")]);
});

test("workweek snapping covers weekends, the 17:00 boundary, DST repeats, no lunch or holidays, and does not convert specified speed", async () => {
  const { buildSchedule } = await contractModules();
  const buildOne = ({
    generatedAt,
    points = 1,
    pointsPerDay = 1,
    timeZone = "UTC",
  }) =>
    buildSchedule({
      ...minimalPlannedInput({ points }),
      generatedAt,
      pointsPerDay,
      calendar: "workweek",
      timeZone,
    });

  const weekend = buildOne({
    generatedAt: "2025-03-08T15:00:00.000Z",
    timeZone: "America/New_York",
  });
  assert.equal(
    nodeById(weekend, "ONLY").start,
    Date.parse("2025-03-10T09:00:00.000-04:00"),
  );
  assert.equal(
    nodeById(weekend, "ONLY").end,
    Date.parse("2025-03-10T17:00:00.000-04:00"),
  );

  const exactlyClosing = buildOne({
    generatedAt: "2025-03-07T22:00:00.000Z",
    timeZone: "America/New_York",
  });
  assert.equal(
    nodeById(exactlyClosing, "ONLY").start,
    Date.parse("2025-03-10T09:00:00.000-04:00"),
  );

  const fallRepeat = buildOne({
    generatedAt: "2025-10-31T13:00:00.000Z",
    points: 2,
    timeZone: "America/New_York",
  });
  assert.equal(
    nodeById(fallRepeat, "ONLY").start,
    Date.parse("2025-10-31T09:00:00.000-04:00"),
  );
  assert.equal(
    nodeById(fallRepeat, "ONLY").end,
    Date.parse("2025-11-03T17:00:00.000-05:00"),
  );

  const noLunch = buildOne({
    generatedAt: "2025-12-25T09:00:00.000Z",
    pointsPerDay: 2,
  });
  assert.equal(
    nodeById(noLunch, "ONLY").end,
    Date.parse("2025-12-25T13:00:00.000Z"),
  );
  const noHoliday = buildOne({
    generatedAt: "2025-12-25T09:00:00.000Z",
  });
  assert.equal(
    nodeById(noHoliday, "ONLY").end,
    Date.parse("2025-12-25T17:00:00.000Z"),
  );

  const specified = buildOne({
    generatedAt: "2025-01-06T09:00:00.000Z",
    pointsPerDay: 0.5,
  });
  assert.equal(specified.velocity.source, "specified");
  assertClose(specified.velocity.pointsPerDay, 0.5);
  assert.equal(
    nodeById(specified, "ONLY").end,
    Date.parse("2025-01-07T17:00:00.000Z"),
  );
});

test("the workweek page uses only the selected zone, local generation and actual dates, workday wording, and offline text-safe output", async () => {
  const { buildSchedule, renderGanttHtml } = await contractModules();
  const schedule = buildSchedule({
    ...baseBuildInput(),
    generatedAt: GENERATED_AT,
    pointsPerDay: null,
    calendar: "workweek",
    timeZone: "America/New_York",
  });
  const html = renderGanttHtml(schedule, { generatedAt: GENERATED_AT });
  const second = renderGanttHtml(schedule, { generatedAt: GENERATED_AT });
  assert.equal(second, html);
  const text = visibleText(html);
  assert.equal(occurrences(text, "America/New_York"), 1);
  assert.doesNotMatch(text, /\bUTC\b/u);
  assert.match(text, /生成(?:于|时间)[\s\S]{0,50}2025-03-10[\s\S]{0,20}09:00/u);
  assert.match(text, /点\s*[/／]\s*工作日/u);
  assert.match(text, /周一[^。；;]{0,30}周五/u);
  assert.match(text, /09:00[^。；;]{0,20}17:00/u);
  assert.match(text, /不含[^。；;]{0,30}节假日/u);
  assert.match(text, /不含[^。；;]{0,30}午休/u);
  assert.match(text, /串行估算/u);

  const titles = [
    "Completed weekend actual task",
    "Active night actual task",
    "First planned local task",
    "Selected planned local task",
  ];
  const completed = taskText(text, titles[0], titles);
  assert.match(completed, /2025-03-07[\s\S]{0,40}18:00/u);
  assert.match(completed, /2025-03-09[\s\S]{0,40}03:30/u);
  const active = taskText(text, titles[1], titles);
  assert.match(active, /2025-03-07[\s\S]{0,40}21:30/u);
  assert.match(active, /2025-03-10[\s\S]{0,40}17:00/u);

  const escapedZoneSchedule = buildSchedule({
    ...minimalPlannedInput(),
    generatedAt: "2025-01-06T14:00:00.000Z",
    pointsPerDay: 1,
    calendar: "workweek",
    timeZone: "Etc/GMT+5",
  });
  const escapedZoneHtml = renderGanttHtml(escapedZoneSchedule, {
    generatedAt: "2025-01-06T14:00:00.000Z",
  });
  assert.ok(visibleText(escapedZoneHtml).includes(escapedZoneSchedule.timeZone));
  const script = inlineScript(escapedZoneHtml);
  assert.equal(script.includes(escapedZoneSchedule.timeZone), false);
  assert.doesNotMatch(
    script,
    /\binnerHTML\b|\beval\s*\(|\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\blocalStorage\b|\bsessionStorage\b/iu,
  );
  assert.match(
    escapedZoneHtml,
    /Content-Security-Policy[^>]*default-src(?:\s|&quot;|')+'none'/iu,
  );
  assert.equal(
    (escapedZoneHtml.match(
      /<(?:link|iframe|img|object|embed|audio|video|source)\b/giu,
    ) ?? []).length,
    0,
  );
  assert.doesNotMatch(escapedZoneHtml, /\b(?:src|href)=["']https?:/iu);
});

test("time-axis ticks follow local midnight through DST and use the first instant when midnight does not exist", async () => {
  const { buildSchedule, renderGanttHtml } = await contractModules();
  const newYork = buildSchedule({
    ...baseBuildInput(),
    generatedAt: GENERATED_AT,
    pointsPerDay: null,
    calendar: "workweek",
    timeZone: "America/New_York",
  });
  assertTwentyFourThenTwentyThreeHourTicks(
    renderGanttHtml(newYork, { generatedAt: GENERATED_AT }),
    ["03-08", "03-09", "03-10"],
    "New York spring DST",
  );

  const saoPauloGeneratedAt = "2018-11-06T12:00:00.000Z";
  const saoPaulo = buildSchedule({
    ...saoPauloAxisInput(),
    generatedAt: saoPauloGeneratedAt,
    pointsPerDay: null,
    calendar: "workweek",
    timeZone: "America/Sao_Paulo",
  });
  assertTwentyFourThenTwentyThreeHourTicks(
    renderGanttHtml(saoPaulo, { generatedAt: saoPauloGeneratedAt }),
    ["11-03", "11-04", "11-05"],
    "Sao Paulo missing midnight",
  );
});

test("Gantt CLI help, default workweek, explicit zone, continuous mode, output fields, root filtering, and host-zone independence follow the contract", async (t) => {
  const fixture = createCalendarProject(t, {
    prefix: "pm-gantt-calendar-cli-modes-",
  });
  const outputDirectory = join(fixture.root, "outputs");
  mkdirSync(outputDirectory);

  for (const [index, args] of [["--help"], ["gantt", "--help"]].entries()) {
    const help = assertProgramSuccess(runHtmlCli(args), `Gantt help ${index}`);
    const text = JSON.stringify(help);
    for (const fragment of ["gantt", "--time-zone", "--continuous"]) {
      assert.ok(text.includes(fragment), `help is missing ${fragment}`);
    }
  }

  const defaultOut = join(outputDirectory, "default.html");
  const defaultPayload = assertGanttPayload(
    runHtmlCli(
      ["gantt", "--project", fixture.project, "--out", defaultOut],
      {
        clock: fixture.clock(GENERATED_AT),
        env: { TZ: "Asia/Tokyo" },
      },
    ),
    "default workweek CLI",
  );
  assert.equal(defaultPayload.calendar, "workweek");
  assert.equal(defaultPayload.timeZone, "Asia/Tokyo");
  assert.equal(defaultPayload.pointsPerDay, 1);
  assert.match(visibleText(readPage(defaultPayload)), /点\s*[/／]\s*工作日/u);

  const explicitUtcHostOut = join(outputDirectory, "new-york-utc-host.html");
  const explicitTokyoHostOut = join(outputDirectory, "new-york-tokyo-host.html");
  const explicitArgs = [
    "gantt",
    "--project",
    fixture.project,
    "--time-zone",
    "America/New_York",
  ];
  const explicitUtcHost = assertGanttPayload(
    runHtmlCli([...explicitArgs, "--out", explicitUtcHostOut], {
      clock: fixture.clock(GENERATED_AT),
      env: { TZ: "UTC" },
    }),
    "explicit New York CLI under UTC host",
  );
  const explicitTokyoHost = assertGanttPayload(
    runHtmlCli([...explicitArgs, "--out", explicitTokyoHostOut], {
      clock: fixture.clock(GENERATED_AT),
      env: { TZ: "Asia/Tokyo" },
    }),
    "explicit New York CLI under Tokyo host",
  );
  assert.equal(explicitUtcHost.calendar, "workweek");
  assert.equal(explicitUtcHost.timeZone, "America/New_York");
  assert.deepEqual(
    readFileSync(explicitUtcHostOut),
    readFileSync(explicitTokyoHostOut),
  );
  const explicitText = visibleText(readPage(explicitUtcHost));
  assert.equal(occurrences(explicitText, "America/New_York"), 1);
  assert.doesNotMatch(explicitText, /\bUTC\b/u);
  assert.match(explicitText, /2025-03-12[\s\S]{0,40}09:00/u);
  assert.match(explicitText, /2025-03-13[\s\S]{0,40}17:00/u);

  const branchOut = join(outputDirectory, "branch.html");
  const branchPayload = assertGanttPayload(
    runHtmlCli(
      [
        ...explicitArgs,
        "--root",
        fixture.branchId,
        "--out",
        branchOut,
      ],
      { clock: fixture.clock(GENERATED_AT), env: { TZ: "UTC" } },
    ),
    "root-filtered workweek CLI",
  );
  assert.equal(branchPayload.tasks, 1);
  assert.equal(branchPayload.estimated, 1);
  assert.equal(branchPayload.unscheduled, 0);
  const branchText = visibleText(readPage(branchPayload));
  assert.ok(branchText.includes("Selected planned local-time task"));
  assert.equal(branchText.includes("First planned local-time task"), false);
  assert.match(branchText, /2025-03-12[\s\S]{0,40}09:00/u);
  assert.match(branchText, /2025-03-13[\s\S]{0,40}17:00/u);

  const continuousOut = join(outputDirectory, "continuous.html");
  const continuousPayload = assertGanttPayload(
    runHtmlCli(
      [
        "gantt",
        "--project",
        fixture.project,
        "--continuous",
        "--out",
        continuousOut,
      ],
      { clock: fixture.clock(GENERATED_AT), env: { TZ: "Asia/Tokyo" } },
    ),
    "continuous Gantt CLI",
  );
  assert.equal(continuousPayload.calendar, "continuous");
  assert.equal(continuousPayload.timeZone, "UTC");
  assertClose(continuousPayload.pointsPerDay, 5 / 7);
  const continuousText = visibleText(readPage(continuousPayload));
  assert.match(continuousText, /\bUTC\b/u);
  assert.match(continuousText, /点\s*[/／]\s*天/u);
  assert.doesNotMatch(continuousText, /点\s*[/／]\s*工作日/u);
});

test("invalid Gantt calendar options and their use on other HTML commands return INVALID_ARGUMENT without creating or modifying output", (t) => {
  const fixture = createCalendarProject(t, {
    prefix: "pm-gantt-calendar-cli-invalid-",
  });
  const outputDirectory = join(fixture.root, "invalid-outputs");
  mkdirSync(outputDirectory);
  const sentinel = join(outputDirectory, "sentinel.html");
  const sentinelBytes = Buffer.from(`${GANTT_MARKER}\nSENTINEL-MUST-STAY\n`);
  writeFileSync(sentinel, sentinelBytes);

  assertCliFailure(
    runHtmlCli(
      [
        "gantt",
        "--project",
        fixture.project,
        "--time-zone",
        "Etc/Definitely_Not_A_Zone",
        "--out",
        sentinel,
      ],
      { clock: fixture.clock(GENERATED_AT) },
    ),
    "INVALID_ARGUMENT",
    "invalid Gantt time zone",
  );
  assert.deepEqual(readFileSync(sentinel), sentinelBytes);

  const conflictOut = join(outputDirectory, "conflict.html");
  assertCliFailure(
    runHtmlCli(
      [
        "gantt",
        "--project",
        fixture.project,
        "--continuous",
        "--time-zone",
        "UTC",
        "--out",
        conflictOut,
      ],
      { clock: fixture.clock(GENERATED_AT) },
    ),
    "INVALID_ARGUMENT",
    "continuous and time-zone conflict",
  );
  assert.equal(existsSync(conflictOut), false);

  const malformed = [
    ["gantt", "--project", fixture.project, "--time-zone"],
    [
      "gantt",
      "--project",
      fixture.project,
      "--time-zone",
      "UTC",
      "--time-zone",
      "Asia/Tokyo",
    ],
    [
      "gantt",
      "--project",
      fixture.project,
      "--continuous",
      "--continuous",
    ],
    ["gantt", "--project", fixture.project, "--continuous", "true"],
  ];
  for (const [index, args] of malformed.entries()) {
    assertCliFailure(
      runHtmlCli(args, { clock: fixture.clock(GENERATED_AT) }),
      "INVALID_ARGUMENT",
      `malformed calendar option ${index}`,
    );
  }

  const emptyProject = join(fixture.root, "uninitialized");
  mkdirSync(emptyProject);
  const forbiddenCases = [
    [
      "export time-zone",
      [
        "export",
        "--project",
        emptyProject,
        "--time-zone",
        "UTC",
        "--out",
        join(outputDirectory, "export-zone.html"),
      ],
    ],
    [
      "export continuous",
      [
        "export",
        "--project",
        emptyProject,
        "--continuous",
        "--out",
        join(outputDirectory, "export-continuous.html"),
      ],
    ],
    [
      "repo time-zone",
      [
        "repo",
        "--project",
        emptyProject,
        "--time-zone",
        "UTC",
        "--out",
        join(outputDirectory, "repo-zone.html"),
      ],
    ],
    [
      "repo continuous",
      [
        "repo",
        "--project",
        emptyProject,
        "--continuous",
        "--out",
        join(outputDirectory, "repo-continuous.html"),
      ],
    ],
    [
      "er time-zone",
      [
        "er",
        "--db",
        join(fixture.root, "missing.sqlite"),
        "--out",
        join(outputDirectory, "er-zone.html"),
        "--time-zone",
        "UTC",
      ],
    ],
    [
      "er continuous",
      [
        "er",
        "--db",
        join(fixture.root, "missing.sqlite"),
        "--out",
        join(outputDirectory, "er-continuous.html"),
        "--continuous",
      ],
    ],
  ];
  for (const [label, args] of forbiddenCases) {
    const outIndex = args.indexOf("--out");
    const out = outIndex === -1 ? null : args[outIndex + 1];
    assertCliFailure(runHtmlCli(args), "INVALID_ARGUMENT", label);
    if (out !== null) assert.equal(existsSync(out), false, label);
  }

  assert.deepEqual(
    readdirSync(outputDirectory)
      .filter((name) => name.includes(".tmp-")),
    [],
  );
});

test(
  "workweek enforces the 1973 lower bound, uses week-scale arithmetic, rejects year overflow, and leaves continuous pre-1973 behavior unchanged",
  { timeout: 10_000 },
  async () => {
    const { buildSchedule } = await contractModules();
    const beforeLimit = "1972-12-31T23:59:59.999Z";
    const historical = minimalPlannedInput({
      createdAt: "1972-01-01T00:00:00.000Z",
    });
    assertCode(
      () =>
        buildSchedule({
          ...historical,
          generatedAt: beforeLimit,
          pointsPerDay: 1,
          calendar: "workweek",
          timeZone: "Africa/Monrovia",
        }),
      "INVALID_ARGUMENT",
      "pre-1973 workweek",
    );

    const continuous = buildSchedule({
      ...historical,
      generatedAt: beforeLimit,
      pointsPerDay: 1,
    });
    assert.equal(nodeById(continuous, "ONLY").start, Date.parse(beforeLimit));
    assert.equal(
      nodeById(continuous, "ONLY").end,
      Date.parse("1973-01-01T23:59:59.999Z"),
    );

    const longSchedule = buildSchedule({
      ...minimalPlannedInput({
        createdAt: "2022-01-01T00:00:00.000Z",
        points: 8,
      }),
      generatedAt: "2022-01-03T09:00:00.000Z",
      pointsPerDay: 0.001,
      calendar: "workweek",
      timeZone: "UTC",
    });
    assert.equal(
      nodeById(longSchedule, "ONLY").start,
      Date.parse("2022-01-03T09:00:00.000Z"),
    );
    assert.equal(
      nodeById(longSchedule, "ONLY").end,
      Date.parse("2052-08-30T17:00:00.000Z"),
    );

    assertCode(
      () =>
        buildSchedule({
          ...minimalPlannedInput({ points: 1 }),
          generatedAt: "9999-12-31T17:00:00.000Z",
          pointsPerDay: 1,
          calendar: "workweek",
          timeZone: "UTC",
        }),
      "INVALID_ARGUMENT",
      "workweek year overflow",
    );
  },
);
