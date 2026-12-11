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
import { DatabaseSync } from "node:sqlite";
import { planSchedule } from "../src/schedule.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { validateBatch, validateProject } from "../src/project-validation.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const scheduleCliPath = fileURLToPath(
  new URL("../src/schedule-cli.js", import.meta.url),
);
const DAY_MS = 24 * 60 * 60 * 1000;

function temporaryDirectory(t, prefix = "pm-schedule-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function temporaryProject(t, prefix = "pm-schedule-project-") {
  const parent = temporaryDirectory(t, prefix);
  const project = join(parent, "project");
  mkdirSync(project);
  return project;
}

function setProjectCreatedAt(project, createdAt) {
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
}

function initializeProject(t, createdAt = "2025-01-01T00:00:00.000Z") {
  const project = temporaryProject(t);
  ProjectStore.initialize(
    project,
    validateProject({
      name: "Synthetic schedule project",
      objective: "Verify dependency, owner, and worker scheduling",
    }),
  );
  setProjectCreatedAt(project, createdAt);
  return project;
}

function batch(expectedRevision, changes) {
  return validateBatch({
    expectedRevision,
    actor: "schedule-implementation-test",
    reason: "exercise the T-069 schedule contract",
    changes,
  });
}

function apply(project, changes) {
  const store = new ProjectStore(project);
  try {
    return store.apply(batch(store.info().revision, changes));
  } finally {
    store.close();
  }
}

function task(id, title, overrides = {}) {
  return {
    op: "node.add",
    id,
    title,
    acceptance: `Synthetic acceptance for ${id}`,
    evidence: `Synthetic evidence for ${id}`,
    ...overrides,
  };
}

function state(id, value) {
  return { op: "node.update", id, patch: { state: value } };
}

function userInput(id = "U-SCHEDULE") {
  return {
    op: "input.add",
    id,
    kind: "user",
    text: `Synthetic scheduling input ${id}`,
    source: "synthetic T-069 fixture",
  };
}

function proposal(id, nodeId, points) {
  return {
    op: "workload.propose",
    id,
    nodeId,
    points,
    rationale: `Synthetic estimate for ${nodeId}`,
  };
}

function confirmation(id, inputId = "U-SCHEDULE") {
  return { op: "workload.confirm", id, inputId };
}

function owner(nodeId, value, inputId = "U-SCHEDULE") {
  return { op: "owner.set", nodeId, owner: value, inputId };
}

function dependency(prerequisiteId, dependentId, inputId = "U-SCHEDULE") {
  return {
    op: "dependency.add",
    prerequisiteId,
    dependentId,
    inputId,
  };
}

function weightedChanges(estimates, inputId = "U-SCHEDULE") {
  return estimates.flatMap(({ id, nodeId, points }) => [
    proposal(id, nodeId, points),
    confirmation(id, inputId),
  ]);
}

function iso(base, days) {
  return new Date(Date.parse(base) + days * DAY_MS).toISOString();
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function frozenClockModule(t, generatedAt) {
  const path = join(temporaryDirectory(t, "pm-schedule-clock-"), "clock.mjs");
  writeFileSync(
    path,
    `const NativeDate = globalThis.Date;\nconst frozen = ${JSON.stringify(generatedAt)};\nclass FrozenDate extends NativeDate {\n  constructor(...args) {\n    if (args.length === 0) super(frozen);\n    else super(...args);\n  }\n  static now() { return NativeDate.parse(frozen); }\n}\nglobalThis.Date = FrozenDate;\n`,
  );
  return path;
}

function runCli(args, options = {}) {
  const nodeArgs = [];
  if (options.clock) nodeArgs.push("--import", pathToFileURL(options.clock).href);
  nodeArgs.push(scheduleCliPath, ...args);
  return spawnSync(process.execPath, nodeArgs, {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function parseSingleLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function assertCliFailure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseSingleLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
}

test("schedule module exports the contracted API only", async () => {
  const module = await import("../src/schedule.js");
  assert.deepEqual(Object.keys(module), ["planSchedule"]);
});

test("planSchedule applies dependencies to parent leaves, inherits owners, limits workers, and releases before starting at the same instant", (t) => {
  const project = initializeProject(t);
  apply(project, [
    userInput(),
    task("A-ROOT", "Alice parent"),
    task("A-ONE", "Active Alice work", {
      parentId: "A-ROOT",
      state: "in_progress",
    }),
    task("A-TWO", "Second Alice work", { parentId: "A-ROOT" }),
    task("B-ROOT", "Bob parent"),
    task("B-ONE", "Bob waits for active work", { parentId: "B-ROOT" }),
    task("C-ONE", "Waits for all Alice work"),
    task("D-ONE", "Unowned parallel work"),
    ...weightedChanges([
      { id: "W-A-ONE", nodeId: "A-ONE", points: 2 },
      { id: "W-A-TWO", nodeId: "A-TWO", points: 1 },
      { id: "W-B-ONE", nodeId: "B-ONE", points: 1 },
      { id: "W-C-ONE", nodeId: "C-ONE", points: 1 },
      { id: "W-D-ONE", nodeId: "D-ONE", points: 1 },
    ]),
    owner("A-ROOT", "Alice"),
    owner("B-ROOT", "Bob"),
    dependency("A-ONE", "B-ROOT"),
    dependency("A-ROOT", "C-ONE"),
  ]);

  const generatedAt = "2025-01-11T00:00:00.000Z";
  const result = planSchedule(project, {
    generatedAt,
    pointsPerDay: 1,
    calendar: "continuous",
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
  assert.equal(result.calendar, "continuous");
  assert.equal(result.timeZone, "UTC");
  assert.equal(result.workers, 2);
  assert.equal(result.pointsPerDay, 1);
  assert.equal(result.velocitySource, "specified");
  assert.equal(result.finishAt, iso(generatedAt, 4));
  assert.deepEqual(
    result.tasks.map(({ id, owner, start, end, waitsFor }) => ({
      id,
      owner,
      start,
      end,
      waitsFor,
    })),
    [
      {
        id: "A-ONE",
        owner: "Alice",
        start: iso(generatedAt, 0),
        end: iso(generatedAt, 2),
        waitsFor: [],
      },
      {
        id: "D-ONE",
        owner: null,
        start: iso(generatedAt, 0),
        end: iso(generatedAt, 1),
        waitsFor: [],
      },
      {
        id: "A-TWO",
        owner: "Alice",
        start: iso(generatedAt, 2),
        end: iso(generatedAt, 3),
        waitsFor: [],
      },
      {
        id: "B-ONE",
        owner: "Bob",
        start: iso(generatedAt, 2),
        end: iso(generatedAt, 3),
        waitsFor: ["A-ONE"],
      },
      {
        id: "C-ONE",
        owner: null,
        start: iso(generatedAt, 3),
        end: iso(generatedAt, 4),
        waitsFor: ["A-ROOT"],
      },
    ],
  );
  assert.deepEqual(result.unscheduled, []);

  const branch = planSchedule(project, {
    rootId: "B-ROOT",
    generatedAt,
    workers: 2,
    pointsPerDay: 1,
    calendar: "continuous",
  });
  assert.equal(branch.finishAt, iso(generatedAt, 3));
  assert.deepEqual(branch.tasks, [result.tasks.find(({ id }) => id === "B-ONE")]);
  assert.deepEqual(branch.unscheduled, []);
});

test("automatic velocity is divided by workers, while zero and unavailable velocity keep distinct outputs", async (t) => {
  await t.test("automatic total capacity is preserved", () => {
    const project = initializeProject(t);
    apply(project, [
      userInput(),
      task("DONE", "Completed velocity source", { state: "done" }),
      task("A", "Alice work"),
      task("B", "Bob work"),
      ...weightedChanges([
        { id: "W-DONE", nodeId: "DONE", points: 5 },
        { id: "W-A", nodeId: "A", points: 1 },
        { id: "W-B", nodeId: "B", points: 1 },
      ]),
      owner("A", "Alice"),
      owner("B", "Bob"),
    ]);
    const generatedAt = "2025-01-11T00:00:00.000Z";
    const result = planSchedule(project, {
      generatedAt,
      calendar: "continuous",
    });
    assert.equal(result.workers, 2);
    assert.equal(result.pointsPerDay, 0.25);
    assert.equal(result.velocitySource, "automatic");
    assert.deepEqual(
      result.tasks.map(({ id, start, end }) => ({ id, start, end })),
      [
        { id: "A", start: generatedAt, end: iso(generatedAt, 4) },
        { id: "B", start: generatedAt, end: iso(generatedAt, 4) },
      ],
    );
  });

  await t.test("no completed leaves means zero velocity", () => {
    const project = initializeProject(t);
    apply(project, [
      userInput(),
      task("PLAN", "Known work without history"),
      ...weightedChanges([{ id: "W-PLAN", nodeId: "PLAN", points: 2 }]),
    ]);
    const result = planSchedule(project, {
      generatedAt: "2025-01-11T00:00:00.000Z",
      calendar: "continuous",
    });
    assert.equal(result.pointsPerDay, 0);
    assert.equal(result.velocitySource, "automatic");
    assert.deepEqual(result.tasks, []);
    assert.deepEqual(result.unscheduled.map(({ id, reason }) => ({ id, reason })), [
      { id: "PLAN", reason: "no_velocity" },
    ]);
  });

  await t.test("completed leaves without points mean unavailable velocity", () => {
    const project = initializeProject(t);
    apply(project, [
      userInput(),
      task("DONE", "Unweighted completion", { state: "done" }),
      task("PLAN", "Weighted remaining work"),
      ...weightedChanges([{ id: "W-PLAN", nodeId: "PLAN", points: 2 }]),
    ]);
    const result = planSchedule(project, {
      generatedAt: "2025-01-11T00:00:00.000Z",
      calendar: "continuous",
    });
    assert.equal(result.pointsPerDay, null);
    assert.equal(result.velocitySource, "unavailable");
    assert.deepEqual(result.tasks, []);
    assert.equal(result.unscheduled[0].reason, "no_velocity");
  });
});

test("expanded dependency cycles mark only cycle leaves and propagate waiting_unscheduled in tree order", (t) => {
  const project = initializeProject(t);
  apply(project, [
    userInput(),
    task("A-ROOT", "Expanded cycle side A"),
    task("A-ONE", "Cycle leaf A", { parentId: "A-ROOT" }),
    task("A-TWO", "Downstream leaf A", { parentId: "A-ROOT" }),
    task("B-ROOT", "Expanded cycle side B"),
    task("B-ONE", "Cycle leaf B", { parentId: "B-ROOT" }),
    task("B-TWO", "Downstream leaf B", { parentId: "B-ROOT" }),
    task("BLOCK", "Blocked prerequisite", { state: "blocked" }),
    task("BLOCK-DOWN", "Waits for blocked prerequisite"),
    task("CANCEL", "Cancelled prerequisite"),
    task("CANCEL-DOWN", "Waits for cancelled prerequisite"),
    task("MISSING", "Missing points prerequisite"),
    task("MISSING-DOWN", "Waits for missing prerequisite"),
    task("OK", "Independent schedulable work"),
    ...weightedChanges([
      { id: "W-A-ONE", nodeId: "A-ONE", points: 1 },
      { id: "W-A-TWO", nodeId: "A-TWO", points: 1 },
      { id: "W-B-ONE", nodeId: "B-ONE", points: 1 },
      { id: "W-B-TWO", nodeId: "B-TWO", points: 1 },
      { id: "W-BLOCK", nodeId: "BLOCK", points: 1 },
      { id: "W-BLOCK-DOWN", nodeId: "BLOCK-DOWN", points: 1 },
      { id: "W-CANCEL-DOWN", nodeId: "CANCEL-DOWN", points: 1 },
      { id: "W-MISSING-DOWN", nodeId: "MISSING-DOWN", points: 1 },
      { id: "W-OK", nodeId: "OK", points: 1 },
    ]),
    dependency("A-ONE", "B-ROOT"),
    dependency("B-ONE", "A-ROOT"),
    dependency("BLOCK", "BLOCK-DOWN"),
    dependency("CANCEL", "CANCEL-DOWN"),
    dependency("MISSING", "MISSING-DOWN"),
  ]);
  apply(project, [state("CANCEL", "cancelled")]);

  const generatedAt = "2025-01-11T00:00:00.000Z";
  const result = planSchedule(project, {
    generatedAt,
    workers: 4,
    pointsPerDay: 1,
    calendar: "continuous",
  });
  assert.deepEqual(result.tasks.map(({ id }) => id), ["OK"]);
  assert.equal(result.finishAt, iso(generatedAt, 1));
  assert.deepEqual(
    result.unscheduled.map(({ id, reason, waitsFor }) => ({
      id,
      reason,
      waitsFor,
    })),
    [
      { id: "A-ONE", reason: "cycle", waitsFor: ["B-ONE"] },
      { id: "A-TWO", reason: "waiting_unscheduled", waitsFor: ["B-ONE"] },
      { id: "B-ONE", reason: "cycle", waitsFor: ["A-ONE"] },
      { id: "B-TWO", reason: "waiting_unscheduled", waitsFor: ["A-ONE"] },
      { id: "BLOCK", reason: "blocked", waitsFor: [] },
      {
        id: "BLOCK-DOWN",
        reason: "waiting_unscheduled",
        waitsFor: ["BLOCK"],
      },
      {
        id: "CANCEL-DOWN",
        reason: "waiting_unscheduled",
        waitsFor: ["CANCEL"],
      },
      { id: "MISSING", reason: "missing_points", waitsFor: [] },
      {
        id: "MISSING-DOWN",
        reason: "waiting_unscheduled",
        waitsFor: ["MISSING"],
      },
    ],
  );
});

test("cancelled parent edges still participate in expanded dependency cycle detection", (t) => {
  const project = initializeProject(t);
  apply(project, [
    userInput(),
    task("A", "Cancelled parent", { state: "cancelled" }),
    task("A1", "Child in expanded cycle", { parentId: "A" }),
    task("B", "Other cycle leaf"),
    ...weightedChanges([
      { id: "W-A1", nodeId: "A1", points: 1 },
      { id: "W-B", nodeId: "B", points: 1 },
    ]),
    dependency("A", "B"),
    dependency("B", "A1"),
  ]);

  const result = planSchedule(project, {
    generatedAt: "2025-01-11T00:00:00.000Z",
    pointsPerDay: 1,
    calendar: "continuous",
  });
  assert.deepEqual(
    result.unscheduled.map(({ id, reason, waitsFor }) => ({
      id,
      reason,
      waitsFor,
    })),
    [
      { id: "A1", reason: "cycle", waitsFor: ["B"] },
      { id: "B", reason: "cycle", waitsFor: ["A"] },
    ],
  );
});

test("blocked leaves still participate in expanded dependency cycle detection", (t) => {
  const project = initializeProject(t);
  apply(project, [
    userInput(),
    task("R", "Parent"),
    task("A", "Schedulable cycle leaf", { parentId: "R" }),
    task("B", "Blocked cycle leaf", { state: "blocked" }),
    ...weightedChanges([{ id: "W-A", nodeId: "A", points: 1 }]),
    dependency("A", "B"),
    dependency("B", "R"),
  ]);

  const result = planSchedule(project, {
    generatedAt: "2025-01-11T00:00:00.000Z",
    pointsPerDay: 1,
    calendar: "continuous",
  });
  assert.deepEqual(
    result.unscheduled.map(({ id, reason, waitsFor }) => ({
      id,
      reason,
      waitsFor,
    })),
    [
      { id: "B", reason: "blocked", waitsFor: ["A"] },
      { id: "A", reason: "cycle", waitsFor: ["B"] },
    ],
  );
});

test("cancelled leaves still participate in expanded dependency cycle detection", (t) => {
  const project = initializeProject(t);
  apply(project, [
    userInput(),
    task("R", "Parent"),
    task("A", "Schedulable cycle leaf", { parentId: "R" }),
    task("B", "Cancelled cycle leaf", { state: "cancelled" }),
    ...weightedChanges([{ id: "W-A", nodeId: "A", points: 1 }]),
    dependency("A", "B"),
    dependency("B", "R"),
  ]);

  const result = planSchedule(project, {
    generatedAt: "2025-01-11T00:00:00.000Z",
    pointsPerDay: 1,
    calendar: "continuous",
  });
  assert.deepEqual(
    result.unscheduled.map(({ id, reason, waitsFor }) => ({
      id,
      reason,
      waitsFor,
    })),
    [{ id: "A", reason: "cycle", waitsFor: ["B"] }],
  );
});

test("a non-closed prerequisite whose leaves are all done or cancelled is immediately satisfied but remains in waitsFor", (t) => {
  const project = initializeProject(t);
  apply(project, [
    userInput(),
    task("PARENT", "Open parent with closed leaves"),
    task("P-DONE", "Done child", { parentId: "PARENT", state: "done" }),
    task("P-CANCEL", "Child to cancel", { parentId: "PARENT" }),
    task("TARGET", "Dependent target"),
    ...weightedChanges([
      { id: "W-P-DONE", nodeId: "P-DONE", points: 1 },
      { id: "W-TARGET", nodeId: "TARGET", points: 1 },
    ]),
    dependency("PARENT", "TARGET"),
  ]);
  apply(project, [state("P-CANCEL", "cancelled")]);

  const generatedAt = "2025-01-11T00:00:00.000Z";
  const result = planSchedule(project, {
    generatedAt,
    pointsPerDay: 1,
    calendar: "continuous",
  });
  assert.deepEqual(result.tasks, [
    {
      id: "TARGET",
      title: "Dependent target",
      state: "planned",
      owner: null,
      points: 1,
      start: generatedAt,
      end: iso(generatedAt, 1),
      waitsFor: ["PARENT"],
    },
  ]);
});

test("CLI help, strict arguments, current-time generation, API equivalence, and read-only behavior follow the contract", (t) => {
  for (const args of [["--help"], ["help"], ["plan", "--help"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(parseSingleLine(result.stdout), {
      usage: "node src/schedule-cli.js <command> [options]",
      commands: {
        plan:
          "plan --project ROOT [--calendar-file FILE] [--root ID] [--workers N] [--points-per-day X] [--time-zone ZONE] [--continuous]",
      },
    });
  }

  const empty = temporaryProject(t, "pm-schedule-cli-empty-");
  for (const args of [
    [],
    ["unknown"],
    ["plan"],
    ["plan", "--project"],
    ["plan", "--project", empty, "--project", empty],
    ["plan", "--project", empty, "--root"],
    ["plan", "--project", empty, "--workers"],
    ["plan", "--project", empty, "--workers", "0"],
    ["plan", "--project", empty, "--workers", "65"],
    ["plan", "--project", empty, "--workers", "01"],
    ["plan", "--project", empty, "--points-per-day", "0"],
    ["plan", "--project", empty, "--points-per-day", "1.0000"],
    ["plan", "--project", empty, "--points-per-day", "1e1"],
    ["plan", "--project", empty, "extra"],
  ]) {
    assertCliFailure(runCli(args), "INVALID_ARGUMENT");
  }
  assert.equal(existsSync(join(empty, ".pm")), false);
  assertCliFailure(runCli(["plan", "--project", empty]), "NOT_INITIALIZED");
  assert.equal(existsSync(join(empty, ".pm")), false);

  const project = initializeProject(t);
  apply(project, [
    userInput(),
    task("PLAN", "CLI planned work"),
    ...weightedChanges([{ id: "W-PLAN", nodeId: "PLAN", points: 1 }]),
  ]);
  const generatedAt = "2025-01-11T12:34:56.789Z";
  const expected = planSchedule(project, {
    rootId: null,
    workers: 1,
    pointsPerDay: 2,
    generatedAt,
    calendar: "continuous",
  });
  const dbPath = projectDatabasePath(project);
  const before = readFileSync(dbPath);
  const result = runCli(
    [
      "plan",
      "--project",
      project,
      "--workers",
      "1",
      "--points-per-day",
      "2",
      "--continuous",
    ],
    { clock: frozenClockModule(t, generatedAt) },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(parseSingleLine(result.stdout), expected);
  assert.deepEqual(readFileSync(dbPath), before);
  assertCliFailure(
    runCli([
      "plan",
      "--project",
      project,
      "--root",
      "NO-SUCH-ROOT",
      "--continuous",
    ]),
    "NOT_FOUND",
  );
});

test("planSchedule strictly validates API options and leaves uninitialized projects untouched", (t) => {
  const project = temporaryProject(t, "pm-schedule-api-empty-");
  const generatedAt = "2025-01-11T00:00:00.000Z";
  for (const options of [
    undefined,
    {},
    { generatedAt: "not-a-time" },
    { generatedAt, rootId: "bad root" },
    { generatedAt, workers: 0 },
    { generatedAt, workers: 65 },
    { generatedAt, workers: 1.5 },
    { generatedAt, pointsPerDay: 0 },
    { generatedAt, pointsPerDay: 1.0001 },
    { generatedAt, pointsPerDay: 1001 },
    { generatedAt, extra: true },
  ]) {
    assert.throws(() => planSchedule(project, options), expectCode("INVALID_ARGUMENT"));
  }
  assert.equal(existsSync(join(project, ".pm")), false);
  assert.throws(
    () => planSchedule(project, { generatedAt }),
    expectCode("NOT_INITIALIZED"),
  );
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("planSchedule rejects positive specified velocity below the three-decimal minimum", (t) => {
  const project = initializeProject(t);
  assert.throws(
    () =>
      planSchedule(project, {
        generatedAt: "2025-01-11T00:00:00.000Z",
        pointsPerDay: 1e-16,
        calendar: "continuous",
      }),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("a 10000-node chain is handled iteratively", { timeout: 30_000 }, (t) => {
  const project = initializeProject(t);
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.exec("BEGIN IMMEDIATE");
    const insert = db.prepare(`
      INSERT INTO pm_project_nodes (
        id, parent_id, title, description, category, state,
        acceptance, evidence, input_id, created_revision, created_index
      ) VALUES (?, ?, ?, '', 'general', 'planned', '', '', NULL, 1, 0)
    `);
    let parent = null;
    for (let index = 0; index < 10_000; index += 1) {
      const id = `N${String(index).padStart(5, "0")}`;
      insert.run(id, parent, `Synthetic node ${index}`);
      parent = id;
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the fixture error.
    }
    throw error;
  } finally {
    db.close();
  }

  const result = planSchedule(project, {
    rootId: "N00000",
    generatedAt: "2025-01-11T00:00:00.000Z",
    pointsPerDay: 1,
    calendar: "continuous",
  });
  assert.deepEqual(result.tasks, []);
  assert.deepEqual(result.unscheduled.map(({ id, reason }) => ({ id, reason })), [
    { id: "N09999", reason: "missing_points" },
  ]);
});
