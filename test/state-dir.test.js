import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ensurePrivateDirectoryTree,
  projectBackupDir,
  stateRoot,
} from "../src/state-dir.js";

function temporaryDirectory(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-state-dir-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function expectInvalid(operation) {
  assert.throws(operation, (error) => error?.code === "INVALID_ARGUMENT");
}

test("stateRoot follows override, Windows, XDG, and home branches", () => {
  assert.equal(
    stateRoot({
      env: { PM_SKILL_STATE_DIR: "/state", XDG_STATE_HOME: "/xdg" },
      platform: "linux",
      home: "/home/user",
    }),
    "/state",
  );
  assert.equal(
    stateRoot({
      env: { PM_SKILL_STATE_DIR: "relative", LOCALAPPDATA: "C:\\Local" },
      platform: "win32",
      home: "C:\\Users\\user",
    }),
    join("C:\\Users\\user", "AppData", "Local", "pm-skill"),
  );
  assert.equal(
    stateRoot({
      env: { LOCALAPPDATA: "/local" },
      platform: "win32",
      home: "/home/user",
    }),
    join("/local", "pm-skill"),
  );
  assert.equal(
    stateRoot({
      env: { PM_SKILL_STATE_DIR: "", XDG_STATE_HOME: "/xdg" },
      platform: "linux",
      home: "/home/user",
    }),
    join("/xdg", "pm-skill"),
  );
  assert.equal(
    stateRoot({
      env: { XDG_STATE_HOME: "relative" },
      platform: "linux",
      home: "/home/user",
    }),
    join("/home/user", ".local", "state", "pm-skill"),
  );
});

test("projectBackupDir validates project ids", () => {
  const options = { env: { PM_SKILL_STATE_DIR: "/state" } };
  assert.equal(
    projectBackupDir("Project_1.2-a", options),
    join("/state", "backups", "Project_1.2-a"),
  );
  for (const value of ["", "-bad", "bad/name", "bad space", "a".repeat(129), null]) {
    expectInvalid(() => projectBackupDir(value, options));
  }
});

test("ensurePrivateDirectoryTree creates private directories", (t) => {
  const root = temporaryDirectory(t);
  const path = join(root, "one", "two", "three");
  assert.equal(ensurePrivateDirectoryTree(path), path);
  for (const directory of [join(root, "one"), join(root, "one", "two"), path]) {
    const stat = lstatSync(directory);
    assert.equal(stat.isDirectory(), true);
    if (process.platform !== "win32") assert.equal(stat.mode & 0o777, 0o700);
  }
  assert.equal(ensurePrivateDirectoryTree(path), path);
});

test("ensurePrivateDirectoryTree rejects symlinks and files", (t) => {
  const root = temporaryDirectory(t);
  const target = join(root, "target");
  mkdirSync(target);
  const link = join(root, "link");
  symlinkSync(target, link, "dir");
  // Contract: only the final directory must not be a symlink (ancestors may be).
  expectInvalid(() => ensurePrivateDirectoryTree(link));

  const file = join(root, "file");
  writeFileSync(file, "not a directory");
  expectInvalid(() => ensurePrivateDirectoryTree(join(file, "child")));
});

// Added by the main agent (P5b review): users often have $HOME or a parent
// directory behind a symlink. Only the final directory must not be a symlink.
test("ensurePrivateDirectoryTree follows symlinked ancestors but rejects a symlinked final directory", (t) => {
  const base = mkdtempSync(join(tmpdir(), "state-dir-ancestor-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, "real"));
  symlinkSync(join(base, "real"), join(base, "link"), "dir");
  const target = join(base, "link", "state", "backups", "p1");
  assert.equal(ensurePrivateDirectoryTree(target), target);
  assert.equal(lstatSync(join(base, "real", "state", "backups", "p1")).isDirectory(), true);

  mkdirSync(join(base, "elsewhere"));
  symlinkSync(join(base, "elsewhere"), join(base, "real", "final"), "dir");
  assert.throws(
    () => ensurePrivateDirectoryTree(join(base, "link", "final")),
    { code: "INVALID_ARGUMENT" },
  );
});

// Added by the main agent after P5b review round 1 (medium): on POSIX a
// backslash is an ordinary filename character, not a separator.
test("ensurePrivateDirectoryTree keeps literal backslashes on POSIX", { skip: process.platform === "win32" }, (t) => {
  const base = mkdtempSync(join(tmpdir(), "state-dir-backslash-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const target = join(base, "a\\b");
  assert.equal(ensurePrivateDirectoryTree(target), target);
  assert.equal(lstatSync(target).isDirectory(), true);
});

// Added by the main agent after P5b review round 2 (medium): the returned
// path must be the directory that was actually created and checked.
test("ensurePrivateDirectoryTree returns the directory it ensured", { skip: process.platform === "win32" }, (t) => {
  const base = mkdtempSync(join(tmpdir(), "state-dir-dotdot-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, "real", "child"), { recursive: true });
  symlinkSync(join(base, "real", "child"), join(base, "link"), "dir");
  const returned = ensurePrivateDirectoryTree(`${base}/link/../state`);
  assert.equal(lstatSync(returned).isDirectory(), true);
  assert.equal(returned, join(base, "state"));
});
