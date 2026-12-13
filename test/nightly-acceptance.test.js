import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "nightly packaging runs on ubuntu only");
import { gunzipSync } from "node:zlib";

const GNU_TAR_SKIP = /GNU tar/.test(spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout ?? "") ? false : "needs GNU tar (--full-time) to inspect archives; nightly runs on ubuntu";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const nightlyCliPath = fileURLToPath(
  new URL("../scripts/nightly.js", import.meta.url),
);
const workflowPath = fileURLToPath(
  new URL("../.github/workflows/nightly.yml", import.meta.url),
);

const AUTHOR_NAME = "NIGHTLY-AUTHOR-MUST-NOT-LEAK";
const AUTHOR_EMAIL = "nightly-author-must-not-leak@example.invalid";
const PLAN_KEYS = [
  "release",
  "reason",
  "commit",
  "previous",
  "tag",
  "functional",
];
const PACK_KEYS = ["dir", "commit", "previous", "tag", "assets"];
const VERIFY_KEYS = ["dir", "commit", "ok", "assets"];
const CHECKOUT_ACTION =
  "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const SETUP_NODE_ACTION =
  "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce";
const PLAN_HTML = Buffer.from(
  "<!doctype html>\n<!-- pm-skill:plan-html v1 -->\n<p>committed plan</p>\n",
);
const GANTT_HTML = Buffer.from(
  "<!doctype html>\n<!-- pm-skill:gantt-html v1 -->\n<p>committed gantt</p>\n",
);

function temporaryDirectory(t, prefix = "pm-nightly-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
  );
  return directory;
}

function cleanProcessEnvironment() {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (key.startsWith("GIT_")) delete environment[key];
  }
  for (const key of [
    "NODE_OPTIONS",
    "NODE_NO_WARNINGS",
    "NODE_REDIRECT_WARNINGS",
    "NODE_PENDING_DEPRECATION",
  ]) {
    delete environment[key];
  }
  return environment;
}

function isolatedGitEnvironment(home, extra = {}) {
  const globalConfig = join(home, "global.gitconfig");
  writeFileSync(globalConfig, "");
  writeFileSync(join(home, ".gitconfig"), "");
  return {
    ...cleanProcessEnvironment(),
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    LANG: "C",
    ...extra,
  };
}

function runProgram(program, args, options = {}) {
  const result = spawnSync(program, args, {
    cwd: options.cwd,
    env: options.env ?? cleanProcessEnvironment(),
    encoding: options.binary ? null : "utf8",
    input: options.input,
    timeout: options.timeout ?? 30_000,
    maxBuffer: options.maxBuffer ?? 128 * 1024 * 1024,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, result.error?.message);
  if (Object.hasOwn(options, "status")) {
    assert.equal(
      result.status,
      options.status,
      Buffer.isBuffer(result.stderr)
        ? result.stderr.toString("utf8")
        : result.stderr,
    );
  }
  return result;
}

function runGit(fixture, args, options = {}) {
  const result = runProgram("git", ["-C", fixture.repo, ...args], {
    ...options,
    env: { ...fixture.gitEnv, ...(options.env ?? {}) },
  });
  assert.equal(
    result.status,
    options.status ?? 0,
    Buffer.isBuffer(result.stderr)
      ? result.stderr.toString("utf8")
      : result.stderr,
  );
  return result;
}

function initializeRepository(t, name = "repository") {
  const root = temporaryDirectory(t, `pm-nightly-${name}-`);
  const home = join(root, "home");
  const repo = join(root, name);
  mkdirSync(home);
  mkdirSync(repo);
  const fixture = {
    root,
    home,
    repo,
    gitEnv: isolatedGitEnvironment(home),
    commitNumber: 0,
  };
  runGit(fixture, ["init", "-q", "-b", "main"]);
  runGit(fixture, ["config", "user.name", AUTHOR_NAME]);
  runGit(fixture, ["config", "user.email", AUTHOR_EMAIL]);
  runGit(fixture, ["config", "commit.gpgsign", "false"]);
  runGit(fixture, ["config", "core.autocrlf", "false"]);
  runGit(fixture, ["config", "core.filemode", "true"]);
  runGit(fixture, ["config", "core.quotepath", "false"]);
  return fixture;
}

function writeRepoFile(fixture, path, bytes, options = {}) {
  const target = join(fixture.repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  if (options.mode !== undefined) chmodSync(target, options.mode);
  return target;
}

function writeMinimumSource(fixture) {
  writeRepoFile(fixture, "README.md", "# Synthetic nightly fixture\n");
  writeRepoFile(fixture, "SKILL.md", "# Synthetic skill\n");
  writeRepoFile(
    fixture,
    "package.json",
    `${JSON.stringify(
      {
        name: "synthetic-nightly-fixture",
        version: "1.0.0",
        private: true,
        type: "module",
      },
      null,
      2,
    )}\n`,
  );
  writeRepoFile(
    fixture,
    "src/project-cli.js",
    "export const syntheticProjectCli = true;\n",
  );
  writeRepoFile(fixture, "progress/plan.html", PLAN_HTML);
  writeRepoFile(fixture, "progress/gantt.html", GANTT_HTML);
}

function commitStaged(fixture, subject, date = null) {
  fixture.commitNumber += 1;
  const commitDate =
    date ??
    new Date(
      Date.UTC(2024, 0, 1, 0, 0, 0) + fixture.commitNumber * 60_000,
    ).toISOString();
  runGit(fixture, ["commit", "-q", "--no-gpg-sign", "-m", subject], {
    env: {
      GIT_AUTHOR_DATE: commitDate,
      GIT_COMMITTER_DATE: commitDate,
    },
  });
  const commit = runGit(fixture, ["rev-parse", "HEAD"]).stdout.trim();
  assert.match(commit, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
  assert.equal(
    runGit(fixture, ["cat-file", "-t", commit]).stdout.trim(),
    "commit",
  );
  return commit;
}

function commitAll(fixture, subject, date = null) {
  runGit(fixture, ["add", "-A"]);
  return commitStaged(fixture, subject, date);
}

function createMinimumRepository(t, name = "minimum", date = null) {
  const fixture = initializeRepository(t, name);
  writeMinimumSource(fixture);
  const commit = commitAll(fixture, "initial synthetic source", date);
  assert.equal(runGit(fixture, ["status", "--porcelain"]).stdout, "");
  return { fixture, commit };
}

function gitBlob(fixture, commit, path) {
  return runGit(fixture, ["show", `${commit}:${path}`], {
    binary: true,
  }).stdout;
}

function gitMode(fixture, commit, path) {
  const output = runGit(fixture, ["ls-tree", commit, "--", path]).stdout.trim();
  const match = /^(\d{6})\s+(?:blob|commit)\s+[0-9a-f]+\t/u.exec(output);
  assert.ok(match, `missing Git tree mode for ${path}: ${output}`);
  return match[1];
}

function changedPaths(fixture, previous, commit) {
  const output = runGit(fixture, [
    "diff",
    "--name-only",
    "--no-renames",
    previous,
    commit,
    "--",
  ]).stdout;
  return output
    .split("\n")
    .filter((value) => value.length > 0)
    .sort(compareUtf8);
}

function nameStatus(fixture, previous, commit) {
  const output = runGit(fixture, [
    "diff",
    "--name-status",
    "-M",
    previous,
    commit,
    "--",
  ]).stdout;
  return output
    .split("\n")
    .filter((value) => value.length > 0)
    .sort();
}

function runNightly(args, options = {}) {
  const environment = {
    ...cleanProcessEnvironment(),
    ...(options.env ?? {}),
  };
  const common = {
    cwd: options.cwd ?? repositoryRoot,
    env: environment,
    encoding: "utf8",
    timeout: options.timeout ?? 60_000,
    maxBuffer: options.maxBuffer ?? 128 * 1024 * 1024,
    windowsHide: true,
  };
  if (options.umask === undefined) {
    return spawnSync(process.execPath, [nightlyCliPath, ...args], common);
  }
  return spawnSync(
    "bash",
    [
      "-c",
      'umask "$1"; shift; exec "$@"',
      "nightly-umask",
      options.umask,
      process.execPath,
      nightlyCliPath,
      ...args,
    ],
    common,
  );
}

function parseSingleJsonLine(text, label) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "", `${label}: expected one JSON line`);
  assert.equal(trimmed.split("\n").length, 1, `${label}: expected one line`);
  return JSON.parse(trimmed);
}

function exactKeys(value, expected, label) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected fields`,
  );
}

function assertSuccess(result, keys, label = "nightly success") {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  const payload = parseSingleJsonLine(result.stdout, label);
  if (keys !== undefined) exactKeys(payload, keys, label);
  return payload;
}

function assertFailure(result, code, label = code) {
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

function assertRejected(result, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 1, `${label}: expected refusal`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, label);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(typeof payload.error.code, "string");
  assert.notEqual(payload.error.code.length, 0);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message.length, 0);
  return payload;
}

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function sortedUtf8(values) {
  return [...values].sort(compareUtf8);
}

function expectedTag(fixture, commit) {
  const seconds = Number(
    runGit(fixture, ["show", "-s", "--format=%ct", commit]).stdout.trim(),
  );
  assert.equal(Number.isSafeInteger(seconds), true);
  const date = new Date(seconds * 1000);
  const stamp = [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  ].join("");
  return `nightly-${stamp}-${commit.slice(0, 12)}`;
}

function assertSortedUtf8(values, label) {
  assert.deepEqual(values, sortedUtf8(values), `${label}: UTF-8 byte order`);
}

function assertPlan(payload, expected, label = "plan") {
  exactKeys(payload, PLAN_KEYS, label);
  assert.equal(payload.release, expected.release);
  assert.equal(payload.reason, expected.reason);
  assert.equal(payload.commit, expected.commit);
  assert.equal(payload.previous, expected.previous);
  assert.equal(payload.tag, expected.tag);
  assert.equal(Array.isArray(payload.functional), true);
  assertSortedUtf8(payload.functional, `${label}.functional`);
  if (expected.functional !== undefined) {
    assert.deepEqual(payload.functional, sortedUtf8(expected.functional));
  }
}

function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256File(path) {
  return sha256Bytes(readFileSync(path));
}

function assetNames(tag) {
  return [
    `pm-skill-${tag}.tar.gz`,
    "manifest.json",
    "NOTES.md",
    "plan.html",
    "gantt.html",
    "SHA256SUMS",
  ];
}

function assertAssetRecords(records, directory, tag, label) {
  assert.equal(Array.isArray(records), true, `${label}: assets must be an array`);
  assert.deepEqual(
    records.map(({ name }) => name).sort(),
    assetNames(tag).sort(),
    `${label}: asset names`,
  );
  for (const record of records) {
    exactKeys(record, ["name", "bytes", "sha256"], `${label}.${record.name}`);
    assert.equal(typeof record.name, "string");
    assert.equal(Number.isSafeInteger(record.bytes), true);
    assert.equal(record.bytes >= 0, true);
    assert.match(record.sha256, /^[0-9a-f]{64}$/u);
    const path = join(directory, record.name);
    assert.equal(statSync(path).isFile(), true, `${record.name}: regular file`);
    assert.equal(record.bytes, statSync(path).size, `${record.name}: byte count`);
    assert.equal(record.sha256, sha256File(path), `${record.name}: digest`);
  }
}

function assertPack(payload, expected, label = "pack") {
  exactKeys(payload, PACK_KEYS, label);
  assert.equal(resolve(payload.dir), resolve(expected.dir));
  assert.equal(payload.commit, expected.commit);
  assert.equal(payload.previous, expected.previous);
  assert.equal(payload.tag, expected.tag);
  assertAssetRecords(payload.assets, expected.dir, expected.tag, `${label}.assets`);
}

function assertVerify(payload, expected, label = "verify") {
  exactKeys(payload, VERIFY_KEYS, label);
  assert.equal(resolve(payload.dir), resolve(expected.dir));
  assert.equal(payload.commit, expected.commit);
  assert.equal(payload.ok, true);
  assertAssetRecords(payload.assets, expected.dir, expected.tag, `${label}.assets`);
}

function filesystemSnapshot(root) {
  if (!existsSync(root)) return null;
  const output = [];
  function visit(path) {
    const stat = lstatSync(path);
    const name = relative(root, path).split("\\").join("/") || ".";
    const common = { name, mode: stat.mode & 0o777 };
    if (stat.isSymbolicLink()) {
      output.push({ ...common, type: "symlink", target: readlinkSync(path) });
      return;
    }
    if (stat.isDirectory()) {
      output.push({ ...common, type: "directory" });
      for (const child of readdirSync(path).sort(compareUtf8)) {
        visit(join(path, child));
      }
      return;
    }
    output.push({
      ...common,
      type: stat.isFile() ? "file" : "other",
      bytes: stat.isFile() ? sha256File(path) : null,
      size: stat.isFile() ? stat.size : null,
    });
  }
  visit(root);
  return output;
}

function regularFiles(root) {
  return filesystemSnapshot(root)
    .filter(({ type, name }) => type === "file" && name !== ".")
    .map(({ name }) => name)
    .sort(compareUtf8);
}

function createRichRepository(t, name = "rich") {
  const fixture = initializeRepository(t, name);
  writeMinimumSource(fixture);
  writeRepoFile(fixture, "src/base.js", "export const base = 1;\n");
  const previous = commitAll(fixture, "baseline before nightly package");

  const longPath = `src/long-${"a".repeat(82)}/nested-${"b".repeat(
    82,
  )}/非常长的文件名.js`;
  const exactPath = "src/exact-format.txt";
  const exactBytes = Buffer.from(
    "literal git bytes $Format:%H$\nsecond line with CRLF marker\\r\\n\n",
    "utf8",
  );
  writeRepoFile(
    fixture,
    ".gitattributes",
    [
      `${exactPath} export-subst -text`,
      "src/crlf.txt text eol=crlf",
      "scripts/executable.js -text",
      "",
    ].join("\n"),
  );
  writeRepoFile(fixture, exactPath, exactBytes);
  writeRepoFile(fixture, "src/crlf.txt", "line one\nline two\n");
  writeRepoFile(fixture, longPath, "export const longUtf8Path = true;\n");
  writeRepoFile(fixture, "hosts/pi/host.js", "export const host = \"pi\";\n");
  writeRepoFile(fixture, "config/runtime.json", '{"synthetic":true}\n');
  writeRepoFile(fixture, "docs/guide.md", "# Included guide\n");
  writeRepoFile(fixture, "examples/example.txt", "included example\n");
  writeRepoFile(fixture, "roles/pm.md", "# Included role card\n");
  writeRepoFile(
    fixture,
    "scripts/executable.js",
    "#!/usr/bin/env node\nconsole.log(\"synthetic\");\n",
    { mode: 0o755 },
  );
  writeRepoFile(
    fixture,
    "scripts/nightly.js",
    "export const fixtureNightly = true;\n",
  );
  writeRepoFile(fixture, "test/sample.test.js", "export const sample = true;\n");

  writeRepoFile(fixture, ".github/workflows/private.yml", "name: excluded\n");
  writeRepoFile(fixture, ".pm/project.sqlite", "EXCLUDED DATABASE\n");
  writeRepoFile(fixture, ".pi/settings.json", '{"excluded":true}\n');
  writeRepoFile(fixture, "AGENTS.md", "EXCLUDED AGENT INSTRUCTIONS\n");
  writeRepoFile(fixture, "outside.txt", "EXCLUDED OUTSIDE WHITELIST\n");
  writeRepoFile(fixture, "docs/cache.sqlite", "EXCLUDED SQLITE\n");
  writeRepoFile(fixture, "test/output.log", "EXCLUDED LOG\n");

  const commit = commitAll(
    fixture,
    "rich package source",
    "2024-07-08T00:15:00+09:30",
  );
  assert.equal(runGit(fixture, ["status", "--porcelain"]).stdout, "");
  assert.equal(gitMode(fixture, commit, "scripts/executable.js"), "100755");
  assert.equal(gitMode(fixture, commit, exactPath), "100644");
  assert.deepEqual(gitBlob(fixture, commit, exactPath), exactBytes);
  assert.ok(Buffer.byteLength(longPath, "utf8") > 200);

  const expectedFiles = sortedUtf8([
    "README.md",
    "SKILL.md",
    "package.json",
    "src/project-cli.js",
    "src/base.js",
    exactPath,
    "src/crlf.txt",
    longPath,
    "hosts/pi/host.js",
    "config/runtime.json",
    "docs/guide.md",
    "examples/example.txt",
    "roles/pm.md",
    "scripts/executable.js",
    "scripts/nightly.js",
    "test/sample.test.js",
  ]);
  const excludedFiles = [
    ".gitattributes",
    ".github/workflows/private.yml",
    ".pm/project.sqlite",
    ".pi/settings.json",
    "AGENTS.md",
    "outside.txt",
    "docs/cache.sqlite",
    "test/output.log",
  ];
  const treeNames = runGit(fixture, ["ls-tree", "-r", "--name-only", commit])
    .stdout.split("\n")
    .filter(Boolean);
  for (const path of [...expectedFiles, ...excludedFiles]) {
    assert.ok(treeNames.includes(path), `fixture commit is missing ${path}`);
  }
  return {
    fixture,
    previous,
    commit,
    longPath,
    exactPath,
    exactBytes,
    expectedFiles,
    excludedFiles,
  };
}

function verifyExportSubstitutionFixture(t, rich) {
  const root = temporaryDirectory(t, "pm-nightly-export-subst-control-");
  const archive = join(root, "control.tar");
  writeFileSync(
    archive,
    runGit(rich.fixture, [
      "archive",
      "--format=tar",
      rich.commit,
      "--",
      rich.exactPath,
    ], { binary: true }).stdout,
  );
  const extracted = join(root, "extracted");
  mkdirSync(extracted);
  const result = runProgram("tar", ["-xf", archive, "-C", extracted], {
    env: rich.fixture.gitEnv,
    status: 0,
  });
  assert.equal(result.stderr, "");
  const archivedBytes = readFileSync(join(extracted, rich.exactPath));
  assert.notDeepEqual(
    archivedBytes,
    rich.exactBytes,
    "real git archive must exercise export-subst in this fixture",
  );
  assert.ok(
    archivedBytes.includes(Buffer.from(rich.commit, "ascii")),
    "real git archive did not substitute the commit ID",
  );
}

function readPackage(directory, tag) {
  const tarName = `pm-skill-${tag}.tar.gz`;
  return {
    tarName,
    tarPath: join(directory, tarName),
    manifestPath: join(directory, "manifest.json"),
    notesPath: join(directory, "NOTES.md"),
    planPath: join(directory, "plan.html"),
    ganttPath: join(directory, "gantt.html"),
    sumsPath: join(directory, "SHA256SUMS"),
    manifest: JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")),
    notes: readFileSync(join(directory, "NOTES.md"), "utf8"),
    sums: readFileSync(join(directory, "SHA256SUMS"), "utf8"),
  };
}

function normalizeManifestMode(mode) {
  const value = String(mode);
  assert.match(value, /^100(?:644|755)$/u, `unexpected manifest mode ${value}`);
  return value;
}

function assertRichPackage(t, rich, directory, tag) {
  const pkg = readPackage(directory, tag);
  exactKeys(
    pkg.manifest,
    ["contract", "version", "commit", "previous", "tag", "files"],
    "manifest",
  );
  assert.equal(pkg.manifest.contract, "pm.nightly");
  assert.equal(pkg.manifest.version, 1);
  assert.equal(pkg.manifest.commit, rich.commit);
  assert.equal(pkg.manifest.previous, rich.previous);
  assert.equal(pkg.manifest.tag, tag);
  assert.equal(Array.isArray(pkg.manifest.files), true);
  const manifestPaths = pkg.manifest.files.map(({ path }) => path);
  assert.deepEqual(manifestPaths, rich.expectedFiles);
  assertSortedUtf8(manifestPaths, "manifest paths");

  for (const entry of pkg.manifest.files) {
    exactKeys(entry, ["path", "mode", "bytes", "sha256"], `manifest ${entry.path}`);
    const blob = gitBlob(rich.fixture, rich.commit, entry.path);
    assert.equal(entry.bytes, blob.length, `${entry.path}: manifest bytes`);
    assert.equal(entry.sha256, sha256Bytes(blob), `${entry.path}: manifest digest`);
    assert.equal(
      normalizeManifestMode(entry.mode),
      gitMode(rich.fixture, rich.commit, entry.path),
      `${entry.path}: manifest mode`,
    );
  }
  for (const excluded of rich.excludedFiles) {
    assert.equal(manifestPaths.includes(excluded), false, `${excluded}: excluded`);
  }

  const archiveBytes = readFileSync(pkg.tarPath);
  assert.equal(archiveBytes[0], 0x1f);
  assert.equal(archiveBytes[1], 0x8b);
  assert.equal(archiveBytes.readUInt32LE(4), 0, "gzip mtime must be zero");
  assert.equal(archiveBytes[3] & 0x08, 0, "gzip header must not contain a name");

  const listedResult = runProgram("tar", ["-tzf", pkg.tarPath], {
    env: rich.fixture.gitEnv,
    status: 0,
  });
  const listed = listedResult.stdout.split("\n").filter(Boolean);
  assert.ok(listed.length >= rich.expectedFiles.length);
  assert.equal(new Set(listed).size, listed.length, "tar entries must be unique");
  for (const entry of listed) {
    assert.ok(
      entry === "pm-skill" || entry.startsWith("pm-skill/"),
      `tar entry escaped top-level directory: ${entry}`,
    );
    assert.equal(entry.includes("../"), false, `unsafe tar entry: ${entry}`);
  }
  assert.deepEqual(listed, sortedUtf8(listed), "tar entries must use UTF-8 order");

  const verbose = runProgram(
    "tar",
    ["--numeric-owner", "--full-time", "-tvzf", pkg.tarPath],
    { env: rich.fixture.gitEnv, status: 0 },
  ).stdout
    .split("\n")
    .filter(Boolean);
  assert.equal(verbose.length, listed.length);
  for (const line of verbose) {
    assert.match(line, /\s0\/0\s/u, `tar uid/gid are not zero: ${line}`);
  }

  const extractionRoot = temporaryDirectory(t, "pm-nightly-system-tar-");
  const extracted = join(extractionRoot, "extracted");
  mkdirSync(extracted);
  runProgram(
    "tar",
    ["--same-permissions", "-xzf", pkg.tarPath, "-C", extracted],
    { env: rich.fixture.gitEnv, status: 0 },
  );
  const packageRoot = join(extracted, "pm-skill");
  assert.equal(statSync(packageRoot).isDirectory(), true);
  assert.deepEqual(regularFiles(packageRoot), rich.expectedFiles);

  const commitSeconds = Number(
    runGit(rich.fixture, ["show", "-s", "--format=%ct", rich.commit]).stdout.trim(),
  );
  for (const path of rich.expectedFiles) {
    const extractedPath = join(packageRoot, path);
    const blob = gitBlob(rich.fixture, rich.commit, path);
    assert.deepEqual(readFileSync(extractedPath), blob, `${path}: exact Git blob`);
    const expectedMode = gitMode(rich.fixture, rich.commit, path) === "100755"
      ? 0o755
      : 0o644;
    assert.equal(statSync(extractedPath).mode & 0o777, expectedMode, `${path}: mode`);
    assert.equal(
      Math.trunc(statSync(extractedPath).mtimeMs / 1000),
      commitSeconds,
      `${path}: commit mtime`,
    );
  }
  assert.equal(existsSync(join(packageRoot, rich.longPath)), true);
  for (const excluded of rich.excludedFiles) {
    assert.equal(existsSync(join(packageRoot, excluded)), false, `${excluded}: absent`);
  }

  const sumsResult = runProgram("sha256sum", ["-c", "SHA256SUMS"], {
    cwd: directory,
    env: rich.fixture.gitEnv,
    status: 0,
  });
  assert.equal(sumsResult.stderr, "");
  for (const name of [pkg.tarName, "manifest.json", "NOTES.md", "plan.html", "gantt.html"]) {
    assert.match(sumsResult.stdout, new RegExp(`${escapeRegExp(name)}: OK`, "u"));
  }
  const sumLines = pkg.sums.split("\n").filter(Boolean);
  assert.equal(sumLines.length, 5);
  assert.deepEqual(
    sumLines.map((line) => line.replace(/^[0-9a-f]{64}\s+[ *]?/u, "")),
    [pkg.tarName, "manifest.json", "NOTES.md", "plan.html", "gantt.html"],
  );
  assert.deepEqual(readFileSync(pkg.planPath), PLAN_HTML);
  assert.deepEqual(readFileSync(pkg.ganttPath), GANTT_HTML);
  return { ...pkg, extractionRoot, packageRoot };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function cloneRepository(t, source, name) {
  const root = temporaryDirectory(t, `pm-nightly-clone-${name}-`);
  const home = join(root, "home");
  const repo = join(root, name);
  mkdirSync(home);
  const gitEnv = isolatedGitEnvironment(home);
  runProgram("git", ["clone", "-q", "--no-local", "--", source, repo], {
    env: gitEnv,
    status: 0,
    timeout: 60_000,
  });
  const fixture = { root, home, repo, gitEnv, commitNumber: 0 };
  assert.equal(runGit(fixture, ["status", "--porcelain"]).stdout, "");
  return fixture;
}

function copyPackage(t, source, label) {
  const root = temporaryDirectory(t, `pm-nightly-tamper-${label}-`);
  const destination = join(root, "package");
  cpSync(source, destination, { recursive: true, errorOnExist: true });
  return destination;
}

function replaceChecksum(directory, name) {
  const sumsPath = join(directory, "SHA256SUMS");
  const lines = readFileSync(sumsPath, "utf8").split("\n");
  let replacements = 0;
  const updated = lines.map((line) => {
    if (!line.endsWith(name)) return line;
    replacements += 1;
    return `${sha256File(join(directory, name))}  ${name}`;
  });
  assert.equal(replacements, 1, `checksum fixture missing ${name}`);
  writeFileSync(sumsPath, updated.join("\n"));
}

function assertInvalidPackage(directory, options = {}) {
  const before = filesystemSnapshot(directory);
  const args = ["verify", "--dir", directory];
  if (options.commit !== undefined) args.push("--commit", options.commit);
  assertFailure(
    runNightly(args, { env: options.env, timeout: options.timeout }),
    "INVALID_PACKAGE",
    options.label ?? "tampered package",
  );
  assert.deepEqual(
    filesystemSnapshot(directory),
    before,
    `${options.label ?? "tampered package"}: verify must be read-only`,
  );
}

function allPackageBytes(directory, tag) {
  const buffers = [];
  for (const name of assetNames(tag)) {
    const bytes = readFileSync(join(directory, name));
    buffers.push(bytes);
    if (name.endsWith(".tar.gz")) buffers.push(gunzipSync(bytes));
  }
  return Buffer.concat(buffers);
}

function installFsmonitorFixture(fixture) {
  const marker = join(fixture.root, "fsmonitor-called");
  const hook = join(fixture.root, "fsmonitor.mjs");
  writeFileSync(
    hook,
    `#!${process.execPath}\n` +
      `import { appendFileSync } from "node:fs";\n` +
      `appendFileSync(${JSON.stringify(marker)}, "called\\n");\n` +
      `process.stdout.write("token\\0");\n`,
  );
  chmodSync(hook, 0o755);
  runGit(fixture, ["config", "core.fsmonitor", hook]);
  rmSync(marker, { force: true });
  runGit(fixture, ["status", "--porcelain=v1", "-z"], { binary: true });
  assert.equal(existsSync(marker), true, "real Git did not invoke fsmonitor");
  rmSync(marker, { force: true });
  return { marker, hook };
}

function workflowLines() {
  const text = readFileSync(workflowPath, "utf8");
  assert.equal(text.includes("\t"), false, "workflow must not use YAML tabs");
  return { text, lines: text.split(/\r?\n/u) };
}

function indentation(line) {
  return /^ */u.exec(line)[0].length;
}

function sectionAt(lines, index) {
  const base = indentation(lines[index]);
  let end = index + 1;
  while (end < lines.length) {
    const trimmed = lines[end].trim();
    if (trimmed !== "" && !trimmed.startsWith("#") && indentation(lines[end]) <= base) {
      break;
    }
    end += 1;
  }
  return { start: index, end, lines: lines.slice(index, end) };
}

function topLevelSection(lines, key) {
  const pattern = new RegExp(`^(?:${key}|"${key}"|'${key}'):\\s*(?:#.*)?$`, "u");
  const index = lines.findIndex((line) => pattern.test(line));
  assert.notEqual(index, -1, `missing top-level ${key}`);
  return sectionAt(lines, index);
}

function directMappingKeys(section, indent) {
  const keys = [];
  const pattern = new RegExp(`^ {${indent}}([A-Za-z_][A-Za-z0-9_-]*):`, "u");
  for (const line of section.lines.slice(1)) {
    const match = pattern.exec(line);
    if (match) keys.push(match[1]);
  }
  return keys;
}

function jobSections(lines) {
  const jobs = topLevelSection(lines, "jobs");
  const starts = [];
  for (let index = jobs.start + 1; index < jobs.end; index += 1) {
    const match = /^ {2}([A-Za-z_][A-Za-z0-9_-]*):\s*(?:#.*)?$/u.exec(lines[index]);
    if (match) starts.push({ id: match[1], index });
  }
  assert.ok(starts.length > 0, "workflow has no jobs");
  return starts.map((entry, index) => {
    const end = index + 1 < starts.length ? starts[index + 1].index : jobs.end;
    return {
      id: entry.id,
      start: entry.index,
      end,
      lines: lines.slice(entry.index, end),
      text: lines.slice(entry.index, end).join("\n"),
    };
  });
}

function unquoteYaml(value) {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function jobPermissions(job) {
  const lineIndex = job.lines.findIndex((line) => /^ {4}permissions:/u.test(line));
  assert.notEqual(lineIndex, -1, `${job.id}: missing permissions`);
  const line = job.lines[lineIndex];
  const inline = /^ {4}permissions:\s*\{\s*contents:\s*(read|write)\s*\}\s*$/u.exec(line);
  if (inline) return { contents: inline[1] };
  assert.match(line, /^ {4}permissions:\s*$/u, `${job.id}: invalid permissions mapping`);
  const values = {};
  for (let index = lineIndex + 1; index < job.lines.length; index += 1) {
    const candidate = job.lines[index];
    if (candidate.trim() === "" || candidate.trim().startsWith("#")) continue;
    if (indentation(candidate) <= 4) break;
    const match = /^ {6}([A-Za-z-]+):\s*([^#]+?)\s*$/u.exec(candidate);
    assert.ok(match, `${job.id}: invalid permission line ${candidate}`);
    values[match[1]] = unquoteYaml(match[2]);
  }
  return values;
}

function actionUses(lines) {
  const actions = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)(?:-\s*)?uses:\s*([^\s#]+)\s*(?:#.*)?$/u.exec(lines[index]);
    if (!match) continue;
    const base = match[1].length;
    let end = index + 1;
    while (end < lines.length) {
      const line = lines[end];
      if (line.trim() !== "" && indentation(line) <= base && /^\s*-\s/u.test(line)) {
        break;
      }
      if (line.trim() !== "" && indentation(line) < base) break;
      end += 1;
    }
    actions.push({
      value: unquoteYaml(match[2]),
      index,
      text: lines.slice(index, end).join("\n"),
    });
  }
  return actions;
}

function runBlocks(lines) {
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)(?:-\s*)?run:\s*([>|][+-]?)\s*(?:#.*)?$/u.exec(lines[index]);
    if (!match) continue;
    const base = match[1].length;
    let end = index + 1;
    while (end < lines.length) {
      const line = lines[end];
      if (line.trim() !== "" && indentation(line) <= base) break;
      end += 1;
    }
    const contentLines = lines.slice(index + 1, end);
    const nonempty = contentLines.filter((line) => line.trim() !== "");
    const contentIndent = nonempty.length === 0
      ? base + 2
      : Math.min(...nonempty.map(indentation));
    const content = contentLines
      .map((line) => line.slice(Math.min(contentIndent, line.length)))
      .join("\n");
    blocks.push({ index, end, base, content });
  }
  return blocks;
}

function enclosingJob(jobs, lineIndex) {
  return jobs.find((job) => lineIndex >= job.start && lineIndex < job.end) ?? null;
}

function enclosingStepText(lines, block) {
  let stepIndent = indentation(lines[block.index]);
  let start = block.index;
  if (!/^\s*-\s+run:/u.test(lines[block.index])) {
    for (let index = block.index - 1; index >= 0; index -= 1) {
      if (/^\s*-\s+/u.test(lines[index]) && indentation(lines[index]) < block.base) {
        stepIndent = indentation(lines[index]);
        start = index;
        break;
      }
    }
  }
  let end = block.end;
  for (let index = block.end; index < lines.length; index += 1) {
    if (
      indentation(lines[index]) === stepIndent &&
      new RegExp(`^ {${stepIndent}}-\\s+`, "u").test(lines[index])
    ) {
      end = index;
      break;
    }
    if (lines[index].trim() !== "" && indentation(lines[index]) < stepIndent) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function parseScalarLine(text, key) {
  const match = new RegExp(`^\\s*${key}:\\s*([^#]+?)\\s*$`, "mu").exec(text);
  return match ? unquoteYaml(match[1]) : null;
}

function shellCommands(blocks) {
  return blocks
    .map(({ content }) => content)
    .join("\n")
    .replace(/\\\n\s*/gu, " ");
}

function shellTokenIndex(text, token, from = 0) {
  const expression = new RegExp(
    `(^|[\\s\"'(){}\\[\\];=])${escapeRegExp(token)}(?=$|[\\s\"'(){}\\[\\];])`,
    "gmu",
  );
  expression.lastIndex = from;
  const match = expression.exec(text);
  return match === null ? -1 : match.index + match[1].length;
}

function hasShellToken(text, token) {
  return shellTokenIndex(text, token) !== -1;
}

function hasShellTokens(text, tokens) {
  return tokens.every((token) => hasShellToken(text, token));
}

function repositoryTestRunBlock(lines) {
  const matches = runBlocks(lines).filter(
    ({ content }) =>
      content.includes("npm test") &&
      content.includes("npm run test:entrypoints"),
  );
  assert.equal(matches.length, 1, "expected exactly one repository-test run block");
  return matches[0];
}

function jobPreamble(job) {
  const stepsIndex = job.lines.findIndex((line) => /^ {4}steps:\s*$/u.test(line));
  assert.notEqual(stepsIndex, -1, `${job.id}: missing steps mapping`);
  return job.lines.slice(0, stepsIndex).join("\n");
}

function installWorkflowTestFakes(root) {
  const fakeBin = join(root, "workflow-test-bin");
  const ghMarker = join(root, "repository-tests-called-gh");
  mkdirSync(fakeBin);

  const fakeNode = join(fakeBin, "node");
  writeFileSync(
    fakeNode,
    `#!/bin/sh\n` +
      `set -eu\n` +
      `seen_test=false\n` +
      `seen_file=false\n` +
      `for argument in "$@"; do\n` +
      `  if [ "$argument" = "--test" ]; then\n` +
      `    seen_test=true\n` +
      `    continue\n` +
      `  fi\n` +
      `  case "$argument" in\n` +
      `    --test-*) seen_test=true; continue ;;\n` +
      `    --*) continue ;;\n` +
      `  esac\n` +
      `  case "$argument" in\n` +
      `    *.test.js)\n` +
      `      seen_file=true\n` +
      `      case "$argument" in *"*"*|*"?"*|*"["*) exit 91 ;; esac\n` +
      `      [ -f "$argument" ] || exit 92\n` +
      `      ;;\n` +
      `    *)\n` +
      `      if [ "$seen_test" = true ]; then\n` +
      `        seen_file=true\n` +
      `        case "$argument" in *"*"*|*"?"*|*"["*) exit 91 ;; esac\n` +
      `        [ -f "$argument" ] || exit 92\n` +
      `      fi\n` +
      `      ;;\n` +
      `  esac\n` +
      `done\n` +
      `if [ "$seen_test" = true ] && [ "$seen_file" = false ]; then exit 93; fi\n`,
  );
  chmodSync(fakeNode, 0o755);

  const fakeNpm = join(fakeBin, "npm");
  writeFileSync(
    fakeNpm,
    `#!/bin/sh\n` +
      `set -eu\n` +
      `if [ "$#" -eq 1 ] && [ "$1" = "test" ]; then exit 0; fi\n` +
      `if [ "$#" -eq 2 ] && [ "$1" = "run" ] && [ "$2" = "test:entrypoints" ]; then exit 0; fi\n` +
      `exit 94\n`,
  );
  chmodSync(fakeNpm, 0o755);

  const fakeGhModule = join(fakeBin, "strict-gh.mjs");
  writeFileSync(
    fakeGhModule,
    `import { appendFileSync } from "node:fs";\n` +
      `const marker = ${JSON.stringify(ghMarker)};\n` +
      `appendFileSync(marker, JSON.stringify(process.argv.slice(2)) + "\\n");\n` +
      `const args = process.argv.slice(2);\n` +
      `const jsonFields = new Set([\n` +
      `  "assets", "createdAt", "isDraft", "isPrerelease", "name",\n` +
      `  "publishedAt", "tagName", "targetCommitish",\n` +
      `]);\n` +
      `function fail(message) {\n` +
      `  process.stderr.write(message + "\\n");\n` +
      `  process.exit(64);\n` +
      `}\n` +
      `function parse(values, allowed, minimumPositionals = 0) {\n` +
      `  const positionals = [];\n` +
      `  for (let index = 0; index < values.length; index += 1) {\n` +
      `    const argument = values[index];\n` +
      `    if (!argument.startsWith("-")) {\n` +
      `      positionals.push(argument);\n` +
      `      continue;\n` +
      `    }\n` +
      `    const separator = argument.indexOf("=");\n` +
      `    const name = separator === -1 ? argument : argument.slice(0, separator);\n` +
      `    const kind = allowed.get(name);\n` +
      `    if (kind === undefined) fail("unknown option: " + name);\n` +
      `    let value = separator === -1 ? null : argument.slice(separator + 1);\n` +
      `    if (kind === "value" && value === null) {\n` +
      `      index += 1;\n` +
      `      if (index >= values.length) fail("missing option value: " + name);\n` +
      `      value = values[index];\n` +
      `    }\n` +
      `    if (kind === "flag" && value !== null && value !== "true" && value !== "false") {\n` +
      `      fail("invalid flag value: " + name);\n` +
      `    }\n` +
      `    if (name === "--json") {\n` +
      `      for (const field of value.split(",")) {\n` +
      `        if (!jsonFields.has(field)) fail("unknown JSON field: " + field);\n` +
      `      }\n` +
      `    }\n` +
      `  }\n` +
      `  if (positionals.length < minimumPositionals) fail("missing positional argument");\n` +
      `  return positionals;\n` +
      `}\n` +
      `const common = new Map([["--repo", "value"], ["--json", "value"]]);\n` +
      `if (args[0] === "release") {\n` +
      `  const subcommand = args[1];\n` +
      `  const allowed = new Map(common);\n` +
      `  let minimum = 0;\n` +
      `  if (subcommand === "list") {\n` +
      `    allowed.set("--limit", "value");\n` +
      `    allowed.set("--exclude-drafts", "flag");\n` +
      `    allowed.set("--exclude-pre-releases", "flag");\n` +
      `  } else if (subcommand === "view") {\n` +
      `    minimum = 1;\n` +
      `  } else if (subcommand === "create") {\n` +
      `    minimum = 1;\n` +
      `    for (const name of ["--draft", "--prerelease", "--latest"]) allowed.set(name, "flag");\n` +
      `    for (const name of ["--target", "--title", "--notes-file"]) allowed.set(name, "value");\n` +
      `  } else if (subcommand === "download") {\n` +
      `    minimum = 1;\n` +
      `    for (const name of ["--dir", "--pattern"]) allowed.set(name, "value");\n` +
      `  } else if (subcommand === "edit") {\n` +
      `    minimum = 1;\n` +
      `    for (const name of ["--draft", "--prerelease", "--latest"]) allowed.set(name, "flag");\n` +
      `    for (const name of ["--target", "--title", "--notes-file"]) allowed.set(name, "value");\n` +
      `  } else {\n` +
      `    fail("unknown release subcommand: " + String(subcommand));\n` +
      `  }\n` +
      `  parse(args.slice(2), allowed, minimum);\n` +
      `  if (subcommand === "list") process.stdout.write("[]\\n");\n` +
      `  if (subcommand === "view") {\n` +
      `    process.stdout.write(JSON.stringify({ assets: [], isDraft: false, isPrerelease: true, tagName: args[2], targetCommitish: "0".repeat(40) }) + "\\n");\n` +
      `  }\n` +
      `} else if (args[0] === "api") {\n` +
      `  const allowed = new Map([\n` +
      `    ["--method", "value"], ["-X", "value"], ["--header", "value"],\n` +
      `    ["-H", "value"], ["--include", "flag"], ["--silent", "flag"],\n` +
      `    ["--repo", "value"], ["--jq", "value"],\n` +
      `  ]);\n` +
      `  const [endpoint] = parse(args.slice(1), allowed, 1);\n` +
      `  if (!/(?:\\/releases\\/tags\\/|\\/releases\\/latest$|\\/git\\/ref\\/tags\\/|\\/commits\\/)/u.test(endpoint)) {\n` +
      `    fail("unknown api endpoint: " + endpoint);\n` +
      `  }\n` +
      `  process.stdout.write("{}\\n");\n` +
      `} else {\n` +
      `  fail("unknown gh subcommand: " + String(args[0]));\n` +
      `}\n`,
  );

  const fakeGh = join(fakeBin, "gh");
  writeFileSync(
    fakeGh,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeGhModule)} "$@"\n`,
  );
  chmodSync(fakeGh, 0o755);
  return { fakeBin, fakeGh, ghMarker };
}

function runWorkflowTestBlock(content, fixture, fakeBin, outputPath) {
  return runProgram("bash", ["-c", content], {
    cwd: fixture.repo,
    env: {
      ...fixture.gitEnv,
      PATH: `${fakeBin}:${fixture.gitEnv.PATH}`,
      CI: "true",
      GITHUB_ACTIONS: "true",
      GITHUB_OUTPUT: outputPath,
      GITHUB_WORKSPACE: fixture.repo,
      RUNNER_TEMP: fixture.root,
    },
    timeout: 60_000,
  });
}

test("nightly CLI help is standalone JSON; first and same-commit plans derive the UTC tag", (t) => {
  const { fixture, commit } = createMinimumRepository(
    t,
    "plan-first",
    "2024-07-08T00:15:00+09:30",
  );
  const tag = expectedTag(fixture, commit);
  assert.match(tag, /^nightly-20240707-[0-9a-f]{12}$/u);

  const help = assertSuccess(runNightly(["--help"]), undefined, "nightly help");
  assert.match(JSON.stringify(help), /plan/u);
  assert.match(JSON.stringify(help), /pack/u);
  assert.match(JSON.stringify(help), /verify/u);

  const first = assertSuccess(
    runNightly(["plan", "--repo", fixture.repo, "--ref", commit], {
      env: fixture.gitEnv,
    }),
    PLAN_KEYS,
    "first plan",
  );
  assertPlan(first, {
    release: true,
    reason: "first",
    commit,
    previous: null,
    tag,
  });

  const same = assertSuccess(
    runNightly([
      "plan",
      "--repo",
      fixture.repo,
      "--ref",
      commit,
      "--previous",
      commit,
    ], { env: fixture.gitEnv }),
    PLAN_KEYS,
    "same-commit plan",
  );
  assertPlan(same, {
    release: false,
    reason: "same_commit",
    commit,
    previous: commit,
    tag,
    functional: [],
  });
});

test("plan reports sorted net changes from every functional root and excludes docs and scripts/nightly.js", (t) => {
  const { fixture, commit: previous } = createMinimumRepository(t, "plan-functional");
  writeRepoFile(fixture, "SKILL.md", "# Synthetic skill v2\n");
  writeRepoFile(fixture, "package.json", '{"name":"changed","type":"module"}\n');
  writeRepoFile(fixture, "src/new.js", "export const value = 1;\n");
  writeRepoFile(fixture, "hosts/new.js", "export const host = true;\n");
  writeRepoFile(fixture, "config/new.json", "{}\n");
  writeRepoFile(fixture, "scripts/tool.js", "export const tool = true;\n");
  writeRepoFile(fixture, "scripts/nightly.js", "excluded from functional plan\n");
  writeRepoFile(fixture, "README.md", "# Documentation only change\n");
  writeRepoFile(fixture, "docs/guide.md", "documentation\n");
  const commit = commitAll(fixture, "functional roots changed");
  const expectedFunctional = sortedUtf8([
    "SKILL.md",
    "package.json",
    "src/new.js",
    "hosts/new.js",
    "config/new.json",
    "scripts/tool.js",
  ]);
  assert.deepEqual(
    changedPaths(fixture, previous, commit),
    sortedUtf8([
      ...expectedFunctional,
      "README.md",
      "docs/guide.md",
      "scripts/nightly.js",
    ]),
  );

  const payload = assertSuccess(
    runNightly([
      "plan",
      "--repo",
      fixture.repo,
      "--ref",
      commit,
      "--previous",
      previous,
    ], { env: fixture.gitEnv }),
    PLAN_KEYS,
    "functional plan",
  );
  assertPlan(payload, {
    release: true,
    reason: "functional",
    commit,
    previous,
    tag: expectedTag(fixture, commit),
    functional: expectedFunctional,
  });
});

test("plan treats deleted functional files and both sides of a functional rename as net changes", (t) => {
  const fixture = initializeRepository(t, "plan-rename-delete");
  writeMinimumSource(fixture);
  writeRepoFile(fixture, "src/delete-me.js", "delete me\n");
  writeRepoFile(fixture, "src/old-name.js", "rename me unchanged\n");
  const previous = commitAll(fixture, "rename baseline");
  runGit(fixture, ["mv", "--", "src/old-name.js", "src/new-name.js"]);
  rmSync(join(fixture.repo, "src/delete-me.js"));
  writeRepoFile(fixture, "docs/unrelated.md", "docs\n");
  const commit = commitAll(fixture, "delete and rename functional files");
  assert.deepEqual(nameStatus(fixture, previous, commit), [
    "D\tsrc/delete-me.js",
    "A\tdocs/unrelated.md",
    "R100\tsrc/old-name.js\tsrc/new-name.js",
  ].sort());

  const payload = assertSuccess(
    runNightly([
      "plan",
      "--repo",
      fixture.repo,
      "--ref",
      commit,
      "--previous",
      previous,
    ], { env: fixture.gitEnv }),
    PLAN_KEYS,
    "rename/delete plan",
  );
  assertPlan(payload, {
    release: true,
    reason: "functional",
    commit,
    previous,
    tag: expectedTag(fixture, commit),
    functional: ["src/delete-me.js", "src/new-name.js", "src/old-name.js"],
  });
});

test("plan compares endpoint trees so reverted functional work, documentation renames, and nightly-script-only changes are documentation_only", (t) => {
  const fixture = initializeRepository(t, "plan-reverted");
  writeMinimumSource(fixture);
  writeRepoFile(fixture, "src/reverted.js", "original\n");
  writeRepoFile(fixture, "docs/old-name.md", "same documentation bytes\n");
  writeRepoFile(fixture, "scripts/nightly.js", "version one\n");
  const previous = commitAll(fixture, "revert baseline");

  writeRepoFile(fixture, "src/reverted.js", "temporary functional change\n");
  commitAll(fixture, "temporary functional work");

  writeRepoFile(fixture, "src/reverted.js", "original\n");
  runGit(fixture, ["mv", "--", "docs/old-name.md", "docs/new-name.md"]);
  writeRepoFile(fixture, "scripts/nightly.js", "version two\n");
  const commit = commitAll(fixture, "revert function and rename docs");
  assert.deepEqual(nameStatus(fixture, previous, commit), [
    "M\tscripts/nightly.js",
    "R100\tdocs/old-name.md\tdocs/new-name.md",
  ].sort());
  assert.equal(
    runGit(fixture, ["diff", "--quiet", previous, commit, "--", "src"]).status,
    0,
  );

  const payload = assertSuccess(
    runNightly([
      "plan",
      "--repo",
      fixture.repo,
      "--ref",
      commit,
      "--previous",
      previous,
    ], { env: fixture.gitEnv }),
    PLAN_KEYS,
    "documentation-only plan",
  );
  assertPlan(payload, {
    release: false,
    reason: "documentation_only",
    commit,
    previous,
    tag: expectedTag(fixture, commit),
    functional: [],
  });
});

test("plan rejects a previous commit that is not an ancestor of the requested commit", (t) => {
  const { fixture, commit: base } = createMinimumRepository(t, "plan-nonancestor");
  writeRepoFile(fixture, "src/main-only.js", "main branch\n");
  const previous = commitAll(fixture, "main branch functional commit");

  runGit(fixture, ["switch", "-q", "-c", "side", base]);
  writeRepoFile(fixture, "docs/side.md", "side branch\n");
  const commit = commitAll(fixture, "side branch documentation commit");
  runGit(fixture, ["merge-base", "--is-ancestor", previous, commit], { status: 1 });

  const payload = assertSuccess(
    runNightly([
      "plan",
      "--repo",
      fixture.repo,
      "--ref",
      commit,
      "--previous",
      previous,
    ], { env: fixture.gitEnv }),
    PLAN_KEYS,
    "non-descendant plan",
  );
  assertPlan(payload, {
    release: false,
    reason: "not_descendant",
    commit,
    previous,
    tag: expectedTag(fixture, commit),
  });
});

test("pack uses only committed whitelist blobs, writes a valid deterministic tar/manifest/checksum set, and verify accepts it", { skip: GNU_TAR_SKIP, timeout: 120_000 }, (t) => {
  const rich = createRichRepository(t, "pack-rich");
  verifyExportSubstitutionFixture(t, rich);

  writeRepoFile(rich.fixture, rich.exactPath, "DIRTY WORKTREE MUST NOT SHIP\n");
  writeRepoFile(rich.fixture, "package.json", '{"dirty":true}\n');
  writeRepoFile(rich.fixture, "progress/plan.html", "DIRTY PLAN MUST NOT SHIP\n");
  rmSync(join(rich.fixture.repo, "progress/gantt.html"));
  rmSync(join(rich.fixture.repo, "docs/guide.md"));
  writeRepoFile(rich.fixture, "src/untracked.js", "UNTRACKED MUST NOT SHIP\n");
  const porcelain = runGit(rich.fixture, ["status", "--porcelain=v1"]).stdout;
  assert.match(porcelain, /src\/exact-format\.txt/u);
  assert.match(porcelain, /package\.json/u);
  assert.match(porcelain, /docs\/guide\.md/u);
  assert.match(porcelain, /progress\/plan\.html/u);
  assert.match(porcelain, /progress\/gantt\.html/u);
  assert.match(porcelain, /src\/untracked\.js/u);
  const sourceBefore = filesystemSnapshot(rich.fixture.repo);

  const outputParent = temporaryDirectory(t, "pm-nightly-pack-out-");
  const out = join(outputParent, "nightly-package");
  const tag = expectedTag(rich.fixture, rich.commit);
  const payload = assertSuccess(
    runNightly([
      "pack",
      "--repo",
      rich.fixture.repo,
      "--ref",
      rich.commit,
      "--previous",
      rich.previous,
      "--out",
      out,
    ], { env: rich.fixture.gitEnv, timeout: 120_000 }),
    PACK_KEYS,
    "rich pack",
  );
  assertPack(payload, {
    dir: out,
    commit: rich.commit,
    previous: rich.previous,
    tag,
  });
  assert.deepEqual(readdirSync(out).sort(), assetNames(tag).sort());
  assertRichPackage(t, rich, out, tag);

  const verified = assertSuccess(
    runNightly(["verify", "--dir", out, "--commit", rich.commit], {
      env: rich.fixture.gitEnv,
      timeout: 120_000,
    }),
    VERIFY_KEYS,
    "rich verify",
  );
  assertVerify(verified, { dir: out, commit: rich.commit, tag });
  assert.deepEqual(
    filesystemSnapshot(rich.fixture.repo),
    sourceBefore,
    "pack and verify changed the dirty source repository",
  );
});

test("packs from different clones are byte-identical across time zones and umasks", { timeout: 120_000 }, (t) => {
  const rich = createRichRepository(t, "repro-source");
  const firstClone = cloneRepository(t, rich.fixture.repo, "clone-a");
  const secondClone = cloneRepository(t, rich.fixture.repo, "clone-b");
  assert.equal(runGit(firstClone, ["rev-parse", "HEAD"]).stdout.trim(), rich.commit);
  assert.equal(runGit(secondClone, ["rev-parse", "HEAD"]).stdout.trim(), rich.commit);

  const firstParent = temporaryDirectory(t, "pm-nightly-repro-a-");
  const secondParent = temporaryDirectory(t, "pm-nightly-repro-b-");
  const firstOut = join(firstParent, "package-a");
  const secondOut = join(secondParent, "package-b");
  const tag = expectedTag(rich.fixture, rich.commit);

  const first = assertSuccess(
    runNightly([
      "pack",
      "--repo",
      firstClone.repo,
      "--ref",
      rich.commit,
      "--previous",
      rich.previous,
      "--out",
      firstOut,
    ], {
      env: { ...firstClone.gitEnv, TZ: "Pacific/Kiritimati" },
      umask: "022",
      timeout: 120_000,
    }),
    PACK_KEYS,
    "first reproducible pack",
  );
  const second = assertSuccess(
    runNightly([
      "pack",
      "--repo",
      secondClone.repo,
      "--ref",
      rich.commit,
      "--previous",
      rich.previous,
      "--out",
      secondOut,
    ], {
      env: { ...secondClone.gitEnv, TZ: "America/Los_Angeles" },
      umask: "077",
      timeout: 120_000,
    }),
    PACK_KEYS,
    "second reproducible pack",
  );
  assertPack(first, {
    dir: firstOut,
    commit: rich.commit,
    previous: rich.previous,
    tag,
  });
  assertPack(second, {
    dir: secondOut,
    commit: rich.commit,
    previous: rich.previous,
    tag,
  });
  assert.deepEqual(first.assets, second.assets);
  for (const name of assetNames(tag)) {
    assert.deepEqual(
      readFileSync(join(firstOut, name)),
      readFileSync(join(secondOut, name)),
      `${name}: reproducible bytes`,
    );
  }
  assertVerify(
    assertSuccess(
      runNightly(["verify", "--dir", firstOut], { env: firstClone.gitEnv }),
      VERIFY_KEYS,
      "verify first reproducible pack",
    ),
    { dir: firstOut, commit: rich.commit, tag },
  );
  assertVerify(
    assertSuccess(
      runNightly(["verify", "--dir", secondOut], { env: secondClone.gitEnv }),
      VERIFY_KEYS,
      "verify second reproducible pack",
    ),
    { dir: secondOut, commit: rich.commit, tag },
  );
});

test("pack rejects missing required files, symbolic links, and submodules as INVALID_SOURCE without output", (t) => {
  const cases = [];
  for (const required of ["SKILL.md", "package.json", "src/project-cli.js"]) {
    const { fixture } = createMinimumRepository(t, `missing-${basename(required)}`);
    rmSync(join(fixture.repo, required));
    const commit = commitAll(fixture, `remove required ${required}`);
    assert.equal(
      runGit(fixture, ["cat-file", "-e", `${commit}:${required}`], { status: 128 }).status,
      128,
    );
    cases.push({ label: `missing ${required}`, fixture, commit });
  }

  const symlinkFixture = createMinimumRepository(t, "source-symlink").fixture;
  symlinkSync("project-cli.js", join(symlinkFixture.repo, "src", "link.js"));
  const symlinkCommit = commitAll(symlinkFixture, "add source symlink");
  assert.equal(gitMode(symlinkFixture, symlinkCommit, "src/link.js"), "120000");
  cases.push({ label: "symlink", fixture: symlinkFixture, commit: symlinkCommit });

  const submoduleFixture = createMinimumRepository(t, "source-submodule").fixture;
  const submoduleTarget = runGit(submoduleFixture, ["rev-parse", "HEAD"]).stdout.trim();
  runGit(submoduleFixture, [
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${submoduleTarget},src/vendor`,
  ]);
  const submoduleCommit = commitStaged(submoduleFixture, "add synthetic gitlink");
  assert.equal(gitMode(submoduleFixture, submoduleCommit, "src/vendor"), "160000");
  cases.push({
    label: "submodule",
    fixture: submoduleFixture,
    commit: submoduleCommit,
  });

  for (const entry of cases) {
    const parent = temporaryDirectory(t, `pm-nightly-invalid-${entry.label.replace(/[^a-z]+/giu, "-")}-`);
    const out = join(parent, "must-not-exist");
    assertFailure(
      runNightly([
        "pack",
        "--repo",
        entry.fixture.repo,
        "--ref",
        entry.commit,
        "--out",
        out,
      ], { env: entry.fixture.gitEnv }),
      "INVALID_SOURCE",
      entry.label,
    );
    assert.equal(existsSync(out), false, `${entry.label}: output appeared`);
    assert.deepEqual(readdirSync(parent), []);
  }
});

test("pack refuses every pre-existing output target and preserves user-owned bytes", (t) => {
  const { fixture, commit } = createMinimumRepository(t, "pack-no-overwrite");
  const root = temporaryDirectory(t, "pm-nightly-no-overwrite-");

  const directory = join(root, "existing-directory");
  mkdirSync(directory);
  writeFileSync(join(directory, "guard.txt"), "DIRECTORY GUARD\n");
  const directoryBefore = filesystemSnapshot(directory);
  assertRejected(
    runNightly([
      "pack",
      "--repo",
      fixture.repo,
      "--ref",
      commit,
      "--out",
      directory,
    ], { env: fixture.gitEnv }),
    "existing output directory",
  );
  assert.deepEqual(filesystemSnapshot(directory), directoryBefore);

  const file = join(root, "existing-file");
  const fileBytes = Buffer.from("FILE GUARD\n");
  writeFileSync(file, fileBytes);
  assertRejected(
    runNightly([
      "pack",
      "--repo",
      fixture.repo,
      "--ref",
      commit,
      "--out",
      file,
    ], { env: fixture.gitEnv }),
    "existing output file",
  );
  assert.deepEqual(readFileSync(file), fileBytes);

  const referent = join(root, "referent");
  const referentBytes = Buffer.from("SYMLINK REFERENT GUARD\n");
  writeFileSync(referent, referentBytes);
  const symbolic = join(root, "symbolic-output");
  symlinkSync(referent, symbolic);
  assertRejected(
    runNightly([
      "pack",
      "--repo",
      fixture.repo,
      "--ref",
      commit,
      "--out",
      symbolic,
    ], { env: fixture.gitEnv }),
    "existing symbolic output",
  );
  assert.equal(lstatSync(symbolic).isSymbolicLink(), true);
  assert.deepEqual(readFileSync(referent), referentBytes);
});

test("verify catches missing, extra, byte-tampered, wrong-commit, and internally inconsistent package assets", { skip: GNU_TAR_SKIP, timeout: 180_000 }, (t) => {
  const rich = createRichRepository(t, "verify-tampering");
  const parent = temporaryDirectory(t, "pm-nightly-verify-base-");
  const out = join(parent, "package");
  const tag = expectedTag(rich.fixture, rich.commit);
  assertPack(
    assertSuccess(
      runNightly([
        "pack",
        "--repo",
        rich.fixture.repo,
        "--ref",
        rich.commit,
        "--previous",
        rich.previous,
        "--out",
        out,
      ], { env: rich.fixture.gitEnv, timeout: 120_000 }),
      PACK_KEYS,
      "tamper baseline pack",
    ),
    { dir: out, commit: rich.commit, previous: rich.previous, tag },
  );
  const names = assetNames(tag);

  for (const name of names) {
    const copy = copyPackage(t, out, `missing-${name.replace(/[^a-z]+/giu, "-")}`);
    rmSync(join(copy, name));
    assertInvalidPackage(copy, { label: `missing ${name}` });
  }
  for (const name of names) {
    const copy = copyPackage(t, out, `changed-${name.replace(/[^a-z]+/giu, "-")}`);
    appendFileSync(join(copy, name), Buffer.from("TAMPERED\n"));
    assertInvalidPackage(copy, { label: `changed ${name}` });
  }

  const extra = copyPackage(t, out, "extra-asset");
  writeFileSync(join(extra, "unexpected.asset"), "EXTRA\n");
  assertInvalidPackage(extra, { label: "extra asset" });

  const invalidPage = copyPackage(t, out, "invalid-plan-marker");
  writeFileSync(join(invalidPage, "plan.html"), GANTT_HTML);
  replaceChecksum(invalidPage, "plan.html");
  runProgram("sha256sum", ["-c", "SHA256SUMS"], {
    cwd: invalidPage,
    env: rich.fixture.gitEnv,
    status: 0,
  });
  const invalidPageBefore = filesystemSnapshot(invalidPage);
  const invalidPageError = assertFailure(
    runNightly(["verify", "--dir", invalidPage], { env: rich.fixture.gitEnv }),
    "INVALID_PACKAGE",
    "checksum-valid invalid plan marker",
  );
  assert.equal(
    invalidPageError.error.message,
    "progress/plan.html is not a pm-skill plan page",
  );
  assert.deepEqual(filesystemSnapshot(invalidPage), invalidPageBefore);

  const wrongCommit = `${rich.commit[0] === "0" ? "1" : "0"}${rich.commit.slice(1)}`;
  assertInvalidPackage(copyPackage(t, out, "wrong-commit"), {
    label: "wrong expected commit",
    commit: wrongCommit,
  });

  const manifestMismatch = copyPackage(t, out, "coherent-manifest-mismatch");
  const manifestPath = join(manifestMismatch, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.files[0].sha256 = "0".repeat(64);
  writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
  replaceChecksum(manifestMismatch, "manifest.json");
  runProgram("sha256sum", ["-c", "SHA256SUMS"], {
    cwd: manifestMismatch,
    env: rich.fixture.gitEnv,
    status: 0,
  });
  assertInvalidPackage(manifestMismatch, {
    label: "checksum-valid manifest/content mismatch",
  });

  const archiveMismatch = copyPackage(t, out, "coherent-archive-mismatch");
  const archiveName = `pm-skill-${tag}.tar.gz`;
  const extraction = temporaryDirectory(t, "pm-nightly-repack-");
  runProgram("tar", ["-xzf", join(archiveMismatch, archiveName), "-C", extraction], {
    env: rich.fixture.gitEnv,
    status: 0,
  });
  appendFileSync(
    join(extraction, "pm-skill", "src", "project-cli.js"),
    "ARCHIVE CONTENT TAMPER\n",
  );
  rmSync(join(archiveMismatch, archiveName));
  runProgram(
    "tar",
    [
      "--sort=name",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "-czf",
      join(archiveMismatch, archiveName),
      "-C",
      extraction,
      "pm-skill",
    ],
    { env: rich.fixture.gitEnv, status: 0 },
  );
  replaceChecksum(archiveMismatch, archiveName);
  runProgram("sha256sum", ["-c", "SHA256SUMS"], {
    cwd: archiveMismatch,
    env: rich.fixture.gitEnv,
    status: 0,
  });
  assertInvalidPackage(archiveMismatch, {
    label: "checksum-valid archive/manifest mismatch",
  });
});

test("NOTES.md preserves complete subjects, escapes table pipes, supports no-baseline text, and leaks no author identity", { timeout: 120_000 }, (t) => {
  const { fixture, commit: previous } = createMinimumRepository(t, "hostile-notes");
  const hostile =
    "Fix | <script>alert(1)</script> @octocat #123 [click](https://evil.invalid) ![img](x) `code` *bold* _em_";
  writeRepoFile(fixture, "src/hostile-one.js", "one\n");
  commitAll(fixture, hostile);
  writeRepoFile(fixture, "src/hostile-two.js", "two\n");
  const commit = commitAll(
    fixture,
    "Second <!--comment--> @team #456 [label](javascript:alert(1))",
  );
  const subjects = runGit(fixture, [
    "log",
    "--format=%s",
    `${previous}..${commit}`,
  ]).stdout;
  assert.match(subjects, /<script>/u);
  assert.match(subjects, /@octocat/u);
  assert.match(subjects, /#123/u);

  const root = temporaryDirectory(t, "pm-nightly-hostile-notes-out-");
  const out = join(root, "with-previous");
  const tag = expectedTag(fixture, commit);
  const payload = assertSuccess(
    runNightly([
      "pack",
      "--repo",
      fixture.repo,
      "--ref",
      commit,
      "--previous",
      previous,
      "--out",
      out,
    ], { env: fixture.gitEnv, timeout: 120_000 }),
    PACK_KEYS,
    "hostile notes pack",
  );
  assertPack(payload, { dir: out, commit, previous, tag });
  const notes = readFileSync(join(out, "NOTES.md"), "utf8");
  assert.match(notes, /## 其它（2）/u);
  assert.match(notes, /由提交标题自动生成，效果未另行核验/u);
  assert.ok(notes.includes(previous));
  assert.ok(notes.includes("Fix \\| <script>alert(1)</script> @octocat #123 [click](https://evil.invalid) ![img](x) `code` *bold* _em_"));
  assert.ok(notes.includes("Second <!--comment--> @team #456 [label](javascript:alert(1))"));
  const packageBytes = allPackageBytes(out, tag).toString("utf8");
  for (const forbidden of [AUTHOR_NAME, AUTHOR_EMAIL]) {
    assert.equal(packageBytes.includes(forbidden), false, `package leaked ${forbidden}`);
    assert.equal(payload.dir.includes(forbidden), false);
    assert.equal(JSON.stringify(payload).includes(forbidden), false);
  }

  const firstOut = join(root, "without-previous");
  assertSuccess(
    runNightly([
      "pack",
      "--repo",
      fixture.repo,
      "--ref",
      commit,
      "--out",
      firstOut,
    ], { env: fixture.gitEnv, timeout: 120_000 }),
    PACK_KEYS,
    "no-baseline notes pack",
  );
  assert.match(readFileSync(join(firstOut, "NOTES.md"), "utf8"), /无基准/u);
});

test("NOTES.md lists all commits in a long history", { timeout: 180_000 }, (t) => {
  const { fixture, commit: previous } = createMinimumRepository(t, "long-history");
  let commit = previous;
  for (let index = 1; index <= 105; index += 1) {
    writeRepoFile(
      fixture,
      "src/history.js",
      `export const history = ${index};\n`,
    );
    commit = commitAll(
      fixture,
      `bulk-subject-${String(index).padStart(3, "0")}`,
    );
  }
  assert.equal(
    Number(
      runGit(fixture, ["rev-list", "--count", `${previous}..${commit}`]).stdout.trim(),
    ),
    105,
  );

  const root = temporaryDirectory(t, "pm-nightly-long-notes-out-");
  const out = join(root, "package");
  const tag = expectedTag(fixture, commit);
  assertSuccess(
    runNightly([
      "pack",
      "--repo",
      fixture.repo,
      "--ref",
      commit,
      "--previous",
      previous,
      "--out",
      out,
    ], { env: fixture.gitEnv, timeout: 180_000 }),
    PACK_KEYS,
    "long history pack",
  );
  const notes = readFileSync(join(out, "NOTES.md"), "utf8");
  assert.equal((notes.match(/bulk-subject-\d{3}/gu) ?? []).length, 105);
  assert.match(notes, /## 其它（105）/u);
  assert.doesNotMatch(notes, /省略/u);
  const packageBytes = allPackageBytes(out, tag).toString("utf8");
  assert.equal(packageBytes.includes(AUTHOR_NAME), false);
  assert.equal(packageBytes.includes(AUTHOR_EMAIL), false);
});

test("nightly clears inherited GIT_* state, invokes no gh/curl/wget helper, and leaves the source repository byte-for-byte unchanged", { timeout: 120_000 }, (t) => {
  const rich = createRichRepository(t, "protected-source");
  const monitor = installFsmonitorFixture(rich.fixture);
  const decoy = createMinimumRepository(t, "decoy-source").fixture;
  const trace = join(rich.fixture.root, "git-trace-must-not-exist");
  const fakeBin = join(rich.fixture.root, "fake-bin");
  mkdirSync(fakeBin);
  const commandMarkers = [];
  for (const command of ["gh", "curl", "wget"]) {
    const marker = join(rich.fixture.root, `${command}-must-not-run`);
    const executable = join(fakeBin, command);
    writeFileSync(
      executable,
      `#!${process.execPath}\n` +
        `import { writeFileSync } from "node:fs";\n` +
        `writeFileSync(${JSON.stringify(marker)}, "called\\n");\n` +
        `process.exit(42);\n`,
    );
    chmodSync(executable, 0o755);
    commandMarkers.push(marker);
  }

  const poisoned = {
    ...rich.fixture.gitEnv,
    PATH: `${fakeBin}:${rich.fixture.gitEnv.PATH}`,
    GIT_DIR: join(decoy.repo, ".git"),
    GIT_WORK_TREE: decoy.repo,
    GIT_INDEX_FILE: join(decoy.repo, ".git", "index"),
    GIT_OBJECT_DIRECTORY: join(decoy.repo, ".git", "objects"),
    GIT_COMMON_DIR: join(decoy.repo, ".git"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(decoy.repo, ".git", "objects"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: monitor.hook,
    GIT_TRACE: trace,
    GIT_TRACE2: trace,
  };
  const before = filesystemSnapshot(rich.fixture.repo);
  const plan = assertSuccess(
    runNightly([
      "plan",
      "--repo",
      rich.fixture.repo,
      "--ref",
      rich.commit,
      "--previous",
      rich.previous,
    ], { env: poisoned }),
    PLAN_KEYS,
    "poisoned plan",
  );
  assert.equal(plan.commit, rich.commit);
  assert.equal(plan.reason, "functional");

  const output = temporaryDirectory(t, "pm-nightly-protected-out-");
  const out = join(output, "package");
  const packed = assertSuccess(
    runNightly([
      "pack",
      "--repo",
      rich.fixture.repo,
      "--ref",
      rich.commit,
      "--previous",
      rich.previous,
      "--out",
      out,
    ], { env: poisoned, timeout: 120_000 }),
    PACK_KEYS,
    "poisoned pack",
  );
  assert.equal(packed.commit, rich.commit);
  assert.deepEqual(filesystemSnapshot(rich.fixture.repo), before);
  assert.equal(existsSync(monitor.marker), false, "fsmonitor hook ran");
  assert.equal(existsSync(trace), false, "Git tracing was inherited");
  for (const marker of commandMarkers) {
    assert.equal(existsSync(marker), false, `${basename(marker)} was invoked`);
  }
});

test("workflow has only the fixed schedule/manual triggers, fixed concurrency, pinned actions, required runners, Node, and test commands", () => {
  const { text, lines } = workflowLines();
  const on = topLevelSection(lines, "on");
  assert.deepEqual(directMappingKeys(on, 2).sort(), ["schedule", "workflow_dispatch"]);
  assert.match(on.lines.join("\n"), /cron:\s*["']?23 17 \* \* \*["']?/u);
  const dryRunIndex = on.lines.findIndex((line) => /^ {6}dry_run:\s*$/u.test(line));
  assert.notEqual(dryRunIndex, -1, "workflow_dispatch.dry_run is missing");
  const dryRun = sectionAt(on.lines, dryRunIndex).lines.join("\n");
  assert.match(dryRun, /^ {8}type:\s*boolean\s*$/mu);
  assert.match(dryRun, /^ {8}default:\s*true\s*$/mu);
  assert.equal(/\bpush:\s*$/mu.test(on.lines.join("\n")), false);
  assert.equal(/\bpull_request:\s*$/mu.test(on.lines.join("\n")), false);

  const concurrency = topLevelSection(lines, "concurrency").lines.join("\n");
  const group = parseScalarLine(concurrency, "group");
  assert.notEqual(group, null);
  assert.notEqual(group.length, 0);
  assert.equal(group.includes("${{"), false, "concurrency group must be fixed");
  assert.equal(parseScalarLine(concurrency, "cancel-in-progress"), "false");

  assert.ok(text.includes("refs/heads/main"));
  const branchRefs = [...text.matchAll(/refs\/heads\/[A-Za-z0-9._/-]+/gu)].map(
    (match) => match[0],
  );
  assert.deepEqual([...new Set(branchRefs)], ["refs/heads/main"]);
  assert.match(text, /github\.sha/u);

  const jobs = jobSections(lines);
  for (const job of jobs) {
    assert.equal(parseScalarLine(job.text, "runs-on"), "ubuntu-24.04", `${job.id}: runner`);
    const timeout = Number(parseScalarLine(job.text, "timeout-minutes"));
    assert.equal(Number.isInteger(timeout), true, `${job.id}: timeout is an integer`);
    assert.ok(timeout > 0 && timeout <= 15, `${job.id}: timeout exceeds 15 minutes`);
  }

  const actions = actionUses(lines);
  assert.ok(actions.length > 0, "workflow has no actions");
  assert.deepEqual(
    [...new Set(actions.map(({ value }) => value))].sort(),
    [CHECKOUT_ACTION, SETUP_NODE_ACTION].sort(),
  );
  assert.ok(actions.some(({ value }) => value === CHECKOUT_ACTION));
  assert.ok(actions.some(({ value }) => value === SETUP_NODE_ACTION));
  for (const action of actions) {
    if (action.value === CHECKOUT_ACTION) {
      assert.match(action.text, /persist-credentials:\s*false/u);
    }
    if (action.value === SETUP_NODE_ACTION) {
      assert.match(action.text, /node-version:\s*["']?22\.13\.0["']?/u);
      assert.doesNotMatch(action.text, /^\s*cache:/mu);
    }
  }
  assert.doesNotMatch(text, /^\s*cache:/mu);

  for (const required of [
    "npm test",
    "npm run test:entrypoints",
    "test/evolved/*.test.js",
    "test/html-view.test.js",
    "test/html-view-acceptance.test.js",
    "test/html-cli-acceptance.test.js",
    "test/repo-view.test.js",
    "test/repo-view-acceptance.test.js",
    "test/repo-cli-acceptance.test.js",
    "test/backup.test.js",
    "test/backup-acceptance.test.js",
    "test/install*.test.js",
    "test/er-*.test.js",
  ]) {
    assert.ok(text.includes(required), `workflow is missing ${required}`);
  }

  const blocks = runBlocks(lines);
  const commands = shellCommands(blocks);
  assert.ok(text.includes("scripts/nightly.js"), "workflow does not invoke nightly.js");
  for (const operation of ["plan", "pack", "verify"]) {
    assert.ok(
      hasShellToken(commands, operation),
      `workflow is missing the nightly ${operation} operation`,
    );
  }

  const testBlock = repositoryTestRunBlock(lines);
  const testStep = enclosingStepText(lines, testBlock);
  assert.doesNotMatch(testStep, /\b(?:GH_TOKEN|GITHUB_TOKEN)\b/u);
  const testJob = enclosingJob(jobs, testBlock.index);
  assert.notEqual(testJob, null, "repository tests are outside a job");
  assert.doesNotMatch(jobPreamble(testJob), /\b(?:GH_TOKEN|GITHUB_TOKEN)\b/u);
  const jobsSection = topLevelSection(lines, "jobs");
  assert.doesNotMatch(
    lines.slice(0, jobsSection.start).join("\n"),
    /^\s*(?:GH_TOKEN|GITHUB_TOKEN):/mu,
  );

  const planBlock = blocks.find(
    (block) =>
      block.index > testBlock.index && hasShellToken(block.content, "plan"),
  );
  assert.notEqual(planBlock, undefined, "nightly plan must run after repository tests");
  assert.notEqual(
    enclosingStepText(lines, planBlock),
    testStep,
    "nightly plan must be a separate step from repository tests",
  );
  const queryBlock = blocks.find(
    (block) =>
      block.index > testBlock.index &&
      hasShellToken(block.content, "gh") &&
      (hasShellToken(block.content, "api") || hasShellToken(block.content, "release")),
  );
  assert.notEqual(queryBlock, undefined, "release queries must run after repository tests");
  assert.notEqual(
    enclosingStepText(lines, queryBlock),
    testStep,
    "release queries must be separate from repository tests",
  );
});

test("repository-test step fails when install or ER groups are absent and never invokes gh", (t) => {
  const { lines } = workflowLines();
  const block = repositoryTestRunBlock(lines);
  const fixture = initializeRepository(t, "workflow-test-groups");
  writeRepoFile(
    fixture,
    "package.json",
    '{"name":"workflow-test-groups","private":true,"type":"module"}\n',
  );
  writeRepoFile(fixture, "progress/plan.html", PLAN_HTML);
  writeRepoFile(fixture, "progress/gantt.html", GANTT_HTML);
  const commonFiles = [
    "test/evolved/sample.test.js",
    "test/html-view.test.js",
    "test/html-view-acceptance.test.js",
    "test/html-cli-acceptance.test.js",
    "test/repo-view.test.js",
    "test/repo-view-acceptance.test.js",
    "test/repo-cli-acceptance.test.js",
    "test/backup.test.js",
    "test/backup-acceptance.test.js",
  ];
  const installFiles = [
    "test/install.test.js",
    "test/install-acceptance.test.js",
  ];
  const erFiles = ["test/er-synthetic.test.js"];
  for (const path of [...commonFiles, ...installFiles, ...erFiles]) {
    writeRepoFile(fixture, path, "// synthetic workflow test\n");
  }
  commitAll(fixture, "synthetic repository test groups");

  const { fakeBin, fakeGh, ghMarker } = installWorkflowTestFakes(fixture.root);
  const validGh = runProgram(
    fakeGh,
    [
      "release",
      "view",
      "nightly-test",
      "--json",
      "assets,isDraft,isPrerelease,tagName,targetCommitish",
    ],
    { status: 0 },
  );
  assert.doesNotMatch(validGh.stdout, /\bisLatest\b/u);
  runProgram(fakeGh, ["unknown-command"], { status: 64 });
  runProgram(fakeGh, ["release", "view", "nightly-test", "--unknown"], {
    status: 64,
  });
  runProgram(
    fakeGh,
    ["release", "view", "nightly-test", "--json", "tagName,isLatest"],
    { status: 64 },
  );
  rmSync(ghMarker);

  const outputPath = join(fixture.root, "github-output");
  assert.equal(
    runWorkflowTestBlock(block.content, fixture, fakeBin, outputPath).status,
    0,
    "repository-test step rejected complete test groups",
  );

  for (const path of installFiles) rmSync(join(fixture.repo, path));
  assert.notEqual(
    runWorkflowTestBlock(block.content, fixture, fakeBin, outputPath).status,
    0,
    "repository-test step silently skipped a missing install group",
  );
  for (const path of installFiles) {
    writeRepoFile(fixture, path, "// restored synthetic install test\n");
  }

  for (const path of erFiles) rmSync(join(fixture.repo, path));
  assert.notEqual(
    runWorkflowTestBlock(block.content, fixture, fakeBin, outputPath).status,
    0,
    "repository-test step silently skipped a missing ER group",
  );
  assert.equal(existsSync(ghMarker), false, "repository tests invoked gh");
});

test("workflow permissions are empty at top level, exactly contents:read/write per job, and write access is isolated to publication", () => {
  const { text, lines } = workflowLines();
  assert.match(text, /^permissions:\s*\{\s*\}\s*$/mu);
  const jobs = jobSections(lines);
  const permissionLines = lines.filter((line) => /^\s*permissions:/u.test(line));
  assert.equal(permissionLines.length, jobs.length + 1);

  const writeJobs = [];
  for (const job of jobs) {
    const permissions = jobPermissions(job);
    assert.deepEqual(Object.keys(permissions), ["contents"], `${job.id}: permissions`);
    assert.ok(["read", "write"].includes(permissions.contents));
    if (permissions.contents === "write") {
      writeJobs.push(job);
    } else {
      for (const operation of ["create", "edit", "upload"]) {
        assert.equal(
          hasShellTokens(job.text, ["gh", "release", operation]),
          false,
          `${job.id}: read-only job contains gh release ${operation}`,
        );
      }
    }
  }
  assert.equal(writeJobs.length, 1, "exactly one publication job needs write access");
  assert.equal(
    hasShellTokens(writeJobs[0].text, ["gh", "release", "create"]),
    true,
    "publication job does not create the draft release",
  );
  assert.equal(hasShellToken(writeJobs[0].text, "--draft=false"), true);

  const secretNames = [...text.matchAll(/secrets\.([A-Za-z0-9_]+)/gu)].map(
    (match) => match[1],
  );
  assert.equal(secretNames.every((name) => name === "GITHUB_TOKEN"), true);
  assert.match(text, /(?:github\.token|secrets\.GITHUB_TOKEN)/u);
  const tokenNames = [...text.matchAll(/\b([A-Z][A-Z0-9_]*_TOKEN)\b/gu)].map(
    (match) => match[1],
  );
  assert.equal(
    tokenNames.every((name) => ["GITHUB_TOKEN", "GH_TOKEN"].includes(name)),
    true,
    `unexpected token names: ${tokenNames.join(", ")}`,
  );
});

test("workflow shell blocks use bash strict mode without expressions or destructive options, and draft creation precedes verification and API readback", () => {
  const { text, lines } = workflowLines();
  const jobs = jobSections(lines);
  const blocks = runBlocks(lines);
  const runLineCount = lines.filter((line) =>
    /^\s*(?:-\s*)?run:\s*(?:[>|][+-]?|\S)/u.test(line),
  ).length;
  assert.ok(blocks.length > 0, "workflow has no run blocks");
  assert.equal(blocks.length, runLineCount, "every run must use a YAML block scalar");

  const topLevelBashDefault = /defaults:\s*\n(?:\s+.*\n)*?\s+shell:\s*bash\s*$/mu.test(text);
  for (const block of blocks) {
    assert.equal(block.content.includes("${{"), false, "expression inside run block");
    const firstCommand = block.content
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "" && !line.startsWith("#"));
    assert.equal(firstCommand, "set -euo pipefail", "run block lacks strict mode");
    const job = enclosingJob(jobs, block.index);
    assert.notEqual(job, null, "run block is outside a job");
    const step = enclosingStepText(lines, block);
    const jobBashDefault = /defaults:\s*\n(?:\s+.*\n)*?\s+shell:\s*bash\s*$/mu.test(job.text);
    assert.ok(
      topLevelBashDefault || jobBashDefault || /shell:\s*bash\s*$/mu.test(step),
      "run step does not select bash",
    );
  }

  const commands = shellCommands(blocks);
  assert.doesNotMatch(commands, /--(?:clobber|force(?:-with-lease)?)\b/u);
  assert.doesNotMatch(commands, /(?:^|\n)\s*(?:sudo\s+)?(?:rm|rmdir|unlink)\b/u);
  assert.equal(hasShellTokens(commands, ["gh", "release", "delete"]), false);
  assert.doesNotMatch(commands, /\bgit\s+(?:tag|branch)\s+-[dD]\b/u);
  assert.doesNotMatch(commands, /(?:^|\s)-delete(?:\s|$)/u);
  assert.doesNotMatch(commands, /(?:--method|-X)\s+DELETE\b/iu);
  assert.doesNotMatch(text, /\bisLatest\b/u);

  const writeJob = jobs.find((job) => jobPermissions(job).contents === "write");
  assert.notEqual(writeJob, undefined, "publication job is missing");
  const publication = shellCommands(
    blocks.filter((block) => enclosingJob(jobs, block.index)?.id === writeJob.id),
  );
  assert.equal(
    hasShellTokens(publication, ["gh", "release", "create"]),
    true,
    "draft release creation is missing",
  );
  const createIndex = shellTokenIndex(publication, "create");
  const draftIndex = shellTokenIndex(publication, "--draft", createIndex + 1);
  const publishIndex = shellTokenIndex(publication, "--draft=false", createIndex + 1);
  assert.ok(draftIndex > createIndex, "release creation is not marked draft");
  assert.ok(publishIndex > draftIndex, "publication occurs before draft creation");
  assert.ok(
    shellTokenIndex(publication, "--prerelease", createIndex + 1) > createIndex,
    "release creation is not marked prerelease",
  );
  assert.ok(
    shellTokenIndex(publication, "--target", createIndex + 1) > createIndex,
    "release creation does not bind the requested SHA",
  );

  const between = publication.slice(createIndex, publishIndex);
  assert.equal(
    hasShellTokens(between, ["gh", "release", "download"]),
    true,
    "draft assets are not downloaded for readback",
  );
  assert.equal(hasShellToken(between, "verify"), true, "downloaded assets are not verified");
  assert.equal(hasShellToken(between, "cmp"), true, "downloaded assets are not byte-compared");

  const publishTail = publication.slice(publishIndex);
  assert.equal(hasShellToken(publishTail, "--latest=false"), true);
  assert.equal(hasShellTokens(publishTail, ["gh", "api"]), true);
  const releaseStateIndex = publishTail.indexOf("releases/tags/");
  const latestIndex = publishTail.indexOf("releases/latest", releaseStateIndex + 1);
  assert.ok(releaseStateIndex >= 0, "published release state is not read via gh api");
  assert.ok(latestIndex > releaseStateIndex, "latest release is not checked after state readback");
  assert.match(publishTail.slice(latestIndex), /\b404\b/u);
});
