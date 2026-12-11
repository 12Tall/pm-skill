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
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { validateBatch, validateProject } from "../src/project-validation.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const forecastCliPath = fileURLToPath(
  new URL("../src/forecast-cli.js", import.meta.url),
);
const forecastSourcePath = fileURLToPath(
  new URL("../src/forecast.js", import.meta.url),
);
const forecastDocumentationPath = fileURLToPath(
  new URL("../docs/forecast.md", import.meta.url),
);

let forecastModulePromise;

async function forecastApi() {
  forecastModulePromise ??= import("../src/forecast.js");
  const module = await forecastModulePromise;
  assert.equal(typeof module.forecastRemaining, "function");
  assert.equal(typeof module.forecastProject, "function");
  return module;
}

function temporaryDirectory(t, prefix = "pm-forecast-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
  );
  return directory;
}

function temporaryProject(t, prefix = "pm-forecast-project-") {
  const parent = temporaryDirectory(t, prefix);
  const project = join(parent, "project");
  mkdirSync(project);
  return project;
}

function batch(expectedRevision, changes) {
  return validateBatch({
    expectedRevision,
    actor: "independent-forecast-tester",
    reason: "exercise the published T-045 forecast contract",
    changes,
  });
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
    text: `Synthetic confirmation for ${id}`,
    source: "synthetic T-045 acceptance fixture",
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
    db.prepare(
      "UPDATE pm_project_history SET created_at = ? WHERE revision = ?",
    ).run(createdAt, revision);
    if (revision === 1) {
      db.prepare(
        "UPDATE pm_project_meta SET created_at = ?, updated_at = ? WHERE id = 1",
      ).run(createdAt, createdAt);
    } else {
      db.prepare(
        "UPDATE pm_project_meta SET updated_at = ? WHERE id = 1",
      ).run(createdAt);
    }
  } finally {
    db.close();
  }
}

function initializeProjectAt(t, createdAt, prefix = "pm-forecast-project-") {
  const project = temporaryProject(t, prefix);
  ProjectStore.initialize(
    project,
    validateProject({
      name: "Synthetic forecast project",
      objective: "Verify deterministic remaining-day forecasts",
    }),
  );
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
  for (const { id, nodeId, points } of estimates) {
    changes.push(proposal(id, nodeId, points), confirmation(id, inputId));
  }
  return applyAt(project, createdAt, changes);
}

function projectInfo(project) {
  const store = new ProjectStore(project);
  try {
    return store.info();
  } finally {
    store.close();
  }
}

function createReadyProject(t) {
  const generatedAt = "2025-01-15T23:59:59.999Z";
  const project = initializeProjectAt(
    t,
    "2024-12-31T00:00:00.000Z",
    "pm-forecast-ready-",
  );
  applyAt(project, "2024-12-31T00:10:00.000Z", [
    task("ROOT", "Selected forecast root"),
    task("R-DONE-01", "Selected completion one", { parentId: "ROOT" }),
    task("R-DONE-03", "Selected completion three", { parentId: "ROOT" }),
    task("R-REOPEN", "Selected reopened completion", { parentId: "ROOT" }),
    task("R-PLANNED", "Selected reopened remaining work", { parentId: "ROOT" }),
    task("R-BLOCKED", "Selected blocked remaining work", { parentId: "ROOT" }),
    task("R-CANCELLED", "Selected cancelled work", { parentId: "ROOT" }),
    task("O-DONE-05", "Outside completion five"),
    task("O-DONE-07", "Outside completion seven"),
    task("O-DONE-09", "Outside completion nine"),
    task("O-DONE-11", "Outside completion eleven"),
    task("O-CREATION-DONE", "Completion on the project creation day"),
    task("O-CURRENT-DONE", "Completion on the generated day"),
    task("O-PLANNED", "Outside remaining work"),
  ]);
  confirmWeights(
    project,
    "2024-12-31T00:20:00.000Z",
    "U-READY-WEIGHTS",
    [
      { id: "W-R-DONE-01", nodeId: "R-DONE-01", points: 2 },
      { id: "W-R-DONE-03", nodeId: "R-DONE-03", points: 2 },
      { id: "W-R-REOPEN", nodeId: "R-REOPEN", points: 2 },
      { id: "W-R-PLANNED", nodeId: "R-PLANNED", points: 2 },
      { id: "W-R-BLOCKED", nodeId: "R-BLOCKED", points: 2 },
      { id: "W-O-DONE-05", nodeId: "O-DONE-05", points: 2 },
      { id: "W-O-DONE-07", nodeId: "O-DONE-07", points: 2 },
      { id: "W-O-DONE-09", nodeId: "O-DONE-09", points: 2 },
      { id: "W-O-DONE-11", nodeId: "O-DONE-11", points: 2 },
      { id: "W-O-CREATION-DONE", nodeId: "O-CREATION-DONE", points: 8 },
      { id: "W-O-CURRENT-DONE", nodeId: "O-CURRENT-DONE", points: 5 },
      { id: "W-O-PLANNED", nodeId: "O-PLANNED", points: 8 },
    ],
  );

  applyAt(project, "2024-12-31T12:00:00.000Z", [
    state("O-CREATION-DONE", "done"),
  ]);
  applyAt(project, "2025-01-01T12:00:00.000Z", [
    state("R-DONE-01", "done"),
  ]);
  applyAt(project, "2025-01-02T12:00:00.000Z", [
    state("R-REOPEN", "done"),
  ]);
  applyAt(project, "2025-01-03T12:00:00.000Z", [
    state("R-DONE-03", "done"),
  ]);
  applyAt(project, "2025-01-04T12:00:00.000Z", [
    state("R-PLANNED", "done"),
  ]);
  applyAt(project, "2025-01-05T12:00:00.000Z", [
    state("O-DONE-05", "done"),
  ]);
  applyAt(project, "2025-01-06T12:00:00.000Z", [
    state("R-REOPEN", "planned"),
  ]);
  applyAt(project, "2025-01-07T12:00:00.000Z", [
    state("O-DONE-07", "done"),
  ]);
  applyAt(project, "2025-01-09T12:00:00.000Z", [
    state("O-DONE-09", "done"),
  ]);
  applyAt(project, "2025-01-10T12:00:00.000Z", [
    state("R-PLANNED", "planned"),
  ]);
  applyAt(project, "2025-01-11T12:00:00.000Z", [
    state("O-DONE-11", "done"),
  ]);
  applyAt(project, "2025-01-13T12:00:00.000Z", [
    state("R-REOPEN", "done"),
  ]);
  applyAt(project, "2025-01-14T10:00:00.000Z", [
    state("R-BLOCKED", "blocked"),
  ]);
  applyAt(project, "2025-01-14T11:00:00.000Z", [
    state("R-CANCELLED", "cancelled"),
  ]);
  applyAt(project, "2025-01-15T12:00:00.000Z", [
    state("O-CURRENT-DONE", "done"),
  ]);

  return { project, generatedAt, info: projectInfo(project) };
}

function createHistoryProject(
  t,
  {
    prefix,
    createdAt,
    generatedAt,
    completionTimes,
    remainingPoints = 1,
  },
) {
  const project = initializeProjectAt(t, createdAt, prefix);
  const changes = completionTimes.map((_, index) =>
    task(`DONE-${index}`, `Completed history leaf ${index}`),
  );
  changes.push(task("REMAINING", "Remaining history leaf"));
  applyAt(project, new Date(Date.parse(createdAt) + 1_000).toISOString(), changes);
  confirmWeights(
    project,
    new Date(Date.parse(createdAt) + 2_000).toISOString(),
    `U-${prefix.replace(/[^A-Za-z0-9]/gu, "").slice(0, 40)}`,
    [
      ...completionTimes.map((_, index) => ({
        id: `W-DONE-${index}`,
        nodeId: `DONE-${index}`,
        points: 2,
      })),
      { id: "W-REMAINING", nodeId: "REMAINING", points: remainingPoints },
    ],
  );
  completionTimes.forEach((createdAtValue, index) => {
    applyAt(project, createdAtValue, [state(`DONE-${index}`, "done")]);
  });
  return { project, generatedAt, info: projectInfo(project) };
}

function exactKeys(value, expected, label) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), label);
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected fields`,
  );
}

function assertProjectShape(value) {
  exactKeys(
    value,
    [
      "projectId",
      "revision",
      "rootId",
      "generatedAt",
      "sample",
      "remaining",
      "status",
      "forecast",
    ],
    "forecast result",
  );
  exactKeys(
    value.sample,
    ["from", "to", "days", "points", "activeDays"],
    "forecast result.sample",
  );
  exactKeys(
    value.remaining,
    ["points", "leaves", "blocked", "missing"],
    "forecast result.remaining",
  );
  assert.equal(typeof value.projectId, "string");
  assert.ok(Number.isSafeInteger(value.revision) && value.revision > 0);
  assert.ok(value.rootId === null || typeof value.rootId === "string");
  assert.equal(typeof value.generatedAt, "string");
  assert.ok(Number.isSafeInteger(value.sample.days) && value.sample.days >= 0);
  assert.ok(Number.isSafeInteger(value.sample.points) && value.sample.points >= 0);
  assert.ok(
    Number.isSafeInteger(value.sample.activeDays) && value.sample.activeDays >= 0,
  );
  assert.ok(value.sample.activeDays <= value.sample.days);
  if (value.sample.days === 0) {
    assert.equal(value.sample.from, null);
    assert.equal(value.sample.to, null);
  } else {
    assert.match(value.sample.from, /^\d{4}-\d{2}-\d{2}$/u);
    assert.match(value.sample.to, /^\d{4}-\d{2}-\d{2}$/u);
  }
  assert.ok(
    Number.isSafeInteger(value.remaining.points) && value.remaining.points >= 0,
  );
  assert.ok(
    Number.isSafeInteger(value.remaining.leaves) && value.remaining.leaves >= 0,
  );
  assert.ok(
    Number.isSafeInteger(value.remaining.blocked) && value.remaining.blocked >= 0,
  );
  assert.ok(value.remaining.blocked <= value.remaining.leaves);
  assert.ok(Array.isArray(value.remaining.missing));
  assert.ok(value.remaining.missing.every((id) => typeof id === "string"));
  assert.ok(
    ["missing_weights", "complete", "insufficient_history", "ready"].includes(
      value.status,
    ),
  );
  if (value.forecast === null) return value;
  exactKeys(value.forecast, ["p50", "p85", "p95"], "forecast result.forecast");
  for (const name of ["p50", "p85", "p95"]) {
    exactKeys(value.forecast[name], ["days", "date"], `forecast.${name}`);
    const entry = value.forecast[name];
    if (entry.days === null) {
      assert.equal(entry.date, null);
    } else {
      assert.ok(Number.isSafeInteger(entry.days) && entry.days >= 0);
      assert.match(entry.date, /^\d{4}-\d{2}-\d{2}$/u);
    }
  }
  return value;
}

function frozenClockModule(t, generatedAt) {
  const directory = temporaryDirectory(t, "pm-forecast-clock-");
  const path = join(directory, "freeze-date.mjs");
  writeFileSync(
    path,
    `const NativeDate = globalThis.Date;\nconst frozen = ${JSON.stringify(generatedAt)};\nclass FrozenDate extends NativeDate {\n  constructor(...args) {\n    if (args.length === 0) super(frozen);\n    else super(...args);\n  }\n  static now() { return NativeDate.parse(frozen); }\n}\nglobalThis.Date = FrozenDate;\n`,
  );
  return path;
}

function runForecastCli(args, options = {}) {
  const nodeArgs = [];
  if (options.clock) nodeArgs.push("--import", pathToFileURL(options.clock).href);
  nodeArgs.push(forecastCliPath, ...args);
  return spawnSync(process.execPath, nodeArgs, {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 30_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function parseSingleJsonLine(text, label) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "", `${label}: expected one JSON line`);
  assert.equal(trimmed.split("\n").length, 1, `${label}: expected one line`);
  return JSON.parse(trimmed);
}

function assertCliSuccess(result) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return assertProjectShape(parseSingleJsonLine(result.stdout, "CLI success"));
}

function assertCliFailure(result, code) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr, "CLI failure");
  exactKeys(payload, ["error"], "CLI failure");
  exactKeys(payload.error, ["code", "message"], "CLI failure.error");
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message.length, 0);
  return payload;
}

function assertInvalid(operation) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, "INVALID_ARGUMENT");
    return true;
  });
}

async function assertRejectsCode(operation, code) {
  await assert.rejects(
    async () => operation(),
    (error) => {
      assert.equal(error?.code, code);
      return true;
    },
  );
}

test("the published forecast module exports only the contracted callable API", async () => {
  const module = await forecastApi();
  assert.deepEqual(Object.keys(module).sort(), [
    "forecastProject",
    "forecastRemaining",
  ]);
  assert.equal(typeof module.forecastRemaining, "function");
  assert.equal(typeof module.forecastProject, "function");
});

test("forecastRemaining exactly matches hand-computed empirical distributions and preserves duplicate sample days", async () => {
  const { forecastRemaining } = await forecastApi();
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [0, 2], remainingPoints: 2 }),
    { p50: 1, p85: 3, p95: 5 },
  );
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [0, 0, 2], remainingPoints: 2 }),
    { p50: 2, p85: 5, p95: 8 },
  );
  assert.deepEqual(
    forecastRemaining({ dailyPoints: [0, 2], remainingPoints: 4 }),
    { p50: 3, p85: 6, p95: 8 },
  );

  // In 19 draws, completion is exactly equivalent to drawing at most 9
  // of the 20 low outcomes, so symmetry makes P(T <= 19) exactly 0.5.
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

  // Large, three-outcome distributions exercise the floating fast path while
  // placing p85 and p95 exactly on their contractual probability thresholds.
  assert.deepEqual(
    forecastRemaining({
      dailyPoints: [1, 2, ...new Array(18).fill(3000)],
      remainingPoints: 2500,
    }),
    { p50: 1, p85: 1, p95: 2 },
  );
  assert.deepEqual(
    forecastRemaining({
      dailyPoints: [1, 2, ...new Array(38).fill(3000)],
      remainingPoints: 2500,
    }),
    { p50: 1, p85: 1, p95: 1 },
  );
});

test(
  "forecastRemaining handles zero work, zero velocity, the 3650-day boundary, immutability, determinism, and no randomness",
  { timeout: 30_000 },
  async () => {
    const { forecastRemaining } = await forecastApi();
    assert.deepEqual(
      forecastRemaining({ dailyPoints: [0, 0, 0], remainingPoints: 0 }),
      { p50: 0, p85: 0, p95: 0 },
    );
    assert.deepEqual(
      forecastRemaining({ dailyPoints: [0, 0, 0], remainingPoints: 1 }),
      { p50: null, p85: null, p95: null },
    );
    assert.deepEqual(
      forecastRemaining({ dailyPoints: [1], remainingPoints: 3650 }),
      { p50: 3650, p85: 3650, p95: 3650 },
    );
    assert.deepEqual(
      forecastRemaining({ dailyPoints: [1], remainingPoints: 3651 }),
      { p50: null, p85: null, p95: null },
    );
    assert.deepEqual(
      forecastRemaining({ dailyPoints: [0, 1], remainingPoints: 1825 }),
      { p50: 3649, p85: null, p95: null },
    );
    assert.deepEqual(
      forecastRemaining({ dailyPoints: [100000], remainingPoints: 100000 }),
      { p50: 1, p85: 1, p95: 1 },
    );
    assert.deepEqual(
      forecastRemaining({
        dailyPoints: [Number.MAX_SAFE_INTEGER],
        remainingPoints: 100000,
      }),
      { p50: 1, p85: 1, p95: 1 },
    );
    assert.deepEqual(
      forecastRemaining({
        dailyPoints: new Array(90).fill(0),
        remainingPoints: 100000,
      }),
      { p50: null, p85: null, p95: null },
    );

    const dailyPoints = Object.freeze([0, 1, 3, 0]);
    const input = Object.freeze({ dailyPoints, remainingPoints: 5 });
    const originalRandom = Math.random;
    try {
      Math.random = () => {
        throw new Error("forecastRemaining must not call Math.random");
      };
      const first = JSON.stringify(forecastRemaining(input));
      const second = JSON.stringify(forecastRemaining(input));
      assert.equal(first, second);
      assert.deepEqual(input, { dailyPoints: [0, 1, 3, 0], remainingPoints: 5 });
    } finally {
      Math.random = originalRandom;
    }
  },
);

test("forecastRemaining rejects every out-of-contract numeric boundary with INVALID_ARGUMENT", async () => {
  const { forecastRemaining } = await forecastApi();
  const invalidInputs = [
    null,
    {},
    { dailyPoints: [], remainingPoints: 0 },
    { dailyPoints: Array(91).fill(0), remainingPoints: 0 },
    { dailyPoints: null, remainingPoints: 0 },
    { dailyPoints: [0, -1], remainingPoints: 0 },
    { dailyPoints: [0, 1.5], remainingPoints: 0 },
    { dailyPoints: [Number.MAX_SAFE_INTEGER + 1], remainingPoints: 0 },
    { dailyPoints: [0], remainingPoints: -1 },
    { dailyPoints: [0], remainingPoints: 100001 },
    { dailyPoints: [0], remainingPoints: 1.5 },
  ];
  for (const input of invalidInputs) {
    assertInvalid(() => forecastRemaining(input));
  }
});

test("forecastProject uses complete UTC days, latest done transitions, current done leaves, whole-project velocity, and subtree remaining work without writing", async (t) => {
  const { forecastProject } = await forecastApi();
  const { project, generatedAt, info } = createReadyProject(t);
  const dbPath = projectDatabasePath(project);
  const before = readFileSync(dbPath);

  const selected = assertProjectShape(
    await forecastProject(project, {
      rootId: "ROOT",
      days: 14,
      generatedAt,
    }),
  );
  assert.equal(selected.projectId, info.id);
  assert.equal(selected.revision, info.revision);
  assert.equal(selected.rootId, "ROOT");
  assert.equal(selected.generatedAt, generatedAt);
  assert.deepEqual(selected.sample, {
    from: "2025-01-01",
    to: "2025-01-14",
    days: 14,
    points: 14,
    activeDays: 7,
  });
  assert.deepEqual(selected.remaining, {
    points: 4,
    leaves: 2,
    blocked: 1,
    missing: [],
  });
  assert.equal(selected.status, "ready");
  assert.deepEqual(selected.forecast, {
    p50: { days: 3, date: "2025-01-18" },
    p85: { days: 6, date: "2025-01-21" },
    p95: { days: 8, date: "2025-01-23" },
  });

  const defaulted = assertProjectShape(
    await forecastProject(project, {
      rootId: "ROOT",
      generatedAt,
    }),
  );
  assert.deepEqual(defaulted, selected);

  const whole = assertProjectShape(
    await forecastProject(project, {
      rootId: null,
      days: 14,
      generatedAt,
    }),
  );
  assert.deepEqual(whole.sample, selected.sample);
  assert.deepEqual(whole.remaining, {
    points: 12,
    leaves: 3,
    blocked: 1,
    missing: [],
  });
  assert.deepEqual(readFileSync(dbPath), before);
});

test("forecast CLI uses the current time, defaults to 14 days, emits one JSON line, matches forecastProject, and remains read-only", async (t) => {
  const { forecastProject } = await forecastApi();
  const { project, generatedAt } = createReadyProject(t);
  const expected = await forecastProject(project, {
    rootId: "ROOT",
    days: 14,
    generatedAt,
  });
  const dbPath = projectDatabasePath(project);
  const before = readFileSync(dbPath);
  const result = runForecastCli(
    ["forecast", "--project", project, "--root", "ROOT"],
    { clock: frozenClockModule(t, generatedAt) },
  );
  assert.deepEqual(assertCliSuccess(result), expected);
  assert.deepEqual(readFileSync(dbPath), before);
});

test("sample start is clipped to the day after project creation and fewer than seven sampled days is insufficient history", async (t) => {
  const { forecastProject } = await forecastApi();
  const fixture = createHistoryProject(t, {
    prefix: "pm-forecast-short-history-",
    createdAt: "2025-02-10T15:00:00.000Z",
    generatedAt: "2025-02-15T12:00:00.000Z",
    completionTimes: ["2025-02-12T09:00:00.000Z"],
    remainingPoints: 2,
  });
  const result = assertProjectShape(
    await forecastProject(fixture.project, {
      rootId: null,
      days: 14,
      generatedAt: fixture.generatedAt,
    }),
  );
  assert.deepEqual(result.sample, {
    from: "2025-02-11",
    to: "2025-02-14",
    days: 4,
    points: 2,
    activeDays: 1,
  });
  assert.deepEqual(result.remaining, {
    points: 2,
    leaves: 1,
    blocked: 0,
    missing: [],
  });
  assert.equal(result.status, "insufficient_history");
  assert.equal(result.forecast, null);
});

test("days accepts both boundaries and selects exactly the requested complete UTC dates", async (t) => {
  const { forecastProject } = await forecastApi();
  const fixture = createHistoryProject(t, {
    prefix: "pm-forecast-days-boundaries-",
    createdAt: "2024-09-01T00:00:00.000Z",
    generatedAt: "2025-01-15T18:00:00.000Z",
    completionTimes: [
      "2024-10-17T01:00:00.000Z",
      "2024-10-17T23:00:00.000Z",
      "2025-01-08T09:00:00.000Z",
      "2025-01-14T09:00:00.000Z",
    ],
  });

  const ninety = assertProjectShape(
    await forecastProject(fixture.project, {
      rootId: null,
      days: 90,
      generatedAt: fixture.generatedAt,
    }),
  );
  assert.deepEqual(ninety.sample, {
    from: "2024-10-17",
    to: "2025-01-14",
    days: 90,
    points: 8,
    activeDays: 3,
  });
  assert.equal(ninety.status, "ready");

  const seven = assertProjectShape(
    await forecastProject(fixture.project, {
      rootId: null,
      days: 7,
      generatedAt: fixture.generatedAt,
    }),
  );
  assert.deepEqual(seven.sample, {
    from: "2025-01-08",
    to: "2025-01-14",
    days: 7,
    points: 4,
    activeDays: 2,
  });
  assert.equal(seven.status, "insufficient_history");
  assert.equal(seven.forecast, null);

  const cli = runForecastCli(
    ["forecast", "--project", fixture.project, "--days", "90"],
    { clock: frozenClockModule(t, fixture.generatedAt) },
  );
  assert.deepEqual(assertCliSuccess(cli), ninety);
});

test("ready forecasts null both days and date for each quantile beyond 3650 days", async (t) => {
  const { forecastProject } = await forecastApi();
  const project = initializeProjectAt(
    t,
    "2024-09-01T00:00:00.000Z",
    "pm-forecast-long-horizon-",
  );
  const remainingPoints = [2, ...new Array(15).fill(8)];
  applyAt(project, "2024-09-01T00:00:01.000Z", [
    task("DONE-A", "First sparse completion"),
    task("DONE-B", "Second sparse completion"),
    task("DONE-C", "Third sparse completion"),
    ...remainingPoints.map((_, index) =>
      task(`REMAIN-${String(index).padStart(2, "0")}`, `Remaining leaf ${index}`),
    ),
  ]);
  confirmWeights(
    project,
    "2024-09-01T00:00:02.000Z",
    "U-LONG-HORIZON",
    [
      { id: "W-DONE-A", nodeId: "DONE-A", points: 1 },
      { id: "W-DONE-B", nodeId: "DONE-B", points: 1 },
      { id: "W-DONE-C", nodeId: "DONE-C", points: 1 },
      ...remainingPoints.map((points, index) => {
        const suffix = String(index).padStart(2, "0");
        return { id: `W-REMAIN-${suffix}`, nodeId: `REMAIN-${suffix}`, points };
      }),
    ],
  );
  applyAt(project, "2024-10-17T09:00:00.000Z", [state("DONE-A", "done")]);
  applyAt(project, "2024-12-01T09:00:00.000Z", [state("DONE-B", "done")]);
  applyAt(project, "2025-01-14T09:00:00.000Z", [state("DONE-C", "done")]);

  const result = assertProjectShape(
    await forecastProject(project, {
      rootId: null,
      days: 90,
      generatedAt: "2025-01-15T18:00:00.000Z",
    }),
  );
  assert.deepEqual(result.sample, {
    from: "2024-10-17",
    to: "2025-01-14",
    days: 90,
    points: 3,
    activeDays: 3,
  });
  assert.deepEqual(result.remaining, {
    points: 122,
    leaves: 16,
    blocked: 0,
    missing: [],
  });
  assert.equal(result.status, "ready");
  assert.deepEqual(result.forecast, {
    p50: { days: 3650, date: "2035-01-13" },
    p85: { days: null, date: null },
    p95: { days: null, date: null },
  });
});

test("a full sample with fewer than three active completion days is insufficient history", async (t) => {
  const { forecastProject } = await forecastApi();
  const fixture = createHistoryProject(t, {
    prefix: "pm-forecast-inactive-history-",
    createdAt: "2025-03-01T00:00:00.000Z",
    generatedAt: "2025-03-16T18:00:00.000Z",
    completionTimes: [
      "2025-03-03T09:00:00.000Z",
      "2025-03-10T09:00:00.000Z",
    ],
  });
  const result = assertProjectShape(
    await forecastProject(fixture.project, {
      rootId: null,
      days: 14,
      generatedAt: fixture.generatedAt,
    }),
  );
  assert.deepEqual(result.sample, {
    from: "2025-03-02",
    to: "2025-03-15",
    days: 14,
    points: 4,
    activeDays: 2,
  });
  assert.equal(result.status, "insufficient_history");
  assert.equal(result.forecast, null);
});

test("missing remaining weights take precedence over insufficient history and IDs use code-point order", async (t) => {
  const { forecastProject } = await forecastApi();
  const project = initializeProjectAt(
    t,
    "2025-05-01T00:00:00.000Z",
    "pm-forecast-missing-",
  );
  applyAt(project, "2025-05-01T01:00:00.000Z", [
    task("M-ROOT", "Missing-weight root"),
    task("M-A", "Missing uppercase A", { parentId: "M-ROOT" }),
    task("M-Z", "Missing uppercase Z", { parentId: "M-ROOT" }),
    task("M-a", "Missing lowercase a", { parentId: "M-ROOT" }),
    task("M-KNOWN", "Known remaining points", { parentId: "M-ROOT" }),
  ]);
  confirmWeights(project, "2025-05-01T02:00:00.000Z", "U-MISSING", [
    { id: "W-M-KNOWN", nodeId: "M-KNOWN", points: 3 },
  ]);
  applyAt(project, "2025-05-02T00:00:00.000Z", [state("M-Z", "blocked")]);

  const result = assertProjectShape(
    await forecastProject(project, {
      rootId: "M-ROOT",
      days: 14,
      generatedAt: "2025-05-16T12:00:00.000Z",
    }),
  );
  assert.deepEqual(result.sample, {
    from: "2025-05-02",
    to: "2025-05-15",
    days: 14,
    points: 0,
    activeDays: 0,
  });
  assert.equal(result.remaining.leaves, 4);
  assert.equal(result.remaining.blocked, 1);
  assert.deepEqual(result.remaining.missing, ["M-A", "M-Z", "M-a"]);
  assert.equal(result.remaining.points, 3);
  assert.equal(result.status, "missing_weights");
  assert.equal(result.forecast, null);
});

test("a project without a workload extension stays byte-identical and reports the known subtotal", async (t) => {
  const { forecastProject } = await forecastApi();
  const project = initializeProjectAt(
    t,
    "2025-06-01T00:00:00.000Z",
    "pm-forecast-no-workload-extension-",
  );
  applyAt(project, "2025-06-01T01:00:00.000Z", [
    task("UNWEIGHTED", "Remaining leaf without a workload extension"),
  ]);
  const dbPath = projectDatabasePath(project);
  const before = readFileSync(dbPath);
  const result = assertProjectShape(
    await forecastProject(project, {
      rootId: null,
      days: 14,
      generatedAt: "2025-06-16T12:00:00.000Z",
    }),
  );
  assert.deepEqual(result.remaining, {
    points: 0,
    leaves: 1,
    blocked: 0,
    missing: ["UNWEIGHTED"],
  });
  assert.equal(result.status, "missing_weights");
  assert.equal(result.forecast, null);
  assert.deepEqual(readFileSync(dbPath), before);
});

test("an empty project is complete before history checks and reports a zero-day forecast even when no sample day exists", async (t) => {
  const { forecastProject } = await forecastApi();
  const generatedAt = "2025-04-20T20:00:00.000Z";
  const project = initializeProjectAt(
    t,
    "2025-04-20T10:00:00.000Z",
    "pm-forecast-complete-",
  );
  const info = projectInfo(project);
  const result = assertProjectShape(
    await forecastProject(project, {
      rootId: null,
      days: 14,
      generatedAt,
    }),
  );
  assert.equal(result.projectId, info.id);
  assert.deepEqual(result.sample, {
    from: null,
    to: null,
    days: 0,
    points: 0,
    activeDays: 0,
  });
  assert.deepEqual(result.remaining, {
    points: 0,
    leaves: 0,
    blocked: 0,
    missing: [],
  });
  assert.equal(result.status, "complete");
  assert.deepEqual(result.forecast, {
    p50: { days: 0, date: "2025-04-20" },
    p85: { days: 0, date: "2025-04-20" },
    p95: { days: 0, date: "2025-04-20" },
  });
});

test("forecastProject rejects bad roots and illegal options with the contracted codes", async (t) => {
  const { forecastProject } = await forecastApi();
  const { project, generatedAt } = createReadyProject(t);
  await assertRejectsCode(
    () =>
      forecastProject(project, {
        rootId: "DOES-NOT-EXIST",
        days: 14,
        generatedAt,
      }),
    "NOT_FOUND",
  );
  for (const options of [
    undefined,
    {},
    { rootId: null, days: 6, generatedAt },
    { rootId: null, days: 91, generatedAt },
    { rootId: null, days: 7.5, generatedAt },
    { rootId: null, days: 14, generatedAt: "not-a-time" },
    { rootId: "bad root", days: 14, generatedAt },
    { rootId: null, days: 14, generatedAt, extra: true },
  ]) {
    await assertRejectsCode(
      () => forecastProject(project, options),
      "INVALID_ARGUMENT",
    );
  }
  await assertRejectsCode(
    () => forecastProject("", { rootId: null, days: 14, generatedAt }),
    "INVALID_ARGUMENT",
  );
});

test("forecastProject retries revision changes and returns BUSY after three unstable reads", async (t) => {
  const { forecastProject } = await forecastApi();
  const { project, generatedAt } = createReadyProject(t);
  const originalInfo = ProjectStore.prototype.info;

  let calls = 0;
  ProjectStore.prototype.info = function retryOnceInfo() {
    const value = originalInfo.call(this);
    calls += 1;
    return calls === 2 ? { ...value, revision: value.revision + 1 } : value;
  };
  try {
    const result = assertProjectShape(
      forecastProject(project, { rootId: "ROOT", days: 14, generatedAt }),
    );
    assert.equal(result.status, "ready");
  } finally {
    ProjectStore.prototype.info = originalInfo;
  }
  assert.equal(calls, 4);

  calls = 0;
  ProjectStore.prototype.info = function alwaysChangingInfo() {
    const value = originalInfo.call(this);
    calls += 1;
    return calls % 2 === 0
      ? { ...value, revision: value.revision + 1 }
      : value;
  };
  try {
    assert.throws(
      () =>
        forecastProject(project, {
          rootId: "ROOT",
          days: 14,
          generatedAt,
        }),
      (error) => {
        assert.equal(error?.code, "BUSY");
        return true;
      },
    );
  } finally {
    ProjectStore.prototype.info = originalInfo;
  }
  assert.equal(calls, 6);
});

test("forecast CLI help and malformed arguments follow backup-cli JSON, exit, and no-state semantics", (t) => {
  const project = temporaryProject(t, "pm-forecast-cli-arguments-");
  for (const args of [["--help"], ["help"], ["forecast", "--help"]]) {
    const result = runForecastCli(args);
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const payload = parseSingleJsonLine(result.stdout, "CLI help");
    assert.deepEqual(payload, {
      usage: "node src/forecast-cli.js <command> [options]",
      commands: {
        forecast: "forecast --project ROOT [--root ID] [--days N]",
      },
    });
  }

  const invalidCases = [
    [],
    ["unknown"],
    ["forecast"],
    ["forecast", "--project"],
    ["forecast", "--project", project, "--project", project],
    ["forecast", "--project", project, "--root"],
    ["forecast", "--project", project, "--days"],
    ["forecast", "--project", project, "--days", "14", "--days", "7"],
    ["forecast", "--project", project, "--unknown", "x"],
    ["forecast", "--project", project, "--root", "bad root"],
    ["forecast", "--project", project, "extra"],
  ];
  for (const args of invalidCases) {
    assertCliFailure(runForecastCli(args), "INVALID_ARGUMENT");
  }
  for (const days of ["6", "91", "7.5", "-7", "NaN", "Infinity", "1e1", "x"]) {
    assertCliFailure(
      runForecastCli(["forecast", "--project", project, "--days", days]),
      "INVALID_ARGUMENT",
    );
  }
  assert.equal(existsSync(join(project, ".pm")), false);
  assertCliFailure(
    runForecastCli(["forecast", "--project", project]),
    "NOT_INITIALIZED",
  );
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("forecast CLI reports a missing root as NOT_FOUND using the standard one-line error envelope", (t) => {
  const { project, generatedAt } = createReadyProject(t);
  assertCliFailure(
    runForecastCli(
      [
        "forecast",
        "--project",
        project,
        "--root",
        "DOES-NOT-EXIST",
        "--days",
        "14",
      ],
      { clock: frozenClockModule(t, generatedAt) },
    ),
    "NOT_FOUND",
  );
});

test("delivery files use ESM with built-ins or local modules only and document the complete task test command", () => {
  for (const path of [forecastSourcePath, forecastCliPath]) {
    const source = readFileSync(path, "utf8");
    const specifiers = [...source.matchAll(
      /(?:\bfrom\s+|\bimport\s*\(\s*)["']([^"']+)["']/gu,
    )].map((match) => match[1]);
    assert.ok(specifiers.length > 0, `${path}: expected imports`);
    assert.ok(
      specifiers.every(
        (specifier) =>
          specifier.startsWith("node:") ||
          specifier.startsWith("./") ||
          specifier.startsWith("../"),
      ),
      `${path}: found a non-built-in, non-local import`,
    );
    assert.doesNotMatch(source, /\bfetch\s*\(/u);
    assert.doesNotMatch(source, /\bMath\.random\s*\(/u);
    assert.doesNotMatch(source, /\b(?:openai|anthropic|claude)\b/iu);
  }

  const documentation = readFileSync(forecastDocumentationPath, "utf8");
  for (const required of [
    "# 剩余天数预测",
    "```mermaid",
    "P(T\\le n)",
    "forecast --project ROOT",
    "projectId",
    "remaining.points",
    "3650",
    "BUSY",
    "test/forecast.test.js",
    "test/forecast-acceptance.test.js",
  ]) {
    assert.ok(documentation.includes(required), `documentation missing ${required}`);
  }
});
