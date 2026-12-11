import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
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
const projectCliPath = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const scheduleCliPath = fileURLToPath(
  new URL("../src/schedule-cli.js", import.meta.url),
);
const scheduleModuleUrl = new URL("../src/schedule.js", import.meta.url).href;
const scheduleDatabaseName = "project.sqlite";

let scheduleModulePromise;

async function scheduleApi() {
  scheduleModulePromise ??= import(scheduleModuleUrl);
  const module = await scheduleModulePromise;
  return {
    planSchedule(projectDir, options) {
      return module.planSchedule(projectDir, {
        ...options,
        calendar: "continuous",
      });
    },
  };
}

function temporaryDirectory(t, prefix = "pm-schedule-acceptance-") {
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

function nodeArguments(path, args, clock) {
  const result = [];
  if (clock) result.push("--import", pathToFileURL(clock).href);
  result.push(path, ...args);
  return result;
}

function runProgram(path, args, options = {}) {
  return spawnSync(
    process.execPath,
    nodeArguments(path, args, options.clock),
    {
      cwd: options.cwd ?? repositoryRoot,
      encoding: "utf8",
      timeout: options.timeout ?? 30_000,
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      env: { ...process.env, ...(options.env ?? {}) },
    },
  );
}

function startProgram(t, path, args, options = {}) {
  const child = spawn(process.execPath, nodeArguments(path, args, options.clock), {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const maximum = options.maxBuffer ?? 16 * 1024 * 1024;
  const timeout = options.timeout ?? 30_000;
  let stdout = "";
  let stderr = "";
  let spawnError;
  let timedOut = false;

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (Buffer.byteLength(stdout, "utf8") > maximum && child.exitCode === null) {
      child.kill("SIGKILL");
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (Buffer.byteLength(stderr, "utf8") > maximum && child.exitCode === null) {
      child.kill("SIGKILL");
    }
  });

  const completed = new Promise((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.exitCode === null) child.kill("SIGKILL");
    }, timeout);
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({
        status,
        signal,
        stdout,
        stderr,
        error: spawnError,
        timedOut,
      });
    });
  });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await completed;
  });
  return { child, completed };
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

function exactKeys(value, expected, label) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), label);
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected or missing fields`,
  );
}

function assertProgramSuccess(result, label) {
  assert.equal(result.error, undefined, `${label}: ${result.error?.message}`);
  assert.equal(result.timedOut, undefined, `${label}: synchronous result expected`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  return parseSingleJsonLine(result.stdout, `${label} stdout`);
}

function assertAsyncProgramSuccess(result, label) {
  assert.equal(result.error, undefined, `${label}: ${result.error?.message}`);
  assert.equal(result.timedOut, false, `${label}: timed out`);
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
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(payload.error.code, code, `${label}: error code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  return payload;
}

function createSyntheticProject(
  t,
  {
    prefix = "pm-schedule-project-",
    createdAt = "2025-01-01T00:00:00.000Z",
    name = "Synthetic schedule project",
    objective = "Verify the published T-069 scheduling contract",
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
        name,
        "--objective",
        objective,
      ],
      { clock: clock(createdAt) },
    ),
    "project init",
  );

  const fixture = {
    root,
    project,
    id: initialized.id,
    revision: initialized.revision,
    createdAt,
    clock,
  };

  fixture.batchFile = (changes, expectedRevision = fixture.revision) => {
    const path = join(root, `batch-${++batchIndex}.json`);
    writeFileSync(
      path,
      `${JSON.stringify({
        expectedRevision,
        actor: "independent-schedule-tester",
        reason: "exercise the published T-069 schedule contract",
        changes,
      })}\n`,
    );
    return path;
  };

  fixture.apply = (changes, at = createdAt) => {
    const file = fixture.batchFile(changes);
    const result = assertProgramSuccess(
      runProjectCli(["apply", "--project", project, "--file", file], {
        clock: clock(at),
        timeout: 60_000,
      }),
      `project apply r${fixture.revision + 1}`,
    );
    fixture.revision = result.revision;
    return result;
  };

  return fixture;
}

function applyChunks(fixture, changes, at, size = 200) {
  for (let offset = 0; offset < changes.length; offset += size) {
    fixture.apply(changes.slice(offset, offset + size), at);
  }
}

function input(id, kind = "user") {
  return {
    op: "input.add",
    id,
    kind,
    text: `Synthetic source ${id}`,
    source: "synthetic T-069 acceptance fixture",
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

function bareTaskNode(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Task ${id}`,
    ...overrides,
  };
}

function weightChanges(nodeId, points, inputId = "U-SCHEDULE") {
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

function ownerSet(nodeId, owner, inputId = "U-SCHEDULE") {
  return { op: "owner.set", nodeId, owner, inputId };
}

function dependencyAdd(
  prerequisiteId,
  dependentId,
  inputId = "O-SCHEDULE",
) {
  return { op: "dependency.add", prerequisiteId, dependentId, inputId };
}

function compareCodePoints(left, right) {
  const leftPoints = [...left].map((value) => value.codePointAt(0));
  const rightPoints = [...right].map((value) => value.codePointAt(0));
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    if (leftPoints[index] !== rightPoints[index]) {
      return leftPoints[index] - rightPoints[index];
    }
  }
  return leftPoints.length - rightPoints.length;
}

function assertIsoMilliseconds(value, label) {
  assert.equal(typeof value, "string", `${label}: timestamp type`);
  assert.match(
    value,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u,
    `${label}: timestamp format`,
  );
  assert.equal(Number.isFinite(Date.parse(value)), true, `${label}: invalid time`);
}

function assertWaitsFor(value, label) {
  assert.ok(Array.isArray(value), `${label}: waitsFor must be an array`);
  assert.ok(value.every((id) => typeof id === "string"), `${label}: ID type`);
  assert.equal(new Set(value).size, value.length, `${label}: duplicate IDs`);
  assert.deepEqual(
    value,
    [...value].sort(compareCodePoints),
    `${label}: IDs must use code-point order`,
  );
}

function assertScheduleShape(value) {
  exactKeys(
    value,
    [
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
    ],
    "schedule result",
  );
  assert.equal(typeof value.projectId, "string");
  assert.notEqual(value.projectId.length, 0);
  assert.ok(Number.isSafeInteger(value.revision) && value.revision > 0);
  assert.ok(value.rootId === null || typeof value.rootId === "string");
  assertIsoMilliseconds(value.generatedAt, "schedule.generatedAt");
  assert.equal(value.calendar, "continuous");
  assert.equal(value.timeZone, "UTC");
  assert.ok(Number.isSafeInteger(value.workers));
  assert.ok(value.workers >= 1 && value.workers <= 64);
  assert.ok(
    value.pointsPerDay === null ||
      (typeof value.pointsPerDay === "number" &&
        Number.isFinite(value.pointsPerDay) &&
        value.pointsPerDay >= 0),
  );
  assert.ok(
    ["specified", "automatic", "unavailable"].includes(value.velocitySource),
  );
  if (value.finishAt !== null) assertIsoMilliseconds(value.finishAt, "finishAt");
  assert.ok(Array.isArray(value.tasks));
  assert.ok(Array.isArray(value.unscheduled));

  for (const [index, entry] of value.tasks.entries()) {
    const label = `tasks[${index}]`;
    exactKeys(
      entry,
      ["id", "title", "state", "owner", "points", "start", "end", "waitsFor"],
      label,
    );
    assert.equal(typeof entry.id, "string");
    assert.equal(typeof entry.title, "string");
    assert.ok(["planned", "in_progress"].includes(entry.state));
    assert.ok(entry.owner === null || typeof entry.owner === "string");
    assert.ok([1, 2, 3, 5, 8].includes(entry.points));
    assertIsoMilliseconds(entry.start, `${label}.start`);
    assertIsoMilliseconds(entry.end, `${label}.end`);
    assert.ok(Date.parse(entry.end) >= Date.parse(entry.start));
    assertWaitsFor(entry.waitsFor, label);
  }

  for (const [index, entry] of value.unscheduled.entries()) {
    const label = `unscheduled[${index}]`;
    exactKeys(
      entry,
      ["id", "title", "state", "owner", "points", "reason", "waitsFor"],
      label,
    );
    assert.equal(typeof entry.id, "string");
    assert.equal(typeof entry.title, "string");
    assert.ok(["planned", "in_progress", "blocked"].includes(entry.state));
    assert.ok(entry.owner === null || typeof entry.owner === "string");
    assert.ok(entry.points === null || [1, 2, 3, 5, 8].includes(entry.points));
    assert.ok(
      [
        "blocked",
        "missing_points",
        "no_velocity",
        "cycle",
        "waiting_unscheduled",
      ].includes(entry.reason),
    );
    assertWaitsFor(entry.waitsFor, label);
  }

  const expectedFinish = value.tasks.reduce(
    (latest, entry) =>
      latest === null || Date.parse(entry.end) > Date.parse(latest)
        ? entry.end
        : latest,
    null,
  );
  assert.equal(value.finishAt, expectedFinish, "finishAt must cover selected tasks");
  return value;
}

function assertScheduleCliSuccess(result, expected = null, label = "schedule CLI") {
  const payload = assertScheduleShape(assertProgramSuccess(result, label));
  if (expected !== null) assert.deepEqual(payload, expected, `${label}: payload`);
  return payload;
}

async function assertRejectsCode(operation, code, label = code) {
  await assert.rejects(
    async () => operation(),
    (error) => {
      assert.equal(error?.code, code, `${label}: error code`);
      return true;
    },
  );
}

function entriesById(entries) {
  return new Map(entries.map((entry) => [entry.id, entry]));
}

test("the published module exports only planSchedule and CLI help advertises the contracted command", async () => {
  const module = await scheduleApi();
  assert.deepEqual(Object.keys(module), ["planSchedule"]);
  assert.equal(typeof module.planSchedule, "function");

  const help = assertProgramSuccess(runScheduleCli(["--help"]), "global help");
  const helpText = JSON.stringify(help);
  for (const fragment of [
    "schedule-cli.js",
    "plan",
    "--project",
    "--root",
    "--workers",
    "--points-per-day",
    "--time-zone",
    "--continuous",
  ]) {
    assert.ok(helpText.includes(fragment), `help is missing ${fragment}`);
  }
});

test("event scheduling honors priority, worker slots, same-owner serialization, release-before-start, full in-progress points, and output ordering", async (t) => {
  const fixture = createSyntheticProject(t, { prefix: "pm-schedule-events-" });
  fixture.apply(
    [
      input("U-SCHEDULE"),
      taskNode("A-PLANNED-FIRST"),
      taskNode("B-IP-A1", { state: "in_progress" }),
      taskNode("C-IP-A2", { state: "in_progress" }),
      taskNode("D-PLANNED-B2"),
      taskNode("E-FREE"),
      ...weightChanges("A-PLANNED-FIRST", 3),
      ...weightChanges("B-IP-A1", 2),
      ...weightChanges("C-IP-A2", 1),
      ...weightChanges("D-PLANNED-B2", 1),
      ...weightChanges("E-FREE", 2),
      ownerSet("A-PLANNED-FIRST", "Owner B"),
      ownerSet("B-IP-A1", "Owner A"),
      ownerSet("C-IP-A2", "Owner A"),
      ownerSet("D-PLANNED-B2", "Owner B"),
    ],
    "2025-01-01T01:00:00.000Z",
  );

  const { planSchedule } = await scheduleApi();
  const result = assertScheduleShape(
    await planSchedule(fixture.project, {
      rootId: null,
      workers: 2,
      pointsPerDay: 24,
      generatedAt: "2025-01-03T00:00:00.000Z",
    }),
  );
  assert.equal(result.projectId, fixture.id);
  assert.equal(result.revision, fixture.revision);
  assert.equal(result.workers, 2);
  assert.equal(result.pointsPerDay, 24);
  assert.equal(result.velocitySource, "specified");
  assert.deepEqual(result.unscheduled, []);
  assert.deepEqual(
    result.tasks.map(({ id, start, end }) => ({ id, start, end })),
    [
      {
        id: "B-IP-A1",
        start: "2025-01-03T00:00:00.000Z",
        end: "2025-01-03T02:00:00.000Z",
      },
      {
        id: "A-PLANNED-FIRST",
        start: "2025-01-03T00:00:00.000Z",
        end: "2025-01-03T03:00:00.000Z",
      },
      {
        id: "C-IP-A2",
        start: "2025-01-03T02:00:00.000Z",
        end: "2025-01-03T03:00:00.000Z",
      },
      {
        id: "D-PLANNED-B2",
        start: "2025-01-03T03:00:00.000Z",
        end: "2025-01-03T04:00:00.000Z",
      },
      {
        id: "E-FREE",
        start: "2025-01-03T03:00:00.000Z",
        end: "2025-01-03T05:00:00.000Z",
      },
    ],
  );
  assert.equal(entriesById(result.tasks).get("E-FREE").owner, null);
  assert.equal(result.finishAt, "2025-01-03T05:00:00.000Z");
});

test("effective owners use the leaf, then nearest assigned ancestor, while default workers count distinct effective non-null owners", async (t) => {
  const fixture = createSyntheticProject(t, { prefix: "pm-schedule-owners-" });
  fixture.apply(
    [
      input("U-SCHEDULE"),
      taskNode("A-ROOT"),
      taskNode("A-OUTER", { parentId: "A-ROOT" }),
      taskNode("B-INNER", { parentId: "A-ROOT" }),
      taskNode("A-INNER", { parentId: "B-INNER" }),
      taskNode("B-DIRECT", { parentId: "B-INNER" }),
      taskNode("C-OUTER-SECOND", { parentId: "A-ROOT" }),
      taskNode("Z-UNOWNED"),
      ...weightChanges("A-OUTER", 1),
      ...weightChanges("A-INNER", 1),
      ...weightChanges("B-DIRECT", 1),
      ...weightChanges("C-OUTER-SECOND", 1),
      ...weightChanges("Z-UNOWNED", 1),
      ownerSet("A-ROOT", "Outer owner"),
      ownerSet("B-INNER", "Inner owner"),
      ownerSet("B-DIRECT", "Direct owner"),
    ],
    "2025-01-01T01:00:00.000Z",
  );

  const { planSchedule } = await scheduleApi();
  const result = assertScheduleShape(
    await planSchedule(fixture.project, {
      pointsPerDay: 24,
      generatedAt: "2025-01-02T00:00:00.000Z",
    }),
  );
  assert.equal(result.rootId, null);
  assert.equal(result.workers, 3);
  const tasks = entriesById(result.tasks);
  assert.equal(tasks.get("A-OUTER").owner, "Outer owner");
  assert.equal(tasks.get("A-INNER").owner, "Inner owner");
  assert.equal(tasks.get("B-DIRECT").owner, "Direct owner");
  assert.equal(tasks.get("C-OUTER-SECOND").owner, "Outer owner");
  assert.equal(tasks.get("Z-UNOWNED").owner, null);
  for (const id of ["A-OUTER", "A-INNER", "B-DIRECT"]) {
    assert.equal(tasks.get(id).start, "2025-01-02T00:00:00.000Z");
  }
  assert.equal(
    tasks.get("C-OUTER-SECOND").start,
    "2025-01-02T01:00:00.000Z",
  );
  assert.equal(tasks.get("Z-UNOWNED").start, "2025-01-02T01:00:00.000Z");
});

test("automatic velocity is whole-project completed points over project age divided by workers, while an override is per worker", async (t) => {
  const fixture = createSyntheticProject(t, {
    prefix: "pm-schedule-automatic-",
    createdAt: "2025-01-01T00:00:00.000Z",
  });
  fixture.apply(
    [
      input("U-SCHEDULE"),
      taskNode("A-DONE", { state: "done" }),
      taskNode("B-ALICE"),
      taskNode("C-BOB"),
      taskNode("D-UNOWNED"),
      ...weightChanges("A-DONE", 8),
      ...weightChanges("B-ALICE", 2),
      ...weightChanges("C-BOB", 2),
      ...weightChanges("D-UNOWNED", 2),
      ownerSet("B-ALICE", "Alice"),
      ownerSet("C-BOB", "Bob"),
    ],
    "2025-01-01T01:00:00.000Z",
  );

  const { planSchedule } = await scheduleApi();
  const generatedAt = "2025-01-05T00:00:00.000Z";
  const automatic = assertScheduleShape(
    await planSchedule(fixture.project, { generatedAt }),
  );
  assert.equal(automatic.workers, 2);
  assert.equal(automatic.pointsPerDay, 1);
  assert.equal(automatic.velocitySource, "automatic");
  const automaticTasks = entriesById(automatic.tasks);
  assert.equal(automaticTasks.get("B-ALICE").end, "2025-01-07T00:00:00.000Z");
  assert.equal(automaticTasks.get("C-BOB").end, "2025-01-07T00:00:00.000Z");
  assert.equal(automaticTasks.get("D-UNOWNED").start, "2025-01-07T00:00:00.000Z");
  assert.equal(automatic.finishAt, "2025-01-09T00:00:00.000Z");

  const oneWorker = assertScheduleShape(
    await planSchedule(fixture.project, {
      workers: 1,
      generatedAt,
    }),
  );
  assert.equal(oneWorker.pointsPerDay, 2);
  assert.equal(oneWorker.velocitySource, "automatic");
  assert.equal(oneWorker.finishAt, "2025-01-08T00:00:00.000Z");

  const specified = assertScheduleShape(
    await planSchedule(fixture.project, {
      workers: 2,
      pointsPerDay: 2,
      generatedAt,
    }),
  );
  assert.equal(specified.pointsPerDay, 2);
  assert.equal(specified.velocitySource, "specified");
  assert.equal(specified.finishAt, "2025-01-07T00:00:00.000Z");
});

test("blocked, missing-points, and zero or unavailable velocity reasons follow precedence and unscheduled rows stay in plan order", async (t) => {
  const zero = createSyntheticProject(t, { prefix: "pm-schedule-zero-" });
  zero.apply(
    [
      input("U-SCHEDULE"),
      taskNode("A-VELOCITY"),
      taskNode("B-BLOCKED", { state: "blocked" }),
      taskNode("C-MISSING"),
      ...weightChanges("A-VELOCITY", 5),
    ],
    "2025-01-01T01:00:00.000Z",
  );

  const { planSchedule } = await scheduleApi();
  const zeroResult = assertScheduleShape(
    await planSchedule(zero.project, {
      generatedAt: "2025-01-02T00:00:00.000Z",
    }),
  );
  assert.equal(zeroResult.pointsPerDay, 0);
  assert.equal(zeroResult.velocitySource, "automatic");
  assert.deepEqual(
    zeroResult.unscheduled.map(({ id, reason, points }) => ({ id, reason, points })),
    [
      { id: "A-VELOCITY", reason: "no_velocity", points: 5 },
      { id: "B-BLOCKED", reason: "blocked", points: null },
      { id: "C-MISSING", reason: "missing_points", points: null },
    ],
  );

  const unavailable = createSyntheticProject(t, {
    prefix: "pm-schedule-unavailable-",
  });
  unavailable.apply(
    [
      input("U-SCHEDULE"),
      taskNode("A-DONE-MISSING", { state: "done" }),
      taskNode("B-PLANNED"),
      ...weightChanges("B-PLANNED", 3),
    ],
    "2025-01-01T01:00:00.000Z",
  );
  const unavailableResult = assertScheduleShape(
    await planSchedule(unavailable.project, {
      generatedAt: "2025-01-02T00:00:00.000Z",
    }),
  );
  assert.equal(unavailableResult.pointsPerDay, null);
  assert.equal(unavailableResult.velocitySource, "unavailable");
  assert.deepEqual(
    unavailableResult.unscheduled.map(({ id, reason }) => ({ id, reason })),
    [{ id: "B-PLANNED", reason: "no_velocity" }],
  );
});

test("dependencies expand parent endpoints, wait for all pending prerequisite leaves, treat closed descendants as immediately satisfied, and publish sorted deduplicated waitsFor", async (t) => {
  const fixture = createSyntheticProject(t, {
    prefix: "pm-schedule-dependencies-",
  });
  fixture.apply(
    [
      input("U-SCHEDULE"),
      input("O-SCHEDULE", "observation"),
      taskNode("A-DONE", { state: "done" }),
      taskNode("B-AFTER-DONE"),
      taskNode("C-ACTIVE-P"),
      taskNode("A-ACTIVE-L1", { parentId: "C-ACTIVE-P" }),
      taskNode("B-ACTIVE-DONE", {
        parentId: "C-ACTIVE-P",
        state: "done",
      }),
      taskNode("C-ACTIVE-CANCEL", {
        parentId: "C-ACTIVE-P",
        state: "cancelled",
      }),
      taskNode("D-AFTER-ACTIVE"),
      taskNode("E-STALE-P"),
      taskNode("A-STALE-DONE", { parentId: "E-STALE-P", state: "done" }),
      taskNode("B-STALE-CANCEL", {
        parentId: "E-STALE-P",
        state: "cancelled",
      }),
      taskNode("F-AFTER-STALE"),
      taskNode("G-PRE-A"),
      taskNode("H-PRE-Z"),
      taskNode("I-PRE-a"),
      taskNode("J-DEP-P"),
      taskNode("A-DEP-L1", { parentId: "J-DEP-P" }),
      taskNode("B-DEP-L2", { parentId: "J-DEP-P" }),
      ...weightChanges("B-AFTER-DONE", 1),
      ...weightChanges("A-ACTIVE-L1", 2),
      ...weightChanges("D-AFTER-ACTIVE", 1),
      ...weightChanges("F-AFTER-STALE", 1),
      ...weightChanges("G-PRE-A", 1),
      ...weightChanges("H-PRE-Z", 2),
      ...weightChanges("I-PRE-a", 3),
      ...weightChanges("A-DEP-L1", 1),
      ...weightChanges("B-DEP-L2", 1),
      dependencyAdd("A-DONE", "B-AFTER-DONE"),
      dependencyAdd("C-ACTIVE-P", "D-AFTER-ACTIVE"),
      dependencyAdd("E-STALE-P", "F-AFTER-STALE"),
      dependencyAdd("G-PRE-A", "J-DEP-P"),
      dependencyAdd("H-PRE-Z", "J-DEP-P"),
      dependencyAdd("I-PRE-a", "J-DEP-P"),
      dependencyAdd("G-PRE-A", "A-DEP-L1"),
    ],
    "2025-01-01T01:00:00.000Z",
  );

  const { planSchedule } = await scheduleApi();
  const result = assertScheduleShape(
    await planSchedule(fixture.project, {
      workers: 20,
      pointsPerDay: 24,
      generatedAt: "2025-01-02T00:00:00.000Z",
    }),
  );
  assert.deepEqual(result.unscheduled, []);
  const tasks = entriesById(result.tasks);
  assert.equal(tasks.get("B-AFTER-DONE").start, "2025-01-02T00:00:00.000Z");
  assert.deepEqual(tasks.get("B-AFTER-DONE").waitsFor, []);
  assert.equal(tasks.get("D-AFTER-ACTIVE").start, "2025-01-02T02:00:00.000Z");
  assert.deepEqual(tasks.get("D-AFTER-ACTIVE").waitsFor, ["C-ACTIVE-P"]);
  assert.equal(tasks.get("F-AFTER-STALE").start, "2025-01-02T00:00:00.000Z");
  assert.deepEqual(tasks.get("F-AFTER-STALE").waitsFor, ["E-STALE-P"]);
  for (const id of ["A-DEP-L1", "B-DEP-L2"]) {
    assert.equal(tasks.get(id).start, "2025-01-02T03:00:00.000Z");
    assert.deepEqual(tasks.get(id).waitsFor, ["G-PRE-A", "H-PRE-Z", "I-PRE-a"]);
  }
});

test("cancelled, blocked, missing-point, and already-unscheduled prerequisites propagate waiting_unscheduled", async (t) => {
  const fixture = createSyntheticProject(t, {
    prefix: "pm-schedule-unsatisfied-",
  });
  fixture.apply(
    [
      input("U-SCHEDULE"),
      input("O-SCHEDULE", "observation"),
      taskNode("A-CANCELLED", { state: "cancelled" }),
      taskNode("B-WAIT-CANCEL"),
      taskNode("C-BLOCK-P"),
      taskNode("A-BLOCK-LEAF", { parentId: "C-BLOCK-P", state: "blocked" }),
      taskNode("D-WAIT-BLOCK"),
      taskNode("E-MISS-P"),
      taskNode("A-MISS-LEAF", { parentId: "E-MISS-P" }),
      taskNode("F-WAIT-MISS"),
      taskNode("G-CHAIN"),
      ...weightChanges("B-WAIT-CANCEL", 1),
      ...weightChanges("A-BLOCK-LEAF", 1),
      ...weightChanges("D-WAIT-BLOCK", 1),
      ...weightChanges("F-WAIT-MISS", 1),
      ...weightChanges("G-CHAIN", 1),
      dependencyAdd("A-CANCELLED", "B-WAIT-CANCEL"),
      dependencyAdd("C-BLOCK-P", "D-WAIT-BLOCK"),
      dependencyAdd("E-MISS-P", "F-WAIT-MISS"),
      dependencyAdd("B-WAIT-CANCEL", "G-CHAIN"),
    ],
    "2025-01-01T01:00:00.000Z",
  );

  const { planSchedule } = await scheduleApi();
  const result = assertScheduleShape(
    await planSchedule(fixture.project, {
      workers: 8,
      pointsPerDay: 24,
      generatedAt: "2025-01-02T00:00:00.000Z",
    }),
  );
  assert.deepEqual(result.tasks, []);
  assert.deepEqual(
    result.unscheduled.map(({ id, reason, waitsFor }) => ({ id, reason, waitsFor })),
    [
      {
        id: "B-WAIT-CANCEL",
        reason: "waiting_unscheduled",
        waitsFor: ["A-CANCELLED"],
      },
      { id: "A-BLOCK-LEAF", reason: "blocked", waitsFor: [] },
      {
        id: "D-WAIT-BLOCK",
        reason: "waiting_unscheduled",
        waitsFor: ["C-BLOCK-P"],
      },
      { id: "A-MISS-LEAF", reason: "missing_points", waitsFor: [] },
      {
        id: "F-WAIT-MISS",
        reason: "waiting_unscheduled",
        waitsFor: ["E-MISS-P"],
      },
      {
        id: "G-CHAIN",
        reason: "waiting_unscheduled",
        waitsFor: ["B-WAIT-CANCEL"],
      },
    ],
  );
});

test("parent expansion detects only leaves in the dependency cycle, downstream leaves wait on it, and no_velocity takes precedence", async (t) => {
  const fixture = createSyntheticProject(t, { prefix: "pm-schedule-cycle-" });
  fixture.apply(
    [
      input("U-SCHEDULE"),
      input("O-SCHEDULE", "observation"),
      taskNode("A-PA"),
      taskNode("A-A1", { parentId: "A-PA" }),
      taskNode("B-A2", { parentId: "A-PA" }),
      taskNode("B-PB"),
      taskNode("A-B1", { parentId: "B-PB" }),
      taskNode("B-B2", { parentId: "B-PB" }),
      ...weightChanges("A-A1", 1),
      ...weightChanges("B-A2", 1),
      ...weightChanges("A-B1", 1),
      ...weightChanges("B-B2", 1),
      dependencyAdd("A-A1", "B-PB"),
      dependencyAdd("A-B1", "A-PA"),
    ],
    "2025-01-01T01:00:00.000Z",
  );

  const { planSchedule } = await scheduleApi();
  const generatedAt = "2025-01-02T00:00:00.000Z";
  const noVelocity = assertScheduleShape(
    await planSchedule(fixture.project, { workers: 2, generatedAt }),
  );
  assert.deepEqual(
    noVelocity.unscheduled.map(({ id, reason }) => ({ id, reason })),
    [
      { id: "A-A1", reason: "no_velocity" },
      { id: "B-A2", reason: "no_velocity" },
      { id: "A-B1", reason: "no_velocity" },
      { id: "B-B2", reason: "no_velocity" },
    ],
  );

  const cycled = assertScheduleShape(
    await planSchedule(fixture.project, {
      workers: 2,
      pointsPerDay: 24,
      generatedAt,
    }),
  );
  assert.deepEqual(
    cycled.unscheduled.map(({ id, reason, waitsFor }) => ({ id, reason, waitsFor })),
    [
      { id: "A-A1", reason: "cycle", waitsFor: ["A-B1"] },
      { id: "B-A2", reason: "waiting_unscheduled", waitsFor: ["A-B1"] },
      { id: "A-B1", reason: "cycle", waitsFor: ["A-A1"] },
      { id: "B-B2", reason: "waiting_unscheduled", waitsFor: ["A-A1"] },
    ],
  );
});

test("root selection filters only output, preserves whole-project dates, recomputes selected finishAt, matches CLI current time, stays read-only, and rejects missing roots", async (t) => {
  const fixture = createSyntheticProject(t, { prefix: "pm-schedule-root-" });
  fixture.apply(
    [
      input("U-SCHEDULE"),
      taskNode("A-OUT-BEFORE"),
      taskNode("B-SELECT"),
      taskNode("A-SELECT-LEAF", { parentId: "B-SELECT" }),
      taskNode("C-OUT-AFTER"),
      ...weightChanges("A-OUT-BEFORE", 1),
      ...weightChanges("A-SELECT-LEAF", 1),
      ...weightChanges("C-OUT-AFTER", 2),
    ],
    "2025-01-01T01:00:00.000Z",
  );

  const generatedAt = "2025-01-03T00:00:00.000Z";
  const database = join(fixture.project, ".pm", scheduleDatabaseName);
  const beforeBytes = readFileSync(database);
  const beforeEntries = readdirSync(join(fixture.project, ".pm")).sort();
  const { planSchedule } = await scheduleApi();
  const full = assertScheduleShape(
    await planSchedule(fixture.project, {
      workers: 1,
      pointsPerDay: 24,
      generatedAt,
    }),
  );
  const branch = assertScheduleShape(
    await planSchedule(fixture.project, {
      rootId: "B-SELECT",
      workers: 1,
      pointsPerDay: 24,
      generatedAt,
    }),
  );
  assert.equal(full.finishAt, "2025-01-03T04:00:00.000Z");
  assert.equal(branch.finishAt, "2025-01-03T02:00:00.000Z");
  assert.deepEqual(branch.tasks.map(({ id }) => id), ["A-SELECT-LEAF"]);
  assert.deepEqual(
    branch.tasks[0],
    entriesById(full.tasks).get("A-SELECT-LEAF"),
  );

  const cli = assertScheduleCliSuccess(
    runScheduleCli(
      [
        "plan",
        "--project",
        fixture.project,
        "--root",
        "B-SELECT",
        "--workers",
        "1",
        "--points-per-day",
        "24",
        "--continuous",
      ],
      { clock: fixture.clock(generatedAt) },
    ),
    branch,
    "root CLI",
  );
  assert.equal(cli.generatedAt, generatedAt);
  assert.deepEqual(readFileSync(database), beforeBytes);
  assert.deepEqual(
    readdirSync(join(fixture.project, ".pm")).sort(),
    beforeEntries,
  );

  await assertRejectsCode(
    () =>
      planSchedule(fixture.project, {
        rootId: "MISSING",
        workers: 1,
        pointsPerDay: 24,
        generatedAt,
      }),
    "NOT_FOUND",
  );
  assertCliFailure(
    runScheduleCli(
      [
        "plan",
        "--project",
        fixture.project,
        "--root",
        "MISSING",
        "--workers",
        "1",
        "--points-per-day",
        "24",
        "--continuous",
      ],
      { clock: fixture.clock(generatedAt) },
    ),
    "NOT_FOUND",
    "missing CLI root",
  );
});

test("an empty plan is deterministic, returns no rows and null finishAt, and does not use randomness", async (t) => {
  const fixture = createSyntheticProject(t, { prefix: "pm-schedule-empty-" });
  const { planSchedule } = await scheduleApi();
  const options = Object.freeze({
    generatedAt: "2025-01-02T12:34:56.789Z",
  });
  const originalRandom = Math.random;
  let first;
  let second;
  try {
    Math.random = () => {
      throw new Error("planSchedule must not use randomness");
    };
    first = assertScheduleShape(await planSchedule(fixture.project, options));
    second = assertScheduleShape(await planSchedule(fixture.project, options));
  } finally {
    Math.random = originalRandom;
  }
  assert.deepEqual(second, first);
  assert.equal(first.projectId, fixture.id);
  assert.equal(first.revision, fixture.revision);
  assert.equal(first.rootId, null);
  assert.equal(first.workers, 1);
  assert.equal(first.pointsPerDay, 0);
  assert.equal(first.velocitySource, "automatic");
  assert.equal(first.finishAt, null);
  assert.deepEqual(first.tasks, []);
  assert.deepEqual(first.unscheduled, []);
  assert.deepEqual(options, { generatedAt: "2025-01-02T12:34:56.789Z" });
});

test("API and CLI reject out-of-contract arguments with forecast-compatible JSON errors and accept numeric boundaries", async (t) => {
  const fixture = createSyntheticProject(t, { prefix: "pm-schedule-arguments-" });
  const { planSchedule } = await scheduleApi();
  const generatedAt = "2025-01-02T00:00:00.000Z";
  const invalidApiCalls = [
    () => planSchedule("", { generatedAt }),
    () => planSchedule(fixture.project, { workers: 0, generatedAt }),
    () => planSchedule(fixture.project, { workers: 65, generatedAt }),
    () => planSchedule(fixture.project, { workers: 1.5, generatedAt }),
    () => planSchedule(fixture.project, { workers: "1", generatedAt }),
    () => planSchedule(fixture.project, { pointsPerDay: 0, generatedAt }),
    () => planSchedule(fixture.project, { pointsPerDay: 1000.001, generatedAt }),
    () => planSchedule(fixture.project, { pointsPerDay: 1.0001, generatedAt }),
    () => planSchedule(fixture.project, { pointsPerDay: "1", generatedAt }),
    () => planSchedule(fixture.project, { rootId: "bad root", generatedAt }),
    () => planSchedule(fixture.project, { generatedAt: "not-a-time" }),
    () => planSchedule(fixture.project, { generatedAt, extra: true }),
  ];
  for (const [index, operation] of invalidApiCalls.entries()) {
    await assertRejectsCode(operation, "INVALID_ARGUMENT", `API invalid ${index}`);
  }

  const nonProject = join(temporaryDirectory(t, "pm-schedule-not-init-"), "project");
  mkdirSync(nonProject);
  await assertRejectsCode(
    () => planSchedule(nonProject, { generatedAt }),
    "NOT_INITIALIZED",
  );

  const invalidCliArguments = [
    [],
    ["unknown"],
    ["plan"],
    ["plan", "positional"],
    ["plan", "--project", fixture.project, "--unknown", "x"],
    [
      "plan",
      "--project",
      fixture.project,
      "--project",
      fixture.project,
    ],
    ["plan", "--project", fixture.project, "--workers"],
    ["plan", "--project", fixture.project, "--workers", "0"],
    ["plan", "--project", fixture.project, "--workers", "65"],
    ["plan", "--project", fixture.project, "--workers", "1.5"],
    ["plan", "--project", fixture.project, "--workers", "01"],
    ["plan", "--project", fixture.project, "--points-per-day", "0"],
    ["plan", "--project", fixture.project, "--points-per-day", ".5"],
    ["plan", "--project", fixture.project, "--points-per-day", "1.0001"],
    ["plan", "--project", fixture.project, "--points-per-day", "1000.001"],
    [
      "plan",
      "--project",
      fixture.project,
      "--points-per-day",
      "1",
      "--points-per-day",
      "2",
    ],
  ];
  for (const [index, args] of invalidCliArguments.entries()) {
    assertCliFailure(
      runScheduleCli(args, { clock: fixture.clock(generatedAt) }),
      "INVALID_ARGUMENT",
      `CLI invalid ${index}`,
    );
  }

  assertCliFailure(
    runScheduleCli(["plan", "--project", nonProject], {
      clock: fixture.clock(generatedAt),
    }),
    "NOT_INITIALIZED",
    "CLI not initialized",
  );

  const boundary = assertScheduleCliSuccess(
    runScheduleCli(
      [
        "plan",
        "--project",
        fixture.project,
        "--workers",
        "64",
        "--points-per-day",
        "1000.000",
        "--continuous",
      ],
      { clock: fixture.clock(generatedAt) },
    ),
    null,
    "CLI numeric boundaries",
  );
  assert.equal(boundary.workers, 64);
  assert.equal(boundary.pointsPerDay, 1000);
  assert.equal(boundary.velocitySource, "specified");
});

test(
  "the scheduler handles the existing 10000-node and 5000-edge limits and a concurrent atomic owner change never mixes revisions",
  { timeout: 180_000 },
  async (t) => {
    const fixture = createSyntheticProject(t, {
      prefix: "pm-schedule-limits-",
    });
    fixture.apply(
      [input("O-SCHEDULE", "observation"), input("U-SCHEDULE")],
      "2025-01-01T00:01:00.000Z",
    );

    const nodes = [];
    for (let index = 0; index < 10_000; index += 1) {
      const id = `N${String(index).padStart(5, "0")}`;
      nodes.push(
        index < 6
          ? taskNode(id, { state: "done" })
          : bareTaskNode(id),
      );
    }
    applyChunks(
      fixture,
      nodes,
      "2025-01-01T00:02:00.000Z",
    );

    const prerequisiteIds = new Array(6)
      .fill(null)
      .map((_, index) => `N${String(index).padStart(5, "0")}`);
    const dependentIds = new Array(994)
      .fill(null)
      .map((_, index) => `N${String(index + 6).padStart(5, "0")}`);
    const edges = [];
    outer: for (const prerequisiteId of prerequisiteIds) {
      for (const dependentId of dependentIds) {
        edges.push(dependencyAdd(prerequisiteId, dependentId));
        if (edges.length === 5_000) break outer;
      }
    }
    assert.equal(edges.length, 5_000, "fixture must hit the stored edge limit");
    applyChunks(
      fixture,
      edges,
      "2025-01-01T00:03:00.000Z",
    );
    fixture.apply(
      [ownerSet("N00006", "Before")],
      "2025-01-01T00:04:00.000Z",
    );

    const { planSchedule } = await scheduleApi();
    const beforeRevision = fixture.revision;
    const writerFile = fixture.batchFile(
      [ownerSet("N00006", "After")],
      beforeRevision,
    );
    const writer = startProgram(
      t,
      projectCliPath,
      ["apply", "--project", fixture.project, "--file", writerFile],
      {
        clock: fixture.clock("2025-01-01T00:05:00.000Z"),
        timeout: 60_000,
      },
    );

    let concurrentResult;
    let scheduleError;
    try {
      concurrentResult = await planSchedule(fixture.project, {
        workers: 64,
        pointsPerDay: 24,
        generatedAt: "2025-01-02T00:00:00.000Z",
      });
    } catch (error) {
      scheduleError = error;
    }
    const writerResult = await writer.completed;
    const writerPayload = assertAsyncProgramSuccess(writerResult, "concurrent writer");
    fixture.revision = writerPayload.revision;
    if (scheduleError) throw scheduleError;

    const concurrent = assertScheduleShape(concurrentResult);
    assert.equal(concurrent.tasks.length, 0);
    assert.equal(concurrent.unscheduled.length, 9_994);
    assert.equal(concurrent.unscheduled[0].id, "N00006");
    assert.equal(concurrent.unscheduled.at(-1).id, "N09999");
    assert.ok(
      concurrent.unscheduled.every(
        (entry) => entry.reason === "missing_points" && entry.waitsFor.length === 0,
      ),
    );
    const concurrentOwner = concurrent.unscheduled[0].owner;
    assert.ok(
      (concurrent.revision === beforeRevision && concurrentOwner === "Before") ||
        (concurrent.revision === writerPayload.revision && concurrentOwner === "After"),
      `mixed read: revision ${concurrent.revision}, owner ${concurrentOwner}`,
    );

    const after = assertScheduleShape(
      await planSchedule(fixture.project, {
        workers: 64,
        pointsPerDay: 24,
        generatedAt: "2025-01-02T00:00:00.000Z",
      }),
    );
    assert.equal(after.revision, writerPayload.revision);
    assert.equal(after.unscheduled.length, 9_994);
    assert.equal(after.unscheduled[0].owner, "After");
  },
);
