import assert from "node:assert/strict";
import { NON_UTF8_SKIP, assertPosixMode } from "./fs-capabilities.js";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { readRepoSnapshot } from "../src/repo-snapshot.js";
import { renderRepoHtml } from "../src/repo-view.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));

function temporaryDirectory(t, prefix = "pm-repo-view-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function gitEnvironment(home) {
  const config = join(home, "gitconfig");
  if (!existsSync(config)) writeFileSync(config, "", "utf8");
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: config,
  };
}

function git(repository, args, options = {}) {
  const result = spawnSync("git", ["-C", repository, ...args], {
    encoding: options.encoding ?? "utf8",
    env: options.env,
    input: options.input,
    timeout: 20000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, Buffer.from(result.stderr ?? []).toString("utf8"));
  return typeof result.stdout === "string" ? result.stdout.trim() : result.stdout;
}

function commit(repository, env, message) {
  git(repository, ["add", "-A"], { env });
  git(
    repository,
    [
      "-c",
      "user.name=Repository View Test",
      "-c",
      "user.email=repo-view@example.invalid",
      "commit",
      "-qm",
      message,
    ],
    { env },
  );
  return git(repository, ["rev-parse", "HEAD"], { env });
}

function commitWithMalformedPath(repository, env, path) {
  const blob = git(repository, ["hash-object", "-w", "--stdin"], {
    env,
    input: "x",
  });
  const tree = git(
    repository,
    ["hash-object", "--literally", "-t", "tree", "-w", "--stdin"],
    {
      env,
      input: Buffer.concat([
        Buffer.from(`100644 ${path}\0`, "utf8"),
        Buffer.from(blob, "hex"),
      ]),
    },
  );
  return git(
    repository,
    [
      "-c",
      "user.name=Repository View Test",
      "-c",
      "user.email=repo-view@example.invalid",
      "commit-tree",
      tree,
      "-m",
      "malformed path",
    ],
    { env },
  );
}

function createRepository(t, prefix = "pm-repo-fixture-") {
  const parent = temporaryDirectory(t, prefix);
  const home = join(parent, "home");
  const repository = join(parent, "sample-repository");
  mkdirSync(home);
  mkdirSync(repository);
  const env = gitEnvironment(home);
  git(repository, ["init", "-q"], { env });
  mkdirSync(join(repository, ".pm"));
  mkdirSync(join(repository, "docs"));
  mkdirSync(join(repository, "docs2"));
  mkdirSync(join(repository, "src"));
  mkdirSync(join(repository, "weird"));
  writeFileSync(join(repository, ".gitignore"), ".pm/\n", "utf8");
  writeFileSync(join(repository, "README"), "root\n", "utf8");
  writeFileSync(join(repository, "docs", "guide.md"), "guide\n", "utf8");
  writeFileSync(join(repository, "docs2", "keep.md"), "keep\n", "utf8");
  writeFileSync(join(repository, "src", "app.JS"), "export const app = 1;\n", "utf8");
  writeFileSync(join(repository, "src", "run"), "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(join(repository, "src", "run"), 0o755);
  writeFileSync(join(repository, "weird", "line\n\"quote.txt"), "odd", "utf8");
  if (process.platform !== "win32") {
    symlinkSync("README", join(repository, "readme-link"));
    const root = Buffer.from(`${repository}/`);
    const invalidName = Buffer.from([
      0x77,
      0x65,
      0x69,
      0x72,
      0x64,
      0x2f,
      0x62,
      0x61,
      0x64,
      0x2d,
      0xff,
      0x2e,
      0x62,
      0x69,
      0x6e,
    ]);
    writeFileSync(Buffer.concat([root, invalidName]), Buffer.from([0, 1, 2]));
  }
  const firstCommit = commit(repository, env, "initial files");
  git(
    repository,
    ["clone", "-q", "--no-checkout", repository, "vendor/module"],
    { env },
  );
  git(join(repository, "vendor", "module"), ["checkout", "-q", firstCommit], {
    env,
  });
  const head = commit(repository, env, "add synthetic gitlink");
  return { parent, home, repository, env, firstCommit, head };
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    env: { ...process.env, ...(options.env ?? {}) },
    timeout: 30000,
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

function exactKeys(value, keys) {
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort());
}

function utf8Sorted(values) {
  return [...values].sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")),
  );
}

function render(snapshot) {
  return renderRepoHtml(snapshot, {
    generatedAt: "2026-01-02T03:04:05.000Z",
  });
}

function sampleSnapshot(overrides = {}) {
  return {
    contract: "pm.repo-snapshot",
    version: 1,
    name: "calm-repository",
    commit: "a".repeat(40),
    excluded: 2,
    entries: [
      { path: ".gitignore", kind: "file", size: 5 },
      { path: "README", kind: "file", size: 4 },
      { path: "docs/guide.md", kind: "file", size: 1536 },
      { path: "src/.env", kind: "file", size: 2 },
      { path: "src/app.JS", kind: "file", size: 8300 },
      { path: "src/run", kind: "executable", size: 1024 },
      { path: "src/sym", kind: "symlink", size: 6 },
      { path: "vendor/module", kind: "submodule", size: null },
    ],
    changes: null,
    ...overrides,
  };
}

class FakeClassList {
  constructor() {
    this.values = new Set();
  }

  add(value) {
    this.values.add(value);
  }
}

function eventTarget(value = {}) {
  const listeners = new Map();
  return Object.assign(value, {
    addEventListener(type, listener) {
      const current = listeners.get(type) ?? [];
      current.push(listener);
      listeners.set(type, current);
    },
    dispatch(type) {
      for (const listener of listeners.get(type) ?? []) listener({ target: this });
    },
  });
}

function pageHarness(script) {
  function directory(parent) {
    const toggle = { open: false };
    const item = {
      hidden: false,
      parentElement: {
        closest(selector) {
          return selector === ".directory-item" ? parent : null;
        },
      },
      querySelector(selector) {
        return selector === ":scope > details.tree-node" ? toggle : null;
      },
    };
    return { item, toggle };
  }

  function file(path, extension, parent) {
    return {
      hidden: false,
      dataset: { path, extensionIndex: extension },
      parentElement: {
        closest(selector) {
          return selector === ".directory-item" ? parent : null;
        },
      },
    };
  }

  const rootDirectory = directory(null);
  const nestedDirectory = directory(rootDirectory.item);
  const matchingFile = file("src/nested/needle.js", "0", nestedDirectory.item);
  const otherFile = file("README", "1", null);
  const fileItems = [matchingFile, otherFile];
  const directoryItems = [rootDirectory.item, nestedDirectory.item];
  const tree = {
    querySelectorAll(selector) {
      if (selector === ".file-item") return fileItems;
      if (selector === ".directory-item") return directoryItems;
      return [];
    },
  };
  const search = eventTarget({
    value: "",
    focused: false,
    focus() {
      this.focused = true;
    },
  });
  const extension = eventTarget({ value: "" });
  const count = { textContent: "" };
  const empty = { hidden: true };
  const clear = eventTarget();
  const expand = eventTarget();
  const collapse = eventTarget();
  const controls = new Map([
    ["repo-tree", tree],
    ["path-search", search],
    ["extension-filter", extension],
    ["filter-count", count],
    ["empty-results", empty],
    ["expand-all", expand],
    ["collapse-all", collapse],
  ]);
  const document = {
    documentElement: { classList: new FakeClassList() },
    getElementById(id) {
      return controls.get(id) ?? null;
    },
    querySelectorAll(selector) {
      return selector === "[data-clear-filters]" ? [clear] : [];
    },
  };
  const window = eventTarget();
  runInNewContext(script, { document, window });
  return {
    rootDirectory,
    nestedDirectory,
    matchingFile,
    otherFile,
    search,
    extension,
    count,
    empty,
    clear,
    expand,
    collapse,
    window,
  };
}

test("readRepoSnapshot returns the exact pinned v1 shape, kinds, sizes, escaped invalid bytes, and byte order", { skip: NON_UTF8_SKIP }, (t) => {
  const fixture = createRepository(t);
  const beforeEntries = readdirSync(fixture.repository).sort();
  const snapshot = readRepoSnapshot({ projectDir: fixture.repository });

  exactKeys(snapshot, [
    "contract",
    "version",
    "name",
    "commit",
    "excluded",
    "entries",
    "changes",
  ]);
  assert.equal(snapshot.contract, "pm.repo-snapshot");
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.name, "sample-repository");
  assert.equal(snapshot.commit, fixture.head);
  assert.equal(snapshot.excluded, 0);
  assert.equal(snapshot.changes, null);
  assert.deepEqual(
    snapshot.entries.map(({ path }) => path),
    utf8Sorted(snapshot.entries.map(({ path }) => path)),
  );
  for (const entry of snapshot.entries) {
    exactKeys(entry, ["path", "kind", "size"]);
    assert.equal(entry.path.startsWith(fixture.repository), false);
  }
  assert.deepEqual(
    snapshot.entries.find(({ path }) => path === "src/app.JS"),
    { path: "src/app.JS", kind: "file", size: 22 },
  );
  assert.deepEqual(
    snapshot.entries.find(({ path }) => path === "src/run"),
    { path: "src/run", kind: "executable", size: 17 },
  );
  assert.deepEqual(
    snapshot.entries.find(({ path }) => path === "vendor/module"),
    { path: "vendor/module", kind: "submodule", size: null },
  );
  if (process.platform !== "win32") {
    assert.deepEqual(
      snapshot.entries.find(({ path }) => path === "readme-link"),
      { path: "readme-link", kind: "symlink", size: 6 },
    );
    assert.ok(snapshot.entries.some(({ path }) => path === "weird/bad-\\xFF.bin"));
  }
  assert.ok(snapshot.entries.some(({ path }) => path === 'weird/line\n"quote.txt'));
  assert.deepEqual(readdirSync(fixture.repository).sort(), beforeEntries);

  const old = readRepoSnapshot({
    projectDir: fixture.repository,
    ref: fixture.firstCommit,
  });
  assert.equal(old.commit, fixture.firstCommit);
  assert.equal(old.entries.some(({ path }) => path === "vendor/module"), false);
});

test("segment exclusions apply to commit entries and both sides of worktree renames without matching similar names", { skip: NON_UTF8_SKIP }, (t) => {
  const fixture = createRepository(t, "pm-repo-exclude-");
  git(fixture.repository, ["mv", "docs/guide.md", "moved-guide.md"], {
    env: fixture.env,
  });
  writeFileSync(join(fixture.repository, "docs2", "keep.md"), "changed\n", "utf8");
  writeFileSync(join(fixture.repository, "docs", "untracked.txt"), "hidden\n", "utf8");
  writeFileSync(join(fixture.repository, "docs2", "untracked.txt"), "shown\n", "utf8");

  const withoutWorktree = readRepoSnapshot({
    projectDir: fixture.repository,
    exclude: ["docs"],
  });
  assert.equal(withoutWorktree.changes, null);
  assert.equal(withoutWorktree.excluded, 1);
  assert.equal(withoutWorktree.entries.some(({ path }) => path.startsWith("docs/")), false);
  assert.equal(withoutWorktree.entries.some(({ path }) => path.startsWith("docs2/")), true);
  assert.equal(withoutWorktree.entries.some(({ path }) => path === "docs2/untracked.txt"), false);

  const snapshot = readRepoSnapshot({
    projectDir: fixture.repository,
    exclude: ["docs"],
    worktree: true,
  });
  assert.ok(Array.isArray(snapshot.changes));
  assert.equal(
    snapshot.changes.some(
      ({ path, from }) => path === "moved-guide.md" || from === "docs/guide.md",
    ),
    false,
  );
  assert.equal(snapshot.changes.some(({ path }) => path.startsWith("docs/")), false);
  assert.equal(snapshot.changes.some(({ path }) => path === "docs2/keep.md"), true);
  assert.equal(snapshot.changes.some(({ path }) => path === "docs2/untracked.txt"), true);
  assert.deepEqual(
    snapshot.changes.map(({ path }) => path),
    utf8Sorted(snapshot.changes.map(({ path }) => path)),
  );
  for (const change of snapshot.changes) {
    exactKeys(change, ["path", "from", "index", "worktree"]);
  }
});

test("worktree status preserves porcelain columns and rename sources", { skip: NON_UTF8_SKIP }, (t) => {
  const fixture = createRepository(t, "pm-repo-status-");
  git(fixture.repository, ["mv", "README", "RENAMED"], { env: fixture.env });
  writeFileSync(join(fixture.repository, "src", "app.JS"), "modified\n", "utf8");
  writeFileSync(join(fixture.repository, "added.txt"), "added\n", "utf8");
  git(fixture.repository, ["add", "added.txt"], { env: fixture.env });
  writeFileSync(
    join(fixture.repository, "copied.md"),
    readFileSync(join(fixture.repository, "docs2", "keep.md")),
  );
  writeFileSync(join(fixture.repository, "docs2", "keep.md"), "keep changed\n", "utf8");
  git(fixture.repository, ["add", "copied.md", "docs2/keep.md"], {
    env: fixture.env,
  });
  writeFileSync(join(fixture.repository, "untracked.txt"), "new\n", "utf8");

  const snapshot = readRepoSnapshot({
    projectDir: fixture.repository,
    worktree: true,
  });
  assert.deepEqual(
    snapshot.changes.find(({ path }) => path === "RENAMED"),
    { path: "RENAMED", from: "README", index: "R", worktree: " " },
  );
  assert.deepEqual(
    snapshot.changes.find(({ path }) => path === "src/app.JS"),
    { path: "src/app.JS", from: null, index: " ", worktree: "M" },
  );
  assert.deepEqual(
    snapshot.changes.find(({ path }) => path === "added.txt"),
    { path: "added.txt", from: null, index: "A", worktree: " " },
  );
  assert.deepEqual(
    snapshot.changes.find(({ path }) => path === "copied.md"),
    { path: "copied.md", from: "docs2/keep.md", index: "C", worktree: " " },
  );
  assert.deepEqual(
    snapshot.changes.find(({ path }) => path === "untracked.txt"),
    { path: "untracked.txt", from: null, index: "?", worktree: "?" },
  );
});

test("snapshot validation reports repository, ref, Git, and exclusion failures with contracted codes", { skip: NON_UTF8_SKIP }, (t) => {
  const fixture = createRepository(t, "pm-repo-errors-");
  const nonGit = temporaryDirectory(t, "pm-repo-non-git-");
  assert.throws(
    () => readRepoSnapshot({ projectDir: nonGit }),
    (error) => error?.code === "NOT_GIT_REPOSITORY",
  );
  assert.throws(
    () => readRepoSnapshot({ projectDir: join(fixture.repository, "src") }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => readRepoSnapshot({ projectDir: fixture.repository, ref: "missing" }),
    (error) => error?.code === "NOT_FOUND",
  );
  assert.throws(
    () => readRepoSnapshot({ projectDir: fixture.repository, ref: "--all" }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  for (const exclude of ["", "/docs", "docs/", "docs//x", ".", "a/../b"] ) {
    assert.throws(
      () => readRepoSnapshot({ projectDir: fixture.repository, exclude: [exclude] }),
      (error) => error?.code === "INVALID_ARGUMENT",
      exclude,
    );
  }
  for (const options of [
    null,
    [],
    {},
    { projectDir: fixture.repository, extra: true },
    { projectDir: fixture.repository, exclude: null },
    { projectDir: fixture.repository, worktree: null },
  ]) {
    assert.throws(
      () => readRepoSnapshot(options),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }

  const empty = temporaryDirectory(t, "pm-repo-unborn-");
  git(empty, ["init", "-q"], { env: fixture.env });
  assert.throws(
    () => readRepoSnapshot({ projectDir: empty }),
    (error) => error?.code === "NOT_FOUND",
  );

  for (const path of ["/leading", "a//b", "a/./b", "a/../b"]) {
    const malformedCommit = commitWithMalformedPath(
      fixture.repository,
      fixture.env,
      path,
    );
    assert.throws(
      () =>
        readRepoSnapshot({
          projectDir: fixture.repository,
          ref: malformedCommit,
        }),
      (error) => error?.code === "INVALID_ARGUMENT",
      path,
    );
  }

  const originalPath = process.env.PATH;
  process.env.PATH = temporaryDirectory(t, "pm-no-git-");
  try {
    assert.throws(
      () => readRepoSnapshot({ projectDir: fixture.repository }),
      (error) => error?.code === "GIT_FAILED",
    );
  } finally {
    process.env.PATH = originalPath;
  }
});

test("renderer is deterministic, non-mutating, escaped, isolated, and protected by exact hash CSP", () => {
  const snapshot = sampleSnapshot({
    name: "<script>bad()</script> repository\u0000\u202e",
    entries: [
      ...sampleSnapshot().entries,
      { path: "src/bad<script>.JS", kind: "file", size: 1 },
      { path: "src/lone-\ud800.txt", kind: "file", size: 1 },
    ],
  });
  const before = structuredClone(snapshot);
  const first = render(snapshot);
  const second = render(snapshot);
  assert.equal(first, second);
  assert.deepEqual(snapshot, before);
  assert.ok(first.indexOf("<!-- pm-skill:repo-html v1 -->") < 512);
  assert.match(first, /<html lang="zh-CN">/);
  assert.equal(first.includes("<script>bad()</script>"), false);
  assert.match(first, /&lt;script&gt;bad\(\)&lt;\/script&gt; repository/);
  assert.equal(first.includes("\u0000"), false);
  assert.ok(first.includes("\ufffd"));
  assert.match(first, /<bdi>[^<]*\u202e[^<]*<\/bdi>/u);
  assert.equal((first.match(/<style>/g) ?? []).length, 1);
  assert.equal((first.match(/<script>/g) ?? []).length, 1);
  assert.equal(/\sstyle\s*=/.test(first), false);
  assert.equal(/\son[a-z-]+\s*=/i.test(first), false);
  assert.equal(first.includes("<form"), false);
  assert.equal(first.includes("<a "), false);
  assert.equal(first.includes("unsafe-inline"), false);
  assert.match(first, /default-src 'none'/);

  const style = first.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  const script = first.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(style);
  assert.ok(script);
  const styleHash = createHash("sha256").update(style, "utf8").digest("base64");
  const scriptHash = createHash("sha256").update(script, "utf8").digest("base64");
  assert.ok(first.includes(`style-src 'sha256-${styleHash}'`));
  assert.ok(first.includes(`script-src 'sha256-${scriptHash}'`));
  assert.doesNotMatch(
    script,
    /\binnerHTML\b|\beval\s*\(|\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\blocalStorage\b|\bsessionStorage\b/iu,
  );
  assert.ok(style.includes("#257de0"));
  assert.ok(style.includes("#338ced"));
  assert.ok(style.includes("#ffffff"));
  assert.ok(style.includes("#191919"));
});

test("renderer emits compact directory-first native tree rows, sizes, extensions, charts, and static responsive/print behavior", () => {
  const html = render(sampleSnapshot());
  const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  assert.ok(style);
  assert.match(html, /提交 <bdi title="a{40}">a{12}<\/bdi>/);
  assert.match(html, /生成于 <bdi>2026-01-02 03:04 UTC<\/bdi>/);
  assert.match(html, /<li>只读快照<\/li>/);
  assert.match(html, /显示 8 \/ 8 个文件/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /8\.1 KB/);
  assert.match(html, /title="8300 字节"/);
  assert.match(html, />\.js<\/bdi>/);
  assert.match(html, />无扩展名<\/bdi>/);
  assert.match(html, />可执行<\/span>/);
  assert.match(html, />符号链接<\/span>/);
  assert.match(html, />子模块<\/span>/);
  assert.match(html, /根目录文件/);
  assert.match(html, /文件总大小/);
  assert.equal(html.includes("Blob 大小"), false);
  assert.match(html, /顶层大小/);
  assert.equal(html.includes('<details class="tree-node" open'), false);

  const docs = html.indexOf("docs/");
  const src = html.indexOf("src/");
  const vendor = html.indexOf("vendor/");
  const rootFile = html.indexOf("README");
  assert.ok(docs >= 0 && src > docs && vendor > src && rootFile > vendor);
  const srcStart = html.indexOf("src/");
  assert.ok(html.indexOf(".env", srcStart) < html.indexOf("app.JS", srcStart));
  assert.ok(html.indexOf("app.JS", srcStart) < html.indexOf("run", srcStart));
  assert.match(style, /\.children\s*\{[\s\S]*?border-inline-start/u);
  assert.match(style, /\.children\s*>\s*\.tree-item::before/u);
  assert.match(style, /grid-template-columns:\s*100px 126px minmax\(90px, 1fr\)/u);
  assert.match(style, /@media \(max-width: 560px\)/u);
  assert.match(style, /@media print/u);
  assert.match(style, /details::details-content\s*\{[\s\S]*?display:\s*block\s*!important/u);
  assert.match(style, /\.filters\s*\{[\s\S]*?background:\s*var\(--surface\)/u);
});

test("renderer includes worktree only when requested and labels staged, unstaged, untracked, rename, and conflict states", () => {
  const without = render(sampleSnapshot());
  assert.equal(without.includes("工作区改动"), false);

  const withChanges = render(
    sampleSnapshot({
      changes: [
        { path: "added.txt", from: null, index: "A", worktree: " " },
        { path: "conflict.txt", from: null, index: "U", worktree: "U" },
        { path: "modified.txt", from: null, index: " ", worktree: "M" },
        { path: "new-name.txt", from: "old-name.txt", index: "R", worktree: " " },
        { path: "untracked.txt", from: null, index: "?", worktree: "?" },
      ],
    }),
  );
  assert.match(withChanges, /工作区改动（仅 --worktree）/);
  assert.match(withChanges, /相对当前 HEAD 与暂存区，不一定对应上方所选提交/);
  assert.match(withChanges, /暂存：新增/);
  assert.match(withChanges, /未暂存：修改/);
  assert.match(withChanges, />未跟踪<\/span>/);
  assert.equal(withChanges.includes("未暂存：未跟踪"), false);
  assert.match(withChanges, /暂存：重命名/);
  assert.match(withChanges, /暂存：冲突/);
  assert.match(withChanges, /未暂存：冲突/);
  assert.match(withChanges, /old-name\.txt<\/bdi> → <bdi>new-name\.txt/);

  const clean = render(sampleSnapshot({ changes: [] }));
  assert.match(clean, /工作区没有改动/);
});

test("page script intersects path and extension filters, opens ancestors, restores state, and restores print state", () => {
  const html = render(sampleSnapshot());
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const page = pageHarness(script);
  page.nestedDirectory.toggle.open = true;

  assert.equal(page.count.textContent, "显示 2 / 2 个文件");
  page.search.value = "needle";
  page.search.dispatch("input");
  assert.equal(page.count.textContent, "显示 1 / 2 个文件");
  assert.equal(page.rootDirectory.toggle.open, true);
  assert.equal(page.nestedDirectory.toggle.open, true);
  assert.equal(page.matchingFile.hidden, false);
  assert.equal(page.otherFile.hidden, true);

  page.extension.value = "1";
  page.extension.dispatch("change");
  assert.equal(page.count.textContent, "显示 0 / 2 个文件");
  assert.equal(page.empty.hidden, false);

  page.clear.dispatch("click");
  assert.equal(page.rootDirectory.toggle.open, false);
  assert.equal(page.nestedDirectory.toggle.open, true);
  assert.equal(page.search.focused, true);
  assert.equal(page.count.textContent, "显示 2 / 2 个文件");

  page.collapse.dispatch("click");
  assert.equal(page.rootDirectory.toggle.open, false);
  assert.equal(page.nestedDirectory.toggle.open, false);
  page.expand.dispatch("click");
  assert.equal(page.rootDirectory.toggle.open, true);
  assert.equal(page.nestedDirectory.toggle.open, true);

  page.rootDirectory.toggle.open = true;
  page.nestedDirectory.toggle.open = false;
  page.window.dispatch("beforeprint");
  assert.equal(page.rootDirectory.toggle.open, true);
  assert.equal(page.nestedDirectory.toggle.open, true);
  page.window.dispatch("afterprint");
  assert.equal(page.rootDirectory.toggle.open, true);
  assert.equal(page.nestedDirectory.toggle.open, false);
});

test("renderer rejects malformed closed shapes and accepts empty commits", () => {
  const empty = render(sampleSnapshot({ entries: [], excluded: 0, changes: [] }));
  assert.match(empty, /此提交没有文件/);
  assert.match(empty, /工作区没有改动/);
  assert.match(empty, /显示 0 \/ 0 个文件/);

  const invalidValues = [
    null,
    {},
    { ...sampleSnapshot(), contract: "wrong" },
    { ...sampleSnapshot(), version: 2 },
    { ...sampleSnapshot(), commit: "short" },
    { ...sampleSnapshot(), entries: null },
    {
      ...sampleSnapshot(),
      entries: [{ path: "bad", kind: "submodule", size: 1 }],
    },
    {
      ...sampleSnapshot(),
      changes: [{ path: "bad", from: "old", index: "M", worktree: " " }],
    },
  ];
  for (const value of invalidValues) {
    assert.throws(
      () => renderRepoHtml(value, { generatedAt: "2026-01-02T03:04:05.000Z" }),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
  for (const path of ["/leading", "a//b", "a/./b", "a/../b"]) {
    for (const value of [
      {
        ...sampleSnapshot(),
        entries: [{ path, kind: "file", size: 1 }],
      },
      {
        ...sampleSnapshot(),
        changes: [{ path, from: null, index: "?", worktree: "?" }],
      },
      {
        ...sampleSnapshot(),
        changes: [{ path: "new", from: path, index: "R", worktree: " " }],
      },
    ]) {
      assert.throws(
        () =>
          renderRepoHtml(value, {
            generatedAt: "2026-01-02T03:04:05.000Z",
          }),
        (error) => error?.code === "INVALID_ARGUMENT",
        path,
      );
    }
  }
  assert.throws(
    () => renderRepoHtml(sampleSnapshot(), { generatedAt: "now" }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => renderRepoHtml(sampleSnapshot(), { generatedAt: "2026-01-02T03:04:05.000Z", extra: true }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => renderRepoHtml({ ...sampleSnapshot(), entries: new Array(20001).fill(null) }, { generatedAt: "2026-01-02T03:04:05.000Z" }),
    (error) => error?.code === "INVALID_ARGUMENT",
  );
});

test("CLI help lists both commands and repo export writes exact metadata, mode 0600, replaceable output, and no database", { skip: NON_UTF8_SKIP }, (t) => {
  const fixture = createRepository(t, "pm-repo-cli-");
  for (const args of [["--help"], ["help"], ["repo", "--help"], ["export", "--help"]]) {
    const result = runCli(args, { env: fixture.env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const help = parseLine(result.stdout);
    assert.match(help.usage, /html-cli\.js export/);
    assert.match(help.usage, /html-cli\.js repo/);
    assert.ok(help.command.export);
    assert.ok(help.command.repo);
  }

  const output = join(fixture.repository, ".pm", "repo.html");
  let result = runCli(["repo", "--project", fixture.repository], {
    env: fixture.env,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  let payload = parseLine(result.stdout);
  assert.deepEqual(Object.keys(payload), [
    "out",
    "commit",
    "files",
    "excluded",
    "worktree",
    "bytes",
    "gitIgnored",
  ]);
  assert.equal(payload.out, output);
  assert.equal(payload.commit, fixture.head);
  assert.equal(payload.files > 0, true);
  assert.equal(payload.excluded, 0);
  assert.equal(payload.worktree, null);
  assert.equal(payload.gitIgnored, true);
  const html = readFileSync(output, "utf8");
  assert.equal(payload.bytes, Buffer.byteLength(html, "utf8"));
  assert.ok(html.slice(0, 512).includes("<!-- pm-skill:repo-html v1 -->"));
  assertPosixMode(lstatSync(output).mode, 0o600);
  assert.equal(existsSync(join(fixture.repository, ".pm", "project.sqlite")), false);
  assert.deepEqual(
    readdirSync(join(fixture.repository, ".pm")).filter((name) => name.includes(".tmp-")),
    [],
  );

  result = runCli(["repo", "--project", fixture.repository], {
    env: fixture.env,
  });
  assert.equal(result.status, 0, result.stderr);
  payload = parseLine(result.stdout);
  assert.equal(payload.out, output);
  assertPosixMode(lstatSync(output).mode, 0o600);
});

test("CLI clears inherited GIT_TRACE for gitIgnored in both repo and export", { skip: NON_UTF8_SKIP }, async (t) => {
  const fixture = createRepository(t, "pm-repo-cli-trace-");
  const { ProjectStore } = await import("../src/project-store.js");
  ProjectStore.initialize(fixture.repository, {
    name: "Repository view trace test",
    objective: "Verify both HTML commands use the cleaned Git environment",
  });

  const cases = [
    {
      args: [
        "repo",
        "--project",
        fixture.repository,
        "--out",
        join(fixture.repository, ".pm", "repo-trace.html"),
      ],
      trace: join(fixture.parent, "repo-git-trace-must-not-exist"),
    },
    {
      args: [
        "export",
        "--project",
        fixture.repository,
        "--out",
        join(fixture.repository, ".pm", "plan-trace.html"),
      ],
      trace: join(fixture.parent, "export-git-trace-must-not-exist"),
    },
  ];

  for (const { args, trace } of cases) {
    const result = runCli(args, {
      env: { ...fixture.env, GIT_TRACE: trace },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(parseLine(result.stdout).gitIgnored, true);
    assert.equal(existsSync(trace), false);
  }
});

test("CLI supports ref, repeated excludes, worktree, relative output, and command-specific overwrite markers", { skip: NON_UTF8_SKIP }, (t) => {
  const fixture = createRepository(t, "pm-repo-cli-options-");
  writeFileSync(join(fixture.repository, "docs2", "keep.md"), "changed\n", "utf8");
  writeFileSync(join(fixture.repository, "untracked.txt"), "new\n", "utf8");
  const caller = temporaryDirectory(t, "pm-repo-caller-");
  const result = runCli(
    [
      "repo",
      "--project",
      fixture.repository,
      "--ref",
      fixture.firstCommit,
      "--exclude",
      "docs",
      "--exclude",
      "weird",
      "--worktree",
      "--out",
      "repo.html",
    ],
    { cwd: caller, env: fixture.env },
  );
  assert.equal(result.status, 0, result.stderr);
  const payload = parseLine(result.stdout);
  assert.equal(payload.out, join(caller, "repo.html"));
  assert.equal(payload.commit, fixture.firstCommit);
  assert.equal(payload.excluded >= 2, true);
  assert.equal(payload.worktree, 2);
  const html = readFileSync(payload.out, "utf8");
  assert.equal(html.includes("docs/guide.md"), false);
  assert.equal(html.includes("weird/"), false);
  assert.equal(html.includes("untracked.txt"), true);

  const planMarked = join(caller, "plan-marked.html");
  writeFileSync(planMarked, "<!-- pm-skill:plan-html v1 -->\nkeep", "utf8");
  assertFailure(
    runCli(["repo", "--project", fixture.repository, "--out", planMarked], {
      env: fixture.env,
    }),
    "OUTPUT_EXISTS",
  );
  assert.match(readFileSync(planMarked, "utf8"), /keep/);

  const repoMarked = join(caller, "repo-marked.html");
  writeFileSync(repoMarked, "<!-- pm-skill:repo-html v1 -->\nkeep", "utf8");
  const replaced = runCli(
    ["repo", "--project", fixture.repository, "--out", repoMarked],
    { env: fixture.env },
  );
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.equal(readFileSync(repoMarked, "utf8").includes("\nkeep"), false);
});

test("CLI emits contracted errors without output files or Git stderr", { skip: NON_UTF8_SKIP }, (t) => {
  const fixture = createRepository(t, "pm-repo-cli-errors-");
  const nonGit = temporaryDirectory(t, "pm-repo-cli-non-git-");
  const output = join(fixture.parent, "failure.html");
  assertFailure(
    runCli(["repo", "--project", nonGit, "--out", output], { env: fixture.env }),
    "NOT_GIT_REPOSITORY",
  );
  assert.equal(existsSync(output), false);

  assertFailure(
    runCli(
      ["repo", "--project", join(fixture.repository, "src"), "--out", output],
      { env: fixture.env },
    ),
    "INVALID_ARGUMENT",
  );
  assertFailure(
    runCli(
      ["repo", "--project", fixture.repository, "--ref", "missing", "--out", output],
      { env: fixture.env },
    ),
    "NOT_FOUND",
  );
  for (const args of [
    [],
    ["unknown"],
    ["repo"],
    ["repo", "--project"],
    ["repo", "--project", fixture.repository, "--worktree", "--worktree"],
    ["repo", "--project", fixture.repository, "--ref", "-bad"],
    ["repo", "--project", fixture.repository, "--exclude", "a/../b"],
    ["repo", "--project", fixture.repository, "extra"],
  ]) {
    assertFailure(runCli(args, { env: fixture.env }), "INVALID_ARGUMENT");
  }
  assert.equal(existsSync(output), false);

  const missingParent = join(fixture.parent, "missing", "repo.html");
  assertFailure(
    runCli(
      ["repo", "--project", fixture.repository, "--out", missingParent],
      { env: fixture.env },
    ),
    "INVALID_ARGUMENT",
  );
  assert.equal(existsSync(dirname(missingParent)), false);
});
