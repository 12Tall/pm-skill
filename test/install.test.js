import assert from "node:assert/strict";
import { NON_UTF8_SKIP, assertPosixMode, POSIX_MODES, WINDOWS_NAME_SKIP } from "./fs-capabilities.js";
import { createHash } from "node:crypto";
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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { run as runInstall } from "../scripts/install.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../scripts/install.js", import.meta.url));
const snapshotModule = fileURLToPath(
  new URL("../src/repo-snapshot.js", import.meta.url),
);
const MANIFEST_NAME = ".pm-skill-install.json";

function temporaryDirectory(t, prefix = "pm-install-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function gitEnvironment(home) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  const config = join(home, ".gitconfig");
  writeFileSync(config, "", "utf8");
  return {
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: config,
  };
}

function git(repository, args, env, options = {}) {
  const result = spawnSync("git", ["-C", repository, ...args], {
    encoding: options.encoding ?? "utf8",
    env,
    input: options.input,
    timeout: 20_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(
    result.status,
    0,
    Buffer.from(result.stderr ?? []).toString("utf8"),
  );
  return typeof result.stdout === "string" ? result.stdout.trim() : result.stdout;
}

function commit(repository, env, message) {
  git(repository, ["add", "-A"], env);
  git(
    repository,
    [
      "-c",
      "user.name=Install Test",
      "-c",
      "user.email=install@example.invalid",
      "commit",
      "-qm",
      message,
    ],
    env,
  );
  return git(repository, ["rev-parse", "HEAD"], env);
}

function writePath(root, path, contents, mode = null) {
  const absolute = join(root, ...path.split("/"));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
  if (mode !== null) chmodSync(absolute, mode);
}

function createRepository(t, prefix = "pm-install-repo-") {
  const root = temporaryDirectory(t, prefix);
  const home = join(root, "home");
  const repository = join(root, "repository");
  mkdirSync(home);
  mkdirSync(repository);
  const env = gitEnvironment(home);
  git(repository, ["init", "-q"], env);
  writePath(repository, "README.md", "readme-v1\n");
  writePath(repository, "SKILL.md", "skill-v1\n");
  writePath(repository, "package.json", '{"type":"module"}\n');
  writePath(repository, "src/project-cli.js", 'export const version = "v1";\n');
  writePath(repository, "src/run.js", "#!/usr/bin/env node\n", 0o755);
  writePath(repository, "docs/template.txt", "$Format:%H$\n");
  writePath(repository, "config/runtime.json", "{}\n");
  writePath(repository, "examples/example.js", "export {};\n");
  writePath(repository, "scripts/helper.js", "export {};\n");
  writePath(repository, "test/example.test.js", "export {};\n");
  writePath(repository, ".gitattributes", "docs/template.txt export-subst\n");
  writePath(repository, ".pm/project.sqlite", "must not install\n");
  writePath(repository, ".pi/settings.json", "must not install\n");
  writePath(repository, "AGENTS.md", "must not install\n");
  writePath(repository, "outside.txt", "must not install\n");
  const first = commit(repository, env, "first");
  return { root, home, repository, env, first };
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [options.cliPath ?? cliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 30_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function parseLine(text) {
  const value = text.trim();
  assert.notEqual(value, "");
  assert.equal(value.split("\n").length, 1);
  return JSON.parse(value);
}

function assertFailure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function installArgs(fixture, ref, destination) {
  return [
    "install",
    "--ref",
    ref,
    "--to",
    destination,
    "--from",
    fixture.repository,
  ];
}

function updateArgs(fixture, ref, destination) {
  return [
    "update",
    "--ref",
    ref,
    "--to",
    destination,
    "--from",
    fixture.repository,
  ];
}

function fileHash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function mode(path) {
  return lstatSync(path).mode & 0o7777;
}

function treeSnapshot(root) {
  const result = {};
  const visit = (directory, prefix) => {
    for (const name of readdirSync(directory).sort()) {
      const absolute = join(directory, name);
      const path = prefix.length === 0 ? name : `${prefix}/${name}`;
      const stat = lstatSync(absolute);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        result[path] = { kind: "directory", mode: mode(absolute) };
        visit(absolute, path);
      } else if (stat.isSymbolicLink()) {
        result[path] = { kind: "symlink" };
      } else {
        result[path] = {
          kind: "file",
          mode: mode(absolute),
          bytes: stat.size,
          sha256: fileHash(absolute),
        };
      }
    }
  };
  visit(root, "");
  return result;
}

function verifyPayload(destination) {
  const result = runCli(["verify", "--to", destination]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return parseLine(result.stdout);
}

function temporaryArtifacts(parent, destination) {
  const stem = `.${basename(destination)}.`;
  return readdirSync(parent).filter(
    (name) => name.startsWith(stem) || name === `${basename(destination)}.lock`,
  );
}

test("CLI help and argument failures use one-line JSON contracts", (t) => {
  const root = temporaryDirectory(t, "pm-install-cli-");
  for (const args of [
    ["--help"],
    ["help"],
    ["install", "--help"],
    ["update", "--help"],
    ["rollback", "--help"],
    ["verify", "--help"],
  ]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const payload = parseLine(result.stdout);
    assert.match(payload.usage, /scripts\/install\.js/);
  }

  for (const args of [
    [],
    ["unknown"],
    ["install", "--to", root],
    ["update", "--ref", "HEAD"],
    ["rollback"],
    ["verify", "--to"],
    ["verify", "--to", root, "--from", root],
    ["verify", "--to", root, "--to", root],
    ["verify", "--to", root, "extra"],
  ]) {
    assertFailure(runCli(args), "INVALID_ARGUMENT");
  }
});

test("install uses only pinned Git blobs, applies the whitelist, modes, and deterministic manifest", (t) => {
  const fixture = createRepository(t);
  const destination = join(fixture.root, "installed");
  const beforeStatus = git(
    fixture.repository,
    ["status", "--porcelain=v1", "-z"],
    fixture.env,
    { encoding: null },
  );

  writePath(fixture.repository, "src/project-cli.js", "staged candidate\n");
  git(fixture.repository, ["add", "src/project-cli.js"], fixture.env);
  writePath(fixture.repository, "src/project-cli.js", "worktree candidate\n");
  const dirtyStatus = git(
    fixture.repository,
    ["status", "--porcelain=v1", "-z"],
    fixture.env,
    { encoding: null },
  );
  assert.notDeepEqual(dirtyStatus, beforeStatus);

  const trace = join(fixture.root, "git-trace-must-not-exist");
  const result = runCli(installArgs(fixture, fixture.first, destination), {
    env: { ...fixture.env, GIT_TRACE: trace },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(parseLine(result.stdout), {
    dir: destination,
    commit: fixture.first,
    files: 10,
  });
  assert.equal(existsSync(trace), false);
  assert.equal(
    readFileSync(join(destination, "src", "project-cli.js"), "utf8"),
    'export const version = "v1";\n',
  );
  assert.equal(
    readFileSync(join(destination, "docs", "template.txt"), "utf8"),
    "$Format:%H$\n",
  );
  for (const path of [
    ".gitattributes",
    ".pm",
    ".pi",
    "AGENTS.md",
    "outside.txt",
  ]) {
    assert.equal(existsSync(join(destination, path)), false, path);
  }
  assertPosixMode(mode(destination), 0o755);
  assertPosixMode(mode(join(destination, "src")), 0o755);
  assertPosixMode(mode(join(destination, "src", "project-cli.js")), 0o644);
  assertPosixMode(mode(join(destination, "src", "run.js")), 0o755);
  assertPosixMode(mode(join(destination, MANIFEST_NAME)), 0o644);

  const manifestBytes = readFileSync(join(destination, MANIFEST_NAME));
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  assert.deepEqual(Object.keys(manifest), ["contract", "version", "commit", "files"]);
  assert.equal(manifest.contract, "pm.skill-install");
  assert.equal(manifest.version, 1);
  assert.equal(manifest.commit, fixture.first);
  assert.equal(manifest.files.length, 10);
  assert.equal(JSON.stringify(manifest), manifestBytes.toString("utf8"));
  assert.deepEqual(
    manifest.files.map(({ path }) => path),
    [...manifest.files.map(({ path }) => path)].sort((left, right) =>
      Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")),
    ),
  );
  for (const file of manifest.files) {
    assert.deepEqual(Object.keys(file), ["path", "mode", "bytes", "sha256"]);
    const installed = join(destination, ...file.path.split("/"));
    if (POSIX_MODES) assert.equal(file.mode, mode(installed));
    assert.equal(file.bytes, lstatSync(installed).size);
    assert.equal(file.sha256, fileHash(installed));
  }
  assert.deepEqual(verifyPayload(destination), {
    dir: destination,
    commit: fixture.first,
    files: 10,
    ok: true,
    modified: [],
    missing: [],
    extra: [],
  });
  assert.deepEqual(
    git(fixture.repository, ["status", "--porcelain=v1", "-z"], fixture.env, {
      encoding: null,
    }),
    dirtyStatus,
  );
});

test("install and verify include the roles directory that SKILL.md routes to", (t) => {
  const fixture = createRepository(t);
  writePath(fixture.repository, "roles/pm.md", "# pm role card\n");
  const withRoles = commit(fixture.repository, fixture.env, "add role card");
  const destination = join(fixture.root, "installed-roles");

  const result = runCli(installArgs(fixture, withRoles, destination), {
    env: fixture.env,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseLine(result.stdout).files, 11);
  assert.equal(
    readFileSync(join(destination, "roles", "pm.md"), "utf8"),
    "# pm role card\n",
  );
  const manifest = JSON.parse(readFileSync(join(destination, MANIFEST_NAME), "utf8"));
  assert.ok(manifest.files.some(({ path }) => path === "roles/pm.md"));
  assert.equal(verifyPayload(destination).ok, true);
});

test("whitelisted UTF-8, whitespace, newline, and POSIX backslash names round-trip through the manifest", { skip: WINDOWS_NAME_SKIP }, (t) => {
  const fixture = createRepository(t, "pm-install-path-names-");
  const destination = join(fixture.root, "安装 目录");
  writePath(fixture.repository, "docs/space 雪.txt", "unicode\n");
  writePath(fixture.repository, "docs/line\nname.txt", "newline\n");
  const expected = ["docs/line\nname.txt", "docs/space 雪.txt"];
  if (process.platform !== "win32") {
    writePath(fixture.repository, "docs/back\\slash.txt", "backslash\n");
    expected.push("docs/back\\slash.txt");
  }
  const ref = commit(fixture.repository, fixture.env, "path names");
  const result = runCli(installArgs(fixture, ref, destination));
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(
    readFileSync(join(destination, MANIFEST_NAME), "utf8"),
  );
  for (const path of expected) {
    assert.equal(
      manifest.files.some((file) => file.path === path),
      true,
      JSON.stringify(path),
    );
    assert.equal(existsSync(join(destination, ...path.split("/"))), true);
  }
  assert.equal(verifyPayload(destination).ok, true);
});

test("verify reports sorted modifications, missing files, and extra paths on stdout with exit 2", (t) => {
  const fixture = createRepository(t, "pm-install-verify-");
  const destination = join(fixture.root, "installed");
  assert.equal(runCli(installArgs(fixture, fixture.first, destination)).status, 0);

  writeFileSync(join(destination, "README.md"), "changed\n");
  unlinkSync(join(destination, "SKILL.md"));
  mkdirSync(join(destination, "z-extra"));
  writeFileSync(join(destination, "z-extra", "child.txt"), "extra\n");
  writeFileSync(join(destination, "a-extra.txt"), "extra\n");
  chmodSync(join(destination, "src"), 0o700);

  const before = treeSnapshot(destination);
  const result = runCli(["verify", "--to", destination]);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(parseLine(result.stdout), {
    dir: destination,
    commit: fixture.first,
    files: 10,
    ok: false,
    // src 的 chmod 只在有 POSIX 权限位时算作修改
    modified: POSIX_MODES ? ["README.md", "src"] : ["README.md"],
    missing: ["SKILL.md"],
    extra: ["a-extra.txt", "z-extra", "z-extra/child.txt"],
  });
  assert.deepEqual(treeSnapshot(destination), before);
});

test("update supports no-op, replacement, one retained previous version, and two-way rollback", (t) => {
  const fixture = createRepository(t, "pm-install-update-");
  const destination = join(fixture.root, "installed");
  assert.equal(runCli(installArgs(fixture, fixture.first, destination)).status, 0);
  const firstSnapshot = treeSnapshot(destination);

  let result = runCli(updateArgs(fixture, fixture.first, destination));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseLine(result.stdout), {
    dir: destination,
    commit: fixture.first,
    files: 10,
    previous: null,
  });
  assert.deepEqual(treeSnapshot(destination), firstSnapshot);
  assert.equal(existsSync(`${destination}.previous`), false);

  writePath(fixture.repository, "README.md", "readme-v2\n");
  const second = commit(fixture.repository, fixture.env, "second");
  result = runCli(updateArgs(fixture, second, destination));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseLine(result.stdout), {
    dir: destination,
    commit: second,
    files: 10,
    previous: { dir: `${destination}.previous`, commit: fixture.first },
  });
  assert.equal(verifyPayload(destination).commit, second);
  assert.equal(verifyPayload(`${destination}.previous`).commit, fixture.first);

  result = runCli(["rollback", "--to", destination]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseLine(result.stdout), {
    dir: destination,
    commit: fixture.first,
    previous: { dir: `${destination}.previous`, commit: second },
  });
  assert.equal(verifyPayload(destination).commit, fixture.first);
  assert.equal(verifyPayload(`${destination}.previous`).commit, second);

  result = runCli(["rollback", "--to", destination]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseLine(result.stdout).commit, second);

  writePath(fixture.repository, "README.md", "readme-v3\n");
  const third = commit(fixture.repository, fixture.env, "third");
  result = runCli(updateArgs(fixture, third, destination));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseLine(result.stdout).previous.commit, second);
  assert.equal(verifyPayload(destination).commit, third);
  assert.equal(verifyPayload(`${destination}.previous`).commit, second);
  assert.deepEqual(temporaryArtifacts(fixture.root, destination), []);
});

test("modified current or previous installations block update and rollback without changing either copy", (t) => {
  const fixture = createRepository(t, "pm-install-modified-");
  const destination = join(fixture.root, "installed");
  assert.equal(runCli(installArgs(fixture, fixture.first, destination)).status, 0);
  writePath(fixture.repository, "README.md", "readme-v2\n");
  const second = commit(fixture.repository, fixture.env, "second");

  writeFileSync(join(destination, "README.md"), "local modification\n");
  const modifiedCurrent = treeSnapshot(destination);
  assertFailure(runCli(updateArgs(fixture, second, destination)), "MODIFIED");
  assert.deepEqual(treeSnapshot(destination), modifiedCurrent);
  assert.equal(existsSync(`${destination}.previous`), false);
  writeFileSync(join(destination, "README.md"), "readme-v1\n");
  assert.equal(verifyPayload(destination).ok, true);

  assert.equal(runCli(updateArgs(fixture, second, destination)).status, 0);
  writeFileSync(join(`${destination}.previous`, "README.md"), "changed previous\n");
  const currentBefore = treeSnapshot(destination);
  const previousBefore = treeSnapshot(`${destination}.previous`);
  writePath(fixture.repository, "README.md", "readme-v3\n");
  const third = commit(fixture.repository, fixture.env, "third");
  assertFailure(runCli(updateArgs(fixture, third, destination)), "MODIFIED");
  assertFailure(runCli(["rollback", "--to", destination]), "MODIFIED");
  assert.deepEqual(treeSnapshot(destination), currentBefore);
  assert.deepEqual(treeSnapshot(`${destination}.previous`), previousBefore);
  assert.deepEqual(temporaryArtifacts(fixture.root, destination), []);
});

test("install and verify refuse existing, symbolic, missing-parent, and uninstalled targets without takeover", (t) => {
  const fixture = createRepository(t, "pm-install-targets-");
  const existing = join(fixture.root, "existing");
  mkdirSync(existing);
  writeFileSync(join(existing, "keep.txt"), "keep\n");
  const before = treeSnapshot(existing);
  assertFailure(runCli(installArgs(fixture, fixture.first, existing)), "TARGET_EXISTS");
  assert.deepEqual(treeSnapshot(existing), before);

  const empty = join(fixture.root, "empty");
  mkdirSync(empty);
  assertFailure(runCli(installArgs(fixture, fixture.first, empty)), "TARGET_EXISTS");
  assert.deepEqual(readdirSync(empty), []);

  const missingParent = join(fixture.root, "missing", "installed");
  assertFailure(
    runCli(installArgs(fixture, fixture.first, missingParent)),
    "INVALID_ARGUMENT",
  );
  assert.equal(existsSync(dirname(missingParent)), false);

  const arbitrary = join(fixture.root, "arbitrary");
  mkdirSync(arbitrary);
  writeFileSync(join(arbitrary, "data.txt"), "do not touch\n");
  const arbitraryBefore = treeSnapshot(arbitrary);
  assertFailure(runCli(["verify", "--to", arbitrary]), "NOT_INSTALLED");
  assertFailure(runCli(["rollback", "--to", arbitrary]), "NOT_INSTALLED");
  assert.deepEqual(treeSnapshot(arbitrary), arbitraryBefore);

  if (process.platform !== "win32") {
    const real = join(fixture.root, "real");
    const linked = join(fixture.root, "linked");
    mkdirSync(real);
    writeFileSync(join(real, "keep.txt"), "keep\n");
    symlinkSync(real, linked, "dir");
    assertFailure(runCli(installArgs(fixture, fixture.first, linked)), "INVALID_ARGUMENT");
    assert.equal(readFileSync(join(real, "keep.txt"), "utf8"), "keep\n");
  }
});

test("source repository, ref, required-file, symlink, and submodule failures use contracted codes", (t) => {
  const fixture = createRepository(t, "pm-install-source-errors-");
  const destination = join(fixture.root, "installed");
  const nonGit = join(fixture.root, "not-git");
  mkdirSync(nonGit);

  assertFailure(
    runCli([
      "install",
      "--ref",
      "-bad",
      "--to",
      destination,
      "--from",
      nonGit,
    ]),
    "INVALID_ARGUMENT",
  );
  assertFailure(
    runCli([
      "install",
      "--ref",
      fixture.first,
      "--to",
      destination,
      "--from",
      nonGit,
    ]),
    "NOT_GIT_REPOSITORY",
  );
  assertFailure(
    runCli(installArgs(fixture, "missing-ref", destination)),
    "NOT_FOUND",
  );
  assertFailure(
    runCli([
      "install",
      "--ref",
      fixture.first,
      "--to",
      destination,
      "--from",
      join(fixture.repository, "src"),
    ]),
    "INVALID_ARGUMENT",
  );

  unlinkSync(join(fixture.repository, "SKILL.md"));
  const missingRequired = commit(fixture.repository, fixture.env, "missing skill");
  assertFailure(
    runCli(installArgs(fixture, missingRequired, destination)),
    "INVALID_SOURCE",
  );

  writePath(fixture.repository, "SKILL.md", "skill-restored\n");
  const restored = commit(fixture.repository, fixture.env, "restore skill");
  if (process.platform !== "win32") {
    symlinkSync("../README.md", join(fixture.repository, "docs", "readme-link"));
    const symlinkCommit = commit(fixture.repository, fixture.env, "symlink");
    assertFailure(
      runCli(installArgs(fixture, symlinkCommit, destination)),
      "INVALID_SOURCE",
    );
    unlinkSync(join(fixture.repository, "docs", "readme-link"));
    git(fixture.repository, ["add", "-A"], fixture.env);
  }

  git(
    fixture.repository,
    ["update-index", "--add", "--cacheinfo", `160000,${restored},examples/module`],
    fixture.env,
  );
  git(
    fixture.repository,
    [
      "-c",
      "user.name=Install Test",
      "-c",
      "user.email=install@example.invalid",
      "commit",
      "-qm",
      "gitlink",
    ],
    fixture.env,
  );
  const submoduleCommit = git(fixture.repository, ["rev-parse", "HEAD"], fixture.env);
  assertFailure(
    runCli(installArgs(fixture, submoduleCommit, destination)),
    "INVALID_SOURCE",
  );
  assert.equal(existsSync(destination), false);
});

test("destination overlap checks protect the source repository and derived update path", (t) => {
  const fixture = createRepository(t, "pm-install-overlap-");
  const inside = join(fixture.repository, "installed");
  assertFailure(runCli(installArgs(fixture, fixture.first, inside)), "INVALID_ARGUMENT");
  assert.equal(existsSync(inside), false);

  const container = dirname(fixture.repository);
  const sourceSnapshot = treeSnapshot(fixture.repository);
  assertFailure(
    runCli(installArgs(fixture, fixture.first, container)),
    "INVALID_ARGUMENT",
  );
  assert.deepEqual(treeSnapshot(fixture.repository), sourceSnapshot);

  const derivedTarget = join(fixture.root, "derived-install");
  const derivedSource = `${derivedTarget}.previous`;
  fs.renameSync(fixture.repository, derivedSource);
  fixture.repository = derivedSource;
  assertFailure(
    runCli(updateArgs(fixture, fixture.first, derivedTarget)),
    "INVALID_ARGUMENT",
  );
  assert.equal(existsSync(derivedSource), true);
  assert.equal(existsSync(derivedTarget), false);
});

test("a pre-existing lock reports BUSY, names the lock, and is never removed", (t) => {
  const fixture = createRepository(t, "pm-install-busy-");
  const destination = join(fixture.root, "installed");
  const lock = `${destination}.lock`;
  mkdirSync(lock);
  writeFileSync(join(lock, "owner.txt"), "not this process\n");
  const before = treeSnapshot(lock);
  const failure = assertFailure(
    runCli(installArgs(fixture, fixture.first, destination)),
    "BUSY",
  );
  assert.match(failure.error.message, new RegExp(lock.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assertFailure(runCli(["verify", "--to", destination]), "BUSY");
  assert.deepEqual(treeSnapshot(lock), before);
  assert.equal(existsSync(destination), false);
});

test("rollback without a retained version reports NO_PREVIOUS without changing the installation", (t) => {
  const fixture = createRepository(t, "pm-install-no-previous-");
  const destination = join(fixture.root, "installed");
  assert.equal(runCli(installArgs(fixture, fixture.first, destination)).status, 0);
  const before = treeSnapshot(destination);
  assertFailure(runCli(["rollback", "--to", destination]), "NO_PREVIOUS");
  assert.deepEqual(treeSnapshot(destination), before);
  assert.equal(existsSync(`${destination}.previous`), false);
});

test("malformed manifests are NOT_INSTALLED while valid manifest damage is MODIFIED", (t) => {
  const fixture = createRepository(t, "pm-install-manifest-");
  const malformed = join(fixture.root, "malformed");
  mkdirSync(malformed);
  writeFileSync(join(malformed, MANIFEST_NAME), "{}", "utf8");
  const malformedBefore = treeSnapshot(malformed);
  assertFailure(runCli(["verify", "--to", malformed]), "NOT_INSTALLED");
  assertFailure(
    runCli(updateArgs(fixture, fixture.first, malformed)),
    "NOT_INSTALLED",
  );
  assert.deepEqual(treeSnapshot(malformed), malformedBefore);

  const destination = join(fixture.root, "installed");
  assert.equal(runCli(installArgs(fixture, fixture.first, destination)).status, 0);
  // 用权限位制造的“损坏”只在有 POSIX 权限位的文件系统上可见
  if (!POSIX_MODES) return;
  chmodSync(join(destination, MANIFEST_NAME), 0o600);
  const verify = runCli(["verify", "--to", destination]);
  assert.equal(verify.status, 2, verify.stderr);
  assert.deepEqual(parseLine(verify.stdout).modified, [MANIFEST_NAME]);
  const before = treeSnapshot(destination);
  assertFailure(
    runCli(updateArgs(fixture, fixture.first, destination)),
    "MODIFIED",
  );
  assert.deepEqual(treeSnapshot(destination), before);
});

test("verify is read-only and reports non-UTF-8 extra names without following them", { skip: NON_UTF8_SKIP }, (t) => {
  if (process.platform === "win32") {
    t.skip("raw non-UTF-8 path bytes are a POSIX fixture");
    return;
  }
  const fixture = createRepository(t, "pm-install-read-only-");
  const destination = join(fixture.root, "installed");
  assert.equal(runCli(installArgs(fixture, fixture.first, destination)).status, 0);
  const badPath = Buffer.concat([
    Buffer.from(`${destination}/bad-`, "utf8"),
    Buffer.from([0xff]),
  ]);
  writeFileSync(badPath, "extra\n");
  const parentBefore = lstatSync(fixture.root, { bigint: true }).mtimeNs;
  const entriesBefore = readdirSync(fixture.root).sort();

  const result = runCli(["verify", "--to", destination]);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseLine(result.stdout);
  assert.equal(payload.ok, false);
  assert.deepEqual(payload.extra, ["bad-\\xFF"]);
  assert.deepEqual(readdirSync(fixture.root).sort(), entriesBefore);
  assert.equal(lstatSync(fixture.root, { bigint: true }).mtimeNs, parentBefore);
  assert.equal(readFileSync(badPath, "utf8"), "extra\n");
});

test("default --from is the repository containing a copied installer", (t) => {
  const root = temporaryDirectory(t, "pm-install-default-from-");
  const home = join(root, "home");
  const repository = join(root, "synthetic-skill");
  const destination = join(root, "installed");
  mkdirSync(home);
  mkdirSync(join(repository, "scripts"), { recursive: true });
  mkdirSync(join(repository, "src"), { recursive: true });
  const env = gitEnvironment(home);
  copyFileSync(cliPath, join(repository, "scripts", "install.js"));
  copyFileSync(snapshotModule, join(repository, "src", "repo-snapshot.js"));
  writePath(repository, "README.md", "synthetic\n");
  writePath(repository, "SKILL.md", "synthetic skill\n");
  writePath(repository, "package.json", '{"type":"module"}\n');
  writePath(repository, "src/project-cli.js", "export {};\n");
  git(repository, ["init", "-q"], env);
  const ref = commit(repository, env, "synthetic copied installer");

  const copiedCli = join(repository, "scripts", "install.js");
  const result = runCli(
    ["install", "--ref", ref, "--to", destination],
    { cliPath: copiedCli, cwd: root, env },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseLine(result.stdout).commit, ref);
  assert.equal(verifyPayload(destination).ok, true);
});

test("failure cleanup never removes a lock path that was replaced after this process created it", (t) => {
  const fixture = createRepository(t, "pm-install-owned-lock-");
  const destination = join(fixture.root, "installed");
  const lock = `${destination}.lock`;
  const originalChmodSync = fs.chmodSync;
  const originalRmdirSync = fs.rmdirSync;
  const originalMkdirSync = fs.mkdirSync;
  const originalWriteFileSync = fs.writeFileSync;
  let replaced = false;

  fs.chmodSync = (path, requestedMode) => {
    if (!replaced && path === lock) {
      replaced = true;
      originalRmdirSync(path);
      originalMkdirSync(path);
      originalWriteFileSync(join(path, "foreign.txt"), "preserve\n");
      const error = new Error("synthetic chmod failure after replacement");
      error.code = "EIO";
      throw error;
    }
    return originalChmodSync(path, requestedMode);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => runInstall(installArgs(fixture, fixture.first, destination)),
      (error) => error?.code === "INTERNAL_ERROR",
    );
  } finally {
    fs.chmodSync = originalChmodSync;
    syncBuiltinESMExports();
  }

  assert.equal(replaced, true);
  assert.equal(readFileSync(join(lock, "foreign.txt"), "utf8"), "preserve\n");
  assert.equal(existsSync(destination), false);
});

test("an update publication failure restores the original target and removes only owned temporaries", (t) => {
  const fixture = createRepository(t, "pm-install-recover-publish-");
  const destination = join(fixture.root, "installed");
  runInstall(installArgs(fixture, fixture.first, destination));
  const before = treeSnapshot(destination);
  writePath(fixture.repository, "README.md", "readme-v2\n");
  const second = commit(fixture.repository, fixture.env, "second");

  const originalRenameSync = fs.renameSync;
  let failed = false;
  fs.renameSync = (source, target) => {
    if (
      !failed &&
      target === destination &&
      basename(source).includes(".install-tmp-")
    ) {
      failed = true;
      const error = new Error("synthetic publication failure");
      error.code = "EIO";
      throw error;
    }
    return originalRenameSync(source, target);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => runInstall(updateArgs(fixture, second, destination)),
      (error) => error?.code === "INTERNAL_ERROR",
    );
  } finally {
    fs.renameSync = originalRenameSync;
    syncBuiltinESMExports();
  }

  assert.equal(failed, true);
  assert.deepEqual(treeSnapshot(destination), before);
  assert.equal(existsSync(`${destination}.previous`), false);
  assert.deepEqual(temporaryArtifacts(fixture.root, destination), []);
  assert.equal(verifyPayload(destination).commit, fixture.first);
});

test("a rollback swap failure restores both verified versions and leaves no temporary directory", (t) => {
  const fixture = createRepository(t, "pm-install-recover-rollback-");
  const destination = join(fixture.root, "installed");
  runInstall(installArgs(fixture, fixture.first, destination));
  writePath(fixture.repository, "README.md", "readme-v2\n");
  const second = commit(fixture.repository, fixture.env, "second");
  runInstall(updateArgs(fixture, second, destination));
  const currentBefore = treeSnapshot(destination);
  const previousBefore = treeSnapshot(`${destination}.previous`);

  const originalRenameSync = fs.renameSync;
  let failed = false;
  fs.renameSync = (source, target) => {
    if (
      !failed &&
      target === `${destination}.previous` &&
      basename(source).includes(".rollback-tmp-")
    ) {
      failed = true;
      const error = new Error("synthetic rollback publication failure");
      error.code = "EIO";
      throw error;
    }
    return originalRenameSync(source, target);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => runInstall(["rollback", "--to", destination]),
      (error) => error?.code === "INTERNAL_ERROR",
    );
  } finally {
    fs.renameSync = originalRenameSync;
    syncBuiltinESMExports();
  }

  assert.equal(failed, true);
  assert.deepEqual(treeSnapshot(destination), currentBefore);
  assert.deepEqual(treeSnapshot(`${destination}.previous`), previousBefore);
  assert.equal(verifyPayload(destination).commit, second);
  assert.equal(verifyPayload(`${destination}.previous`).commit, fixture.first);
  assert.deepEqual(temporaryArtifacts(fixture.root, destination), []);
});

test("failure before deleting an older verified version rolls the update back without deleting it", (t) => {
  const fixture = createRepository(t, "pm-install-recover-delete-");
  const destination = join(fixture.root, "installed");
  runInstall(installArgs(fixture, fixture.first, destination));
  writePath(fixture.repository, "README.md", "readme-v2\n");
  const second = commit(fixture.repository, fixture.env, "second");
  runInstall(updateArgs(fixture, second, destination));
  const currentBefore = treeSnapshot(destination);
  const previousBefore = treeSnapshot(`${destination}.previous`);

  writePath(fixture.repository, "README.md", "readme-v3\n");
  const third = commit(fixture.repository, fixture.env, "third");
  const originalUnlinkSync = fs.unlinkSync;
  let failed = false;
  fs.unlinkSync = (path) => {
    const textPath = String(path);
    if (
      !failed &&
      basename(textPath) === MANIFEST_NAME &&
      textPath.includes(".previous-tmp-")
    ) {
      failed = true;
      const error = new Error("synthetic delete failure");
      error.code = "EIO";
      throw error;
    }
    return originalUnlinkSync(path);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => runInstall(updateArgs(fixture, third, destination)),
      (error) => error?.code === "INTERNAL_ERROR",
    );
  } finally {
    fs.unlinkSync = originalUnlinkSync;
    syncBuiltinESMExports();
  }

  assert.equal(failed, true);
  assert.deepEqual(treeSnapshot(destination), currentBefore);
  assert.deepEqual(treeSnapshot(`${destination}.previous`), previousBefore);
  assert.equal(verifyPayload(destination).commit, second);
  assert.equal(verifyPayload(`${destination}.previous`).commit, fixture.first);
  assert.deepEqual(temporaryArtifacts(fixture.root, destination), []);
});
