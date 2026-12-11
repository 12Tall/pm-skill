import assert from "node:assert/strict";
import { POSIX_MODES } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  backupProject,
  checkBackup,
  restoreProject,
} from "../src/project-backup.js";
import {
  projectDatabasePath,
  ProjectStore,
} from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const scopeBaselineUrl = new URL("../src/scope-baseline.js", import.meta.url);
const baselineCliPath = fileURLToPath(
  new URL("../src/baseline-cli.js", import.meta.url),
);

let targetModulePromise;

function targetModule() {
  targetModulePromise ??= import(scopeBaselineUrl.href);
  return targetModulePromise;
}

function temporaryDirectory(t, prefix = "pm-scope-baseline-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
  );
  return directory;
}

function temporaryProject(t, prefix = "pm-scope-baseline-project-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "project");
  mkdirSync(project);
  return { root, project };
}

function expectCode(code) {
  return (error) => {
    assert.equal(error?.code, code, String(error?.stack ?? error));
    return true;
  };
}

function exactKeys(value, expected, label) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected or missing fields`,
  );
}

function syntheticNode(id, overrides = {}) {
  return {
    id,
    title: `Title ${id}`,
    description: `Description ${id}`,
    acceptance: `Acceptance ${id}`,
    category: "synthetic",
    parentId: null,
    state: "planned",
    points: null,
    ...overrides,
  };
}

function scopeInput({ projectId = "project-synthetic", revision = 1, nodes = [] } = {}) {
  return { projectId, revision, nodes };
}

function addedOrRemoved(id, title, state, points, elsewhere = false) {
  return { id, title, state, points, elsewhere };
}

function summary(revision, leaves, points, missingPoints) {
  return { revision, leaves, points, missingPoints };
}

function assertComparisonShape(value) {
  exactKeys(
    value,
    [
      "projectId",
      "rootId",
      "baseline",
      "current",
      "added",
      "removed",
      "cancelled",
      "restored",
      "changed",
      "completed",
      "pointsDelta",
    ],
    "comparison",
  );
  exactKeys(
    value.baseline,
    ["revision", "leaves", "points", "missingPoints"],
    "comparison.baseline",
  );
  exactKeys(
    value.current,
    ["revision", "leaves", "points", "missingPoints"],
    "comparison.current",
  );
  for (const [name, fields] of [
    ["added", ["id", "title", "state", "points", "elsewhere"]],
    ["removed", ["id", "title", "state", "points", "elsewhere"]],
    ["cancelled", ["id", "title"]],
    ["restored", ["id", "title"]],
    ["changed", ["id", "title", "fields"]],
    ["completed", ["id", "title"]],
  ]) {
    value[name].forEach((entry, index) =>
      exactKeys(entry, fields, `comparison.${name}[${index}]`),
    );
  }
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value)) deepFreeze(entry);
  }
  return value;
}

function batch(expectedRevision, changes, reason = "exercise T-044 acceptance") {
  return {
    expectedRevision,
    actor: "independent-scope-baseline-tester",
    reason,
    changes,
  };
}

function projectNode(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Title ${id}`,
    description: `Description ${id}`,
    acceptance: `Acceptance ${id}`,
    category: "synthetic",
    ...overrides,
  };
}

function userInput(id, text = `Synthetic user input ${id}`) {
  return {
    op: "input.add",
    id,
    kind: "user",
    text,
    source: "synthetic T-044 acceptance fixture",
  };
}

function propose(id, nodeId, points) {
  return {
    op: "workload.propose",
    id,
    nodeId,
    points,
    rationale: `Synthetic estimate ${id}`,
  };
}

function confirm(id, inputId) {
  return { op: "workload.confirm", id, inputId };
}

function flattenSnapshot(snapshot) {
  const nodes = [];
  function visit(node) {
    nodes.push({
      id: node.id,
      title: node.title,
      description: node.description,
      acceptance: node.acceptance,
      category: node.category,
      parentId: node.parentId,
      state: node.state,
      points: node.effectivePoints,
    });
    for (const child of node.children) visit(child);
  }
  for (const node of snapshot.nodes) visit(node);
  nodes.sort((left, right) => codePointCompare(left.id, right.id));
  return {
    projectId: snapshot.project.id,
    revision: snapshot.project.revision,
    nodes,
  };
}

function readFlatProject(project) {
  const store = new ProjectStore(project);
  try {
    return flattenSnapshot(store.snapshot());
  } finally {
    store.close();
  }
}

function codePointCompare(left, right) {
  const leftPoints = Array.from(left, (character) => character.codePointAt(0));
  const rightPoints = Array.from(right, (character) => character.codePointAt(0));
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    if (leftPoints[index] !== rightPoints[index]) {
      return leftPoints[index] - rightPoints[index];
    }
  }
  return leftPoints.length - rightPoints.length;
}

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function normalizeSqliteValue(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { type: "blob", base64: Buffer.from(value).toString("base64") };
  }
  if (typeof value === "bigint") return { type: "bigint", value: String(value) };
  if (typeof value === "number" && Object.is(value, -0)) return "-0";
  return value;
}

function canonicalRow(row) {
  return Object.fromEntries(
    Object.keys(row)
      .sort()
      .map((key) => [key, normalizeSqliteValue(row[key])]),
  );
}

function databaseState(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const schema = db
      .prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name",
      )
      .all()
      .map(canonicalRow);
    const names = db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
      )
      .all()
      .map(({ name }) => name);
    const tables = {};
    for (const name of names) {
      tables[name] = db
        .prepare(`SELECT * FROM ${quoteIdentifier(name)}`)
        .all()
        .map(canonicalRow)
        .sort((left, right) =>
          JSON.stringify(left).localeCompare(JSON.stringify(right), "en"),
        );
    }
    return { schema, tables };
  } finally {
    db.close();
  }
}

function directoryEntries(path) {
  return existsSync(path) ? readdirSync(path).sort() : [];
}

function createComparisonFixture(t, prefix = "pm-scope-baseline-fixture-") {
  const fixture = temporaryProject(t, prefix);
  const initialized = ProjectStore.initialize(fixture.project, {
    name: "Synthetic scope baseline project",
    objective: "Compare one synthetic backup with a later synthetic plan",
  });
  const store = new ProjectStore(fixture.project);
  try {
    store.apply(
      batch(1, [
        userInput("U-BASELINE"),
        projectNode("ROOT", { parentId: null }),
        projectNode("OUTSIDE", { parentId: null }),
        projectNode("KEEP", { parentId: "ROOT" }),
        projectNode("CANCEL", { parentId: "ROOT" }),
        projectNode("RESTORE", { parentId: "ROOT", state: "cancelled" }),
        projectNode("DONE", { parentId: "ROOT", state: "blocked" }),
        projectNode("CHANGE", {
          parentId: "ROOT",
          title: "Old changed title",
        }),
        projectNode("MOVE", { parentId: "ROOT" }),
        propose("W-KEEP", "KEEP", 2),
        confirm("W-KEEP", "U-BASELINE"),
        propose("W-DONE", "DONE", 1),
        confirm("W-DONE", "U-BASELINE"),
        propose("W-CHANGE", "CHANGE", 5),
        confirm("W-CHANGE", "U-BASELINE"),
        propose("W-MOVE", "MOVE", 2),
        confirm("W-MOVE", "U-BASELINE"),
      ]),
    );
  } finally {
    store.close();
  }

  const baseline = join(fixture.root, "baseline.sqlite");
  const backedUp = backupProject(fixture.project, { out: baseline });
  assert.equal(backedUp.projectId, initialized.id);
  assert.equal(backedUp.revision, 2);
  assert.equal(checkBackup(baseline).revision, 2);

  const currentStore = new ProjectStore(fixture.project);
  try {
    currentStore.apply(
      batch(2, [
        userInput("U-CURRENT"),
        projectNode("ADD", {
          parentId: "ROOT",
          title: "Added </script>\u2028 synthetic task",
        }),
        propose("W-ADD", "ADD", 3),
        confirm("W-ADD", "U-CURRENT"),
        {
          op: "node.update",
          id: "CANCEL",
          patch: { state: "cancelled" },
        },
        {
          op: "node.update",
          id: "RESTORE",
          patch: { state: "planned" },
        },
        {
          op: "node.update",
          id: "DONE",
          patch: { state: "done", evidence: "Synthetic verified evidence" },
        },
        {
          op: "node.update",
          id: "CHANGE",
          patch: { title: "New changed title" },
        },
        {
          op: "node.update",
          id: "MOVE",
          patch: { parentId: "OUTSIDE" },
        },
      ]),
    );
  } finally {
    currentStore.close();
  }

  const expectedRoot = {
    projectId: initialized.id,
    rootId: "ROOT",
    baseline: summary(2, 5, 10, 1),
    current: summary(3, 5, 6, 2),
    added: [
      addedOrRemoved(
        "ADD",
        "Added </script>\u2028 synthetic task",
        "planned",
        3,
        false,
      ),
    ],
    removed: [addedOrRemoved("MOVE", "Title MOVE", "planned", 2, true)],
    cancelled: [{ id: "CANCEL", title: "Title CANCEL" }],
    restored: [{ id: "RESTORE", title: "Title RESTORE" }],
    changed: [
      {
        id: "CHANGE",
        title: "New changed title",
        fields: ["title", "points"],
      },
    ],
    completed: [{ id: "DONE", title: "Title DONE" }],
    pointsDelta: null,
  };

  const expectedWhole = {
    projectId: initialized.id,
    rootId: null,
    baseline: summary(2, 6, 10, 2),
    current: summary(3, 6, 8, 2),
    added: [
      addedOrRemoved(
        "ADD",
        "Added </script>\u2028 synthetic task",
        "planned",
        3,
        false,
      ),
    ],
    removed: [],
    cancelled: [{ id: "CANCEL", title: "Title CANCEL" }],
    restored: [{ id: "RESTORE", title: "Title RESTORE" }],
    changed: [
      {
        id: "CHANGE",
        title: "New changed title",
        fields: ["title", "points"],
      },
      { id: "MOVE", title: "Title MOVE", fields: ["parentId"] },
    ],
    completed: [{ id: "DONE", title: "Title DONE" }],
    pointsDelta: null,
  };

  return {
    ...fixture,
    projectId: initialized.id,
    baseline,
    dbPath: projectDatabasePath(fixture.project),
    expectedRoot,
    expectedWhole,
  };
}

function runBaselineCli(args, options = {}) {
  return spawnSync(
    process.execPath,
    [...(options.nodeArgs ?? []), baselineCliPath, ...args],
    {
      cwd: options.cwd ?? repositoryRoot,
      env: { ...process.env, ...(options.env ?? {}) },
      encoding: "utf8",
      timeout: options.timeout ?? 20_000,
    },
  );
}

function parseSingleJsonLine(text, label) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "", `${label}: expected one JSON line`);
  assert.equal(trimmed.split("\n").length, 1, `${label}: expected one line`);
  return JSON.parse(trimmed);
}

function assertCliSuccess(result, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  return parseSingleJsonLine(result.stdout, label);
}

function assertCliFailure(result, code, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, label);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(payload.error.code, code, `${label}: error code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  return payload;
}

function resolvedFsPath(value) {
  if (value instanceof URL) return fileURLToPath(value);
  if (Buffer.isBuffer(value)) return value.toString();
  return resolve(String(value));
}

function pathIsWithin(path, parent) {
  const relation = relative(parent, path);
  return relation !== "" && relation !== ".." && !relation.startsWith(`..${sep}`);
}

function captureCreatedDirectories(operation) {
  const originals = {
    mkdtempSync: fs.mkdtempSync,
    mkdirSync: fs.mkdirSync,
    chmodSync: fs.chmodSync,
    rmSync: fs.rmSync,
    rmdirSync: fs.rmdirSync,
  };
  const created = new Map();

  const observe = (value) => {
    const path = resolvedFsPath(value);
    try {
      const stat = lstatSync(path);
      if (stat.isDirectory()) created.set(path, stat.mode & 0o777);
    } catch {
      // The path may already be gone; the latest prior observation remains.
    }
  };

  fs.mkdtempSync = (...args) => {
    const path = Reflect.apply(originals.mkdtempSync, fs, args);
    observe(path);
    return path;
  };
  fs.mkdirSync = (path, ...args) => {
    const existed = existsSync(path);
    const result = Reflect.apply(originals.mkdirSync, fs, [path, ...args]);
    if (!existed) observe(path);
    return result;
  };
  fs.chmodSync = (path, ...args) => {
    const result = Reflect.apply(originals.chmodSync, fs, [path, ...args]);
    if (created.has(resolvedFsPath(path))) observe(path);
    return result;
  };
  fs.rmSync = (path, ...args) => {
    observe(path);
    return Reflect.apply(originals.rmSync, fs, [path, ...args]);
  };
  fs.rmdirSync = (path, ...args) => {
    observe(path);
    return Reflect.apply(originals.rmdirSync, fs, [path, ...args]);
  };
  syncBuiltinESMExports();

  let value;
  let error;
  try {
    value = operation();
  } catch (caught) {
    error = caught;
  } finally {
    Object.assign(fs, originals);
    syncBuiltinESMExports();
  }

  const directories = [...created.entries()].map(([path, mode]) => ({ path, mode }));
  return { value, error, directories };
}

function assertPrivateTemporaryDirectories(capture, label) {
  assert.ok(capture.directories.length > 0, `${label}: no temporary directory observed`);
  const roots = capture.directories.filter(
    ({ path }) =>
      !capture.directories.some(
        ({ path: candidate }) => candidate !== path && pathIsWithin(path, candidate),
      ),
  );
  assert.ok(roots.length > 0, `${label}: no temporary root observed`);
  for (const directory of roots) {
    if (POSIX_MODES) assert.equal(directory.mode, 0o700, `${label}: ${directory.path} was not 0700`);
    assert.equal(existsSync(directory.path), false, `${label}: temporary root remains`);
  }
}

function makeNewerBaseline(t, fixture) {
  const newer = join(fixture.root, "newer.sqlite");
  const payload = backupProject(fixture.project, { out: newer });
  assert.equal(payload.projectId, fixture.projectId);
  assert.equal(payload.revision, 3);

  const olderCurrent = join(fixture.root, "older-current");
  mkdirSync(olderCurrent);
  const restored = restoreProject(olderCurrent, fixture.baseline);
  assert.equal(restored.projectId, fixture.projectId);
  assert.equal(restored.revision, 2);
  return { newer, olderCurrent };
}

function createMismatchedProject(t, prefix = "pm-scope-baseline-mismatch-") {
  const fixture = temporaryProject(t, prefix);
  const initialized = ProjectStore.initialize(fixture.project, {
    name: "Different synthetic project",
    objective: "Exercise PROJECT_MISMATCH without real data",
  });
  return { ...fixture, projectId: initialized.id };
}

test("synthetic fixture control proves the backup and current snapshots are valid and distinct", (t) => {
  const fixture = createComparisonFixture(t, "pm-scope-baseline-control-");
  const checked = checkBackup(fixture.baseline);
  assert.equal(checked.projectId, fixture.projectId);
  assert.equal(checked.revision, 2);

  const baselineProject = join(fixture.root, "fixture-control-baseline");
  mkdirSync(baselineProject);
  restoreProject(baselineProject, fixture.baseline);
  const baseline = readFlatProject(baselineProject);
  const current = readFlatProject(fixture.project);
  assert.equal(baseline.projectId, fixture.projectId);
  assert.equal(current.projectId, fixture.projectId);
  assert.equal(baseline.revision, 2);
  assert.equal(current.revision, 3);
  assert.equal(baseline.nodes.find(({ id }) => id === "CHANGE").points, 5);
  assert.equal(current.nodes.find(({ id }) => id === "CHANGE").points, null);
  assert.equal(baseline.nodes.find(({ id }) => id === "MOVE").parentId, "ROOT");
  assert.equal(current.nodes.find(({ id }) => id === "MOVE").parentId, "OUTSIDE");
  assert.equal(current.nodes.find(({ id }) => id === "ADD").points, 3);
});

test("scope-baseline module publishes the two synchronous contract exports", async () => {
  const module = await targetModule();
  assert.equal(typeof module.compareScope, "function");
  assert.equal(typeof module.compareBaseline, "function");
  const empty = scopeInput();
  const result = module.compareScope(empty, empty, {});
  assert.equal(result instanceof Promise, false);
  assertComparisonShape(result);
});

test("compareScope returns exact summaries and all six change lists without treating ordinary state as scope change", async () => {
  const { compareScope } = await targetModule();
  const baseline = scopeInput({
    revision: 4,
    nodes: [
      syntheticNode("STATE", { state: "planned", points: 1, parentId: "ROOT" }),
      syntheticNode("DONE", { state: "blocked", points: 3, parentId: "ROOT" }),
      syntheticNode("RESTORE", { state: "cancelled", parentId: "ROOT" }),
      syntheticNode("CANCEL", { parentId: "ROOT" }),
      syntheticNode("REMOVE", { points: 5, parentId: "ROOT" }),
      syntheticNode("B", { parentId: "ROOT" }),
      syntheticNode("A", {
        title: "Old title",
        description: "Old description",
        acceptance: "Old acceptance",
        category: "old-category",
        parentId: "ROOT",
        points: 2,
      }),
      syntheticNode("G", { parentId: "GROUP", points: 1 }),
      syntheticNode("GROUP", { parentId: "ROOT" }),
      syntheticNode("ROOT"),
    ],
  });
  const current = scopeInput({
    revision: 5,
    nodes: [
      syntheticNode("ROOT"),
      syntheticNode("GROUP", { parentId: "ROOT" }),
      syntheticNode("G", { parentId: "GROUP", points: 1 }),
      syntheticNode("A", {
        title: "New title",
        description: "New description",
        acceptance: "New acceptance",
        category: "new-category",
        parentId: "GROUP",
        points: 5,
      }),
      syntheticNode("B", { parentId: "ROOT" }),
      syntheticNode("ADD", { points: 8, parentId: "ROOT" }),
      syntheticNode("CANCEL", { state: "cancelled", parentId: "ROOT" }),
      syntheticNode("RESTORE", { state: "planned", parentId: "ROOT" }),
      syntheticNode("DONE", { state: "done", points: 3, parentId: "ROOT" }),
      syntheticNode("STATE", { state: "blocked", points: 1, parentId: "ROOT" }),
    ],
  });

  const actual = compareScope(baseline, current, {});
  assertComparisonShape(actual);
  assert.deepEqual(actual, {
    projectId: "project-synthetic",
    rootId: null,
    baseline: summary(4, 7, 12, 2),
    current: summary(5, 7, 18, 2),
    added: [addedOrRemoved("ADD", "Title ADD", "planned", 8, false)],
    removed: [
      addedOrRemoved("REMOVE", "Title REMOVE", "planned", 5, false),
    ],
    cancelled: [{ id: "CANCEL", title: "Title CANCEL" }],
    restored: [{ id: "RESTORE", title: "Title RESTORE" }],
    changed: [
      {
        id: "A",
        title: "New title",
        fields: [
          "title",
          "description",
          "acceptance",
          "category",
          "parentId",
          "points",
        ],
      },
    ],
    completed: [{ id: "DONE", title: "Title DONE" }],
    pointsDelta: null,
  });
  assert.equal(JSON.stringify(actual).includes("STATE"), false);
});

test("compareScope computes pointsDelta only when both selected scopes have no missing points", async () => {
  const { compareScope } = await targetModule();
  const baseline = scopeInput({
    revision: 8,
    nodes: [
      syntheticNode("A", { points: 2 }),
      syntheticNode("B", { points: 3 }),
      syntheticNode("CANCELLED", { state: "cancelled" }),
    ],
  });
  const current = scopeInput({
    revision: 9,
    nodes: [
      syntheticNode("A", { points: 3 }),
      syntheticNode("B", { points: 3 }),
      syntheticNode("C", { points: 5 }),
      syntheticNode("CANCELLED", { state: "cancelled" }),
    ],
  });
  const actual = compareScope(baseline, current, {});
  assert.deepEqual(actual.baseline, summary(8, 2, 5, 0));
  assert.deepEqual(actual.current, summary(9, 3, 11, 0));
  assert.equal(actual.pointsDelta, 6);
  assert.deepEqual(actual.changed, [
    { id: "A", title: "Title A", fields: ["points"] },
  ]);

  const missing = structuredClone(current);
  missing.nodes.find(({ id }) => id === "B").points = null;
  const incomplete = compareScope(baseline, missing, {});
  assert.equal(incomplete.current.missingPoints, 1);
  assert.equal(incomplete.pointsDelta, null);
});

test("root scopes are selected independently and moved nodes use elsewhere instead of changed", async () => {
  const { compareScope } = await targetModule();
  const baseline = scopeInput({
    revision: 2,
    nodes: [
      syntheticNode("OTHER"),
      syntheticNode("MOVE-IN", { parentId: "OTHER", points: 3 }),
      syntheticNode("ROOT"),
      syntheticNode("STABLE", { parentId: "ROOT", points: 1 }),
      syntheticNode("MOVE-OUT", { parentId: "ROOT", points: 2 }),
    ],
  });
  const current = scopeInput({
    revision: 3,
    nodes: [
      syntheticNode("OTHER"),
      syntheticNode("MOVE-OUT", { parentId: "OTHER", points: 2 }),
      syntheticNode("ROOT"),
      syntheticNode("STABLE", { parentId: "ROOT", points: 1 }),
      syntheticNode("MOVE-IN", { parentId: "ROOT", points: 3 }),
    ],
  });
  const actual = compareScope(baseline, current, { rootId: "ROOT" });
  assert.deepEqual(actual.baseline, summary(2, 2, 3, 0));
  assert.deepEqual(actual.current, summary(3, 2, 4, 0));
  assert.deepEqual(actual.added, [
    addedOrRemoved("MOVE-IN", "Title MOVE-IN", "planned", 3, true),
  ]);
  assert.deepEqual(actual.removed, [
    addedOrRemoved("MOVE-OUT", "Title MOVE-OUT", "planned", 2, true),
  ]);
  assert.deepEqual(actual.changed, []);
  assert.equal(actual.pointsDelta, 1);
});

test("a root absent on one side makes only that side empty, while absence on both sides is NOT_FOUND", async () => {
  const { compareScope } = await targetModule();
  const baseline = scopeInput({
    revision: 2,
    nodes: [
      syntheticNode("OTHER"),
      syntheticNode("SHARED", { parentId: "OTHER", points: 2 }),
    ],
  });
  const current = scopeInput({
    revision: 3,
    nodes: [
      syntheticNode("ROOT"),
      syntheticNode("SHARED", { parentId: "ROOT", points: 2 }),
      syntheticNode("NEW", { parentId: "ROOT", points: 3 }),
    ],
  });
  const actual = compareScope(baseline, current, { rootId: "ROOT" });
  assert.deepEqual(actual.baseline, summary(2, 0, 0, 0));
  assert.deepEqual(actual.current, summary(3, 2, 5, 0));
  assert.deepEqual(actual.added, [
    addedOrRemoved("NEW", "Title NEW", "planned", 3, false),
    addedOrRemoved("ROOT", "Title ROOT", "planned", null, false),
    addedOrRemoved("SHARED", "Title SHARED", "planned", 2, true),
  ]);
  assert.equal(actual.pointsDelta, 5);

  assert.throws(
    () => compareScope(baseline, current, { rootId: "ABSENT" }),
    expectCode("NOT_FOUND"),
  );
});

test("every output list is code-point sorted, titles use the required side, and frozen inputs remain deterministic", async () => {
  const { compareScope } = await targetModule();
  const baseline = deepFreeze(
    scopeInput({
      revision: 10,
      nodes: [
        syntheticNode("DO.D", { state: "planned" }),
        syntheticNode("DO-D", { state: "planned" }),
        syntheticNode("CH.D", { title: "Old CH.D" }),
        syntheticNode("CH-D", { title: "Old CH-D" }),
        syntheticNode("RE.D", { state: "cancelled" }),
        syntheticNode("RE-D", { state: "cancelled" }),
        syntheticNode("CA.D"),
        syntheticNode("CA-D"),
        syntheticNode("RM.D", { title: "Baseline RM.D" }),
        syntheticNode("RM-D", { title: "Baseline RM-D" }),
      ],
    }),
  );
  const current = deepFreeze(
    scopeInput({
      revision: 11,
      nodes: [
        syntheticNode("DO.D", { state: "done" }),
        syntheticNode("DO-D", { state: "done" }),
        syntheticNode("CH.D", { title: "Current CH.D" }),
        syntheticNode("CH-D", { title: "Current CH-D" }),
        syntheticNode("RE.D", { state: "planned" }),
        syntheticNode("RE-D", { state: "planned" }),
        syntheticNode("CA.D", { state: "cancelled" }),
        syntheticNode("CA-D", { state: "cancelled" }),
        syntheticNode("AD.D", { title: "Current AD.D" }),
        syntheticNode("AD-D", { title: "Current AD-D" }),
      ],
    }),
  );
  const first = compareScope(baseline, current, {});
  const second = compareScope(baseline, current, {});
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  for (const [name, expected] of [
    ["added", ["AD-D", "AD.D"]],
    ["removed", ["RM-D", "RM.D"]],
    ["cancelled", ["CA-D", "CA.D"]],
    ["restored", ["RE-D", "RE.D"]],
    ["changed", ["CH-D", "CH.D"]],
    ["completed", ["DO-D", "DO.D"]],
  ]) {
    assert.deepEqual(
      first[name].map(({ id }) => id),
      expected,
      `${name} order`,
    );
  }
  assert.equal(first.added[0].title, "Current AD-D");
  assert.equal(first.removed[0].title, "Baseline RM-D");
  assert.equal(first.changed[0].title, "Current CH-D");
});

test("compareScope reports PROJECT_MISMATCH and BASELINE_NEWER with their exact codes", async () => {
  const { compareScope } = await targetModule();
  assert.throws(
    () =>
      compareScope(
        scopeInput({ projectId: "project-one", revision: 1 }),
        scopeInput({ projectId: "project-two", revision: 1 }),
        {},
      ),
    expectCode("PROJECT_MISMATCH"),
  );
  assert.throws(
    () =>
      compareScope(
        scopeInput({ revision: 3 }),
        scopeInput({ revision: 2 }),
        {},
      ),
    expectCode("BASELINE_NEWER"),
  );
});

test("compareScope rejects missing or extra fields and invalid option shapes as INVALID_ARGUMENT", async () => {
  const { compareScope } = await targetModule();
  const valid = scopeInput({ nodes: [syntheticNode("A")] });
  const cases = [];

  const missingProjectId = structuredClone(valid);
  delete missingProjectId.projectId;
  cases.push([missingProjectId, valid, {}]);

  cases.push([{ ...structuredClone(valid), extra: true }, valid, {}]);

  const missingNodeField = structuredClone(valid);
  delete missingNodeField.nodes[0].acceptance;
  cases.push([missingNodeField, valid, {}]);

  const extraNodeField = structuredClone(valid);
  extraNodeField.nodes[0].evidence = "not in the T-044 input";
  cases.push([extraNodeField, valid, {}]);

  cases.push([valid, valid, null]);
  cases.push([valid, valid, []]);
  cases.push([valid, valid, { extra: true }]);
  cases.push([valid, valid, { rootId: 1 }]);

  for (const [baseline, current, options] of cases) {
    assert.throws(
      () => compareScope(baseline, current, options),
      expectCode("INVALID_ARGUMENT"),
    );
  }
});

test("compareScope rejects duplicate IDs, unknown states, bad points, missing parents, and cycles as INVALID_ARGUMENT", async () => {
  const { compareScope } = await targetModule();
  const invalidInputs = [
    scopeInput({ nodes: [syntheticNode("A"), syntheticNode("A")] }),
    scopeInput({ nodes: [syntheticNode("A", { state: "unknown" })] }),
    scopeInput({ nodes: [syntheticNode("A", { points: 4 })] }),
    scopeInput({ nodes: [syntheticNode("A", { parentId: "MISSING" })] }),
    scopeInput({
      nodes: [
        syntheticNode("A", { parentId: "B" }),
        syntheticNode("B", { parentId: "A" }),
      ],
    }),
  ];
  const valid = scopeInput();
  for (const invalid of invalidInputs) {
    assert.throws(
      () => compareScope(invalid, valid, {}),
      expectCode("INVALID_ARGUMENT"),
    );
    assert.throws(
      () => compareScope(valid, invalid, {}),
      expectCode("INVALID_ARGUMENT"),
    );
  }
});

test("compareBaseline matches the contract output and leaves both input databases byte-for-byte and logically unchanged", async (t) => {
  const fixture = createComparisonFixture(t, "pm-scope-baseline-api-");
  const baselineBytes = readFileSync(fixture.baseline);
  const currentBytes = readFileSync(fixture.dbPath);
  const baselineTables = databaseState(fixture.baseline);
  const currentTables = databaseState(fixture.dbPath);
  const currentEntries = directoryEntries(dirname(fixture.dbPath));

  const { compareBaseline } = await targetModule();
  const actual = compareBaseline(fixture.project, fixture.baseline, {
    rootId: "ROOT",
  });
  assert.equal(actual instanceof Promise, false);
  assertComparisonShape(actual);
  assert.deepEqual(actual, fixture.expectedRoot);

  assert.deepEqual(readFileSync(fixture.baseline), baselineBytes);
  assert.deepEqual(readFileSync(fixture.dbPath), currentBytes);
  assert.deepEqual(databaseState(fixture.baseline), baselineTables);
  assert.deepEqual(databaseState(fixture.dbPath), currentTables);
  assert.deepEqual(directoryEntries(dirname(fixture.dbPath)), currentEntries);
});

test("compareBaseline creates 0700 private temporary roots and removes them after success and post-read failure", async (t) => {
  const fixture = createComparisonFixture(t, "pm-scope-baseline-private-temp-");
  const { compareBaseline } = await targetModule();

  const success = captureCreatedDirectories(() =>
    compareBaseline(fixture.project, fixture.baseline, { rootId: "ROOT" }),
  );
  assert.equal(success.error, undefined);
  assert.deepEqual(success.value, fixture.expectedRoot);
  assertPrivateTemporaryDirectories(success, "successful comparison");

  const failure = captureCreatedDirectories(() =>
    compareBaseline(fixture.project, fixture.baseline, {
      rootId: "ABSENT-BOTH",
    }),
  );
  assert.equal(failure.error?.code, "NOT_FOUND");
  assertPrivateTemporaryDirectories(failure, "failed comparison");
});

test("compareBaseline validates the baseline first and preserves inherited backup and project-store errors", async (t) => {
  const fixture = createComparisonFixture(t, "pm-scope-baseline-errors-");
  const invalid = join(fixture.root, "not-a-backup.sqlite");
  writeFileSync(invalid, "not SQLite");
  assert.throws(() => checkBackup(invalid), expectCode("INVALID_BACKUP"));

  const emptyProject = join(fixture.root, "empty-project");
  mkdirSync(emptyProject);
  const symbolic = join(fixture.root, "symbolic.sqlite");
  symlinkSync(fixture.baseline, symbolic);
  assert.throws(() => checkBackup(symbolic), expectCode("INVALID_ARGUMENT"));

  const { compareBaseline } = await targetModule();
  assert.throws(
    () => compareBaseline(emptyProject, invalid, {}),
    expectCode("INVALID_BACKUP"),
  );
  assert.throws(
    () => compareBaseline(emptyProject, fixture.baseline, {}),
    expectCode("NOT_INITIALIZED"),
  );
  assert.throws(
    () => compareBaseline(fixture.project, symbolic, {}),
    expectCode("INVALID_ARGUMENT"),
  );
  for (const options of [null, [], { extra: true }, { rootId: 7 }]) {
    assert.throws(
      () => compareBaseline(fixture.project, fixture.baseline, options),
      expectCode("INVALID_ARGUMENT"),
    );
  }
});

test("compareBaseline reports project mismatch and a newer same-project baseline without mutating any file", async (t) => {
  const fixture = createComparisonFixture(t, "pm-scope-baseline-domain-errors-");
  const mismatch = createMismatchedProject(t);
  const newer = makeNewerBaseline(t, fixture);
  const baselineBytes = readFileSync(fixture.baseline);
  const mismatchBytes = readFileSync(projectDatabasePath(mismatch.project));
  const newerBytes = readFileSync(newer.newer);
  const olderBytes = readFileSync(projectDatabasePath(newer.olderCurrent));

  const { compareBaseline } = await targetModule();
  assert.throws(
    () => compareBaseline(mismatch.project, fixture.baseline, {}),
    expectCode("PROJECT_MISMATCH"),
  );
  assert.throws(
    () => compareBaseline(newer.olderCurrent, newer.newer, {}),
    expectCode("BASELINE_NEWER"),
  );

  assert.deepEqual(readFileSync(fixture.baseline), baselineBytes);
  assert.deepEqual(readFileSync(projectDatabasePath(mismatch.project)), mismatchBytes);
  assert.deepEqual(readFileSync(newer.newer), newerBytes);
  assert.deepEqual(readFileSync(projectDatabasePath(newer.olderCurrent)), olderBytes);
});

test("a structurally cyclic but checkBackup-valid untrusted baseline is rejected as TREE_CYCLE and cleaned up", async (t) => {
  const fixture = createComparisonFixture(t, "pm-scope-baseline-untrusted-");
  const cyclic = join(fixture.root, "cyclic.sqlite");
  copyFileSync(fixture.baseline, cyclic);
  const db = new DatabaseSync(cyclic);
  try {
    db.prepare("UPDATE pm_project_nodes SET parent_id = ? WHERE id = ?").run(
      "KEEP",
      "ROOT",
    );
  } finally {
    db.close();
  }
  const checked = checkBackup(cyclic);
  assert.equal(checked.projectId, fixture.projectId);
  const bytes = readFileSync(cyclic);

  const { compareBaseline } = await targetModule();
  const capture = captureCreatedDirectories(() =>
    compareBaseline(fixture.project, cyclic, {}),
  );
  assert.equal(capture.error?.code, "TREE_CYCLE");
  assertPrivateTemporaryDirectories(capture, "cyclic baseline");
  assert.deepEqual(readFileSync(cyclic), bytes);
});

test("baseline CLI help succeeds as one JSON line without loading SQLite warnings", () => {
  for (const args of [["--help"], ["help"], ["compare", "--help"]]) {
    const result = runBaselineCli(args, { nodeArgs: ["--trace-warnings"] });
    const payload = assertCliSuccess(result, `help ${args.join(" ")}`);
    assert.equal(payload !== null && typeof payload === "object", true);
    assert.match(String(payload.usage ?? ""), /baseline-cli\.js/u);
  }
});

test("baseline CLI strictly rejects malformed commands and options using backup-cli error framing", (t) => {
  const root = temporaryDirectory(t, "pm-scope-baseline-cli-parse-");
  const cases = [
    [],
    ["unknown"],
    ["compare"],
    ["compare", "--project", root],
    ["compare", "--baseline", "x"],
    ["compare", "--project", root, "--baseline"],
    ["compare", "--project", root, "--baseline", "x", "--unknown", "y"],
    [
      "compare",
      "--project",
      root,
      "--project",
      root,
      "--baseline",
      "x",
    ],
    [
      "compare",
      "--project",
      root,
      "--baseline",
      "x",
      "unexpected-positional",
    ],
  ];
  for (const args of cases) {
    assertCliFailure(
      runBaselineCli(args),
      "INVALID_ARGUMENT",
      `invalid CLI ${JSON.stringify(args)}`,
    );
  }
});

test("baseline CLI compare succeeds with and without root, is byte-deterministic, and changes neither input nor temp root", (t) => {
  const fixture = createComparisonFixture(t, "pm-scope-baseline-cli-success-");
  const privateTmp = join(fixture.root, "private-tmp");
  mkdirSync(privateTmp, { mode: 0o700 });
  chmodSync(privateTmp, 0o700);
  const environment = { TMPDIR: privateTmp, TMP: privateTmp, TEMP: privateTmp };
  const baselineBytes = readFileSync(fixture.baseline);
  const currentBytes = readFileSync(fixture.dbPath);
  const baselineTables = databaseState(fixture.baseline);
  const currentTables = databaseState(fixture.dbPath);

  const rootArgs = [
    "compare",
    "--project",
    fixture.project,
    "--baseline",
    fixture.baseline,
    "--root",
    "ROOT",
  ];
  const first = runBaselineCli(rootArgs, { env: environment });
  const second = runBaselineCli(rootArgs, { env: environment });
  assert.deepEqual(assertCliSuccess(first, "root comparison"), fixture.expectedRoot);
  assert.deepEqual(
    assertCliSuccess(second, "repeated root comparison"),
    fixture.expectedRoot,
  );
  assert.equal(first.stdout, second.stdout);

  const whole = assertCliSuccess(
    runBaselineCli(
      [
        "compare",
        "--project",
        fixture.project,
        "--baseline",
        fixture.baseline,
      ],
      { env: environment },
    ),
    "whole-project comparison",
  );
  assert.deepEqual(whole, fixture.expectedWhole);

  assert.deepEqual(readFileSync(fixture.baseline), baselineBytes);
  assert.deepEqual(readFileSync(fixture.dbPath), currentBytes);
  assert.deepEqual(databaseState(fixture.baseline), baselineTables);
  assert.deepEqual(databaseState(fixture.dbPath), currentTables);
  assert.deepEqual(readdirSync(privateTmp), []);
});

test("baseline CLI exposes domain and inherited errors as stderr-only one-line JSON and cleans temp state", (t) => {
  const fixture = createComparisonFixture(t, "pm-scope-baseline-cli-errors-");
  const mismatch = createMismatchedProject(t, "pm-scope-baseline-cli-mismatch-");
  const newer = makeNewerBaseline(t, fixture);
  const invalid = join(fixture.root, "invalid.sqlite");
  writeFileSync(invalid, "invalid backup bytes");
  const missingCurrent = join(fixture.root, "missing-current");
  mkdirSync(missingCurrent);
  const privateTmp = join(fixture.root, "error-tmp");
  mkdirSync(privateTmp, { mode: 0o700 });
  chmodSync(privateTmp, 0o700);
  const environment = { TMPDIR: privateTmp, TMP: privateTmp, TEMP: privateTmp };

  const cases = [
    [
      [
        "compare",
        "--project",
        fixture.project,
        "--baseline",
        fixture.baseline,
        "--root",
        "ABSENT-BOTH",
      ],
      "NOT_FOUND",
    ],
    [
      [
        "compare",
        "--project",
        mismatch.project,
        "--baseline",
        fixture.baseline,
      ],
      "PROJECT_MISMATCH",
    ],
    [
      [
        "compare",
        "--project",
        newer.olderCurrent,
        "--baseline",
        newer.newer,
      ],
      "BASELINE_NEWER",
    ],
    [
      [
        "compare",
        "--project",
        missingCurrent,
        "--baseline",
        invalid,
      ],
      "INVALID_BACKUP",
    ],
  ];

  for (const [args, code] of cases) {
    assertCliFailure(
      runBaselineCli(args, { env: environment }),
      code,
      `CLI ${code}`,
    );
    assert.deepEqual(readdirSync(privateTmp), [], `${code}: temp state remains`);
  }
});
