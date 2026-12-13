import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "nightly packaging runs on ubuntu only");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "scripts", "nightly.js");
const WORKFLOW = join(ROOT, ".github", "workflows", "nightly.yml");
const PLAN_HTML = Buffer.from(
  "<!doctype html>\n<!-- pm-skill:plan-html v1 -->\n<p>committed plan</p>\n",
);
const GANTT_HTML = Buffer.from(
  "<!doctype html>\n<!-- pm-skill:gantt-html v1 -->\n<p>committed gantt</p>\n",
);

function temporaryRoot(t, prefix = "pm-nightly-test-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function isolatedGitEnvironment(home, extra = {}) {
  const globalConfig = join(home, "gitconfig");
  if (!existsSync(globalConfig)) writeFileSync(globalConfig, "");
  const environment = { ...process.env, ...extra };
  for (const key of Object.keys(environment)) {
    if (key.startsWith("GIT_")) delete environment[key];
  }
  delete environment.NODE_OPTIONS;
  delete environment.NODE_NO_WARNINGS;
  delete environment.NODE_TEST_CONTEXT;
  delete environment.GH_TOKEN;
  delete environment.GITHUB_TOKEN;
  return {
    ...environment,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
    LANG: "C",
  };
}

function runProgram(program, args, options = {}) {
  return spawnSync(program, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: options.binary ? null : "utf8",
    input: options.input,
    timeout: options.timeout ?? 30000,
    maxBuffer: options.maxBuffer ?? 128 * 1024 * 1024,
    shell: false,
  });
}

function runGit(fixture, args, options = {}) {
  const result = runProgram("git", ["-C", fixture.repo, ...args], {
    env: { ...fixture.gitEnv, ...(options.env ?? {}) },
    input: options.input,
    binary: options.binary,
    timeout: options.timeout,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(
    result.status,
    options.status ?? 0,
    options.binary ? result.stderr?.toString("utf8") : result.stderr,
  );
  return result;
}

function writeRepoFile(fixture, path, value, mode = null) {
  const target = join(fixture.repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, value);
  if (mode !== null) chmodSync(target, mode);
  return target;
}

function commitAll(fixture, message, date = null) {
  fixture.commitNumber += 1;
  const timestamp = date ?? `2025-01-${String(fixture.commitNumber).padStart(2, "0")}T03:04:05Z`;
  runGit(fixture, ["add", "-A"]);
  runGit(fixture, ["commit", "-q", "-m", message], {
    env: {
      GIT_AUTHOR_DATE: timestamp,
      GIT_COMMITTER_DATE: timestamp,
    },
  });
  return runGit(fixture, ["rev-parse", "HEAD"]).stdout.trim();
}

function initializeRepository(t, { copyNightly = false } = {}) {
  const root = temporaryRoot(t);
  const home = join(root, "home");
  const repo = join(root, "repo");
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
  runGit(fixture, ["config", "user.name", "NIGHTLY-AUTHOR-MUST-NOT-LEAK"]);
  runGit(fixture, ["config", "user.email", "nightly-author@example.invalid"]);
  writeRepoFile(fixture, "README.md", "# Synthetic skill\n");
  writeRepoFile(fixture, "SKILL.md", "# Synthetic entry\n");
  writeRepoFile(fixture, "package.json", '{"name":"synthetic","private":true,"type":"module"}\n');
  writeRepoFile(fixture, "src/project-cli.js", 'process.stdout.write("synthetic\\n");\n');
  writeRepoFile(fixture, "progress/plan.html", PLAN_HTML);
  writeRepoFile(fixture, "progress/gantt.html", GANTT_HTML);
  if (copyNightly) {
    mkdirSync(join(repo, "scripts"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    copyFileSync(CLI, join(repo, "scripts", "nightly.js"));
    copyFileSync(join(ROOT, "src", "repo-snapshot.js"), join(repo, "src", "repo-snapshot.js"));
  } else {
    writeRepoFile(fixture, "scripts/nightly.js", "// synthetic package file\n");
  }
  fixture.initial = commitAll(fixture, "initial synthetic skill", "2025-01-02T03:04:05Z");
  return fixture;
}

function runCli(args, options = {}) {
  const result = runProgram(process.execPath, [CLI, ...args], {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? isolatedGitEnvironment(options.home ?? tmpdir()),
    timeout: options.timeout ?? 60000,
    binary: true,
  });
  return {
    ...result,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.alloc(0),
  };
}

function parseSuccess(result) {
  assert.equal(result.status, 0, result.stderr.toString("utf8"));
  assert.equal(result.signal, null);
  assert.equal(result.stderr.length, 0);
  const text = result.stdout.toString("utf8");
  assert.match(text, /^\{[^\n]*\}\n$/u);
  return JSON.parse(text);
}

function parseFailure(result, code) {
  assert.equal(result.status, 1, result.stderr.toString("utf8"));
  assert.equal(result.stdout.length, 0);
  const text = result.stderr.toString("utf8");
  assert.match(text, /^\{"error":\{"code":"[A-Z_]+","message":"[^\n]+"\}\}\n$/u);
  const payload = JSON.parse(text);
  assert.equal(payload.error.code, code);
  return payload.error;
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function fileDigests(directory) {
  return Object.fromEntries(
    readdirSync(directory)
      .sort()
      .map((name) => [name, digest(readFileSync(join(directory, name)))]),
  );
}

function rewriteSums(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  const names = [
    `pm-skill-${manifest.tag}.tar.gz`,
    "manifest.json",
    "NOTES.md",
    "plan.html",
    "gantt.html",
  ];
  writeFileSync(
    join(directory, "SHA256SUMS"),
    `${names.map((name) => `${digest(readFileSync(join(directory, name)))}  ${name}`).join("\n")}\n`,
  );
}

function workflowRunBlocks(text) {
  const lines = text.split("\n");
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)run:\s*\|\s*$/u.exec(lines[index]);
    if (match === null) continue;
    const indent = match[1].length;
    let name = null;
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const nameMatch = /^\s*- name:\s*(.+)$/u.exec(lines[cursor]);
      if (nameMatch !== null) {
        name = nameMatch[1];
        break;
      }
    }
    const body = [];
    index += 1;
    while (index < lines.length) {
      const line = lines[index];
      if (line.trim() !== "" && line.match(/^\s*/u)[0].length <= indent) {
        index -= 1;
        break;
      }
      body.push(line.length >= indent + 2 ? line.slice(indent + 2) : "");
      index += 1;
    }
    blocks.push({ name, script: body.join("\n").replace(/\n+$/u, "\n") });
  }
  return blocks;
}

function workflowStep(text, name) {
  const marker = `      - name: ${name}\n`;
  const start = text.indexOf(marker);
  assert.notEqual(start, -1, `workflow step not found: ${name}`);
  const next = text.indexOf("\n      - name: ", start + marker.length);
  return text.slice(start, next === -1 ? text.length : next);
}

test("help and argument failures use the single-line JSON contract", () => {
  const help = parseSuccess(runCli(["--help"]));
  assert.equal(Array.isArray(help.usage), true);
  assert.equal(help.usage.length, 3);
  for (const args of [
    [],
    ["unknown"],
    ["plan"],
    ["plan", "--repo", "/tmp"],
    ["plan", "--repo", "/tmp", "--ref", "HEAD", "--ref", "HEAD"],
    ["verify", "--dir"],
    ["--help", "extra"],
  ]) parseFailure(runCli(args), "INVALID_ARGUMENT");
});

test("plan implements first, same, ancestry, documentation, functional, deletion, and rename rules", (t) => {
  const fixture = initializeRepository(t);
  const first = parseSuccess(runCli([
    "plan", "--repo", fixture.repo, "--ref", fixture.initial,
  ], { env: fixture.gitEnv }));
  assert.deepEqual(first, {
    release: true,
    reason: "first",
    commit: fixture.initial,
    previous: null,
    tag: `nightly-20250102-${fixture.initial.slice(0, 12)}`,
    functional: ["SKILL.md", "package.json", "src/project-cli.js"],
  });

  writeRepoFile(fixture, "docs/only.md", "documentation\n");
  const documentation = commitAll(fixture, "docs only");
  const docsPlan = parseSuccess(runCli([
    "plan", "--repo", fixture.repo, "--ref", documentation, "--previous", fixture.initial,
  ], { env: fixture.gitEnv }));
  assert.equal(docsPlan.release, false);
  assert.equal(docsPlan.reason, "documentation_only");
  assert.deepEqual(docsPlan.functional, []);

  writeRepoFile(fixture, "src/old.js", "old\n");
  const beforeRename = commitAll(fixture, "add old implementation");
  runGit(fixture, ["mv", "src/old.js", "src/new.js"]);
  writeRepoFile(fixture, "src/project-cli.js", "changed\n");
  const functional = commitAll(fixture, "rename implementation");
  const functionalPlan = parseSuccess(runCli([
    "plan", "--repo", fixture.repo, "--ref", functional, "--previous", beforeRename,
  ], { env: fixture.gitEnv }));
  assert.equal(functionalPlan.release, true);
  assert.equal(functionalPlan.reason, "functional");
  assert.deepEqual(functionalPlan.functional, [
    "src/new.js",
    "src/old.js",
    "src/project-cli.js",
  ]);

  const same = parseSuccess(runCli([
    "plan", "--repo", fixture.repo, "--ref", functional, "--previous", functional,
  ], { env: fixture.gitEnv }));
  assert.equal(same.reason, "same_commit");
  assert.equal(same.release, false);

  const tree = runGit(fixture, ["rev-parse", `${documentation}^{tree}`]).stdout.trim();
  const sibling = runGit(fixture, ["commit-tree", tree, "-p", fixture.initial, "-m", "sibling"], {
    env: {
      GIT_AUTHOR_DATE: "2025-01-20T00:00:00Z",
      GIT_COMMITTER_DATE: "2025-01-20T00:00:00Z",
    },
  }).stdout.trim();
  const nonDescendant = parseSuccess(runCli([
    "plan", "--repo", fixture.repo, "--ref", functional, "--previous", sibling,
  ], { env: fixture.gitEnv }));
  assert.equal(nonDescendant.reason, "not_descendant");
  assert.equal(nonDescendant.release, false);
  assert.deepEqual(nonDescendant.functional, ["src/new.js", "src/project-cli.js"]);

  rmSync(join(fixture.repo, "src", "new.js"));
  const deleted = commitAll(fixture, "delete implementation");
  const deletion = parseSuccess(runCli([
    "plan", "--repo", fixture.repo, "--ref", deleted, "--previous", functional,
  ], { env: fixture.gitEnv }));
  assert.deepEqual(deletion.functional, ["src/new.js"]);
});

test("scripts/nightly.js alone is not functional, while other scripts are", (t) => {
  const fixture = initializeRepository(t);
  writeRepoFile(fixture, "scripts/nightly.js", "// changed only\n");
  writeRepoFile(fixture, "docs/note.md", "note\n");
  const excluded = commitAll(fixture, "maintain nightly implementation");
  const excludedPlan = parseSuccess(runCli([
    "plan", "--repo", fixture.repo, "--ref", excluded, "--previous", fixture.initial,
  ], { env: fixture.gitEnv }));
  assert.equal(excludedPlan.reason, "documentation_only");
  assert.deepEqual(excludedPlan.functional, []);

  writeRepoFile(fixture, "scripts/release-helper.js", "export {};\n");
  const included = commitAll(fixture, "add helper");
  const includedPlan = parseSuccess(runCli([
    "plan", "--repo", fixture.repo, "--ref", included, "--previous", excluded,
  ], { env: fixture.gitEnv }));
  assert.equal(includedPlan.reason, "functional");
  assert.deepEqual(includedPlan.functional, ["scripts/release-helper.js"]);
});

test("pack is reproducible, reads committed blobs, filters payloads, and extracts with GNU tar", (t) => {
  const fixture = initializeRepository(t);
  writeRepoFile(fixture, "src/executable.js", "#!/usr/bin/env node\n", 0o755);
  writeRepoFile(fixture, "docs/project.sqlite", "database must be excluded\n");
  writeRepoFile(fixture, "test/output.log", "log must be excluded\n");
  writeRepoFile(fixture, "AGENTS.md", "development only\n");
  const longPath = `docs/${"长".repeat(45)}/${"路".repeat(45)}/example.md`;
  writeRepoFile(fixture, longPath, "long UTF-8 path\n");
  const commit = commitAll(fixture, "feat: <unsafe> @team #123 | table");

  writeRepoFile(fixture, "SKILL.md", "DIRTY WORKTREE MUST NOT ENTER PACKAGE\n");
  writeRepoFile(fixture, "progress/plan.html", "DIRTY PLAN MUST NOT SHIP\n");
  rmSync(join(fixture.repo, "progress", "gantt.html"));
  writeRepoFile(fixture, ".pm/project.sqlite", "private\n");
  const outOne = join(fixture.root, "package-one");
  const outTwo = join(fixture.root, "package-two");
  const first = parseSuccess(runCli([
    "pack", "--repo", fixture.repo, "--ref", commit, "--out", outOne,
  ], { env: fixture.gitEnv, timeout: 90000 }));
  const second = parseSuccess(runCli([
    "pack", "--repo", fixture.repo, "--ref", commit, "--out", outTwo,
  ], { env: fixture.gitEnv, timeout: 90000 }));
  assert.deepEqual(first.assets, second.assets);
  assert.deepEqual(first.assets.map(({ name }) => name), [
    `pm-skill-${first.tag}.tar.gz`,
    "manifest.json",
    "NOTES.md",
    "plan.html",
    "gantt.html",
    "SHA256SUMS",
  ]);
  assert.deepEqual(fileDigests(outOne), fileDigests(outTwo));
  assert.deepEqual(readFileSync(join(outOne, "plan.html")), PLAN_HTML);
  assert.deepEqual(readFileSync(join(outOne, "gantt.html")), GANTT_HTML);
  const sumLines = readFileSync(join(outOne, "SHA256SUMS"), "utf8")
    .trimEnd()
    .split("\n");
  assert.deepEqual(sumLines.map((line) => line.slice(66)), [
    `pm-skill-${first.tag}.tar.gz`,
    "manifest.json",
    "NOTES.md",
    "plan.html",
    "gantt.html",
  ]);
  const sumCheck = runProgram("sha256sum", ["-c", "SHA256SUMS"], {
    cwd: outOne,
    env: fixture.gitEnv,
  });
  assert.equal(sumCheck.status, 0, sumCheck.stderr);

  const manifest = JSON.parse(readFileSync(join(outOne, "manifest.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest), ["contract", "version", "commit", "previous", "tag", "files"]);
  assert.equal(manifest.commit, commit);
  assert.equal(manifest.previous, null);
  assert.deepEqual(
    manifest.files.map(({ path }) => path),
    [...manifest.files.map(({ path }) => path)].sort((left, right) =>
      Buffer.compare(Buffer.from(left), Buffer.from(right))),
  );
  assert.ok(manifest.files.some(({ path, mode }) => path === "src/executable.js" && mode === "100755"));
  assert.ok(manifest.files.some(({ path }) => path === longPath));
  assert.equal(manifest.files.some(({ path }) => /(?:\.sqlite|\.log|AGENTS\.md)$/u.test(path)), false);
  assert.equal(existsSync(join(outOne, "SKILL.md")), false);

  const tarName = first.assets.find(({ name }) => name.endsWith(".tar.gz")).name;
  const gzip = readFileSync(join(outOne, tarName));
  assert.equal(gzip.readUInt32LE(4), 0);
  assert.equal(gzip[3], 0);
  assert.equal(gzip[9], 0xff);
  const extract = join(fixture.root, "extract");
  mkdirSync(extract);
  const tar = runProgram("tar", ["-xzf", join(outOne, tarName), "-C", extract], {
    env: fixture.gitEnv,
    timeout: 30000,
  });
  assert.equal(tar.status, 0, tar.stderr);
  assert.equal(readFileSync(join(extract, "pm-skill", "SKILL.md"), "utf8"), "# Synthetic entry\n");
  assert.equal(readFileSync(join(extract, "pm-skill", longPath), "utf8"), "long UTF-8 path\n");
  assert.notEqual(statSync(join(extract, "pm-skill", "src", "executable.js")).mode & 0o111, 0);
  assert.equal(existsSync(join(extract, "pm-skill", "docs", "project.sqlite")), false);

  const notes = readFileSync(join(outOne, "NOTES.md"), "utf8");
  assert.match(notes, /## 新功能（1）/u);
  assert.match(notes, /<unsafe> @team #123 \\| table/u);
  assert.match(notes, /\| 提交 \| 上一版 \| 改动文件数 \| 提交数 \|/u);
  assert.doesNotMatch(notes, /NIGHTLY-AUTHOR-MUST-NOT-LEAK|nightly-author@example\.invalid/u);
  assert.match(notes, /由提交标题自动生成，效果未另行核验。/u);
  assert.equal(parseSuccess(runCli(["verify", "--dir", outOne, "--commit", commit])).ok, true);
});

test("pack rejects unsafe output locations and invalid selected source without residue", (t) => {
  const fixture = initializeRepository(t);
  const existing = join(fixture.root, "existing");
  mkdirSync(existing);
  parseFailure(runCli([
    "pack", "--repo", fixture.repo, "--ref", fixture.initial, "--out", existing,
  ], { env: fixture.gitEnv }), "INVALID_ARGUMENT");
  parseFailure(runCli([
    "pack", "--repo", fixture.repo, "--ref", fixture.initial, "--out", join(fixture.repo, "generated"),
  ], { env: fixture.gitEnv }), "INVALID_ARGUMENT");
  assert.equal(existsSync(join(fixture.repo, "generated")), false);

  symlinkSync("project-cli.js", join(fixture.repo, "src", "linked.js"));
  const symlinkCommit = commitAll(fixture, "add selected symlink");
  const rejected = join(fixture.root, "rejected-symlink");
  parseFailure(runCli([
    "pack", "--repo", fixture.repo, "--ref", symlinkCommit, "--out", rejected,
  ], { env: fixture.gitEnv }), "INVALID_SOURCE");
  assert.equal(existsSync(rejected), false);

  rmSync(join(fixture.repo, "src", "linked.js"));
  rmSync(join(fixture.repo, "SKILL.md"));
  const missingCommit = commitAll(fixture, "remove required file");
  const missing = join(fixture.root, "rejected-missing");
  parseFailure(runCli([
    "pack", "--repo", fixture.repo, "--ref", missingCommit, "--out", missing,
  ], { env: fixture.gitEnv }), "INVALID_SOURCE");
  assert.equal(existsSync(missing), false);
});

test("pack rejects missing, non-regular, oversized, and wrongly marked release pages without output", (t) => {
  const cases = [
    {
      label: "missing plan",
      change(fixture) { rmSync(join(fixture.repo, "progress", "plan.html")); },
      message: "the package source is missing progress/plan.html",
    },
    {
      label: "missing gantt",
      change(fixture) { rmSync(join(fixture.repo, "progress", "gantt.html")); },
      message: "the package source is missing progress/gantt.html",
    },
    {
      label: "plan symlink",
      change(fixture) {
        rmSync(join(fixture.repo, "progress", "plan.html"));
        symlinkSync("gantt.html", join(fixture.repo, "progress", "plan.html"));
      },
      message: "progress/plan.html is not a regular file",
    },
    {
      label: "wrong plan marker",
      change(fixture) { writeRepoFile(fixture, "progress/plan.html", "<!doctype html>\nwrong\n"); },
      message: "progress/plan.html is not a pm-skill plan page",
    },
    {
      label: "gantt page as plan",
      change(fixture) { writeRepoFile(fixture, "progress/plan.html", GANTT_HTML); },
      message: "progress/plan.html is not a pm-skill plan page",
    },
    {
      label: "oversized gantt",
      change(fixture) {
        writeRepoFile(
          fixture,
          "progress/gantt.html",
          Buffer.concat([GANTT_HTML, Buffer.alloc(16 * 1024 * 1024, 0x20)]),
        );
      },
      message: "progress/gantt.html is too large",
    },
    {
      label: "plan beyond the Git read buffer",
      change(fixture) {
        const page = join(fixture.repo, "progress", "plan.html");
        writeFileSync(page, PLAN_HTML);
        truncateSync(page, 257 * 1024 * 1024);
      },
      message: "progress/plan.html is too large",
    },
  ];
  for (const entry of cases) {
    const fixture = initializeRepository(t);
    entry.change(fixture);
    const commit = commitAll(fixture, entry.label);
    const out = join(fixture.root, `rejected-${entry.label.replaceAll(" ", "-")}`);
    const error = parseFailure(runCli([
      "pack", "--repo", fixture.repo, "--ref", commit, "--out", out,
    ], { env: fixture.gitEnv }), "INVALID_SOURCE");
    assert.equal(error.message, entry.message);
    assert.equal(existsSync(out), false);
  }
});

test("verify is read-only and rejects commit mismatch, missing, extra, hard-linked, and internally inconsistent assets", (t) => {
  const fixture = initializeRepository(t);
  const out = join(fixture.root, "valid");
  const packed = parseSuccess(runCli([
    "pack", "--repo", fixture.repo, "--ref", fixture.initial, "--out", out,
  ], { env: fixture.gitEnv }));
  const before = fileDigests(out);
  const verified = parseSuccess(runCli([
    "verify", "--dir", out, "--commit", fixture.initial,
  ]));
  assert.equal(verified.ok, true);
  assert.deepEqual(fileDigests(out), before);
  parseFailure(runCli([
    "verify", "--dir", out, "--commit", "f".repeat(40),
  ]), "INVALID_PACKAGE");

  const extra = join(fixture.root, "extra");
  cpSync(out, extra, { recursive: true });
  writeFileSync(join(extra, "unexpected.txt"), "extra\n");
  parseFailure(runCli(["verify", "--dir", extra]), "INVALID_PACKAGE");

  const missing = join(fixture.root, "missing");
  cpSync(out, missing, { recursive: true });
  rmSync(join(missing, "NOTES.md"));
  parseFailure(runCli(["verify", "--dir", missing]), "INVALID_PACKAGE");

  const tamperedPlan = join(fixture.root, "tampered-plan");
  cpSync(out, tamperedPlan, { recursive: true });
  writeFileSync(join(tamperedPlan, "plan.html"), "tampered\n");
  parseFailure(runCli(["verify", "--dir", tamperedPlan]), "INVALID_PACKAGE");

  const missingGantt = join(fixture.root, "missing-gantt");
  cpSync(out, missingGantt, { recursive: true });
  rmSync(join(missingGantt, "gantt.html"));
  const missingGanttError = parseFailure(
    runCli(["verify", "--dir", missingGantt]),
    "INVALID_PACKAGE",
  );
  assert.equal(missingGanttError.message, "package assets are missing or excessive");

  const invalidMarker = join(fixture.root, "invalid-marker");
  cpSync(out, invalidMarker, { recursive: true });
  writeFileSync(join(invalidMarker, "plan.html"), GANTT_HTML);
  rewriteSums(invalidMarker);
  const markerError = parseFailure(
    runCli(["verify", "--dir", invalidMarker]),
    "INVALID_PACKAGE",
  );
  assert.equal(markerError.message, "progress/plan.html is not a pm-skill plan page");

  const inconsistent = join(fixture.root, "inconsistent");
  cpSync(out, inconsistent, { recursive: true });
  const manifestPath = join(inconsistent, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.files[0].mode = manifest.files[0].mode === "100644" ? "100755" : "100644";
  writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
  rewriteSums(inconsistent);
  parseFailure(runCli(["verify", "--dir", inconsistent]), "INVALID_PACKAGE");

  const hardLinked = join(fixture.root, "hard-linked");
  cpSync(out, hardLinked, { recursive: true });
  const originalNotes = join(hardLinked, "original-notes");
  const notesPath = join(hardLinked, "NOTES.md");
  rmSync(notesPath);
  writeFileSync(originalNotes, readFileSync(join(out, "NOTES.md")));
  linkSync(originalNotes, notesPath);
  parseFailure(runCli(["verify", "--dir", hardLinked]), "INVALID_PACKAGE");
  assert.equal(packed.assets.length, 6);
});

test("NOTES lists every commit without leaking authors", (t) => {
  const fixture = initializeRepository(t);
  let previous = fixture.initial;
  for (let index = 0; index < 103; index += 1) {
    writeRepoFile(fixture, "docs/history.md", `${index}\n`);
    previous = commitAll(
      fixture,
      `history ${index} @nobody #${index}`,
      `2025-02-${String((index % 27) + 1).padStart(2, "0")}T00:00:00Z`,
    );
  }
  const out = join(fixture.root, "history-package");
  parseSuccess(runCli([
    "pack", "--repo", fixture.repo, "--ref", previous, "--out", out,
  ], { env: fixture.gitEnv, timeout: 120000 }));
  const notes = readFileSync(join(out, "NOTES.md"), "utf8");
  assert.equal((notes.match(/history \d+ @nobody #\d+/gu) ?? []).length, 103);
  assert.match(notes, /## 其它（104）/u);
  assert.doesNotMatch(notes, /省略/u);
  assert.doesNotMatch(notes, /NIGHTLY-AUTHOR-MUST-NOT-LEAK|nightly-author@example\.invalid/u);
});

test("workflow has pinned actions, isolated test credentials, required groups, and expression-free run blocks", () => {
  const text = readFileSync(WORKFLOW, "utf8");
  assert.match(text, /cron: "23 17 \* \* \*"/u);
  assert.match(text, /dry_run:[\s\S]*type: boolean[\s\S]*default: true/u);
  assert.match(text, /^permissions: \{\}$/mu);
  assert.match(text, /group: pm-skill-nightly[\s\S]*cancel-in-progress: false/u);
  assert.equal((text.match(/runs-on: ubuntu-24\.04/gu) ?? []).length, 2);
  assert.equal((text.match(/timeout-minutes: 15/gu) ?? []).length, 2);
  assert.equal((text.match(/actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1/gu) ?? []).length, 2);
  assert.equal((text.match(/actions\/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce/gu) ?? []).length, 2);
  assert.equal((text.match(/persist-credentials: false/gu) ?? []).length, 2);
  assert.equal((text.match(/node-version: 22\.13\.0/gu) ?? []).length, 2);
  assert.doesNotMatch(text, /cache:/u);
  const actions = [...text.matchAll(/^\s*uses:\s*(\S+)/gmu)].map((match) => match[1]);
  assert.ok(actions.every((value) => value.startsWith("actions/checkout@") || value.startsWith("actions/setup-node@")));
  for (const command of [
    "npm test",
    "npm run test:entrypoints",
    "test/evolved/*.test.js",
    "test/html-view.test.js",
    "test/repo-view.test.js",
    "test/backup.test.js",
    "test/install*.test.js",
    "test/er-*.test.js",
  ]) assert.ok(text.includes(command), command);
  const testStep = workflowStep(text, "Run repository tests");
  const planStep = workflowStep(text, "Plan and package");
  assert.doesNotMatch(testStep, /\bGH_TOKEN\b|secrets\.GITHUB_TOKEN/u);
  assert.match(planStep, /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/u);
  assert.ok(text.indexOf("- name: Plan and package") > text.indexOf("- name: Run repository tests"));
  assert.match(text, /gh release create[\s\S]*--draft[\s\S]*--prerelease[\s\S]*--target/u);
  assert.match(text, /gh release download/u);
  const createBlock = text.slice(
    text.indexOf("gh release create"),
    text.indexOf("download_dir=", text.indexOf("gh release create")),
  );
  const notesAsset = createBlock.indexOf('"$package_dir/NOTES.md"');
  const planAsset = createBlock.indexOf('"$package_dir/plan.html"');
  const ganttAsset = createBlock.indexOf('"$package_dir/gantt.html"');
  const sumsAsset = createBlock.indexOf('"$package_dir/SHA256SUMS"');
  assert.ok(notesAsset < planAsset && planAsset < ganttAsset && ganttAsset < sumsAsset);
  assert.match(text, /cmp -- "\$package_dir\/plan\.html" "\$download_dir\/plan\.html"/u);
  assert.match(text, /cmp -- "\$package_dir\/gantt\.html" "\$download_dir\/gantt\.html"/u);
  assert.match(text, /gh release edit[\s\S]*--draft=false[\s\S]*--latest=false/u);
  assert.match(text, /gh api "repos\/\$REPOSITORY\/releases\/tags\/\$NIGHTLY_TAG"/u);
  assert.match(text, /gh api "repos\/\$REPOSITORY\/releases\/latest"/u);
  assert.doesNotMatch(text, /gh release view|\bisLatest\b/u);
  const blocks = workflowRunBlocks(text);
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks.map(({ name }) => name), [
    "Run repository tests",
    "Plan and package",
    "Rebuild, publish draft, and verify download",
  ]);
  for (const { script } of blocks) {
    assert.match(script, /^set -euo pipefail\n/u);
    assert.doesNotMatch(script, /\$\{\{/u);
  }
});

function installFakeGh(root) {
  const bin = join(root, "fake-bin");
  const state = join(root, "fake-gh-state");
  mkdirSync(bin);
  mkdirSync(state);
  const script = join(bin, "gh");
  writeFileSync(script, `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
const root = process.env.FAKE_GH_STATE;
const repository = process.env.REPOSITORY;
const fail = (message, status = 2) => {
  process.stderr.write(message + "\\n");
  process.exit(status);
};
if (!root || !repository) fail("fake gh requires state and repository");
const statePath = path.join(root, "state.json");
const logPath = path.join(root, "calls.jsonl");
fs.appendFileSync(logPath, JSON.stringify(args) + "\\n");
const readState = () => fs.existsSync(statePath)
  ? JSON.parse(fs.readFileSync(statePath, "utf8"))
  : null;
const writeState = (value) => fs.writeFileSync(
  statePath,
  JSON.stringify(value, null, 2) + "\\n",
);
const output = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const notFound = () => fail("gh: Not Found (HTTP 404)", 1);
const releaseObject = (current) => ({
  tag_name: current.tag,
  draft: current.draft,
  prerelease: current.prerelease,
  assets: current.assets,
});
const parseReleaseOptions = (start, valueOptions, flagOptions) => {
  const values = new Map();
  const flags = new Set();
  const positionals = [];
  for (let index = start; index < args.length; index += 1) {
    const value = args[index];
    if (valueOptions.has(value)) {
      if (values.has(value)) fail("duplicate fake gh option: " + value);
      const optionValue = args[index + 1];
      if (optionValue === undefined || optionValue.startsWith("--")) {
        fail("missing fake gh option value: " + value);
      }
      values.set(value, optionValue);
      index += 1;
    } else if (flagOptions.has(value)) {
      if (flags.has(value)) fail("duplicate fake gh flag: " + value);
      flags.add(value);
    } else if (value.startsWith("--")) {
      fail("unknown fake gh option: " + value);
    } else {
      positionals.push(value);
    }
  }
  return { values, flags, positionals };
};

if (args[0] === "api") {
  let endpoint = null;
  let paginate = false;
  let slurp = false;
  for (const value of args.slice(1)) {
    if (value === "--paginate") {
      if (paginate) fail("duplicate fake gh option: --paginate");
      paginate = true;
    } else if (value === "--slurp") {
      if (slurp) fail("duplicate fake gh option: --slurp");
      slurp = true;
    } else if (value.startsWith("--")) {
      fail("unknown fake gh option: " + value);
    } else if (endpoint !== null) {
      fail("unexpected fake gh api argument: " + value);
    } else {
      endpoint = value;
    }
  }
  if (endpoint === null) fail("fake gh api endpoint is missing");
  const current = readState();
  const prefix = "repos/" + repository;
  if (endpoint === prefix + "/releases?per_page=100") {
    if (!paginate || !slurp) fail("release listing requires pagination and slurp");
    const releases = current
      ? [{
          tag_name: current.tag,
          draft: current.draft,
          published_at: current.draft ? null : "2025-03-01T00:00:00Z",
        }]
      : [];
    output([releases]);
  } else if (endpoint === prefix + "/git/matching-refs/tags/nightly-") {
    if (!paginate || !slurp) fail("tag listing requires pagination and slurp");
    output([current ? [{ ref: "refs/tags/" + current.tag }] : []]);
  } else if (endpoint.startsWith(prefix + "/releases/tags/")) {
    if (paginate || slurp) fail("release readback does not accept pagination options");
    const tag = endpoint.slice((prefix + "/releases/tags/").length);
    if (current === null || current.tag !== tag) notFound();
    output(releaseObject(current));
  } else if (endpoint === prefix + "/releases/latest") {
    if (paginate || slurp) fail("latest release readback does not accept pagination options");
    if (process.env.FAKE_GH_LATEST_ERROR) {
      fail(
        "gh: synthetic latest failure (HTTP " +
          process.env.FAKE_GH_LATEST_ERROR +
          ")",
        1,
      );
    }
    if (current === null || current.latest !== true) notFound();
    output(releaseObject(current));
  } else if (endpoint.startsWith(prefix + "/commits/")) {
    if (paginate || slurp) fail("commit readback does not accept pagination options");
    const ref = endpoint.slice((prefix + "/commits/").length);
    if (current === null || ref !== current.tag) notFound();
    output({ sha: process.env.FAKE_GH_EXPECTED_SHA });
  } else {
    fail("unsupported fake gh api endpoint: " + endpoint);
  }
} else if (args[0] === "release" && args[1] === "create") {
  const tag = args[2];
  if (!tag || tag.startsWith("--")) fail("fake gh release create tag is missing");
  const parsed = parseReleaseOptions(
    3,
    new Set(["--repo", "--target", "--title", "--notes-file"]),
    new Set(["--draft", "--prerelease"]),
  );
  for (const option of ["--repo", "--target", "--title", "--notes-file"]) {
    if (!parsed.values.has(option)) fail("missing fake gh option: " + option);
  }
  if (
    parsed.values.size !== 4 ||
    parsed.values.get("--repo") !== repository ||
    parsed.flags.size !== 2 ||
    !parsed.flags.has("--draft") ||
    !parsed.flags.has("--prerelease") ||
    parsed.positionals.length !== 6
  ) fail("invalid fake gh release create arguments");
  for (const source of parsed.positionals) {
    if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
      fail("fake gh release asset is not a file");
    }
  }
  const assetDir = path.join(root, "assets");
  fs.mkdirSync(assetDir);
  const metadata = parsed.positionals.map((source) => {
    const name = path.basename(source);
    fs.copyFileSync(source, path.join(assetDir, name));
    return { name, size: fs.statSync(source).size };
  });
  writeState({ tag, draft: true, prerelease: true, latest: false, assets: metadata });
} else if (args[0] === "release" && args[1] === "download") {
  const tag = args[2];
  const parsed = parseReleaseOptions(
    3,
    new Set(["--repo", "--dir"]),
    new Set(),
  );
  const current = readState();
  if (
    current === null ||
    tag !== current.tag ||
    parsed.values.size !== 2 ||
    parsed.values.get("--repo") !== repository ||
    !parsed.values.has("--dir") ||
    parsed.flags.size !== 0 ||
    parsed.positionals.length !== 0
  ) fail("invalid fake gh release download arguments");
  const directory = parsed.values.get("--dir");
  for (const name of fs.readdirSync(path.join(root, "assets"))) {
    fs.copyFileSync(path.join(root, "assets", name), path.join(directory, name));
  }
} else if (args[0] === "release" && args[1] === "edit") {
  const tag = args[2];
  const parsed = parseReleaseOptions(
    3,
    new Set(["--repo"]),
    new Set(["--draft=false", "--prerelease", "--latest=false"]),
  );
  const current = readState();
  if (
    current === null ||
    tag !== current.tag ||
    parsed.values.size !== 1 ||
    parsed.values.get("--repo") !== repository ||
    parsed.flags.size !== 3 ||
    !parsed.flags.has("--draft=false") ||
    !parsed.flags.has("--prerelease") ||
    !parsed.flags.has("--latest=false") ||
    parsed.positionals.length !== 0
  ) fail("invalid fake gh release edit arguments");
  current.draft = false;
  current.prerelease = true;
  current.latest = false;
  writeState(current);
} else if (args[0] === "release" && args[1] === "view") {
  const tag = args[2];
  const parsed = parseReleaseOptions(
    3,
    new Set(["--repo", "--json"]),
    new Set(),
  );
  if (
    parsed.values.size !== 2 ||
    parsed.values.get("--repo") !== repository ||
    !parsed.values.has("--json") ||
    parsed.flags.size !== 0 ||
    parsed.positionals.length !== 0
  ) fail("invalid fake gh release view arguments");
  const allowed = new Set([
    "assets",
    "isDraft",
    "isPrerelease",
    "tagName",
    "targetCommitish",
  ]);
  const fields = parsed.values.get("--json").split(",");
  for (const field of fields) {
    if (!allowed.has(field)) fail("unknown fake gh JSON field: " + field);
  }
  const current = readState();
  if (current === null || tag !== current.tag) notFound();
  const values = {
    assets: current.assets,
    isDraft: current.draft,
    isPrerelease: current.prerelease,
    tagName: current.tag,
    targetCommitish: process.env.FAKE_GH_EXPECTED_SHA,
  };
  output(Object.fromEntries(fields.map((field) => [field, values[field]])));
} else {
  fail("unsupported fake gh command: " + args.join(" "));
}
`);
  chmodSync(script, 0o755);
  return { bin, state };
}

function installWorkflowTests(
  fixture,
  { includeInstall = true, includeEr = true } = {},
) {
  const packageValue = {
    name: "nightly-workflow-fixture",
    private: true,
    type: "module",
    scripts: {
      test: "node --test test/smoke.test.js",
      "test:entrypoints": "node --test test/smoke.test.js",
    },
  };
  writeRepoFile(fixture, "package.json", `${JSON.stringify(packageValue)}\n`);
  const source = [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'test("synthetic workflow test has no release token", () => {',
    '  assert.equal(process.env.GH_TOKEN, undefined);',
    '  assert.equal(process.env.GITHUB_TOKEN, undefined);',
    '});',
    "",
  ].join("\n");
  const paths = [
    "test/smoke.test.js",
    "test/evolved/synthetic.test.js",
    "test/html-view.test.js",
    "test/html-view-acceptance.test.js",
    "test/html-cli-acceptance.test.js",
    "test/repo-view.test.js",
    "test/repo-view-acceptance.test.js",
    "test/repo-cli-acceptance.test.js",
    "test/backup.test.js",
    "test/backup-acceptance.test.js",
  ];
  if (includeInstall) paths.push("test/install-synthetic.test.js");
  if (includeEr) paths.push("test/er-synthetic.test.js");
  for (const path of paths) writeRepoFile(fixture, path, source);
  return commitAll(fixture, "functional workflow fixture", "2025-03-04T05:06:07Z");
}

function parseGithubOutput(path) {
  const result = {};
  for (const line of readFileSync(path, "utf8").trim().split("\n")) {
    const separator = line.indexOf("=");
    result[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return result;
}

test("fake gh rejects unknown commands, options, and unsupported JSON fields", (t) => {
  const root = temporaryRoot(t, "pm-nightly-fake-gh-");
  const home = join(root, "home");
  mkdirSync(home);
  const fake = installFakeGh(root);
  const environment = {
    ...isolatedGitEnvironment(home),
    FAKE_GH_STATE: fake.state,
    FAKE_GH_EXPECTED_SHA: "a".repeat(40),
    REPOSITORY: "synthetic/nightly",
  };
  const cases = [
    ["unknown"],
    ["api", "--unknown", "repos/synthetic/nightly/releases/latest"],
    [
      "release", "download", "nightly-20250304-aaaaaaaaaaaa",
      "--repo", "synthetic/nightly", "--dir", root, "--force",
    ],
    [
      "release", "view", "nightly-20250304-aaaaaaaaaaaa",
      "--repo", "synthetic/nightly", "--json", "tagName,isLatest",
    ],
  ];
  for (const args of cases) {
    const result = runProgram(join(fake.bin, "gh"), args, { env: environment });
    assert.equal(result.status, 2, `${args.join(" ")}\n${result.stderr}`);
    assert.notEqual(result.stderr, "");
  }
});

test("workflow test step fails when either required install or ER test group is absent", { timeout: 180000 }, (t) => {
  const testScript = workflowRunBlocks(readFileSync(WORKFLOW, "utf8"))[0].script;
  for (const options of [
    { includeInstall: false, includeEr: true },
    { includeInstall: true, includeEr: false },
  ]) {
    const fixture = initializeRepository(t, { copyNightly: true });
    installWorkflowTests(fixture, options);
    const result = runProgram("bash", ["-c", testScript], {
      cwd: fixture.repo,
      env: fixture.gitEnv,
      timeout: 120000,
    });
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  }
});

test("all workflow run blocks execute locally and API readback accepts a missing latest release", { timeout: 180000 }, (t) => {
  const fixture = initializeRepository(t, { copyNightly: true });
  const sha = installWorkflowTests(fixture);
  const fake = installFakeGh(fixture.root);
  const runnerTemp = join(fixture.root, "runner-temp");
  mkdirSync(runnerTemp);
  const githubOutput = join(fixture.root, "github-output");
  writeFileSync(githubOutput, "");
  const blocks = workflowRunBlocks(readFileSync(WORKFLOW, "utf8"));
  assert.equal(blocks.length, 3);
  const commonEnvironment = {
    ...fixture.gitEnv,
    PATH: `${fake.bin}:${process.env.PATH}`,
    REPOSITORY: "synthetic/nightly",
    GITHUB_WORKSPACE: fixture.repo,
    RUNNER_TEMP: runnerTemp,
    FAKE_GH_STATE: fake.state,
    FAKE_GH_EXPECTED_SHA: sha,
  };
  const repositoryTests = runProgram("bash", ["-c", blocks[0].script], {
    cwd: fixture.repo,
    env: commonEnvironment,
    timeout: 120000,
  });
  assert.equal(
    repositoryTests.status,
    0,
    `${repositoryTests.stdout}\n${repositoryTests.stderr}`,
  );

  const prepare = runProgram("bash", ["-c", blocks[1].script], {
    cwd: fixture.repo,
    env: {
      ...commonEnvironment,
      GH_TOKEN: "SYNTHETIC_TOKEN_ONLY",
      NIGHTLY_SHA: sha,
      NIGHTLY_EVENT: "workflow_dispatch",
      NIGHTLY_INPUT_DRY_RUN: "false",
      GITHUB_OUTPUT: githubOutput,
    },
    timeout: 120000,
  });
  assert.equal(prepare.status, 0, `${prepare.stdout}\n${prepare.stderr}`);
  const outputs = parseGithubOutput(githubOutput);
  assert.equal(outputs.release, "true");
  assert.equal(outputs.dry_run, "false");
  assert.equal(outputs.commit, sha);
  assert.match(outputs.tag, /^nightly-20250304-[0-9a-f]{12}$/u);
  assert.match(outputs.sums_sha256, /^[0-9a-f]{64}$/u);

  const publish = runProgram("bash", ["-c", blocks[2].script], {
    cwd: fixture.repo,
    env: {
      ...commonEnvironment,
      GH_TOKEN: "SYNTHETIC_TOKEN_ONLY",
      NIGHTLY_SHA: outputs.commit,
      NIGHTLY_PREVIOUS: outputs.previous,
      NIGHTLY_TAG: outputs.tag,
      EXPECTED_SUMS_SHA256: outputs.sums_sha256,
    },
    timeout: 120000,
  });
  assert.equal(publish.status, 0, `${publish.stdout}\n${publish.stderr}`);
  const state = JSON.parse(readFileSync(join(fake.state, "state.json"), "utf8"));
  assert.deepEqual(
    { draft: state.draft, prerelease: state.prerelease, latest: state.latest },
    { draft: false, prerelease: true, latest: false },
  );
  assert.deepEqual(state.assets.map(({ name }) => name).sort(), [
    "NOTES.md",
    "SHA256SUMS",
    "gantt.html",
    "manifest.json",
    "plan.html",
    `pm-skill-${outputs.tag}.tar.gz`,
  ]);
  const calls = readFileSync(join(fake.state, "calls.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(calls.some((args) => args[0] === "release" && args[1] === "create" && args.includes("--draft")));
  assert.ok(calls.some((args) => args[0] === "release" && args[1] === "download"));
  assert.ok(calls.some((args) => args[0] === "release" && args[1] === "edit" && args.includes("--draft=false")));
  assert.ok(calls.some((args) => args[0] === "api" && args.includes(`repos/synthetic/nightly/releases/tags/${outputs.tag}`)));
  assert.ok(calls.some((args) => args[0] === "api" && args.includes("repos/synthetic/nightly/releases/latest")));
  assert.equal(calls.some((args) => args[0] === "release" && args[1] === "view"), false);
});

test("publication fails when the latest-release API has a non-404 error", { timeout: 180000 }, (t) => {
  const fixture = initializeRepository(t, { copyNightly: true });
  const sha = installWorkflowTests(fixture);
  const fake = installFakeGh(fixture.root);
  const runnerTemp = join(fixture.root, "latest-error-temp");
  mkdirSync(runnerTemp);
  const githubOutput = join(fixture.root, "latest-error-output");
  writeFileSync(githubOutput, "");
  const blocks = workflowRunBlocks(readFileSync(WORKFLOW, "utf8"));
  const commonEnvironment = {
    ...fixture.gitEnv,
    PATH: `${fake.bin}:${process.env.PATH}`,
    GH_TOKEN: "SYNTHETIC_TOKEN_ONLY",
    REPOSITORY: "synthetic/nightly",
    GITHUB_WORKSPACE: fixture.repo,
    RUNNER_TEMP: runnerTemp,
    FAKE_GH_STATE: fake.state,
    FAKE_GH_EXPECTED_SHA: sha,
  };
  const prepare = runProgram("bash", ["-c", blocks[1].script], {
    cwd: fixture.repo,
    env: {
      ...commonEnvironment,
      NIGHTLY_SHA: sha,
      NIGHTLY_EVENT: "workflow_dispatch",
      NIGHTLY_INPUT_DRY_RUN: "false",
      GITHUB_OUTPUT: githubOutput,
    },
    timeout: 120000,
  });
  assert.equal(prepare.status, 0, `${prepare.stdout}\n${prepare.stderr}`);
  const outputs = parseGithubOutput(githubOutput);
  const publish = runProgram("bash", ["-c", blocks[2].script], {
    cwd: fixture.repo,
    env: {
      ...commonEnvironment,
      FAKE_GH_LATEST_ERROR: "500",
      NIGHTLY_SHA: outputs.commit,
      NIGHTLY_PREVIOUS: outputs.previous,
      NIGHTLY_TAG: outputs.tag,
      EXPECTED_SUMS_SHA256: outputs.sums_sha256,
    },
    timeout: 120000,
  });
  assert.notEqual(publish.status, 0);
  assert.match(publish.stderr, /latest release query failed/u);
});

test("dry-run packages and verifies a documentation-only descendant without starting publication", { timeout: 180000 }, (t) => {
  const fixture = initializeRepository(t, { copyNightly: true });
  const released = installWorkflowTests(fixture);
  const releasedTag = `nightly-20250304-${released.slice(0, 12)}`;
  runGit(fixture, ["tag", releasedTag, released]);
  writeRepoFile(fixture, "docs/dry-run-only.md", "documentation-only change\n");
  const head = commitAll(fixture, "document dry-run behavior", "2025-03-05T05:06:07Z");
  const fake = installFakeGh(fixture.root);
  writeFileSync(join(fake.state, "state.json"), `${JSON.stringify({
    tag: releasedTag,
    draft: false,
    prerelease: true,
    latest: false,
    assets: [],
  }, null, 2)}\n`);
  const runnerTemp = join(fixture.root, "dry-run-temp");
  mkdirSync(runnerTemp);
  const githubOutput = join(fixture.root, "dry-run-output");
  writeFileSync(githubOutput, "");
  const blocks = workflowRunBlocks(readFileSync(WORKFLOW, "utf8"));
  const commonEnvironment = {
    ...fixture.gitEnv,
    PATH: `${fake.bin}:${process.env.PATH}`,
    REPOSITORY: "synthetic/nightly",
    GITHUB_WORKSPACE: fixture.repo,
    RUNNER_TEMP: runnerTemp,
    FAKE_GH_STATE: fake.state,
    FAKE_GH_EXPECTED_SHA: head,
  };
  const repositoryTests = runProgram("bash", ["-c", blocks[0].script], {
    cwd: fixture.repo,
    env: commonEnvironment,
    timeout: 120000,
  });
  assert.equal(
    repositoryTests.status,
    0,
    `${repositoryTests.stdout}\n${repositoryTests.stderr}`,
  );
  const result = runProgram("bash", ["-c", blocks[1].script], {
    cwd: fixture.repo,
    env: {
      ...commonEnvironment,
      GH_TOKEN: "SYNTHETIC_TOKEN_ONLY",
      NIGHTLY_SHA: head,
      NIGHTLY_EVENT: "workflow_dispatch",
      NIGHTLY_INPUT_DRY_RUN: "true",
      GITHUB_OUTPUT: githubOutput,
    },
    timeout: 120000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const outputs = parseGithubOutput(githubOutput);
  assert.equal(outputs.release, "false");
  assert.equal(outputs.dry_run, "true");
  assert.equal(outputs.previous, released);
  assert.match(outputs.sums_sha256, /^[0-9a-f]{64}$/u);
  assert.equal(existsSync(join(runnerTemp, "nightly-prepare-package", "SHA256SUMS")), true);
  const calls = readFileSync(join(fake.state, "calls.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(calls.some((args) => args[0] === "release" && args[1] === "create"), false);
});
