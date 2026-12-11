import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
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
import {
  forecastProject,
  forecastRemaining,
} from "../src/forecast.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { validateBatch, validateProject } from "../src/project-validation.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const forecastCliPath = fileURLToPath(
  new URL("../src/forecast-cli.js", import.meta.url),
);
const DAY_MS = 24 * 60 * 60 * 1000;

function temporaryDirectory(t, prefix = "pm-forecast-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function temporaryProject(t, prefix = "pm-forecast-project-") {
  const parent = temporaryDirectory(t, prefix);
  const project = join(parent, "project");
  mkdirSync(project);
  return project;
}

function batch(expectedRevision, changes) {
  const value = {
    expectedRevision,
    actor: "forecast-implementation-test",
    reason: "exercise the T-045 forecast contract",
    changes,
  };
  validateBatch(value);
  return value;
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

function userInput(id) {
  return {
    op: "input.add",
    id,
    kind: "user",
    text: `Confirm synthetic estimates for ${id}`,
    source: "synthetic forecast fixture",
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

function confirmation(id, inputId) {
  return { op: "workload.confirm", id, inputId };
}

function setRevisionTime(project, revision, createdAt) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.prepare("UPDATE pm_project_history SET created_at = ? WHERE revision = ?").run(
      createdAt,
      revision,
    );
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

function initializeProject(t, createdAt = "2025-01-01T00:00:00.000Z") {
  const project = temporaryProject(t);
  const value = {
    name: "Synthetic forecast project",
    objective: "Verify empirical remaining-day forecasts",
  };
  validateProject(value);
  ProjectStore.initialize(project, value);
  setRevisionTime(project, 1, createdAt);
  return project;
}

function applyAt(project, createdAt, changes) {
  const store = new ProjectStore(project);
  let result;
  try {
    result = store.apply(batch(store.info().revision, changes));
  } finally {
    store.close();
  }
  setRevisionTime(project, result.revision, createdAt);
  return result.revision;
}

function confirmWeights(project, createdAt, inputId, estimates) {
  const changes = [userInput(inputId)];
  for (const estimate of estimates) {
    changes.push(
      proposal(estimate.id, estimate.nodeId, estimate.points),
      confirmation(estimate.id, inputId),
    );
  }
  applyAt(project, createdAt, changes);
}

function readyProject(t) {
  const project = initializeProject(t);
  applyAt(project, "2025-01-01T01:00:00.000Z", [
    task("ROOT", "Selected remaining scope"),
    task("ROOT-PLAN", "Selected planned work", { parentId: "ROOT" }),
    task("ROOT-BLOCKED", "Selected blocked work", {
      parentId: "ROOT",
      state: "blocked",
    }),
    task("DONE-A", "One-point completion"),
    task("DONE-B", "Two-point completion"),
    task("DONE-C", "Reopened completion"),
    task("DONE-D", "Whole-project completion outside selected scope"),
    task("DONE-CREATION", "Completion on filing day is excluded", {
      state: "done",
    }),
    task("OUTSIDE-PLAN", "Remaining work outside selected scope"),
  ]);
  confirmWeights(project, "2025-01-01T02:00:00.000Z", "U-WEIGHTS", [
    { id: "W-ROOT-PLAN", nodeId: "ROOT-PLAN", points: 2 },
    { id: "W-ROOT-BLOCKED", nodeId: "ROOT-BLOCKED", points: 3 },
    { id: "W-DONE-A", nodeId: "DONE-A", points: 1 },
    { id: "W-DONE-B", nodeId: "DONE-B", points: 2 },
    { id: "W-DONE-C", nodeId: "DONE-C", points: 3 },
    { id: "W-DONE-D", nodeId: "DONE-D", points: 5 },
    { id: "W-DONE-CREATION", nodeId: "DONE-CREATION", points: 1 },
    { id: "W-OUTSIDE-PLAN", nodeId: "OUTSIDE-PLAN", points: 8 },
  ]);
  applyAt(project, "2025-01-02T00:00:00.000Z", [state("DONE-A", "in_progress")]);
  applyAt(project, "2025-01-03T00:00:00.000Z", [state("DONE-A", "done")]);
  applyAt(project, "2025-01-04T00:00:00.000Z", [state("DONE-B", "in_progress")]);
  applyAt(project, "2025-01-05T00:00:00.000Z", [state("DONE-B", "done")]);
  applyAt(project, "2025-01-06T00:00:00.000Z", [state("DONE-C", "in_progress")]);
  applyAt(project, "2025-01-07T00:00:00.000Z", [state("DONE-C", "done")]);
  applyAt(project, "2025-01-08T00:00:00.000Z", [state("DONE-C", "planned")]);
  applyAt(project, "2025-01-08T12:00:00.000Z", [state("DONE-C", "in_progress")]);
  applyAt(project, "2025-01-09T00:00:00.000Z", [state("DONE-C", "done")]);
  applyAt(project, "2025-01-10T00:00:00.000Z", [state("DONE-D", "in_progress")]);
  applyAt(project, "2025-01-11T00:00:00.000Z", [state("DONE-D", "done")]);
  return project;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function frozenClockModule(t, generatedAt) {
  const path = join(temporaryDirectory(t, "pm-forecast-clock-"), "clock.mjs");
  writeFileSync(
    path,
    `const NativeDate = globalThis.Date;\nconst frozen = ${JSON.stringify(generatedAt)};\nclass FrozenDate extends NativeDate {\n  constructor(...args) {\n    if (args.length === 0) super(frozen);\n    else super(...args);\n  }\n  static now() { return NativeDate.parse(frozen); }\n}\nglobalThis.Date = FrozenDate;\n`,
  );
  return path;
}

function runCli(args, options = {}) {
  const nodeArgs = [];
  if (options.traceWarnings) nodeArgs.push("--trace-warnings");
  if (options.clock) nodeArgs.push("--import", pathToFileURL(options.clock).href);
  nodeArgs.push(forecastCliPath, ...args);
  return spawnSync(process.execPath, nodeArgs, {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function parseSingleLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function assertFailure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseSingleLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
}

function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

test("forecastRemaining matches hand-calculated empirical distributions and the 3650-day boundary", () => {
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [1], remainingPoints: 3 }),
    { p50: 3, p85: 3, p95: 3 },
  );
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [0, 2], remainingPoints: 2 }),
    { p50: 1, p85: 3, p95: 5 },
  );
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [1, 2], remainingPoints: 3 }),
    { p50: 2, p85: 3, p95: 3 },
  );
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [0, 1, 1, 1], remainingPoints: 2 }),
    { p50: 2, p85: 4, p95: 5 },
  );
  assert.deepEqual(
    forecastRemaining({
      dailyPoints: [
        ...new Array(20).fill(100),
        ...new Array(16).fill(1000),
        ...new Array(4).fill(1001),
      ],
      remainingPoints: 10010,
    }),
    { p50: 19, p85: 22, p95: 26 },
  );
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [0, 0, 0], remainingPoints: 1 }),
    { p50: null, p85: null, p95: null },
  );
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [0], remainingPoints: 0 }),
    { p50: 0, p85: 0, p95: 0 },
  );
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [1], remainingPoints: 3650 }),
    { p50: 3650, p85: 3650, p95: 3650 },
  );
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [1], remainingPoints: 3651 }),
    { p50: null, p85: null, p95: null },
  );
});

test("forecastRemaining accepts signed zero as a valid non-negative integer", () => {
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [-0, 1], remainingPoints: 1 }),
    { p50: 1, p85: 3, p95: 5 },
  );
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [0], remainingPoints: -0 }),
    { p50: 0, p85: 0, p95: 0 },
  );
});

test("forecastRemaining strictly validates its plain data contract and is byte-deterministic", () => {
  const valid = { dailyPoints: [0, 1, 2, 3], remainingPoints: 7 };
  const first = JSON.stringify(forecastRemaining(valid));
  const second = JSON.stringify(forecastRemaining(valid));
  assert.equal(second, first);
  assert.deepEqual(valid, { dailyPoints: [0, 1, 2, 3], remainingPoints: 7 });

  const sparse = new Array(2);
  sparse[0] = 1;
  const accessor = [1];
  Object.defineProperty(accessor, "0", { enumerable: true, get: () => 1 });
  for (const value of [
    null,
    {},
    { dailyPoints: [], remainingPoints: 1 },
    { dailyPoints: new Array(91).fill(0), remainingPoints: 1 },
    { dailyPoints: [-1], remainingPoints: 1 },
    { dailyPoints: [1.5], remainingPoints: 1 },
    { dailyPoints: [Number.NaN], remainingPoints: 1 },
    { dailyPoints: sparse, remainingPoints: 1 },
    { dailyPoints: accessor, remainingPoints: 1 },
    { dailyPoints: [1], remainingPoints: -1 },
    { dailyPoints: [1], remainingPoints: 100001 },
    { dailyPoints: [1], remainingPoints: 1, extra: true },
  ]) {
    assert.throws(() => forecastRemaining(value), expectCode("INVALID_ARGUMENT"));
  }
});

test("forecastProject uses post-filing complete UTC days, latest done cycles, whole-project velocity, and root-scoped remaining work", (t) => {
  const project = readyProject(t);
  const generatedAt = "2025-01-15T12:34:56.000Z";
  const result = forecastProject(project, {
    rootId: "ROOT",
    days: 14,
    generatedAt,
  });

  assert.deepEqual(Object.keys(result), [
    "projectId",
    "revision",
    "rootId",
    "generatedAt",
    "sample",
    "remaining",
    "status",
    "forecast",
  ]);
  assert.equal(result.rootId, "ROOT");
  assert.equal(result.generatedAt, generatedAt);
  assert.deepEqual(result.sample, {
    from: "2025-01-02",
    to: "2025-01-14",
    days: 13,
    points: 11,
    activeDays: 4,
  });
  assert.deepEqual(result.remaining, {
    points: 5,
    leaves: 2,
    blocked: 1,
    missing: [],
  });
  assert.equal(result.status, "ready");

  const dailyPoints = [0, 1, 0, 2, 0, 0, 0, 3, 0, 5, 0, 0, 0];
  const expectedDays = forecastRemaining({ dailyPoints, remainingPoints: 5 });
  for (const key of ["p50", "p85", "p95"]) {
    assert.deepEqual(result.forecast[key], {
      days: expectedDays[key],
      date: expectedDays[key] === null
        ? null
        : addDays("2025-01-15", expectedDays[key]),
    });
  }

  const whole = forecastProject(project, { generatedAt, days: 14 });
  assert.deepEqual(whole.sample, result.sample);
  assert.deepEqual(whole.remaining, {
    points: 13,
    leaves: 3,
    blocked: 1,
    missing: [],
  });

  const store = new ProjectStore(project);
  try {
    assert.equal(store.info().revision, result.revision);
  } finally {
    store.close();
  }
});

test("forecastProject forecasts project totals above the pure-function point limit", (t) => {
  const project = initializeProject(t);
  const completedIds = ["DONE-0", "DONE-1", "DONE-2"];
  const remainingIds = Array.from(
    { length: 12_501 },
    (_, index) => `REMAIN-${index}`,
  );
  const allIds = [...completedIds, ...remainingIds];
  const nodes = allIds.map((id) => ({
    id,
    state: completedIds.includes(id) ? "done" : "planned",
    effectivePoints: 8,
    children: [],
  }));
  const history = [
    {
      revision: 1,
      actor: "synthetic-test",
      reason: "create large forecast fixture",
      createdAt: "2025-01-01T00:00:00.000Z",
      changes: allIds.map((id) => ({ op: "node.add", id, state: "planned" })),
    },
    ...completedIds.map((id, index) => ({
      revision: index + 2,
      actor: "synthetic-test",
      reason: "record completion",
      createdAt: `2025-01-0${index + 2}T00:00:00.000Z`,
      changes: [{ op: "node.update", id, patch: { state: "done" } }],
    })),
  ];
  const info = {
    id: "synthetic-large-project",
    name: "Synthetic large project",
    objective: "Exercise project totals above 100000 points",
    revision: 4,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-04T00:00:00.000Z",
    dbPath: projectDatabasePath(project),
  };
  const originalInfo = ProjectStore.prototype.info;
  const originalSnapshot = ProjectStore.prototype.snapshot;
  const originalHistory = ProjectStore.prototype.history;
  const originalWorkload = ProjectStore.prototype.workload;

  ProjectStore.prototype.info = function syntheticInfo() {
    return info;
  };
  ProjectStore.prototype.snapshot = function syntheticSnapshot() {
    return {
      project: {
        id: info.id,
        name: info.name,
        objective: info.objective,
        revision: info.revision,
      },
      nodes,
    };
  };
  ProjectStore.prototype.history = function syntheticHistory({ after = 0, limit = 20 } = {}) {
    return history.filter((entry) => entry.revision > after).slice(0, limit);
  };
  ProjectStore.prototype.workload = function syntheticWorkload(nodeId) {
    return { nodeId, proposal: null, confirmed: null, effectivePoints: 8 };
  };

  let result;
  try {
    result = forecastProject(project, {
      days: 7,
      generatedAt: "2025-01-09T00:00:00.000Z",
    });
  } finally {
    ProjectStore.prototype.info = originalInfo;
    ProjectStore.prototype.snapshot = originalSnapshot;
    ProjectStore.prototype.history = originalHistory;
    ProjectStore.prototype.workload = originalWorkload;
  }

  assert.equal(result.status, "ready");
  assert.deepEqual(result.sample, {
    from: "2025-01-02",
    to: "2025-01-08",
    days: 7,
    points: 24,
    activeDays: 3,
  });
  assert.deepEqual(result.remaining, {
    points: 100_008,
    leaves: 12_501,
    blocked: 0,
    missing: [],
  });
  assert.deepEqual(result.forecast, {
    p50: { days: null, date: null },
    p85: { days: null, date: null },
    p95: { days: null, date: null },
  });
});

test("forecastProject preserves expanded UTC dates after year 9999", (t) => {
  const project = initializeProject(t, "9999-12-23T00:00:00.000Z");
  applyAt(project, "9999-12-23T01:00:00.000Z", [
    task("DONE-A", "First completion"),
    task("DONE-B", "Second completion"),
    task("DONE-C", "Third completion"),
    task("REMAINING", "Remaining point"),
  ]);
  confirmWeights(project, "9999-12-23T02:00:00.000Z", "U-YEAR-WEIGHTS", [
    { id: "W-DONE-A", nodeId: "DONE-A", points: 1 },
    { id: "W-DONE-B", nodeId: "DONE-B", points: 1 },
    { id: "W-DONE-C", nodeId: "DONE-C", points: 1 },
    { id: "W-REMAINING", nodeId: "REMAINING", points: 1 },
  ]);
  applyAt(project, "9999-12-24T00:00:00.000Z", [state("DONE-A", "done")]);
  applyAt(project, "9999-12-25T00:00:00.000Z", [state("DONE-B", "done")]);
  applyAt(project, "9999-12-26T00:00:00.000Z", [state("DONE-C", "done")]);

  const result = forecastProject(project, {
    days: 7,
    generatedAt: "9999-12-31T00:00:00.000Z",
  });
  assert.equal(result.status, "ready");
  assert.deepEqual(result.forecast, {
    p50: { days: 2, date: "+010000-01-02" },
    p85: { days: 4, date: "+010000-01-04" },
    p95: { days: 6, date: "+010000-01-06" },
  });
});

test("forecastProject applies status precedence for missing weights, complete scopes, and insufficient history", async (t) => {
  await t.test("missing_weights comes first and IDs are code-point sorted", () => {
    const project = readyProject(t);
    applyAt(project, "2025-01-12T00:00:00.000Z", [
      task("ROOT-Z-MISSING", "Later missing leaf", { parentId: "ROOT" }),
      task("ROOT-A-MISSING", "Earlier missing leaf", { parentId: "ROOT" }),
    ]);
    const result = forecastProject(project, {
      rootId: "ROOT",
      generatedAt: "2025-01-15T00:00:00.000Z",
    });
    assert.equal(result.status, "missing_weights");
    assert.equal(result.forecast, null);
    assert.deepEqual(result.remaining, {
      points: 5,
      leaves: 4,
      blocked: 1,
      missing: ["ROOT-A-MISSING", "ROOT-Z-MISSING"],
    });
  });

  await t.test("complete does not require enough history or weights on completed leaves", () => {
    const project = initializeProject(t, "2025-01-10T00:00:00.000Z");
    applyAt(project, "2025-01-10T01:00:00.000Z", [
      task("DONE", "Already complete", { state: "done" }),
      task("CANCELLED", "No longer in scope", { state: "cancelled" }),
    ]);
    const result = forecastProject(project, {
      generatedAt: "2025-01-15T18:00:00.000Z",
    });
    assert.equal(result.status, "complete");
    assert.deepEqual(result.remaining, {
      points: 0,
      leaves: 0,
      blocked: 0,
      missing: [],
    });
    assert.deepEqual(result.forecast, {
      p50: { days: 0, date: "2025-01-15" },
      p85: { days: 0, date: "2025-01-15" },
      p95: { days: 0, date: "2025-01-15" },
    });
  });

  await t.test("fewer than seven sample days or three active days is insufficient", () => {
    const project = readyProject(t);
    const short = forecastProject(project, {
      rootId: "ROOT",
      generatedAt: "2025-01-08T00:00:00.000Z",
    });
    assert.equal(short.sample.days, 6);
    assert.equal(short.status, "insufficient_history");
    assert.equal(short.forecast, null);

    const inactive = forecastProject(project, {
      rootId: "ROOT",
      generatedAt: "2025-01-09T00:00:00.000Z",
    });
    assert.equal(inactive.sample.days, 7);
    assert.equal(inactive.sample.activeDays, 2);
    assert.equal(inactive.status, "insufficient_history");
    assert.equal(inactive.forecast, null);
  });
});

test("forecastProject rejects invalid options and reports a missing root without creating project state", (t) => {
  const uninitialized = temporaryProject(t, "pm-forecast-uninitialized-");
  for (const options of [
    undefined,
    {},
    { generatedAt: "not-a-date" },
    { generatedAt: "2025-01-15T00:00:00.000Z", days: 6 },
    { generatedAt: "2025-01-15T00:00:00.000Z", days: 91 },
    { generatedAt: "2025-01-15T00:00:00.000Z", rootId: "bad id" },
    { generatedAt: "2025-01-15T00:00:00.000Z", extra: true },
  ]) {
    assert.throws(
      () => forecastProject(uninitialized, options),
      expectCode("INVALID_ARGUMENT"),
    );
  }
  assert.equal(existsSync(join(uninitialized, ".pm")), false);
  assert.throws(
    () =>
      forecastProject(uninitialized, {
        generatedAt: "2025-01-15T00:00:00.000Z",
      }),
    expectCode("NOT_INITIALIZED"),
  );

  const project = readyProject(t);
  assert.throws(
    () =>
      forecastProject(project, {
        rootId: "DOES-NOT-EXIST",
        generatedAt: "2025-01-15T00:00:00.000Z",
      }),
    expectCode("NOT_FOUND"),
  );
});

test("forecast CLI follows backup-style help, strict errors, current-time generation, and one-line JSON", (t) => {
  for (const args of [["--help"], ["help"], ["forecast", "--help"]]) {
    const result = runCli(args, { traceWarnings: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(parseSingleLine(result.stdout).usage, /forecast-cli\.js/u);
  }

  const empty = temporaryProject(t, "pm-forecast-cli-empty-");
  for (const args of [
    [],
    ["unknown"],
    ["forecast"],
    ["forecast", "--project"],
    ["forecast", "--project", empty, "--project", empty],
    ["forecast", "--project", empty, "--root"],
    ["forecast", "--project", empty, "--days"],
    ["forecast", "--project", empty, "--days", "6"],
    ["forecast", "--project", empty, "--days", "91"],
    ["forecast", "--project", empty, "--days", "07"],
    ["forecast", "--project", empty, "--days", "7.0"],
    ["forecast", "--project", empty, "extra"],
  ]) {
    assertFailure(runCli(args), "INVALID_ARGUMENT");
  }
  assert.equal(existsSync(join(empty, ".pm")), false);
  assertFailure(
    runCli(["forecast", "--project", empty]),
    "NOT_INITIALIZED",
  );

  const project = readyProject(t);
  const generatedAt = "2025-01-15T12:34:56.000Z";
  const result = runCli(
    ["forecast", "--project", project, "--root", "ROOT", "--days", "14"],
    { clock: frozenClockModule(t, generatedAt) },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseSingleLine(result.stdout);
  assert.deepEqual(Object.keys(payload), [
    "projectId",
    "revision",
    "rootId",
    "generatedAt",
    "sample",
    "remaining",
    "status",
    "forecast",
  ]);
  assert.equal(payload.generatedAt, generatedAt);
  assert.equal(payload.rootId, "ROOT");
  assert.equal(payload.status, "ready");
  assert.deepEqual(payload.sample, {
    from: "2025-01-02",
    to: "2025-01-14",
    days: 13,
    points: 11,
    activeDays: 4,
  });
  assertFailure(
    runCli([
      "forecast",
      "--project",
      project,
      "--root",
      "DOES-NOT-EXIST",
    ]),
    "NOT_FOUND",
  );
});
