import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { stateRoot } from "../src/state-dir.js";
import { onCleanup } from "./cleanup.js";
import { SYMLINK_SKIP } from "./fs-capabilities.js";

const CLEANUP_CLI = fileURLToPath(new URL("../src/cleanup-cli.js", import.meta.url));
const PROJECT_CLI = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const OLD = new Date("2000-01-01T00:00:00.000Z");

function run(cli, args, env) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function fixture(t, name = "cleanup") {
  const sandbox = mkdtempSync(join(tmpdir(), "pm-cleanup-apply-"));
  onCleanup(t, () => rmSync(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, "project");
  const state = join(realpathSync(sandbox), "state");
  mkdirSync(root);
  mkdirSync(state);
  const env = { PM_SKILL_STATE_DIR: state };
  const initialized = run(PROJECT_CLI, [
    "init", "--project", root, "--name", name, "--objective", "清理集成测试",
  ], env);
  assert.equal(initialized.status, 0, initialized.stderr || initialized.stdout);
  return { root, env, sandbox };
}

function oldFile(path, content = "old") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  utimesSync(path, OLD, OLD);
  return path;
}

function preview(root, env) {
  const result = run(CLEANUP_CLI, ["preview", "--project", root, "--days", "30", "--list"], env);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function apply(root, digest, env) {
  return run(CLEANUP_CLI, [
    "apply", "--project", root, "--days", "30", "--approve", digest,
  ], env);
}

function projectCacheDirectory(root, env) {
  const project = createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 32);
  return join(stateRoot({ env }), "test-cache", project);
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("apply 无授权或候选被同名替换时不删除文件", (t) => {
  const { root, env } = fixture(t);
  const candidate = oldFile(join(root, ".pm", "tmp", "replace.tmp"), "same bytes");

  const unauthorized = run(CLEANUP_CLI, ["apply", "--project", root, "--days", "30"], env);
  assert.notEqual(unauthorized.status, 0);
  assert.equal(readFileSync(candidate, "utf8"), "same bytes");

  const listed = preview(root, env);
  const replacement = oldFile(join(root, ".pm", "tmp", "replacement.tmp"), "same bytes");
  rmSync(candidate);
  renameSync(replacement, candidate);
  utimesSync(candidate, OLD, OLD);

  const stale = apply(root, listed.digest, env);
  assert.notEqual(stale.status, 0);
  assert.equal(readFileSync(candidate, "utf8"), "same bytes");
});

test("摘要绑定项目，不能用于另一项目", (t) => {
  const left = fixture(t, "left");
  const right = fixture(t, "right");
  const leftFile = oldFile(join(left.root, ".pm", "tmp", "same.tmp"));
  const rightFile = oldFile(join(right.root, ".pm", "tmp", "same.tmp"));

  const listed = preview(left.root, left.env);
  const rejected = apply(right.root, listed.digest, right.env);

  assert.notEqual(rejected.status, 0);
  assert.equal(existsSync(leftFile), true);
  assert.equal(existsSync(rightFile), true);
});

test("确认摘要后只删除固定目录中的预期旧文件", (t) => {
  const { root, env, sandbox } = fixture(t);
  const pm = join(root, ".pm");
  const cacheKey = `${"a".repeat(64)}.json`;
  const stateCache = oldFile(join(projectCacheDirectory(root, env), cacheKey), "cache-state");
  const projectCache = oldFile(join(pm, "cache", "old.cache"), "cache-project");
  const temporary = oldFile(join(pm, "tmp", "delete.tmp"), "temporary");
  const oldSession = oldFile(join(pm, "sessions", "older.closed.jsonl"), "old-session");
  const latestSession = oldFile(join(pm, "sessions", "latest.closed.jsonl"), "latest-session");
  utimesSync(latestSession, new Date("2001-01-01T00:00:00.000Z"), new Date("2001-01-01T00:00:00.000Z"));
  const oldResult = oldFile(join(pm, "results", "older.result"), "old-result");
  const latestResult = oldFile(join(pm, "results", "latest.result"), "latest-result");
  utimesSync(latestResult, new Date("2001-01-01T00:00:00.000Z"), new Date("2001-01-01T00:00:00.000Z"));

  const locked = oldFile(join(pm, "tmp", "locked.tmp"), "locked");
  oldFile(`${locked}.lock`, "lock");
  const linkedSource = oldFile(join(pm, "tmp", "hardlink-source"), "linked");
  const hardLinked = join(pm, "tmp", "hardlinked.tmp");
  linkSync(linkedSource, hardLinked);
  let symlinkTarget;
  let symlink;
  if (!SYMLINK_SKIP) {
    symlinkTarget = oldFile(join(sandbox, "symlink-target.tmp"), "outside");
    symlink = join(pm, "tmp", "symlink.tmp");
    symlinkSync(symlinkTarget, symlink);
  }
  const ignored = oldFile(join(pm, "tmp", "ordinary.txt"), "ordinary metadata file");
  const userFile = join(root, "user.txt");
  writeFileSync(userFile, "user data");
  const database = join(pm, "project.sqlite");
  const databaseHash = hashFile(database);

  const listed = preview(root, env);
  assert.match(listed.digest, /^[a-f0-9]{64}$/u);
  assert.equal(listed.count, 5);
  assert.equal(listed.bytes, [
    stateCache, projectCache, temporary, oldSession, oldResult,
  ].reduce((sum, path) => sum + readFileSync(path).byteLength, 0));
  assert.deepEqual(
    listed.items.map((item) => [item.kind, basename(item.path), item.bytes]).sort(),
    [
      ["cache", cacheKey, 11],
      ["cache", "old.cache", 13],
      ["intermediate", "delete.tmp", 9],
      ["result", "older.result", 10],
      ["session", "older.closed.jsonl", 11],
    ].sort(),
  );

  const result = apply(root, listed.digest, env);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  for (const path of [stateCache, projectCache, temporary, oldSession, oldResult]) {
    assert.equal(existsSync(path), false, path);
  }
  for (const path of [
    latestSession, latestResult, locked, `${locked}.lock`, linkedSource, hardLinked,
    ...(symlink ? [symlink, symlinkTarget] : []), ignored, userFile, database,
  ]) {
    assert.equal(existsSync(path), true, path);
  }
  assert.equal(readFileSync(userFile, "utf8"), "user data");
  assert.equal(hashFile(database), databaseHash);
});

test("目录链含符号链接时拒绝扫描且不触及目标", { skip: SYMLINK_SKIP }, (t) => {
  const { root, env, sandbox } = fixture(t);
  const target = join(sandbox, "outside-tmp");
  mkdirSync(target);
  const outside = oldFile(join(target, "outside.tmp"), "outside");
  const linkedDirectory = join(root, ".pm", "tmp");
  rmSync(linkedDirectory, { recursive: true, force: true });
  symlinkSync(target, linkedDirectory, "dir");

  const result = run(CLEANUP_CLI, ["preview", "--project", root, "--days", "30", "--list"], env);

  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(outside, "utf8"), "outside");
});
