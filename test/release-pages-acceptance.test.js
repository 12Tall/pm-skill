import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { CAPABILITIES } from "../src/capabilities.js";
import {
  DEFAULT_PAGES_DIR,
  RELEASE_PAGES_WORKFLOW,
  normalizePagesDir,
  renderReleasePagesWorkflow,
} from "../src/release-pages.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..");
const GIT_CLI = join(PROJECT_ROOT, "src", "git-cli.js");
const ROLES_CLI = join(PROJECT_ROOT, "src", "roles-cli.js");
const INVALID_HTML_DIR = "html-dir must be a relative path of safe segments";

function tempDir(t, prefix = "pm-release-pages-acceptance-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeRepo(root, name = "repo", { gitFile = false } = {}) {
  const repo = join(root, name);
  mkdirSync(repo);
  if (gitFile) writeFileSync(join(repo, ".git"), "gitdir: elsewhere\n");
  else mkdirSync(join(repo, ".git"));
  return repo;
}

function runNode(script, args, { cwd = PROJECT_ROOT, input, env = {} } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    input,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function runGit(args, options) {
  return runNode(GIT_CLI, args, options);
}

function successJson(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /\n$/u);
  return JSON.parse(result.stdout);
}

function failureJson(result, code, message) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /\n$/u);
  const payload = JSON.parse(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error), ["code", "message"]);
  assert.equal(payload.error.code, code);
  if (message !== undefined) assert.equal(payload.error.message, message);
  return payload.error;
}

function extractRunBlocks(workflow) {
  const lines = workflow.split("\n");
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] !== "        run: |") continue;
    const block = [];
    for (index += 1; index < lines.length; index += 1) {
      if (!lines[index].startsWith("          ")) {
        index -= 1;
        break;
      }
      block.push(lines[index].slice(10));
    }
    blocks.push(block.join("\n"));
  }
  return blocks;
}

function writeValidPages(root, pagesDir = "progress") {
  const directory = join(root, pagesDir);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "plan.html"),
    "<!doctype html>\n<!-- pm-skill:plan-html v1 -->\nplan\n",
  );
  writeFileSync(
    join(directory, "gantt.html"),
    "<!doctype html>\n<!-- pm-skill:gantt-html v1 -->\ngantt\n",
  );
  return directory;
}

test("A1 P1 render is deterministic and preserves the required workflow safety semantics", () => {
  const first = renderReleasePagesWorkflow({ pagesDir: "progress" });
  const second = renderReleasePagesWorkflow({ pagesDir: "progress" });
  assert.equal(first, second);
  assert.equal(first.includes("\r"), false);
  assert.equal(first.endsWith("\n"), true);
  assert.equal(first.endsWith("\n\n"), false);
  assert.match(first, /^permissions: \{\}$/mu);
  assert.equal((first.match(/contents: write/gu) ?? []).length, 1);
  assert.match(first, /jobs:\n  attach:[\s\S]*?    permissions:\n      contents: write\n/u);
  assert.doesNotMatch(first, /^\s{0,4}contents: write$/mu);

  const checkout = first.match(/uses: actions\/checkout@([0-9a-f]{40})\n        with:\n          ref: refs\/tags\/\$\{\{ steps\.release\.outputs\.tag \}\}\n          persist-credentials: false/u);
  assert.ok(checkout, "checkout must be pinned to a 40-hex commit with credentials disabled");
  assert.equal(checkout[1], "3d3c42e5aac5ba805825da76410c181273ba90b1");

  const runBlocks = extractRunBlocks(first);
  assert.equal(runBlocks.length, 2);
  for (const block of runBlocks) assert.equal(block.includes("${{"), false);
});

test("A2 P2 html-dir defaults, renders safely, and rejects every forbidden form", () => {
  assert.equal(DEFAULT_PAGES_DIR, "progress");
  assert.equal(normalizePagesDir("docs/status"), "docs/status");

  const invalid = [
    "",
    "/abs",
    "../x",
    "a/../b",
    "./a",
    ".github",
    ".pm",
    "a\\b",
    "a b",
    "a/",
    "a//b",
    "$(x)",
    "x'y",
    "a/a/a/a/a/a/a/a/a",
    "a".repeat(201),
    "a".repeat(65),
  ];
  for (const value of invalid) {
    assert.throws(
      () => normalizePagesDir(value),
      (error) => error?.code === "INVALID_ARGUMENT" && error?.message === INVALID_HTML_DIR,
      JSON.stringify(value),
    );
  }

  assert.match(renderReleasePagesWorkflow(), /^          PAGES_DIR: 'progress'$/mu);
  assert.match(
    renderReleasePagesWorkflow({ pagesDir: "docs/status" }),
    /^          PAGES_DIR: 'docs\/status'$/mu,
  );
});

test("A3 P3 preview reports absent with exact content and creates nothing", (t) => {
  const root = tempDir(t);
  const repo = makeRepo(root);
  const relativeRepo = basename(repo);
  const result = successJson(runGit(["release-pages", "--repo", relativeRepo], { cwd: root }));
  const content = renderReleasePagesWorkflow({ pagesDir: "progress" });
  const target = join(realpathSync.native(repo), RELEASE_PAGES_WORKFLOW);

  assert.deepEqual(Object.keys(result).sort(), [
    "bytes",
    "content",
    "htmlDir",
    "path",
    "repo",
    "sha256",
    "status",
    "written",
  ]);
  assert.deepEqual(result, {
    repo: realpathSync.native(repo),
    path: target,
    htmlDir: "progress",
    status: "absent",
    written: false,
    bytes: Buffer.byteLength(content),
    sha256: createHash("sha256").update(content).digest("hex"),
    content,
  });
  assert.equal(existsSync(join(repo, ".github")), false);
});

test("A4 P4 write is create-only, byte-idempotent, current on rerun, and conflicts unchanged", (t) => {
  const root = tempDir(t);
  const repo = makeRepo(root);
  const target = join(repo, RELEASE_PAGES_WORKFLOW);
  const expected = renderReleasePagesWorkflow({ pagesDir: "docs/status" });
  const args = ["release-pages", "--repo", repo, "--html-dir", "docs/status", "--write"];

  const created = successJson(runGit(args));
  assert.deepEqual(Object.keys(created).sort(), [
    "bytes",
    "htmlDir",
    "path",
    "repo",
    "sha256",
    "status",
    "written",
  ]);
  assert.deepEqual(created, {
    repo: realpathSync.native(repo),
    path: join(realpathSync.native(repo), RELEASE_PAGES_WORKFLOW),
    htmlDir: "docs/status",
    status: "absent",
    written: true,
    bytes: Buffer.byteLength(expected),
    sha256: createHash("sha256").update(expected).digest("hex"),
  });
  assert.equal(readFileSync(target, "utf8"), expected);
  if (process.platform !== "win32") {
    assert.equal(statSync(target).mode & 0o777, 0o644);
  }
  const initialBytes = readFileSync(target);

  const rerun = successJson(runGit(args));
  assert.equal(rerun.status, "current");
  assert.equal(rerun.written, false);
  assert.deepEqual(readFileSync(target), initialBytes);

  const preview = successJson(runGit(args.slice(0, -1)));
  assert.equal(preview.status, "current");
  assert.equal(preview.written, false);
  assert.equal(preview.content, expected);
  assert.deepEqual(readFileSync(target), initialBytes);

  const changed = Buffer.from("user workflow\n");
  writeFileSync(target, changed);
  failureJson(
    runGit(args),
    "CONFLICT",
    "the workflow file already exists with different content",
  );
  assert.deepEqual(readFileSync(target), changed);
});

test("A5 P5 symlinks and non-directory path components are rejected without outside writes", async (t) => {
  const root = tempDir(t);

  const cases = [
    {
      name: "symlinked .github",
      setup(repo, outside) {
        symlinkSync(outside, join(repo, ".github"), "dir");
      },
      message: ".github must be a non-symbolic directory",
    },
    {
      name: "symlinked workflows",
      setup(repo, outside) {
        mkdirSync(join(repo, ".github"));
        symlinkSync(outside, join(repo, ".github", "workflows"), "dir");
      },
      message: ".github/workflows must be a non-symbolic directory",
    },
    {
      name: "symlinked target",
      setup(repo, outside) {
        mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
        const destination = join(outside, "external.yml");
        writeFileSync(destination, "outside sentinel\n");
        symlinkSync(destination, join(repo, RELEASE_PAGES_WORKFLOW));
      },
      message: `${RELEASE_PAGES_WORKFLOW} must be a regular non-symbolic file`,
    },
    {
      name: ".github regular file",
      setup(repo) {
        writeFileSync(join(repo, ".github"), "not a directory\n");
      },
      message: ".github must be a non-symbolic directory",
    },
    {
      name: "workflows regular file",
      setup(repo) {
        mkdirSync(join(repo, ".github"));
        writeFileSync(join(repo, ".github", "workflows"), "not a directory\n");
      },
      message: ".github/workflows must be a non-symbolic directory",
    },
    {
      name: "target directory",
      setup(repo) {
        mkdirSync(join(repo, RELEASE_PAGES_WORKFLOW), { recursive: true });
      },
      message: `${RELEASE_PAGES_WORKFLOW} must be a regular non-symbolic file`,
    },
  ];

  for (const entry of cases) {
    await t.test(entry.name, () => {
      const caseRoot = join(root, entry.name.replaceAll(" ", "-"));
      mkdirSync(caseRoot, { recursive: true });
      const repo = makeRepo(caseRoot);
      const outside = join(caseRoot, "outside");
      mkdirSync(outside);
      entry.setup(repo, outside);
      const before = existsSync(join(outside, "external.yml"))
        ? readFileSync(join(outside, "external.yml"))
        : null;

      failureJson(
        runGit(["release-pages", "--repo", repo, "--write"]),
        "INVALID_ARGUMENT",
        entry.message,
      );
      const after = existsSync(join(outside, "external.yml"))
        ? readFileSync(join(outside, "external.yml"))
        : null;
      assert.deepEqual(after, before);
      if (entry.name.includes("symlinked")) {
        assert.equal(lstatSync(
          entry.name === "symlinked .github"
            ? join(repo, ".github")
            : entry.name === "symlinked workflows"
              ? join(repo, ".github", "workflows")
              : join(repo, RELEASE_PAGES_WORKFLOW),
        ).isSymbolicLink(), true);
      }
    });
  }
});

test("A6 P6 repo must exist as a directory root with .git, while a .git file is accepted", (t) => {
  const root = tempDir(t);
  const missing = join(root, "missing");
  const plainFile = join(root, "plain-file");
  const noGit = join(root, "no-git");
  writeFileSync(plainFile, "x");
  mkdirSync(noGit);

  for (const repo of [missing, plainFile, noGit]) {
    failureJson(
      runGit(["release-pages", "--repo", repo]),
      "INVALID_ARGUMENT",
      "repo must be a Git work tree root",
    );
  }

  const gitFileRepo = makeRepo(root, "git-file-repo", { gitFile: true });
  const result = successJson(runGit(["release-pages", "--repo", gitFileRepo]));
  assert.equal(result.status, "absent");
  assert.equal(result.repo, realpathSync.native(gitFileRepo));
});

test("A7 P7 CLI help and argument failures are exact, while checks and merge-gate remain stable", () => {
  const help = successJson(runGit(["--help"]));
  assert.equal(
    help.commands["release-pages"],
    "release-pages --repo ROOT [--html-dir DIR] [--write]",
  );
  assert.match(help.usage, /release-pages --repo ROOT \[--html-dir DIR\] \[--write\]/u);

  const invalidInvocations = [
    ["release-pages"],
    ["release-pages", "--unknown"],
    ["release-pages", "--repo", "one", "--repo", "two"],
    ["release-pages", "--write", "--write"],
    ["release-pages", "--repo"],
    ["release-pages", "--repo", "--write"],
    ["release-pages", "--html-dir"],
  ];
  for (const args of invalidInvocations) {
    failureJson(runGit(args), "INVALID_ARGUMENT");
  }

  const checksInput = [
    { name: "unit", bucket: "pass" },
    { name: "lint", bucket: "skipping" },
    { name: "future", bucket: "new-state" },
  ];
  assert.deepEqual(successJson(runGit(["checks"], { input: JSON.stringify(checksInput) })), {
    verdict: "unconfirmed",
    total: 3,
    buckets: {
      pass: ["unit"],
      pending: [],
      fail: [],
      cancel: [],
      skipping: ["lint"],
      unknown: ["future"],
    },
  });

  const mergeInput = {
    repo: "owner/repo",
    pr: {
      number: 7,
      state: "OPEN",
      isDraft: false,
      headRefOid: "abc123",
      mergeable: "MERGEABLE",
      reviewDecision: "APPROVED",
      url: "https://example.invalid/pr/7",
    },
    checks: [{ name: "unit", bucket: "pass" }],
    reviewedSha: "abc123",
    mergeMethod: "squash",
    taskOwned: true,
    unresolvedThreads: 0,
    deploymentGated: false,
  };
  assert.deepEqual(successJson(runGit(["merge-gate"], { input: JSON.stringify(mergeInput) })), {
    eligible: true,
    gates: [
      { id: "open-not-draft", ok: true, reason: 'state="OPEN", isDraft=false' },
      { id: "head-reviewed", ok: true, reason: 'headRefOid="abc123", reviewedSha="abc123"' },
      { id: "checks-pass", ok: true, reason: 'checks verdict="pass"' },
      { id: "review-approved", ok: true, reason: 'reviewDecision="APPROVED"' },
      { id: "no-conflict", ok: true, reason: 'mergeable="MERGEABLE"' },
      { id: "threads-resolved", ok: true, reason: "unresolvedThreads=0" },
      { id: "merge-method", ok: true, reason: 'mergeMethod="squash"' },
      { id: "task-owned", ok: true, reason: "taskOwned=true" },
      { id: "no-gated-deploy", ok: true, reason: "deploymentGated=false" },
    ],
    argv: ["pr", "merge", "7", "-R", "owner/repo", "--squash", "--match-head-commit", "abc123"],
  });
});

test("A8 P8 capability registry row is exact and the public role card resolves", () => {
  const index = CAPABILITIES.findIndex(({ id }) => id === "git.release-pages");
  assert.ok(index > 0);
  assert.equal(CAPABILITIES[index - 1].id, "git.release-notes");
  assert.deepEqual(CAPABILITIES[index], {
    id: "git.release-pages",
    role: "git",
    summary: "生成GitHub工作流：每次Release上传已提交的plan与gantt网页；写入须用户同意",
    effect: "file",
    consent: "user",
    entry: {
      path: "src/git-cli.js",
      command: "release-pages",
      args: "--repo ROOT [--html-dir DIR] [--write]",
    },
    mcp: null,
    doc: "docs/git/release-pages.md",
  });

  const card = successJson(runNode(ROLES_CLI, ["cap", "--id", "git.release-pages"]));
  assert.deepEqual(card, {
    id: "git.release-pages",
    role: "git",
    summary: "生成GitHub工作流：每次Release上传已提交的plan与gantt网页；写入须用户同意",
    effect: "file",
    effectMeaning: "写计划库以外的文件",
    consent: "user",
    consentMeaning: "每次须用户明确同意",
    run: `node ${PROJECT_ROOT}/src/git-cli.js release-pages --repo ROOT [--html-dir DIR] [--write]`,
    help: `node ${PROJECT_ROOT}/src/git-cli.js --help`,
    mcp: null,
    doc: `${PROJECT_ROOT}/docs/git/release-pages.md`,
  });
});

test("A9 P9 rendered bash scripts validate tags and upload exactly the two checked pages", async (t) => {
  const bashProbe = spawnSync("bash", ["--version"], { encoding: "utf8" });
  if (bashProbe.error?.code === "ENOENT") {
    t.skip("bash is unavailable");
    return;
  }
  assert.equal(bashProbe.status, 0, bashProbe.stderr);

  const root = tempDir(t);
  const [tagBlock, uploadBlock] = extractRunBlocks(renderReleasePagesWorkflow());
  assert.ok(tagBlock);
  assert.ok(uploadBlock);

  const tagCases = [
    { name: "valid", input: "v1.2.3", event: "", status: 0, output: "tag=v1.2.3\n" },
    { name: "empty", input: "", event: "", status: 1 },
    { name: "leading dash", input: "-x", event: "", status: 1 },
    { name: "double dot", input: "a..b", event: "", status: 1 },
    { name: "space", input: "a b", event: "", status: 1 },
    { name: "command substitution text", input: "$(id)", event: "", status: 1 },
  ];
  for (const entry of tagCases) {
    await t.test(`tag: ${entry.name}`, () => {
      const output = join(root, `tag-${entry.name.replaceAll(" ", "-")}.out`);
      writeFileSync(output, "");
      const result = spawnSync("bash", ["-c", tagBlock], {
        encoding: "utf8",
        env: {
          ...process.env,
          INPUT_TAG: entry.input,
          EVENT_TAG: entry.event,
          GITHUB_OUTPUT: output,
        },
      });
      assert.equal(result.status, entry.status, result.stderr);
      assert.equal(readFileSync(output, "utf8"), entry.output ?? "");
    });
  }

  const bin = join(root, "bin");
  mkdirSync(bin);
  const gh = join(bin, "gh");
  writeFileSync(gh, `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.GH_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "release" && process.argv[3] === "view") {
  process.stdout.write(process.env.GH_ASSETS || "");
}
`);
  chmodSync(gh, 0o755);

  await t.test("upload: valid pages", () => {
    const cwd = join(root, "upload-valid-pages");
    mkdirSync(cwd);
    writeValidPages(cwd);
    const log = join(cwd, "gh.log");
    writeFileSync(log, "");
    const result = spawnSync("bash", ["-c", uploadBlock], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        GH_TOKEN: "test-token",
        REPOSITORY: "owner/repo",
        TAG: "v1.2.3",
        PAGES_DIR: "progress",
        GH_LOG: log,
        GH_ASSETS: "notes.txt\n",
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(calls, [
      ["release", "view", "v1.2.3", "--repo", "owner/repo", "--json", "assets", "--jq", ".assets[].name"],
      ["release", "upload", "v1.2.3", "--repo", "owner/repo", "progress/plan.html", "progress/gantt.html"],
    ]);
  });

  const failures = [
    {
      name: "missing page",
      setup(cwd) { rmSync(join(cwd, "progress", "plan.html")); },
      expectedCalls: [],
    },
    {
      name: "symlink page",
      setup(cwd) {
        const page = join(cwd, "progress", "plan.html");
        const outside = join(cwd, "outside-plan.html");
        writeFileSync(outside, readFileSync(page));
        rmSync(page);
        symlinkSync(outside, page);
      },
      expectedCalls: [],
    },
    {
      name: "wrong marker",
      setup(cwd) {
        writeFileSync(join(cwd, "progress", "plan.html"), "<!doctype html>\n<!-- wrong -->\n");
      },
      expectedCalls: [],
    },
    {
      name: "existing plan asset",
      setup() {},
      assets: "plan.html\n",
      expectedCalls: [
        ["release", "view", "v1.2.3", "--repo", "owner/repo", "--json", "assets", "--jq", ".assets[].name"],
      ],
    },
  ];
  for (const entry of failures) {
    await t.test(`upload: ${entry.name}`, () => {
      const cwd = join(root, `upload-failure-${entry.name.replaceAll(" ", "-")}`);
      mkdirSync(cwd);
      writeValidPages(cwd);
      entry.setup(cwd);
      const log = join(cwd, "gh.log");
      writeFileSync(log, "");
      const result = spawnSync("bash", ["-c", uploadBlock], {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          GH_TOKEN: "test-token",
          REPOSITORY: "owner/repo",
          TAG: "v1.2.3",
          PAGES_DIR: "progress",
          GH_LOG: log,
          GH_ASSETS: entry.assets ?? "",
        },
      });
      assert.equal(result.status, 1);
      const calls = readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.deepEqual(calls, entry.expectedCalls);
      assert.equal(calls.some((call) => call[0] === "release" && call[1] === "upload"), false);
    });
  }
});
