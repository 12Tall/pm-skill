import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function temporaryDirectory(t, prefix = "pm-task-conflict-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

async function loadFindConflicts() {
  const module = await import("../src/task-conflict.js");
  assert.equal(typeof module.findConflicts, "function");
  return module.findConflicts;
}

function commandJob(name, cwd, writes) {
  return {
    name,
    command: [process.execPath, "synthetic-worker.mjs"],
    cwd,
    timeoutSeconds: 0,
    ...(writes === undefined ? {} : { writes }),
  };
}

function readOnlyJob(name, cwd, writes) {
  return {
    name,
    cli: "pi",
    model: "provider/model",
    mode: "read-only",
    sandbox: "none",
    cwd,
    prompt: "Synthetic read-only task.",
    timeoutSeconds: 0,
    ...(writes === undefined ? {} : { writes }),
  };
}

function conflictNames(conflicts) {
  return conflicts.map((entry) => entry.job).sort();
}

function assertConflictShape(conflicts) {
  for (const conflict of conflicts) {
    assert.deepEqual(Object.keys(conflict).sort(), ["declared", "job", "paths"]);
    assert.equal(typeof conflict.job, "string");
    assert.equal(typeof conflict.declared, "boolean");
    assert.equal(Array.isArray(conflict.paths), true);
    assert.ok(conflict.paths.length > 0);
  }
}

test("undeclared command writes conservatively cover the whole cwd while writes: [] is empty", async (t) => {
  const findConflicts = await loadFindConflicts();
  const directory = temporaryDirectory(t);
  const first = join(directory, "first");
  const second = join(directory, "second");
  mkdirSync(join(first, "src"), { recursive: true });
  mkdirSync(join(second, "src"), { recursive: true });
  writeFileSync(join(first, "src", "file.txt"), "first");
  writeFileSync(join(second, "src", "file.txt"), "second");

  const declared = commandJob("declared", first, ["src/file.txt"]);
  const undeclared = commandJob("undeclared", first);
  const unrelatedUndeclared = commandJob("other-cwd", second);
  const explicitlyEmpty = commandJob("empty", first, []);

  const conflicts = findConflicts(declared, [undeclared, unrelatedUndeclared]);
  assertConflictShape(conflicts);
  assert.deepEqual(conflictNames(conflicts), ["undeclared"]);
  assert.equal(conflicts[0].declared, false);

  const reverse = findConflicts(undeclared, [declared]);
  assertConflictShape(reverse);
  assert.deepEqual(conflictNames(reverse), ["declared"]);
  assert.equal(reverse[0].declared, false);

  assert.deepEqual(findConflicts(explicitlyEmpty, [undeclared, declared]), []);
  assert.deepEqual(findConflicts(declared, [explicitlyEmpty]), []);
});

test("pi read-only jobs have no write scope and reject non-empty writes", async (t) => {
  const findConflicts = await loadFindConflicts();
  const directory = temporaryDirectory(t);
  mkdirSync(join(directory, "src"));
  writeFileSync(join(directory, "src", "file.txt"), "content");

  const reader = readOnlyJob("reader", directory);
  const readerWithEmptyDeclaration = readOnlyJob("reader-empty", directory, []);
  const writer = commandJob("writer", directory, ["src/file.txt"]);
  const undeclared = commandJob("unknown-writer", directory);

  assert.deepEqual(findConflicts(reader, [writer, undeclared]), []);
  assert.deepEqual(findConflicts(writer, [reader, readerWithEmptyDeclaration]), []);
  assert.deepEqual(findConflicts(readerWithEmptyDeclaration, [writer]), []);
  assert.throws(
    () => findConflicts(readOnlyJob("invalid-reader", directory, ["src/file.txt"]), [writer]),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
});

test("write paths are compared after resolving symbolic links", async (t) => {
  const findConflicts = await loadFindConflicts();
  const directory = temporaryDirectory(t);
  const target = join(directory, "target");
  const alias = join(directory, "alias");
  mkdirSync(target);
  writeFileSync(join(target, "shared.txt"), "shared");
  symlinkSync(target, alias, "dir");

  const throughTarget = commandJob("through-target", directory, ["target/shared.txt"]);
  const throughAlias = commandJob("through-alias", directory, ["alias/shared.txt"]);
  const conflicts = findConflicts(throughAlias, [throughTarget]);

  assertConflictShape(conflicts);
  assert.deepEqual(conflictNames(conflicts), ["through-target"]);
  assert.equal(conflicts[0].declared, true);
});

test("missing write paths preserve their suffix after resolving the nearest existing ancestor", async (t) => {
  const findConflicts = await loadFindConflicts();
  const directory = temporaryDirectory(t);
  const target = join(directory, "target");
  const alias = join(directory, "alias");
  mkdirSync(target);
  symlinkSync(target, alias, "dir");

  const differentA = commandJob("different-a", directory, ["not-created/a.txt"]);
  const differentB = commandJob("different-b", directory, ["not-created/b.txt"]);
  const samePath = commandJob("same-path", directory, ["not-created/a.txt"]);
  const missingAncestor = commandJob("missing-ancestor", directory, ["not-created/tree"]);
  const missingDescendant = commandJob("missing-descendant", directory, [
    "not-created/tree/file.txt",
  ]);
  const throughTarget = commandJob("through-target-missing", directory, [
    "target/new/shared.txt",
  ]);
  const throughAlias = commandJob("through-alias-missing", directory, [
    "alias/new/shared.txt",
  ]);

  assert.deepEqual(findConflicts(differentA, [differentB]), []);

  const same = findConflicts(differentA, [samePath]);
  assertConflictShape(same);
  assert.deepEqual(conflictNames(same), ["same-path"]);
  assert.equal(same[0].declared, true);

  const ancestor = findConflicts(missingAncestor, [missingDescendant]);
  assertConflictShape(ancestor);
  assert.deepEqual(conflictNames(ancestor), ["missing-descendant"]);
  assert.equal(ancestor[0].declared, true);
  assert.deepEqual(
    conflictNames(findConflicts(missingDescendant, [missingAncestor])),
    ["missing-ancestor"],
  );

  const aliased = findConflicts(throughAlias, [throughTarget]);
  assertConflictShape(aliased);
  assert.deepEqual(conflictNames(aliased), ["through-target-missing"]);
  assert.equal(aliased[0].declared, true);
});

test("a child segment beginning with two dots remains inside its parent scope", async (t) => {
  const findConflicts = await loadFindConflicts();
  const directory = temporaryDirectory(t);
  mkdirSync(join(directory, "..hidden"));

  const wholeProject = commandJob("whole-project", directory, ["."]);
  const hiddenChild = commandJob("hidden-child", directory, [
    "..hidden/result.txt",
  ]);

  const forward = findConflicts(wholeProject, [hiddenChild]);
  assertConflictShape(forward);
  assert.deepEqual(conflictNames(forward), ["hidden-child"]);
  assert.equal(forward[0].declared, true);

  const reverse = findConflicts(hiddenChild, [wholeProject]);
  assertConflictShape(reverse);
  assert.deepEqual(conflictNames(reverse), ["whole-project"]);
  assert.equal(reverse[0].declared, true);
});

test("ancestor paths conflict by path segment, not by a mere name prefix, with deterministic results", async (t) => {
  const findConflicts = await loadFindConflicts();
  const directory = temporaryDirectory(t);
  mkdirSync(join(directory, "pkg", "nested"), { recursive: true });
  mkdirSync(join(directory, "app"));
  mkdirSync(join(directory, "apple"));
  writeFileSync(join(directory, "pkg", "nested", "file.txt"), "nested");

  const parent = commandJob("parent", directory, ["pkg"]);
  const child = commandJob("child", directory, ["pkg/nested/file.txt"]);
  const namePrefixOnly = commandJob("name-prefix-only", directory, ["apple"]);
  const app = commandJob("app", directory, ["app"]);

  const first = findConflicts(parent, [namePrefixOnly, child, app]);
  const second = findConflicts(parent, [namePrefixOnly, child, app]);
  assert.deepEqual(second, first);
  assertConflictShape(first);
  assert.deepEqual(conflictNames(first), ["child"]);

  assert.deepEqual(findConflicts(app, [namePrefixOnly]), []);
  assert.deepEqual(conflictNames(findConflicts(child, [parent])), ["parent"]);
});
