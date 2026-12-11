import assert from "node:assert/strict";
import { NON_UTF8_SKIP, assertPosixMode } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";

const POSIX_GIT_FIXTURE_SKIP = process.platform === "win32" ? "fsmonitor fixture is a POSIX shell script" : false;

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const htmlCliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
const REPO_MARKER = "<!-- pm-skill:repo-html v1 -->";
const PLAN_MARKER = "<!-- pm-skill:plan-html v1 -->";

function temporaryDirectory(t, prefix = "pm-repo-cli-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function isolatedGitEnvironment(home, extra = {}) {
  const globalConfig = join(home, "gitconfig");
  if (!existsSync(globalConfig)) writeFileSync(globalConfig, "");
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    LC_ALL: "C",
    LANG: "C",
    ...extra,
  };
}

function runGit(fixture, args, options = {}) {
  const result = spawnSync("git", ["-C", fixture.repo, ...args], {
    env: { ...fixture.gitEnv, ...(options.env ?? {}) },
    encoding: options.binary ? null : "utf8",
    input: options.input,
    timeout: options.timeout ?? 30000,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(
    result.status,
    options.status ?? 0,
    options.binary ? result.stderr?.toString("utf8") : result.stderr,
  );
  return result;
}

function runGitProgram(args, options = {}) {
  const result = spawnSync("git", args, {
    cwd: options.cwd,
    env: options.env,
    encoding: options.binary ? null : "utf8",
    input: options.input,
    timeout: options.timeout ?? 30000,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  if (Object.hasOwn(options, "status")) {
    assert.equal(result.status, options.status, options.binary ? result.stderr?.toString("utf8") : result.stderr);
  }
  return result;
}

function initializeRepository(t, name = "repository") {
  const root = temporaryDirectory(t);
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
  runGit(fixture, ["init", "-q"]);
  runGit(fixture, ["config", "user.name", "CLI-AUTHOR-MUST-NOT-LEAK"]);
  runGit(fixture, ["config", "user.email", "cli-author@example.invalid"]);
  runGit(fixture, ["config", "core.quotepath", "true"]);
  return fixture;
}

function writeRepoFile(fixture, path, value) {
  const target = join(fixture.repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, value);
  return target;
}

function commitAll(fixture, message) {
  fixture.commitNumber += 1;
  runGit(fixture, ["add", "-A"]);
  const day = String(fixture.commitNumber).padStart(2, "0");
  runGit(fixture, ["commit", "-q", "-m", message], {
    env: {
      GIT_AUTHOR_DATE: `2002-02-${day}T00:00:00Z`,
      GIT_COMMITTER_DATE: `2002-02-${day}T00:00:00Z`,
    },
  });
  return runGit(fixture, ["rev-parse", "HEAD"]).stdout.trim();
}

function splitNul(buffer) {
  const values = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) continue;
    values.push(buffer.subarray(start, index));
    start = index + 1;
  }
  assert.equal(start, buffer.length, "Git -z output did not end in NUL");
  return values;
}

function decodePathBytes(bytes) {
  let output = "";
  for (let index = 0; index < bytes.length;) {
    const first = bytes[index];
    if (first <= 0x7f) {
      output += String.fromCharCode(first);
      index += 1;
      continue;
    }
    let length = 0;
    if (first >= 0xc2 && first <= 0xdf) length = 2;
    else if (first >= 0xe0 && first <= 0xef) length = 3;
    else if (first >= 0xf0 && first <= 0xf4) length = 4;
    let valid = length > 0 && index + length <= bytes.length;
    if (valid) {
      for (let offset = 1; offset < length; offset += 1) {
        if (bytes[index + offset] < 0x80 || bytes[index + offset] > 0xbf) valid = false;
      }
    }
    if (valid && length === 3) {
      const second = bytes[index + 1];
      if ((first === 0xe0 && second < 0xa0) || (first === 0xed && second > 0x9f)) valid = false;
    }
    if (valid && length === 4) {
      const second = bytes[index + 1];
      if ((first === 0xf0 && second < 0x90) || (first === 0xf4 && second > 0x8f)) valid = false;
    }
    if (valid) {
      output += bytes.subarray(index, index + length).toString("utf8");
      index += length;
    } else {
      output += `\\x${first.toString(16).padStart(2, "0").toUpperCase()}`;
      index += 1;
    }
  }
  return output;
}

function readGitTree(fixture, ref = "HEAD") {
  const records = splitNul(runGit(fixture, ["ls-tree", "-rz", "--long", ref], { binary: true }).stdout);
  return records.map((record) => {
    const tab = record.indexOf(0x09);
    assert.ok(tab > 0);
    const header = record.subarray(0, tab).toString("ascii");
    const match = /^(\d{6}) ([a-z]+) ([0-9a-f]+)\s+(-|\d+)$/u.exec(header);
    assert.ok(match, header);
    const pathBytes = record.subarray(tab + 1);
    return {
      mode: match[1],
      type: match[2],
      object: match[3],
      size: match[4] === "-" ? null : Number(match[4]),
      pathBytes,
      path: decodePathBytes(pathBytes),
    };
  });
}

function readGitStatus(fixture) {
  const fields = splitNul(runGit(
    fixture,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { binary: true },
  ).stdout);
  const records = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    assert.ok(field.length >= 4);
    const status = field.subarray(0, 2).toString("ascii");
    assert.equal(field[2], 0x20);
    const pathBytes = field.subarray(3);
    let fromBytes = null;
    if (status[0] === "R" || status[0] === "C") {
      index += 1;
      fromBytes = fields[index];
    }
    records.push({
      status,
      pathBytes,
      path: decodePathBytes(pathBytes),
      fromBytes,
      from: fromBytes === null ? null : decodePathBytes(fromBytes),
    });
  }
  return records;
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [htmlCliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 30000,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function assertFailure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error).sort(), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function assertSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseSingleJsonLine(result.stdout);
  assert.deepEqual(Object.keys(payload).sort(), [
    "bytes",
    "commit",
    "excluded",
    "files",
    "gitIgnored",
    "out",
    "worktree",
  ]);
  return payload;
}

function mode(path) {
  return statSync(path).mode & 0o777;
}

function assertMarkerInFirst512(path, marker = REPO_MARKER) {
  const prefix = readFileSync(path).subarray(0, 512).toString("utf8");
  assert.ok(prefix.includes(marker));
}

function captureTree(root) {
  const captured = [];
  const visit = (directory) => {
    const entries = readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const name = relative(root, path).split("\\").join("/");
      const stat = lstatSync(path);
      if (entry.isDirectory()) {
        captured.push([name, "directory", stat.mode & 0o777]);
        visit(path);
      } else if (entry.isSymbolicLink()) {
        captured.push([name, "symlink", readlinkSync(path), stat.mode & 0o777]);
      } else if (entry.isFile()) {
        captured.push([
          name,
          "file",
          createHash("sha256").update(readFileSync(path)).digest("hex"),
          stat.mode & 0o777,
        ]);
      }
    }
  };
  visit(root);
  return captured;
}

function installVerifiedFsmonitor(fixture) {
  const marker = join(fixture.root, "fsmonitor-called");
  const hook = join(fixture.root, "fsmonitor.mjs");
  writeFileSync(
    hook,
    `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "called\\n");\nprocess.stdout.write("token\\0");\n`,
  );
  chmodSync(hook, 0o755);
  runGit(fixture, ["config", "core.fsmonitor", hook]);
  rmSync(marker, { force: true });
  runGit(fixture, ["status", "--porcelain=v1", "-z"], { binary: true });
  assert.equal(existsSync(marker), true, "real Git did not invoke the configured fsmonitor fixture");
  rmSync(marker, { force: true });
  return { hook, marker };
}

function pathIsExcluded(path, exclusions) {
  return exclusions.some((excluded) => path === excluded || path.startsWith(`${excluded}/`));
}

function createBasicRepository(t, name = "repository") {
  const fixture = initializeRepository(t, name);
  writeRepoFile(fixture, "tracked.txt", "tracked\n");
  fixture.commit = commitAll(fixture, "basic commit");
  fixture.tree = readGitTree(fixture, fixture.commit);
  assert.equal(fixture.tree.length, 1);
  assert.deepEqual(readGitStatus(fixture), []);
  return fixture;
}

function createPromisorRepository(t) {
  const root = temporaryDirectory(t, "pm-repo-cli-promisor-");
  const home = join(root, "home");
  const source = join(root, "source");
  const remote = join(root, "remote.git");
  const repo = join(root, "client");
  mkdirSync(home);
  mkdirSync(source);
  const gitEnv = isolatedGitEnvironment(home);
  runGitProgram(["-C", source, "init", "-q"], { env: gitEnv, status: 0 });
  runGitProgram(["-C", source, "config", "user.name", "promisor-test"], { env: gitEnv, status: 0 });
  runGitProgram(["-C", source, "config", "user.email", "promisor@example.invalid"], { env: gitEnv, status: 0 });
  writeFileSync(join(source, "lazy.txt"), "lazy payload\n");
  runGitProgram(["-C", source, "add", "lazy.txt"], { env: gitEnv, status: 0 });
  runGitProgram(["-C", source, "commit", "-q", "-m", "promisor source"], {
    env: {
      ...gitEnv,
      GIT_AUTHOR_DATE: "2003-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2003-01-01T00:00:00Z",
    },
    status: 0,
  });
  runGitProgram(["clone", "-q", "--bare", source, remote], { env: gitEnv, status: 0 });
  runGitProgram(["-C", remote, "config", "uploadpack.allowFilter", "true"], { env: gitEnv, status: 0 });
  runGitProgram(["-C", remote, "config", "uploadpack.allowAnySHA1InWant", "true"], { env: gitEnv, status: 0 });
  runGitProgram(["clone", "-q", "--no-checkout", "--filter=blob:none", `file://${remote}`, repo], {
    env: gitEnv,
    status: 0,
    timeout: 60000,
  });

  const fixture = { root, home, repo, gitEnv, commitNumber: 0 };
  const marker = join(root, "lazy-fetch-called");
  const wrapper = join(root, "lazy-fetch.mjs");
  const secret = "LAZY-FETCH-HELPER-STDERR-MUST-NOT-ECHO";
  writeFileSync(
    wrapper,
    `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "called\\n");\nprocess.stderr.write(${JSON.stringify(secret)} + "\\n");\nprocess.exit(42);\n`,
  );
  chmodSync(wrapper, 0o755);
  runGit(fixture, ["config", "protocol.ext.allow", "always"]);
  runGit(fixture, ["remote", "set-url", "origin", `ext::${wrapper} ${remote}`]);

  const blocked = runGit(fixture, ["ls-tree", "-rz", "--long", "HEAD"], {
    binary: true,
    env: { GIT_NO_LAZY_FETCH: "1" },
  });
  assert.ok(blocked.stdout.includes(Buffer.from("BAD")), "fixture did not expose a missing lazy blob");
  assert.equal(existsSync(marker), false);

  const attempted = runGitProgram(["-C", repo, "ls-tree", "-rz", "--long", "HEAD"], {
    env: gitEnv,
    binary: true,
  });
  assert.notEqual(attempted.status, 0, "real Git unexpectedly completed the failing lazy fetch");
  assert.equal(existsSync(marker), true, "real Git did not invoke the lazy-fetch helper fixture");
  rmSync(marker, { force: true });
  fixture.commit = runGit(fixture, ["rev-parse", "HEAD"]).stdout.trim();
  return { ...fixture, marker, secret };
}

test("--help lists export and repo, malformed repo syntax is INVALID_ARGUMENT, and parsing creates no project state", (t) => {
  const project = temporaryDirectory(t, "pm-repo-cli-help-project-");
  const help = runCli(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, "");
  assert.match(help.stdout, /export/u);

  const invalidCases = [
    [],
    ["unknown"],
    ["repo"],
    ["repo", "--project"],
    ["repo", "--project", project, "--project", project],
    ["repo", "--project", project, "--out"],
    ["repo", "--project", project, "--ref"],
    ["repo", "--project", project, "--exclude"],
    ["repo", "--project", project, "--worktree", "--worktree"],
    ["repo", "--project", project, "--unknown"],
    ["repo", "--project", project, "extra"],
  ];
  for (const args of invalidCases) assertFailure(runCli(args), "INVALID_ARGUMENT");
  assert.equal(existsSync(join(project, ".pm")), false);
  assert.match(help.stdout, /repo/u);
});

test("repo validates the Git worktree root, commit refs, leading-dash refs, and exclude path segments before writing output", (t) => {
  const nonGit = temporaryDirectory(t, "pm-repo-cli-non-git-");
  const nonGitOut = join(nonGit, "repo.html");
  const unborn = initializeRepository(t, "unborn");
  const unbornOut = join(unborn.root, "unborn.html");
  const unbornHead = runGitProgram(["-C", unborn.repo, "rev-parse", "--verify", "HEAD"], { env: unborn.gitEnv });
  assert.notEqual(unbornHead.status, 0, "unborn fixture unexpectedly has a commit");

  const fixture = createBasicRepository(t, "validated");
  mkdirSync(join(fixture.repo, "child"));
  // Windows 临时路径可能是 8.3 短名，git 返回长名且用 /；比较真实长路径
  assert.equal(realpathSync.native(runGit(fixture, ["rev-parse", "--show-toplevel"]).stdout.trim()), realpathSync.native(fixture.repo));
  const outputRoot = temporaryDirectory(t, "pm-repo-cli-validation-out-");
  const blob = runGit(fixture, ["hash-object", "-w", "--stdin"], { input: "blob" }).stdout.trim();
  assert.equal(runGit(fixture, ["cat-file", "-t", blob]).stdout.trim(), "blob");

  assertFailure(runCli(["repo", "--project", nonGit, "--out", nonGitOut]), "NOT_GIT_REPOSITORY");
  assert.equal(existsSync(nonGitOut), false);
  assertFailure(runCli(["repo", "--project", unborn.repo, "--out", unbornOut], { env: unborn.gitEnv }), "NOT_FOUND");
  assert.equal(existsSync(unbornOut), false);
  const shellMarker = join(outputRoot, "SHELL-MUST-NOT-RUN");
  const cases = [
    { args: ["--project", join(fixture.repo, "child")], code: "INVALID_ARGUMENT" },
    { args: ["--project", fixture.repo, "--ref", "missing-ref"], code: "NOT_FOUND" },
    { args: ["--project", fixture.repo, "--ref", blob], code: "NOT_FOUND" },
    { args: ["--project", fixture.repo, "--ref", "-bad"], code: "INVALID_ARGUMENT" },
    { args: ["--project", fixture.repo, "--ref", `HEAD;touch ${shellMarker}`], code: "NOT_FOUND" },
  ];
  for (let index = 0; index < cases.length; index += 1) {
    const output = join(outputRoot, `case-${index}.html`);
    assertFailure(runCli(["repo", ...cases[index].args, "--out", output], { env: fixture.gitEnv }), cases[index].code);
    assert.equal(existsSync(output), false);
  }
  const invalidExcludes = ["", "/absolute", ".", "..", "a//b", "a/./b", "a/../b", "trailing/"];
  for (let index = 0; index < invalidExcludes.length; index += 1) {
    const output = join(outputRoot, `exclude-${index}.html`);
    assertFailure(
      runCli(["repo", "--project", fixture.repo, "--exclude", invalidExcludes[index], "--out", output], { env: fixture.gitEnv }),
      "INVALID_ARGUMENT",
    );
    assert.equal(existsSync(output), false);
  }
  assert.equal(existsSync(shellMarker), false);
  assert.deepEqual(readdirSync(outputRoot), []);
});

test("default repo export needs no plan database, reports exact metadata, reads the commit rather than the worktree, and leaks no content or Git metadata", { skip: NON_UTF8_SKIP }, (t) => {
  const fixture = initializeRepository(t, "repo <header> \u202E");
  const contentSentinel = "CLI-FILE-CONTENT-MUST-NOT-LEAK";
  writeRepoFile(fixture, "tracked-deleted.txt", contentSentinel);
  writeRepoFile(fixture, "hostile </script><img>.txt", "hostile name\n");
  writeRepoFile(fixture, "line\nbreak.txt", "newline\n");
  if (process.platform !== "win32") {
    const invalidPath = Buffer.concat([
      Buffer.from(`${fixture.repo}/invalid-`),
      Buffer.from([0x80]),
      Buffer.from(".bin"),
    ]);
    writeFileSync(invalidPath, "invalid\n");
  }
  const commit = commitAll(fixture, "CLI-COMMIT-MESSAGE-MUST-NOT-LEAK");
  runGit(fixture, ["remote", "add", "origin", "https://CLI-REMOTE-MUST-NOT-LEAK.invalid/private.git"]);
  const tree = readGitTree(fixture, commit);
  assert.ok(tree.some(({ path }) => path === "tracked-deleted.txt"));
  if (process.platform !== "win32") assert.ok(tree.some(({ path }) => path === "invalid-\\x80.bin"));

  unlinkSync(join(fixture.repo, "tracked-deleted.txt"));
  writeRepoFile(fixture, "UNTRACKED-NAME-MUST-NOT-LEAK.txt", "untracked\n");
  mkdirSync(join(fixture.repo, ".pm"));
  const gitBefore = captureTree(join(fixture.repo, ".git"));

  const result = runCli(["repo", "--project", fixture.repo], { env: fixture.gitEnv });
  const payload = assertSuccess(result);
  const output = join(fixture.repo, ".pm", "repo.html");
  assert.equal(payload.out, output);
  assert.equal(payload.commit, commit);
  assert.equal(payload.files, tree.length);
  assert.equal(payload.excluded, 0);
  assert.equal(payload.worktree, null);
  assert.equal(payload.gitIgnored, false);
  assert.equal(existsSync(output), true);
  assertMarkerInFirst512(output);
  assertPosixMode(mode(output), 0o600);
  const bytes = readFileSync(output);
  const html = bytes.toString("utf8");
  assert.equal(payload.bytes, bytes.byteLength);
  assert.ok(html.includes("tracked-deleted.txt"));
  assert.equal(html.includes("UNTRACKED-NAME-MUST-NOT-LEAK"), false);
  if (process.platform !== "win32") assert.match(html, /invalid-\\x80\.bin/iu);
  for (const forbidden of [
    fixture.repo,
    contentSentinel,
    "CLI-AUTHOR-MUST-NOT-LEAK",
    "CLI-COMMIT-MESSAGE-MUST-NOT-LEAK",
    "CLI-REMOTE-MUST-NOT-LEAK",
  ]) {
    assert.equal(html.includes(forbidden), false, `HTML leaked ${forbidden}`);
  }
  assert.equal(existsSync(join(fixture.repo, ".pm", "project.sqlite")), false);
  assert.deepEqual(captureTree(join(fixture.repo, ".git")), gitBefore);
});

test("--ref, repeated --exclude, and --worktree keep selected-commit files separate from real porcelain changes and apply rename exclusion to both paths", (t) => {
  const fixture = initializeRepository(t, "repo-options");
  for (const [path, value] of [
    ["docs/a.md", "docs\n"],
    ["docs2/keep.md", "docs2\n"],
    ["rename-old.txt", "rename\n"],
    ["tracked.txt", "base\n"],
  ]) writeRepoFile(fixture, path, value);
  const selectedCommit = commitAll(fixture, "selected commit");
  writeRepoFile(fixture, "head-only.txt", "head\n");
  const headCommit = commitAll(fixture, "head commit");
  assert.notEqual(selectedCommit, headCommit);
  runGit(fixture, ["mv", "--", "rename-old.txt", "rename-new.txt"]);
  appendFileSync(join(fixture.repo, "tracked.txt"), "modified\n");
  writeRepoFile(fixture, "docs/untracked.md", "excluded untracked\n");
  writeRepoFile(fixture, "docs2/untracked.md", "visible untracked\n");

  const porcelain = readGitStatus(fixture);
  assert.ok(porcelain.some(({ status, path, from }) => status === "R " && path === "rename-new.txt" && from === "rename-old.txt"));
  assert.ok(porcelain.some(({ status, path }) => status === " M" && path === "tracked.txt"));
  assert.ok(porcelain.some(({ status, path }) => status === "??" && path === "docs/untracked.md"));
  assert.ok(porcelain.some(({ status, path }) => status === "??" && path === "docs2/untracked.md"));
  const selectedTree = readGitTree(fixture, selectedCommit);

  const outputRoot = temporaryDirectory(t, "pm-repo-cli-options-out-");
  const output = join(outputRoot, "with-worktree.html");
  const exclusions = ["docs", "docs"];
  const expectedChanges = porcelain.filter(({ path, from }) =>
    !pathIsExcluded(path, exclusions) && (from === null || !pathIsExcluded(from, exclusions)),
  );
  const result = runCli([
    "repo",
    "--project", fixture.repo,
    "--ref", selectedCommit,
    "--exclude", "docs",
    "--exclude", "docs",
    "--worktree",
    "--out", output,
  ], { env: fixture.gitEnv });
  const payload = assertSuccess(result);
  assert.equal(payload.commit, selectedCommit);
  assert.equal(payload.files, selectedTree.filter(({ path }) => !pathIsExcluded(path, ["docs"])).length);
  assert.equal(payload.excluded, selectedTree.filter(({ path }) => pathIsExcluded(path, ["docs"])).length);
  assert.equal(payload.worktree, expectedChanges.length);
  const html = readFileSync(output, "utf8");
  assert.equal(html.includes("docs/a.md"), false);
  assert.equal(html.includes("docs/untracked.md"), false);
  assert.ok(html.includes("docs2/keep.md"));
  assert.ok(html.includes("docs2/untracked.md"));
  assert.ok(html.includes("rename-new.txt"));
  assert.ok(html.includes("rename-old.txt"));
  assert.equal(html.includes("head-only.txt"), false, "selected commit was replaced with current HEAD files");
  assert.match(html, /工作区改动/u);

  const withoutRename = join(outputRoot, "without-rename.html");
  const second = assertSuccess(runCli([
    "repo",
    "--project", fixture.repo,
    "--ref", selectedCommit,
    "--exclude", "rename-new.txt",
    "--worktree",
    "--out", withoutRename,
  ], { env: fixture.gitEnv }));
  assert.equal(second.excluded, 0);
  assert.equal(second.worktree, porcelain.length - 1);
  const secondHtml = readFileSync(withoutRename, "utf8");
  assert.ok(secondHtml.includes("rename-old.txt"), "selected commit entry should remain when only the new rename path is excluded");
  assert.equal(secondHtml.includes("rename-new.txt"), false);
});

test("default parent is not created, relative output uses caller cwd, and gitIgnored uses a cleaned Git environment for ignored, visible, and outside paths", (t) => {
  const fixture = createBasicRepository(t, "output-paths");
  const missingDefault = runCli(["repo", "--project", fixture.repo], { env: fixture.gitEnv });
  assertFailure(missingDefault, "INVALID_ARGUMENT");
  assert.equal(existsSync(join(fixture.repo, ".pm")), false);

  mkdirSync(join(fixture.repo, ".pm"));
  writeFileSync(join(fixture.repo, ".gitignore"), ".pm/\n");
  const decoy = createBasicRepository(t, "gitignored-decoy");
  const trace = join(fixture.root, "gitignored-trace-must-not-exist");
  const ignored = assertSuccess(runCli(["repo", "--project", fixture.repo], {
    env: {
      ...fixture.gitEnv,
      GIT_DIR: join(decoy.repo, ".git"),
      GIT_WORK_TREE: decoy.repo,
      GIT_INDEX_FILE: join(decoy.repo, ".git", "index"),
      GIT_OBJECT_DIRECTORY: join(decoy.repo, ".git", "objects"),
      GIT_COMMON_DIR: join(decoy.repo, ".git"),
      GIT_TRACE: trace,
    },
  }));
  assert.equal(ignored.commit, fixture.commit);
  assert.equal(ignored.gitIgnored, true);
  assert.equal(existsSync(trace), false, "gitIgnored check honored inherited GIT_* variables");

  const inheritedExcludes = join(fixture.root, "inherited-excludes");
  writeFileSync(inheritedExcludes, "visible-repo.html\n");
  const visiblePath = join(fixture.repo, "visible-repo.html");
  const visible = assertSuccess(runCli(["repo", "--project", fixture.repo, "--out", visiblePath], {
    env: {
      ...fixture.gitEnv,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.excludesFile",
      GIT_CONFIG_VALUE_0: inheritedExcludes,
      GIT_TRACE: trace,
    },
  }));
  assert.equal(visible.gitIgnored, false);
  assert.equal(visible.out, visiblePath);
  assert.equal(existsSync(trace), false, "gitIgnored check honored inherited Git config or tracing");

  const caller = temporaryDirectory(t, "pm-repo-cli-caller-");
  mkdirSync(join(caller, "exports"));
  const outside = assertSuccess(runCli(
    ["repo", "--project", fixture.repo, "--out", join("exports", "repo.html")],
    { cwd: caller, env: fixture.gitEnv },
  ));
  assert.equal(outside.out, join(caller, "exports", "repo.html"));
  assert.equal(outside.gitIgnored, null);
  assert.equal(existsSync(join(caller, "exports", "repo.html")), true);
});

test("overwrite accepts only the repo marker within the first 512 bytes and refuses ordinary, late-marker, and plan-page files without changing them", (t) => {
  const fixture = createBasicRepository(t, "overwrite-repository");
  const outputRoot = temporaryDirectory(t, "pm-repo-cli-overwrite-out-");

  const ordinary = join(outputRoot, "ordinary.html");
  const ordinaryBytes = Buffer.from("ordinary user file");
  writeFileSync(ordinary, ordinaryBytes);
  assertFailure(runCli(["repo", "--project", fixture.repo, "--out", ordinary], { env: fixture.gitEnv }), "OUTPUT_EXISTS");
  assert.deepEqual(readFileSync(ordinary), ordinaryBytes);

  const late = join(outputRoot, "late.html");
  const lateBytes = Buffer.concat([Buffer.alloc(512, "x"), Buffer.from(REPO_MARKER)]);
  writeFileSync(late, lateBytes);
  assertFailure(runCli(["repo", "--project", fixture.repo, "--out", late], { env: fixture.gitEnv }), "OUTPUT_EXISTS");
  assert.deepEqual(readFileSync(late), lateBytes);

  const plan = join(outputRoot, "plan.html");
  const planBytes = Buffer.from(`${PLAN_MARKER}\nPLAN-BYTES-MUST-STAY`);
  writeFileSync(plan, planBytes);
  assertFailure(runCli(["repo", "--project", fixture.repo, "--out", plan], { env: fixture.gitEnv }), "OUTPUT_EXISTS");
  assert.deepEqual(readFileSync(plan), planBytes);

  const generated = join(outputRoot, "generated.html");
  writeFileSync(generated, `${"x".repeat(100)}${REPO_MARKER}\nOLD-REPO-BYTES`);
  chmodSync(generated, 0o644);
  const replaced = assertSuccess(runCli(["repo", "--project", fixture.repo, "--out", generated], { env: fixture.gitEnv }));
  assertMarkerInFirst512(generated);
  assert.equal(readFileSync(generated, "utf8").includes("OLD-REPO-BYTES"), false);
  assertPosixMode(mode(generated), 0o600);
  assert.equal(replaced.bytes, readFileSync(generated).byteLength);
  assert.deepEqual(readdirSync(outputRoot).sort(), ["generated.html", "late.html", "ordinary.html", "plan.html"]);
});

test("symbolic targets, directories, hard links, symbolic parents, and missing parents are INVALID_ARGUMENT with unchanged referents and no temp files", (t) => {
  const fixture = createBasicRepository(t, "unsafe-output-repository");
  const outputRoot = temporaryDirectory(t, "pm-repo-cli-unsafe-out-");

  const referent = join(outputRoot, "referent.html");
  writeFileSync(referent, "SYMLINK-REFERENT-UNCHANGED");
  const symbolic = join(outputRoot, "symbolic.html");
  symlinkSync(referent, symbolic);
  assertFailure(runCli(["repo", "--project", fixture.repo, "--out", symbolic], { env: fixture.gitEnv }), "INVALID_ARGUMENT");
  assert.equal(lstatSync(symbolic).isSymbolicLink(), true);
  assert.equal(readFileSync(referent, "utf8"), "SYMLINK-REFERENT-UNCHANGED");

  const directoryTarget = join(outputRoot, "directory.html");
  mkdirSync(directoryTarget);
  assertFailure(runCli(["repo", "--project", fixture.repo, "--out", directoryTarget], { env: fixture.gitEnv }), "INVALID_ARGUMENT");

  const original = join(outputRoot, "hard-original.html");
  const hard = join(outputRoot, "hard-target.html");
  const hardBytes = Buffer.from(`${REPO_MARKER}\nHARD-LINK-BYTES`);
  writeFileSync(original, hardBytes);
  linkSync(original, hard);
  assert.ok(statSync(hard).nlink > 1);
  assertFailure(runCli(["repo", "--project", fixture.repo, "--out", hard], { env: fixture.gitEnv }), "INVALID_ARGUMENT");
  assert.deepEqual(readFileSync(original), hardBytes);
  assert.deepEqual(readFileSync(hard), hardBytes);

  const realParent = join(outputRoot, "real-parent");
  const linkedParent = join(outputRoot, "linked-parent");
  mkdirSync(realParent);
  symlinkSync(realParent, linkedParent, "dir");
  assertFailure(runCli(["repo", "--project", fixture.repo, "--out", join(linkedParent, "repo.html")], { env: fixture.gitEnv }), "INVALID_ARGUMENT");
  assert.deepEqual(readdirSync(realParent), []);

  const missingParent = join(outputRoot, "missing", "repo.html");
  assertFailure(runCli(["repo", "--project", fixture.repo, "--out", missingParent], { env: fixture.gitEnv }), "INVALID_ARGUMENT");
  assert.equal(existsSync(join(outputRoot, "missing")), false);
  assert.deepEqual(readdirSync(outputRoot).sort(), [
    "directory.html",
    "hard-original.html",
    "hard-target.html",
    "linked-parent",
    "real-parent",
    "referent.html",
    "symbolic.html",
  ]);
});

test("repo CLI clears inherited GIT_* variables, disables a proven fsmonitor command, performs no trace write, and leaves repository bytes unchanged", { skip: POSIX_GIT_FIXTURE_SKIP }, (t) => {
  const fixture = createBasicRepository(t, "cli-protected-repository");
  const monitor = installVerifiedFsmonitor(fixture);
  const decoy = createBasicRepository(t, "cli-decoy-repository");
  const trace = join(fixture.root, "git-trace-must-not-exist");
  const outputRoot = temporaryDirectory(t, "pm-repo-cli-protected-out-");
  const output = join(outputRoot, "repo.html");
  const before = captureTree(fixture.repo);

  const result = runCli([
    "repo",
    "--project", fixture.repo,
    "--worktree",
    "--out", output,
  ], {
    env: {
      ...fixture.gitEnv,
      GIT_DIR: join(decoy.repo, ".git"),
      GIT_WORK_TREE: decoy.repo,
      GIT_INDEX_FILE: join(decoy.repo, ".git", "index"),
      GIT_OBJECT_DIRECTORY: join(decoy.repo, ".git", "objects"),
      GIT_COMMON_DIR: join(decoy.repo, ".git"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: monitor.hook,
      GIT_TRACE: trace,
    },
  });
  const payload = assertSuccess(result);
  assert.equal(payload.commit, fixture.commit);
  assert.equal(payload.worktree, 0);
  const html = readFileSync(output, "utf8");
  assert.ok(html.includes("tracked.txt"));
  assert.equal(html.includes("decoy"), false);
  assert.equal(existsSync(monitor.marker), false, "configured fsmonitor command ran");
  assert.equal(existsSync(trace), false, "inherited GIT_TRACE was honored");
  assert.deepEqual(captureTree(fixture.repo), before);
});

test("Git unavailability and execution failure map to GIT_FAILED without echoing Git stderr or creating output", (t) => {
  const fixture = createBasicRepository(t, "git-failure-repository");
  const fakeBin = temporaryDirectory(t, "pm-repo-cli-fake-git-");
  const fakeScript = join(fakeBin, "fake-git.mjs");
  const fakeGit = join(fakeBin, "git");
  const secret = "SECRET-GIT-STDERR-MUST-NOT-ECHO";
  writeFileSync(
    fakeScript,
    `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(secret)} + "\\n");\nprocess.exit(42);\n`,
  );
  chmodSync(fakeScript, 0o755);
  symlinkSync(fakeScript, fakeGit);
  const outputRoot = temporaryDirectory(t, "pm-repo-cli-git-failure-out-");
  const output = join(outputRoot, "repo.html");

  const result = runCli(["repo", "--project", fixture.repo, "--out", output], {
    env: {
      ...fixture.gitEnv,
      PATH: fakeBin,
    },
  });
  assertFailure(result, "GIT_FAILED");
  assert.equal(result.stderr.includes(secret), false);
  assert.equal(existsSync(output), false);

  const noGitBin = temporaryDirectory(t, "pm-repo-cli-no-git-");
  const unavailable = runCli(["repo", "--project", fixture.repo, "--out", output], {
    env: {
      ...fixture.gitEnv,
      PATH: noGitBin,
    },
  });
  assertFailure(unavailable, "GIT_FAILED");
  assert.equal(existsSync(output), false);
  assert.deepEqual(readdirSync(outputRoot), []);
});

test("GIT_NO_LAZY_FETCH prevents a verified promisor helper from running and reports the missing object without repository writes", (t) => {
  const fixture = createPromisorRepository(t);
  const outputRoot = temporaryDirectory(t, "pm-repo-cli-promisor-out-");
  const output = join(outputRoot, "repo.html");
  const before = captureTree(fixture.repo);
  const result = runCli(["repo", "--project", fixture.repo, "--out", output], {
    env: fixture.gitEnv,
    timeout: 60000,
  });
  assertFailure(result, "GIT_FAILED");
  assert.equal(result.stderr.includes(fixture.secret), false);
  assert.equal(existsSync(fixture.marker), false, "lazy-fetch helper ran");
  assert.equal(existsSync(output), false);
  assert.deepEqual(readdirSync(outputRoot), []);
  assert.deepEqual(captureTree(fixture.repo), before);
});

test("a real 20000-entry commit is accepted, its 20001-entry successor is TOO_LARGE, and both reads leave Git bytes unchanged", { timeout: 120000 }, (t) => {
  const fixture = initializeRepository(t, "large-repository");
  const blob = runGit(fixture, ["hash-object", "-w", "--stdin"], { input: "x" }).stdout.trim();
  const lines = [];
  for (let index = 0; index < 20000; index += 1) {
    lines.push(`100644 ${blob}\tbulk/file-${String(index).padStart(5, "0")}.txt\n`);
  }
  runGit(fixture, ["update-index", "--index-info"], {
    input: lines.join(""),
    timeout: 60000,
  });
  const boundaryTree = runGit(fixture, ["write-tree"]).stdout.trim();
  const boundaryCommit = runGit(fixture, ["commit-tree", boundaryTree, "-m", "boundary commit"], {
    env: {
      GIT_AUTHOR_DATE: "2002-03-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2002-03-01T00:00:00Z",
    },
  }).stdout.trim();
  runGit(fixture, ["update-index", "--add", "--cacheinfo", `100644,${blob},bulk/file-20000.txt`]);
  const largeTree = runGit(fixture, ["write-tree"]).stdout.trim();
  const largeCommit = runGit(fixture, ["commit-tree", largeTree, "-p", boundaryCommit, "-m", "large commit"], {
    env: {
      GIT_AUTHOR_DATE: "2002-03-02T00:00:00Z",
      GIT_COMMITTER_DATE: "2002-03-02T00:00:00Z",
    },
  }).stdout.trim();
  runGit(fixture, ["symbolic-ref", "HEAD", "refs/heads/large"]);
  runGit(fixture, ["update-ref", "refs/heads/large", largeCommit]);
  const boundaryNames = splitNul(runGit(fixture, ["ls-tree", "-rz", "--name-only", boundaryCommit], {
    binary: true,
    timeout: 60000,
  }).stdout);
  const largeNames = splitNul(runGit(fixture, ["ls-tree", "-rz", "--name-only", largeCommit], {
    binary: true,
    timeout: 60000,
  }).stdout);
  assert.equal(boundaryNames.length, 20000);
  assert.equal(largeNames.length, 20001);

  const outputRoot = temporaryDirectory(t, "pm-repo-cli-large-out-");
  const boundaryOutput = join(outputRoot, "boundary.html");
  const rejectedOutput = join(outputRoot, "too-large.html");
  const before = captureTree(join(fixture.repo, ".git"));

  const boundary = assertSuccess(runCli([
    "repo",
    "--project", fixture.repo,
    "--ref", boundaryCommit,
    "--out", boundaryOutput,
  ], {
    env: fixture.gitEnv,
    timeout: 90000,
  }));
  assert.equal(boundary.commit, boundaryCommit);
  assert.equal(boundary.files, 20000);
  assert.equal(boundary.excluded, 0);
  assert.equal(boundary.worktree, null);
  assert.equal(existsSync(boundaryOutput), true);

  const result = runCli(["repo", "--project", fixture.repo, "--out", rejectedOutput], {
    env: fixture.gitEnv,
    timeout: 90000,
  });
  assertFailure(result, "TOO_LARGE");
  assert.equal(existsSync(rejectedOutput), false);
  assert.deepEqual(readdirSync(outputRoot), ["boundary.html"]);
  assert.deepEqual(captureTree(join(fixture.repo, ".git")), before);
});

test("the existing export command remains routed to its original NOT_INITIALIZED contract and does not create a plan database", (t) => {
  const project = temporaryDirectory(t, "pm-repo-cli-export-regression-");
  const result = runCli(["export", "--project", project]);
  assertFailure(result, "NOT_INITIALIZED");
  assert.equal(existsSync(join(project, ".pm")), false);
});
