import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { CAPABILITIES } from "../src/capabilities.js";
import { checkRelease } from "../src/release-check.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const cliPath = join(root, "src/release-check-cli.js");
const temporaryRoots = [];

test.after(() => {
  for (const path of temporaryRoots) rmSync(path, { recursive: true, force: true });
});

function temporaryDirectory(name) {
  const path = mkdtempSync(join(tmpdir(), `pm-release-check-${name}-`));
  temporaryRoots.push(path);
  return path;
}

function git(args, options = {}) {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    ...options,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function makeRemote(parent, tags) {
  const remote = join(parent, "remote.git");
  git(["init", "--bare", remote]);
  const object = git([`--git-dir=${remote}`, "hash-object", "-w", "--stdin"], {
    input: "release-check fixture\n",
  });
  for (const tag of tags) {
    git([`--git-dir=${remote}`, "update-ref", `refs/tags/${tag}`, object]);
  }
  return remote;
}

function makeFixture(name, version, tags = []) {
  const parent = temporaryDirectory(name);
  const skillDir = join(parent, "skill");
  git(["init", skillDir]);
  writeFileSync(join(skillDir, "package.json"), `${JSON.stringify({ version })}\n`);
  writeFileSync(join(skillDir, "marker.txt"), "unchanged\n");
  const remote = makeRemote(parent, tags);
  return { parent, skillDir, remote };
}

function snapshot(directory) {
  const rows = [];
  function visit(path, relativePath) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      const relative = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        rows.push([relative, "directory"]);
        visit(full, relative);
      } else {
        const bytes = readFileSync(full);
        rows.push([
          relative,
          `${statSync(full).mode}:${bytes.length}:${createHash("sha256").update(bytes).digest("hex")}`,
        ]);
      }
    }
  }
  visit(directory, "");
  return rows;
}

function run(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 5_000,
  });
}

function checkedRun(fixture, extraArgs = []) {
  const skillBefore = snapshot(fixture.skillDir);
  const remoteBefore = snapshot(fixture.remote);
  const result = run([
    "check",
    "--skill",
    fixture.skillDir,
    "--remote",
    fixture.remote,
    ...extraArgs,
  ]);
  assert.deepEqual(snapshot(fixture.skillDir), skillBefore, "skill files changed");
  assert.deepEqual(snapshot(fixture.remote), remoteBefore, "remote files changed");
  return result;
}

function payload(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^\{[^\n]+\}\n$/);
  const value = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(value), [
    "skillDir",
    "current",
    "latest",
    "status",
    "remote",
    "reason",
  ]);
  return value;
}

for (const [name, version, tags, expected] of [
  ["update", "1.2.3", ["v1.2.4"], { latest: "1.2.4", status: "update_available" }],
  ["equal", "1.2.3", ["v1.2.3"], { latest: "1.2.3", status: "current" }],
  ["ahead", "1.2.4", ["v1.2.3"], { latest: "1.2.3", status: "current" }],
  ["nightly", "1.2.3", ["v1.2.3", "nightly-20990101"], { latest: "1.2.3", status: "current" }],
  ["numeric", "0.9.9", ["v0.9.9", "v0.10.0"], { latest: "0.10.0", status: "update_available" }],
]) {
  test(`${name}: formal releases produce ${expected.status}`, () => {
    const fixture = makeFixture(name, version, tags);
    const value = payload(checkedRun(fixture));
    assert.equal(value.skillDir, fixture.skillDir);
    assert.equal(value.current, version);
    assert.equal(value.latest, expected.latest);
    assert.equal(value.status, expected.status);
    assert.equal(value.remote, fixture.remote);
    assert.equal(value.reason, null);
  });
}

test("no formal tags returns no_release_tags", () => {
  const fixture = makeFixture("no-tags", "1.2.3", ["nightly-20990101", "v01.2.4", "v1.2"]);
  const value = payload(checkedRun(fixture));
  assert.equal(value.latest, null);
  assert.equal(value.status, "unknown");
  assert.equal(value.reason, "no_release_tags");
});

test("checkRelease export and origin discovery use the same result contract", () => {
  const fixture = makeFixture("origin", "1.2.3", ["v1.2.4"]);
  git(["-C", fixture.skillDir, "remote", "add", "origin", fixture.remote]);
  const skillBefore = snapshot(fixture.skillDir);
  const remoteBefore = snapshot(fixture.remote);
  assert.deepEqual(checkRelease({ skillDir: fixture.skillDir, timeoutMs: 5_000 }), {
    skillDir: fixture.skillDir,
    current: "1.2.3",
    latest: "1.2.4",
    status: "update_available",
    remote: fixture.remote,
    reason: null,
  });
  assert.deepEqual(snapshot(fixture.skillDir), skillBefore);
  assert.deepEqual(snapshot(fixture.remote), remoteBefore);
});

test("unreachable remote returns remote_error with exit zero", () => {
  const fixture = makeFixture("remote-error", "1.2.3", ["v1.2.4"]);
  const missing = join(fixture.parent, "missing.git");
  const skillBefore = snapshot(fixture.skillDir);
  const remoteBefore = snapshot(fixture.remote);
  const value = payload(run(["check", "--skill", fixture.skillDir, "--remote", missing]));
  assert.equal(value.status, "unknown");
  assert.equal(value.latest, null);
  assert.equal(value.remote, missing);
  assert.equal(value.reason, "remote_error");
  assert.deepEqual(snapshot(fixture.skillDir), skillBefore);
  assert.deepEqual(snapshot(fixture.remote), remoteBefore);
});

test("non-git skill without --remote returns no_remote", () => {
  const parent = temporaryDirectory("no-remote");
  const skillDir = join(parent, "skill");
  git(["init", "--bare", join(parent, "unused.git")]);
  git(["init", skillDir]);
  rmSync(join(skillDir, ".git"), { recursive: true, force: true });
  writeFileSync(join(skillDir, "package.json"), '{"version":"1.2.3"}\n');
  const before = snapshot(skillDir);
  const value = payload(run(["check", "--skill", skillDir]));
  assert.equal(value.current, "1.2.3");
  assert.equal(value.latest, null);
  assert.equal(value.status, "unknown");
  assert.equal(value.remote, null);
  assert.equal(value.reason, "no_remote");
  assert.deepEqual(snapshot(skillDir), before);
});

test("a relative origin URL is resolved from the skill clone, not the caller's directory", () => {
  const fixture = makeFixture("relative-origin", "1.2.3", ["v1.2.4"]);
  git(["-C", fixture.skillDir, "remote", "add", "origin", "../remote.git"]);
  const value = payload(run(["check", "--skill", fixture.skillDir]));
  assert.equal(value.remote, "../remote.git");
  assert.equal(value.status, "update_available");
  assert.equal(value.latest, "1.2.4");
});

test("a skill copied without .git into another repository does not use that repository's origin", () => {
  const parent = temporaryDirectory("nested");
  const project = join(parent, "project");
  git(["init", project]);
  const remote = makeRemote(parent, ["v9.9.9"]);
  git(["-C", project, "remote", "add", "origin", remote]);
  const skillDir = join(project, "skills", "pm-skill");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "package.json"), '{"version":"1.2.3"}\n');
  const value = payload(run(["check", "--skill", skillDir]));
  assert.equal(value.status, "unknown");
  assert.equal(value.reason, "no_remote");
  assert.equal(value.remote, null);
  assert.equal(value.latest, null);
});

test("invalid package version returns no_version without contacting remote", () => {
  const fixture = makeFixture("no-version", "v1.2.3", ["v9.9.9"]);
  const value = payload(checkedRun(fixture));
  assert.equal(value.current, null);
  assert.equal(value.latest, null);
  assert.equal(value.status, "unknown");
  assert.equal(value.reason, "no_version");
});

test("bad and duplicate options use the invalid argument envelope", () => {
  for (const args of [
    ["check", "--bad"],
    ["check", "--timeout", "3", "--timeout", "4"],
    ["unknown"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^\{"error":\{"code":"INVALID_ARGUMENT","message":"[^"]+"\}\}\n$/);
  }
});

test("skill.check-update capability card matches the contract", () => {
  const index = CAPABILITIES.findIndex(({ id }) => id === "skill.check-update");
  const verifyIndex = CAPABILITIES.findIndex(({ id }) => id === "skill.verify");
  assert.equal(index, verifyIndex + 1);
  assert.deepEqual(CAPABILITIES[index], {
    id: "skill.check-update",
    role: "admin",
    summary: "加载时检查技能有无新正式版（git ls-remote）；无法检查时说明原因并继续",
    effect: "external",
    consent: "none",
    entry: {
      path: "src/release-check-cli.js",
      command: "check",
      args: "[--skill DIR] [--remote URL] [--timeout SECONDS]",
    },
    mcp: null,
    doc: "docs/install.md",
  });
});
