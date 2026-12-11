import assert from "node:assert/strict";
import { NON_UTF8_SKIP, WINDOWS_NAME_SKIP } from "./fs-capabilities.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

const POSIX_GIT_FIXTURE_SKIP = process.platform === "win32" ? "fsmonitor fixture is a POSIX shell script" : false;

const REPO_SNAPSHOT_URL = new URL("../src/repo-snapshot.js", import.meta.url);
const REPO_VIEW_URL = new URL("../src/repo-view.js", import.meta.url);
const GENERATED_AT = "2026-07-08T09:10:11.000Z";
const REPO_MARKER = "<!-- pm-skill:repo-html v1 -->";
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function temporaryDirectory(t, prefix = "pm-repo-view-acceptance-") {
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
    timeout: options.timeout ?? 20000,
    maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(
    result.status,
    options.status ?? 0,
    options.binary ? result.stderr?.toString("utf8") : result.stderr,
  );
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
  runGit(fixture, ["config", "user.name", "AUTHOR-NAME-MUST-NOT-LEAK"]);
  runGit(fixture, ["config", "user.email", "author-secret@example.invalid"]);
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
      GIT_AUTHOR_DATE: `2001-01-${day}T00:00:00Z`,
      GIT_COMMITTER_DATE: `2001-01-${day}T00:00:00Z`,
    },
  });
  return runGit(fixture, ["rev-parse", "HEAD"]).stdout.trim();
}

function commitIndex(fixture, message) {
  fixture.commitNumber += 1;
  const day = String(fixture.commitNumber).padStart(2, "0");
  runGit(fixture, ["commit", "-q", "-m", message], {
    env: {
      GIT_AUTHOR_DATE: `2001-01-${day}T00:00:00Z`,
      GIT_COMMITTER_DATE: `2001-01-${day}T00:00:00Z`,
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

function canonicalEscapes(value) {
  return value.replace(/\\x([0-9a-f]{2})/giu, (_, hex) => `\\x${hex.toUpperCase()}`);
}

function readGitTree(fixture, ref = "HEAD") {
  const output = runGit(fixture, ["ls-tree", "-rz", "--long", ref], { binary: true }).stdout;
  return splitNul(output).map((record) => {
    const tab = record.indexOf(0x09);
    assert.ok(tab > 0, "ls-tree record lacks a tab separator");
    const header = record.subarray(0, tab).toString("ascii");
    const match = /^(\d{6}) ([a-z]+) ([0-9a-f]+)\s+(-|\d+)$/u.exec(header);
    assert.ok(match, `unexpected ls-tree header: ${header}`);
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
  const output = runGit(
    fixture,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { binary: true },
  ).stdout;
  const fields = splitNul(output);
  const records = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    assert.ok(field.length >= 4, "short porcelain status record");
    const status = field.subarray(0, 2).toString("ascii");
    assert.equal(field[2], 0x20, "porcelain status lacks its separator");
    const pathBytes = field.subarray(3);
    let fromBytes = null;
    if (status[0] === "R" || status[0] === "C") {
      index += 1;
      assert.ok(index < fields.length, "rename/copy status lacks its source path");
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

function kindForMode(mode) {
  if (mode === "100644") return "file";
  if (mode === "100755") return "executable";
  if (mode === "120000") return "symlink";
  if (mode === "160000") return "submodule";
  assert.fail(`unexpected fixture mode ${mode}`);
}

function makeRichRepository(t) {
  const fixture = initializeRepository(t, "repo <unsafe> \u202E display");
  const contentSentinel = "FILE-CONTENT-MUST-NOT-LEAK";
  writeRepoFile(fixture, ".gitignore", "*.tmp\n");
  writeRepoFile(fixture, "-leading", "dash");
  writeRepoFile(fixture, "README", "root");
  writeRepoFile(fixture, "docs/guide.md", "guide");
  writeRepoFile(fixture, "docs2/keep.md", "keep");
  writeRepoFile(fixture, "line\nbreak.txt", "line");
  writeRepoFile(fixture, 'quote"<&>.txt', "quote");
  writeRepoFile(fixture, "src/main.JS", Buffer.alloc(1536, 0x61));
  const executable = writeRepoFile(fixture, "bin/run", "#!/usr/bin/env node\n");
  chmodSync(executable, 0o755);
  writeRepoFile(fixture, "中文/文件.TXT", contentSentinel);
  symlinkSync("README", join(fixture.repo, "readme-link"));
  if (process.platform !== "win32") {
    const invalidPath = Buffer.concat([
      Buffer.from(`${fixture.repo}/invalid-`),
      Buffer.from([0x80]),
      Buffer.from(".bin"),
    ]);
    writeFileSync(invalidPath, "invalid-byte-name");
  }
  const firstCommit = commitAll(fixture, "COMMIT-MESSAGE-MUST-NOT-LEAK");
  runGit(fixture, ["update-index", "--add", "--cacheinfo", `160000,${firstCommit},vendor/module`]);
  mkdirSync(join(fixture.repo, "vendor/module"), { recursive: true });
  const commit = commitIndex(fixture, "SECOND-COMMIT-MESSAGE-MUST-NOT-LEAK");
  runGit(fixture, ["remote", "add", "origin", "https://REMOTE-URL-MUST-NOT-LEAK.invalid/private.git"]);

  const tree = readGitTree(fixture, commit);
  assert.ok(tree.some(({ mode, path }) => mode === "100755" && path === "bin/run"));
  assert.ok(tree.some(({ mode, path }) => mode === "120000" && path === "readme-link"));
  assert.ok(tree.some(({ mode, path }) => mode === "160000" && path === "vendor/module"));
  if (process.platform !== "win32") {
    assert.ok(tree.some(({ path }) => path === "invalid-\\x80.bin"));
  }
  assert.deepEqual(readGitStatus(fixture), []);
  return { ...fixture, commit, tree, contentSentinel };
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
      } else {
        captured.push([name, "other", stat.mode]);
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

function exactKeys(value, expected) {
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort());
}

async function expectCode(operation, code) {
  try {
    await operation();
  } catch (error) {
    assert.equal(error?.code, code, error?.stack ?? String(error));
    return error;
  }
  assert.fail(`expected ${code}`);
}

function repoSnapshot(overrides = {}) {
  const entries = overrides.entries ?? [
    { path: ".gitignore", kind: "file", size: 4 },
    { path: "LICENSE-ROOT-UNIQUE", kind: "file", size: 0 },
    { path: "bin/run-unique", kind: "executable", size: 1536 },
    { path: "docs/guide-unique.MD", kind: "file", size: 1024 },
    { path: "readme-link", kind: "symlink", size: 6 },
    { path: "src/app-unique.js", kind: "file", size: 2048 },
    { path: "vendor/module", kind: "submodule", size: null },
  ];
  entries.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
  return {
    contract: "pm.repo-snapshot",
    version: 1,
    name: overrides.name ?? "synthetic-repository",
    commit: overrides.commit ?? "0123456789abcdef0123456789abcdef01234567",
    excluded: overrides.excluded ?? 0,
    entries,
    changes: Object.hasOwn(overrides, "changes") ? overrides.changes : null,
  };
}

function decodeHtml(value) {
  return value.replace(
    /&(amp|lt|gt|quot|#39|#x[0-9a-f]+|#[0-9]+);/giu,
    (match, entity) => {
      const normalized = entity.toLowerCase();
      if (normalized === "amp") return "&";
      if (normalized === "lt") return "<";
      if (normalized === "gt") return ">";
      if (normalized === "quot") return '"';
      if (normalized === "#39") return "'";
      if (normalized.startsWith("#x")) return String.fromCodePoint(Number.parseInt(normalized.slice(2), 16));
      if (normalized.startsWith("#")) return String.fromCodePoint(Number.parseInt(normalized.slice(1), 10));
      return match;
    },
  );
}

function parseAttributes(source) {
  const attributes = Object.create(null);
  const body = source.replace(/^<\/?\s*[^\s/>]+/u, "").replace(/\/?\s*>$/u, "");
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (const match of body.matchAll(pattern)) {
    const [, name, doubleQuoted, singleQuoted, bare] = match;
    attributes[name.toLowerCase()] = decodeHtml(doubleQuoted ?? singleQuoted ?? bare ?? "");
  }
  return attributes;
}

function parseDocument(html) {
  const scrubbed = html
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/giu, "$1$2")
    .replace(/(<style\b[^>]*>)[\s\S]*?(<\/style>)/giu, "$1$2");
  const root = { tag: "#document", attrs: {}, children: [], parent: null };
  const stack = [root];
  const tokens = scrubbed.match(/<!--[\s\S]*?-->|<![^>]*>|<\/?[A-Za-z][^>]*>|[^<]+/gu) ?? [];
  for (const token of tokens) {
    if (token.startsWith("<!--") || /^<!/u.test(token)) continue;
    if (token.startsWith("</")) {
      const tag = token.match(/^<\/\s*([^\s>]+)/u)?.[1]?.toLowerCase();
      while (stack.length > 1) {
        const current = stack.pop();
        if (current.tag === tag) break;
      }
      continue;
    }
    if (token.startsWith("<")) {
      const tag = token.match(/^<\s*([^\s/>]+)/u)?.[1]?.toLowerCase();
      if (!tag) continue;
      const parent = stack.at(-1);
      const node = { tag, attrs: parseAttributes(token), children: [], parent };
      parent.children.push(node);
      if (!VOID_ELEMENTS.has(tag) && !token.endsWith("/>")) stack.push(node);
      continue;
    }
    if (token !== "") stack.at(-1).children.push({ tag: "#text", text: token, parent: stack.at(-1) });
  }
  return root;
}

function descendants(root, predicate) {
  const found = [];
  const visit = (node) => {
    if (predicate(node)) found.push(node);
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return found;
}

function nodeText(node) {
  if (node.tag === "#text") return decodeHtml(node.text);
  return (node.children ?? []).map(nodeText).join("");
}

function visibleText(html) {
  return nodeText(parseDocument(html)).replace(/\s+/gu, " ").trim();
}

function inlineContents(html, tag) {
  return [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "giu"))]
    .map((match) => match[1]);
}

function inlineContent(html, tag) {
  const matches = inlineContents(html, tag);
  assert.equal(matches.length, 1, `expected one inline ${tag}`);
  return matches[0];
}

function sha256Source(value) {
  return `sha256-${createHash("sha256").update(value, "utf8").digest("base64")}`;
}

function closest(node, tag) {
  let current = node;
  while (current) {
    if (current.tag === tag) return current;
    current = current.parent;
  }
  return null;
}

async function render(snapshot, generatedAt = GENERATED_AT) {
  const { renderRepoHtml } = await import(REPO_VIEW_URL);
  return renderRepoHtml(snapshot, { generatedAt });
}

function expectedSnapshotEntries(tree) {
  return tree.map((entry) => ({
    path: entry.path,
    kind: kindForMode(entry.mode),
    size: entry.mode === "160000" ? null : entry.size,
  }));
}

test("readRepoSnapshot returns the closed v1 commit shape with real Git kinds, blob sizes, hostile names, invalid UTF-8 escaping, and byte order", { skip: NON_UTF8_SKIP }, async (t) => {
  const fixture = makeRichRepository(t);
  const expected = expectedSnapshotEntries(fixture.tree);
  const { readRepoSnapshot } = await import(REPO_SNAPSHOT_URL);
  const snapshot = await readRepoSnapshot({
    projectDir: fixture.repo,
    ref: "HEAD",
    exclude: [],
    worktree: false,
  });

  exactKeys(snapshot, ["contract", "version", "name", "commit", "excluded", "entries", "changes"]);
  assert.equal(snapshot.contract, "pm.repo-snapshot");
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.name, basename(fixture.repo));
  assert.equal(snapshot.commit, fixture.commit);
  assert.equal(snapshot.excluded, 0);
  assert.equal(snapshot.changes, null);
  assert.equal(snapshot.entries.length, expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    exactKeys(snapshot.entries[index], ["path", "kind", "size"]);
    assert.equal(canonicalEscapes(snapshot.entries[index].path), expected[index].path);
    assert.equal(snapshot.entries[index].kind, expected[index].kind);
    assert.equal(snapshot.entries[index].size, expected[index].size);
  }
  assert.ok(snapshot.entries.some(({ path }) => path === "line\nbreak.txt"));
  assert.ok(snapshot.entries.some(({ path }) => path === 'quote"<&>.txt'));
  assert.ok(snapshot.entries.some(({ path }) => path === "中文/文件.TXT"));
  if (process.platform !== "win32") {
    assert.ok(snapshot.entries.some(({ path }) => canonicalEscapes(path) === "invalid-\\x80.bin"));
    assert.equal(JSON.stringify(snapshot).includes("�"), false);
  }
  assert.deepEqual(
    snapshot.entries.map(({ path }) => canonicalEscapes(path)),
    expected.map(({ path }) => path),
  );
  const serialized = JSON.stringify(snapshot);
  for (const forbidden of [
    fixture.repo,
    fixture.contentSentinel,
    "AUTHOR-NAME-MUST-NOT-LEAK",
    "COMMIT-MESSAGE-MUST-NOT-LEAK",
    "REMOTE-URL-MUST-NOT-LEAK",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `snapshot leaked ${forbidden}`);
  }
});

test("exclude paths are literal segment-bounded repository paths, affect commit entries, and count each excluded entry once", { skip: NON_UTF8_SKIP }, async (t) => {
  const fixture = makeRichRepository(t);
  const { readRepoSnapshot } = await import(REPO_SNAPSHOT_URL);
  const snapshot = await readRepoSnapshot({
    projectDir: fixture.repo,
    ref: fixture.commit,
    exclude: ["docs", "-leading", "docs"],
    worktree: false,
  });
  const excluded = fixture.tree.filter(({ path }) =>
    path === "docs" || path.startsWith("docs/") || path === "-leading",
  );
  assert.equal(snapshot.excluded, excluded.length);
  assert.equal(snapshot.entries.some(({ path }) => path.startsWith("docs/")), false);
  assert.equal(snapshot.entries.some(({ path }) => path === "-leading"), false);
  assert.equal(snapshot.entries.some(({ path }) => path === "docs2/keep.md"), true);

  const literalWildcard = await readRepoSnapshot({
    projectDir: fixture.repo,
    ref: fixture.commit,
    exclude: ["*.md"],
    worktree: false,
  });
  assert.equal(literalWildcard.excluded, 0);
  assert.equal(literalWildcard.entries.length, fixture.tree.length);
});

test("worktree changes match real porcelain columns, preserve rename sources, sort by path bytes, and stay absent by default", { skip: WINDOWS_NAME_SKIP }, async (t) => {
  const fixture = initializeRepository(t, "worktree-repository");
  for (const [path, value] of [
    ["both.txt", "base\n"],
    ["deleted.txt", "delete\n"],
    ["rename-old.txt", "rename\n"],
    ["unstaged.txt", "base\n"],
  ]) writeRepoFile(fixture, path, value);
  const commit = commitAll(fixture, "worktree base");

  runGit(fixture, ["mv", "--", "rename-old.txt", "z-renamed.txt"]);
  appendFileSync(join(fixture.repo, "unstaged.txt"), "unstaged\n");
  appendFileSync(join(fixture.repo, "both.txt"), "indexed\n");
  runGit(fixture, ["add", "--", "both.txt"]);
  appendFileSync(join(fixture.repo, "both.txt"), "worktree\n");
  unlinkSync(join(fixture.repo, "deleted.txt"));
  writeRepoFile(fixture, "staged-new.txt", "new\n");
  runGit(fixture, ["add", "--", "staged-new.txt"]);
  writeRepoFile(fixture, "untracked <hostile>\nname.txt", "untracked\n");

  const porcelain = readGitStatus(fixture);
  assert.ok(porcelain.some(({ status, path, from }) => status === "R " && path === "z-renamed.txt" && from === "rename-old.txt"));
  assert.ok(porcelain.some(({ status, path }) => status === "MM" && path === "both.txt"));
  assert.ok(porcelain.some(({ status, path }) => status === " M" && path === "unstaged.txt"));
  assert.ok(porcelain.some(({ status, path }) => status === " D" && path === "deleted.txt"));
  assert.ok(porcelain.some(({ status, path }) => status === "A " && path === "staged-new.txt"));
  assert.ok(porcelain.some(({ status, path }) => status === "??" && path === "untracked <hostile>\nname.txt"));

  const { readRepoSnapshot } = await import(REPO_SNAPSHOT_URL);
  const withoutWorktree = await readRepoSnapshot({
    projectDir: fixture.repo,
    ref: "HEAD",
    exclude: [],
    worktree: false,
  });
  assert.equal(withoutWorktree.commit, commit);
  assert.equal(withoutWorktree.changes, null);
  assert.equal(JSON.stringify(withoutWorktree).includes("untracked <hostile>"), false);
  assert.ok(withoutWorktree.entries.some(({ path }) => path === "rename-old.txt"));
  assert.equal(withoutWorktree.entries.some(({ path }) => path === "z-renamed.txt"), false);

  const withWorktree = await readRepoSnapshot({
    projectDir: fixture.repo,
    ref: "HEAD",
    exclude: [],
    worktree: true,
  });
  const expected = [...porcelain]
    .sort((left, right) => Buffer.compare(left.pathBytes, right.pathBytes))
    .map(({ status, path, from }) => ({
      path,
      from,
      index: status[0],
      worktree: status[1],
    }));
  assert.deepEqual(withWorktree.changes, expected);
  for (const change of withWorktree.changes) exactKeys(change, ["path", "from", "index", "worktree"]);

  const excludeNew = await readRepoSnapshot({
    projectDir: fixture.repo,
    ref: "HEAD",
    exclude: ["z-renamed.txt"],
    worktree: true,
  });
  assert.equal(excludeNew.changes.some(({ path }) => path === "z-renamed.txt"), false);
  assert.ok(excludeNew.entries.some(({ path }) => path === "rename-old.txt"));

  const excludeOld = await readRepoSnapshot({
    projectDir: fixture.repo,
    ref: "HEAD",
    exclude: ["rename-old.txt"],
    worktree: true,
  });
  assert.equal(excludeOld.excluded, 1);
  assert.equal(excludeOld.entries.some(({ path }) => path === "rename-old.txt"), false);
  assert.equal(excludeOld.changes.some(({ path }) => path === "z-renamed.txt"), false);
});

test("a selected commit remains separate from a clean current HEAD worktree, and snapshot reads leave every repository byte unchanged", async (t) => {
  const fixture = initializeRepository(t, "commit-separation");
  writeRepoFile(fixture, "old-only.txt", "old\n");
  writeRepoFile(fixture, "shared.txt", "first\n");
  const oldCommit = commitAll(fixture, "old commit");
  unlinkSync(join(fixture.repo, "old-only.txt"));
  writeRepoFile(fixture, "new-only.txt", "new\n");
  writeRepoFile(fixture, "shared.txt", "second\n");
  const headCommit = commitAll(fixture, "new commit");
  assert.notEqual(oldCommit, headCommit);
  assert.deepEqual(readGitStatus(fixture), []);
  const oldTree = readGitTree(fixture, oldCommit);
  const before = captureTree(fixture.repo);

  const { readRepoSnapshot } = await import(REPO_SNAPSHOT_URL);
  const snapshot = await readRepoSnapshot({
    projectDir: fixture.repo,
    ref: oldCommit,
    exclude: [],
    worktree: true,
  });
  assert.equal(snapshot.commit, oldCommit);
  assert.deepEqual(snapshot.entries, expectedSnapshotEntries(oldTree));
  assert.deepEqual(snapshot.changes, []);
  assert.ok(snapshot.entries.some(({ path }) => path === "old-only.txt"));
  assert.equal(snapshot.entries.some(({ path }) => path === "new-only.txt"), false);
  assert.deepEqual(captureTree(fixture.repo), before);
});

test("Git subprocesses clear inherited GIT_* variables, disable a configured fsmonitor command, avoid trace writes, and preserve repository bytes", { skip: POSIX_GIT_FIXTURE_SKIP }, (t) => {
  const fixture = initializeRepository(t, "protected-repository");
  writeRepoFile(fixture, "tracked.txt", "tracked\n");
  const commit = commitAll(fixture, "protected commit");
  const monitor = installVerifiedFsmonitor(fixture);

  const decoy = initializeRepository(t, "decoy-repository");
  writeRepoFile(decoy, "decoy.txt", "decoy\n");
  commitAll(decoy, "decoy commit");
  const trace = join(fixture.root, "git-trace-must-not-exist");
  const before = captureTree(fixture.repo);
  const script = `
    import { readRepoSnapshot } from ${JSON.stringify(REPO_SNAPSHOT_URL.href)};
    const snapshot = await readRepoSnapshot(JSON.parse(process.argv[1]));
    process.stdout.write(JSON.stringify(snapshot));
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", script, JSON.stringify({
      projectDir: fixture.repo,
      ref: "HEAD",
      exclude: [],
      worktree: true,
    })],
    {
      encoding: "utf8",
      timeout: 20000,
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
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const snapshot = JSON.parse(result.stdout);
  assert.equal(snapshot.commit, commit);
  assert.deepEqual(snapshot.changes, []);
  assert.ok(snapshot.entries.some(({ path }) => path === "tracked.txt"));
  assert.equal(snapshot.entries.some(({ path }) => path === "decoy.txt"), false);
  assert.equal(existsSync(monitor.marker), false, "configured fsmonitor command ran");
  assert.equal(existsSync(trace), false, "inherited GIT_TRACE was honored");
  assert.deepEqual(captureTree(fixture.repo), before);
});

test("readRepoSnapshot rejects non-roots, non-repositories, bad refs, and invalid exclude/ref arguments with contract codes", async (t) => {
  const fixture = initializeRepository(t, "validation-repository");
  writeRepoFile(fixture, "dir/file.txt", "file\n");
  commitAll(fixture, "validation commit");
  const nonGit = temporaryDirectory(t, "pm-repo-view-non-git-");
  const unborn = initializeRepository(t, "unborn-repository");
  const blob = runGit(fixture, ["hash-object", "-w", "--stdin"], { input: "blob" }).stdout.trim();
  assert.equal(runGit(fixture, ["cat-file", "-t", blob]).stdout.trim(), "blob");

  const { readRepoSnapshot } = await import(REPO_SNAPSHOT_URL);
  await expectCode(() => readRepoSnapshot({ projectDir: join(fixture.repo, "dir"), ref: "HEAD", exclude: [], worktree: false }), "INVALID_ARGUMENT");
  await expectCode(() => readRepoSnapshot({ projectDir: nonGit, ref: "HEAD", exclude: [], worktree: false }), "NOT_GIT_REPOSITORY");
  await expectCode(() => readRepoSnapshot({ projectDir: unborn.repo, ref: "HEAD", exclude: [], worktree: false }), "NOT_FOUND");
  await expectCode(() => readRepoSnapshot({ projectDir: fixture.repo, ref: "missing-ref", exclude: [], worktree: false }), "NOT_FOUND");
  await expectCode(() => readRepoSnapshot({ projectDir: fixture.repo, ref: blob, exclude: [], worktree: false }), "NOT_FOUND");
  await expectCode(() => readRepoSnapshot({ projectDir: fixture.repo, ref: "-bad", exclude: [], worktree: false }), "INVALID_ARGUMENT");
  for (const exclude of [[""], ["/absolute"], ["."], [".."], ["a//b"], ["a/./b"], ["a/../b"], ["trailing/"]]) {
    await expectCode(() => readRepoSnapshot({ projectDir: fixture.repo, ref: "HEAD", exclude, worktree: false }), "INVALID_ARGUMENT");
  }
  await expectCode(() => readRepoSnapshot({ projectDir: fixture.repo, ref: "HEAD", exclude: [], worktree: "yes" }), "INVALID_ARGUMENT");
});

test("repository page is deterministic, non-mutating, marked, and renders header, exact sizes, kinds, native tree order, and empty commit state", async (t) => {
  const snapshot = repoSnapshot();
  const before = structuredClone(snapshot);
  const first = await render(snapshot);
  const second = await render(structuredClone(snapshot));
  assert.equal(first, second);
  assert.deepEqual(snapshot, before);
  assert.ok(first.indexOf(REPO_MARKER) >= 0 && first.indexOf(REPO_MARKER) < 512);

  const document = parseDocument(first);
  const text = nodeText(document).replace(/\s+/gu, " ");
  assert.ok(text.includes(snapshot.name));
  assert.ok(text.includes(snapshot.commit.slice(0, 12)));
  assert.match(text, /2026[\s\S]{0,40}(?:09:10|T09:10)/u);
  assert.match(text, /只读快照/u);
  assert.match(text, /文件总大小/u);
  assert.doesNotMatch(text, /Blob/iu);
  assert.match(text, /7\s*个文件/u);
  assert.match(text, /已排除\s*0/u);
  assert.match(text, /子模块/u);
  assert.ok(text.includes("run-unique"));
  assert.ok(text.includes("guide-unique.MD"));
  assert.ok(text.includes("app-unique.js"));
  assert.ok(text.includes("LICENSE-ROOT-UNIQUE"));

  const totalBytes = snapshot.entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
  const titles = descendants(document, (node) => node.attrs?.title !== undefined).map((node) => node.attrs.title);
  assert.ok(titles.some((title) => title.includes(String(totalBytes))), "total exact byte title is missing");
  for (const size of [1536, 1024, 2048, 6]) {
    assert.ok(titles.some((title) => title.includes(String(size))), `exact byte title missing for ${size}`);
  }
  assert.match(text, /1(?:\.5)?\s*KB/u);

  const details = descendants(document, (node) => node.tag === "details");
  const directoryDisclosure = (name) => details.find((node) => {
    const summary = node.children.find((child) => child.tag === "summary");
    return summary && nodeText(summary).includes(name);
  });
  for (const directory of ["bin", "docs", "src", "vendor"]) {
    const disclosure = directoryDisclosure(directory);
    assert.ok(disclosure, `missing native details for ${directory}`);
    assert.equal(Object.hasOwn(disclosure.attrs, "open"), false, `${directory} should be collapsed initially`);
  }
  const orderedLeafNames = ["run-unique", "guide-unique.MD", "app-unique.js", "module", ".gitignore", "LICENSE-ROOT-UNIQUE", "readme-link"];
  let offset = -1;
  for (const name of orderedLeafNames) {
    const next = first.indexOf(name, offset + 1);
    assert.ok(next > offset, `tree item is missing or out of directory-first byte order: ${name}`);
    offset = next;
  }

  const empty = repoSnapshot({ entries: [] });
  const emptyHtml = await render(empty);
  assert.match(visibleText(emptyHtml), /(?:空提交|没有|无).*(?:文件|条目)|(?:文件|条目).*(?:为空|为 0)/u);
});

test("top-level size chart keeps the largest eight buckets, combines the rest, and extension controls normalize case while preserving no-extension files", async () => {
  const entries = [];
  const groups = [];
  for (let index = 0; index < 10; index += 1) {
    const name = `chart-${String.fromCharCode(97 + index)}`;
    const size = 10_000 - index * 700;
    groups.push({ name, size });
    entries.push({ path: `${name}/file-${index}.${index % 2 === 0 ? "JS" : "txt"}`, kind: "file", size });
  }
  entries.push({ path: ".gitignore", kind: "file", size: 100 });
  entries.push({ path: "ROOTFILE", kind: "file", size: 9_650 });
  const snapshot = repoSnapshot({ entries });
  const html = await render(snapshot);
  const document = parseDocument(html);
  const headings = descendants(document, (node) => /^h[1-6]$/u.test(node.tag));
  const chartHeading = headings.find((node) => /顶层.*大小/u.test(nodeText(node)));
  assert.ok(chartHeading, "top-level size chart has no semantic heading");
  const chartSection = closest(chartHeading, "section") ?? chartHeading.parent;
  const chartText = nodeText(chartSection).replace(/\s+/gu, " ");
  const buckets = [
    ...groups,
    { name: "根目录文件", size: 9_750 },
  ].sort((left, right) => right.size - left.size || Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)));
  for (const { name } of buckets.slice(0, 8)) assert.ok(chartText.includes(name), `chart omitted top bucket ${name}`);
  for (const { name } of buckets.slice(8)) assert.equal(chartText.includes(name), false, `chart did not combine ${name}`);
  assert.match(chartText, /其他/u);

  const prompts = descendants(document, (node) => node.tag === "label" || node.tag === "legend");
  const extensionPrompt = prompts.find((node) => /扩展名/u.test(nodeText(node)));
  assert.ok(extensionPrompt, "extension filter has no accessible prompt");
  const associatedId = extensionPrompt.attrs.for;
  const associated = associatedId
    ? descendants(document, (node) => node.attrs?.id === associatedId)[0]
    : null;
  const extensionRegion = associated ?? closest(extensionPrompt, "fieldset") ?? extensionPrompt.parent;
  const extensionControls = descendants(
    extensionRegion,
    (node) => ["button", "input", "select"].includes(node.tag),
  );
  assert.ok(extensionControls.length >= 1, "extension prompt has no interactive control");
  const extensionOptions = descendants(extensionRegion, (node) => node.tag === "option");
  assert.ok(extensionOptions.length >= 1, "extension control has no options");
  const extensionLabels = extensionOptions.map((option) => nodeText(option).replace(/\s+/gu, " ").trim());
  assert.ok(extensionLabels.some((label) => /(?:^|\s)\.?js(?:\s|$)/iu.test(label)));
  assert.ok(extensionLabels.some((label) => /无扩展名/u.test(label)));
  assert.equal(extensionLabels.some((label) => /\.JS\b/u.test(label)), false);
  assert.match(visibleText(html), new RegExp(`显示\\s*${entries.length}\\s*/\\s*${entries.length}\\s*个文件`, "u"));
});

test("worktree section is absent for null, explains an empty list, and renders staged/unstaged textual statuses and rename origins separately from the commit", async () => {
  const without = await render(repoSnapshot({ changes: null }));
  assert.doesNotMatch(visibleText(without), /工作区改动/u);

  const empty = await render(repoSnapshot({ changes: [] }));
  const emptyText = visibleText(empty);
  assert.match(emptyText, /工作区改动/u);
  assert.match(emptyText, /(?:没有|无).*(?:改动|变更)/u);
  assert.match(emptyText, /HEAD/u);
  assert.match(emptyText, /暂存区/u);

  const changes = [
    { path: "both.txt", from: null, index: "M", worktree: "M" },
    { path: "conflict.txt", from: null, index: "U", worktree: "U" },
    { path: "deleted.txt", from: null, index: " ", worktree: "D" },
    { path: "new.txt", from: null, index: "A", worktree: " " },
    { path: "renamed.txt", from: "old.txt", index: "R", worktree: " " },
    { path: "untracked.txt", from: null, index: "?", worktree: "?" },
    { path: "unstaged.txt", from: null, index: " ", worktree: "M" },
  ];
  const html = await render(repoSnapshot({ changes }));
  const document = parseDocument(html);
  const text = visibleText(html);
  for (const path of changes.flatMap(({ path, from }) => from === null ? [path] : [path, from])) assert.ok(text.includes(path));
  for (const label of ["新增", "修改", "删除", "重命名", "未跟踪", "冲突", "暂存", "未暂存"]) assert.match(text, new RegExp(label, "u"));
  assert.match(text, /未跟踪/u);
  assert.doesNotMatch(text, /未暂存\s*[：:]\s*未跟踪/u);
  const untrackedPathNode = descendants(
    document,
    (node) => node.tag === "#text" && nodeText(node).includes("untracked.txt"),
  )[0];
  assert.ok(untrackedPathNode, "untracked path is missing from the document tree");
  let untrackedStatusContainer = untrackedPathNode.parent;
  while (untrackedStatusContainer && !nodeText(untrackedStatusContainer).includes("未跟踪")) {
    untrackedStatusContainer = untrackedStatusContainer.parent;
  }
  assert.ok(untrackedStatusContainer, "untracked path has no textual status");
  const untrackedStatusText = nodeText(untrackedStatusContainer).replace(/\s+/gu, " ");
  assert.match(untrackedStatusText, /未跟踪/u);
  assert.doesNotMatch(untrackedStatusText, /未暂存/u);
  assert.match(text, /HEAD/u);
  assert.match(text, /暂存区/u);
});

test("all repository text is escaped as text, controls and lone surrogates become U+FFFD, bidi controls are isolated, and Markdown/URLs do not become links", async () => {
  const repositoryAttack = "SENTINEL </script></style><img onerror=x> & **md** [x](https://x.invalid)";
  const pathAttack = repositoryAttack.replace("https://", "https:/");
  const snapshot = repoSnapshot({
    name: `${repositoryAttack} \u202E`,
    entries: [
      { path: `${pathAttack}\u0001\uD800😀中文\u202E.js`, kind: "file", size: 9 },
    ],
    changes: [
      { path: `${pathAttack}\u0002`, from: null, index: "?", worktree: "?" },
    ],
  });
  const html = await render(snapshot);
  assert.equal((html.match(/<script\b/giu) ?? []).length, 1);
  assert.equal((html.match(/<\/script>/giu) ?? []).length, 1);
  const styleStarts = html.match(/<style\b/giu) ?? [];
  const styleEnds = html.match(/<\/style>/giu) ?? [];
  assert.ok(styleStarts.length >= 1);
  assert.equal(styleStarts.length, styleEnds.length);
  assert.equal(html.includes(repositoryAttack), false);
  assert.equal(html.includes("\u0001"), false);
  assert.equal(html.includes("\u0002"), false);
  assert.equal(html.includes("\uD800"), false);
  const document = parseDocument(html);
  const text = nodeText(document);
  assert.ok(text.includes("SENTINEL"));
  assert.ok(text.includes("**md**"));
  assert.ok(text.includes("[x](https://x.invalid)"));
  assert.ok(text.includes("😀中文"));
  assert.ok((text.match(/�/gu) ?? []).length >= 3);
  const bidi = descendants(document, (node) => node.tag === "bdi");
  assert.ok(bidi.some((node) => nodeText(node).includes("\u202E")), "bidi control was not isolated in <bdi>");
  for (const anchor of descendants(document, (node) => node.tag === "a")) {
    assert.doesNotMatch(anchor.attrs.href ?? "", /^(?:https?:)?\/\//iu);
    assert.equal(nodeText(anchor).includes("SENTINEL"), false);
  }
});

test("CSP hashes the actual fixed style/script and the offline page has accessible controls, no unsafe sinks/resources, opaque sticky filters, narrow-screen wrapping, and print restoration", async () => {
  const firstSnapshot = repoSnapshot();
  const secondSnapshot = repoSnapshot({
    name: "DIFFERENT-DATA-SENTINEL",
    entries: [{ path: "different.txt", kind: "file", size: 1 }],
  });
  const first = await render(firstSnapshot);
  const second = await render(secondSnapshot);
  const styles = inlineContents(first, "style");
  const secondStyles = inlineContents(second, "style");
  const style = styles.join("\n");
  const script = inlineContent(first, "script");
  assert.ok(styles.length >= 1);
  assert.ok(secondStyles.length >= 1);
  assert.equal(script, inlineContent(second, "script"));
  assert.equal(script.includes("DIFFERENT-DATA-SENTINEL"), false);

  const document = parseDocument(first);
  const htmlNode = descendants(document, (node) => node.tag === "html")[0];
  assert.equal(htmlNode.attrs.lang, "zh-CN");
  const viewport = descendants(document, (node) => node.tag === "meta" && node.attrs.name?.toLowerCase() === "viewport")[0];
  assert.match(viewport.attrs.content, /width=device-width/iu);
  const cspMeta = descendants(document, (node) => node.tag === "meta" && node.attrs["http-equiv"]?.toLowerCase() === "content-security-policy");
  assert.equal(cspMeta.length, 1);
  const csp = cspMeta[0].attrs.content;
  assert.match(csp, /(?:^|;)\s*default-src\s+'none'(?:\s*;|$)/u);
  const styleDirective = /(?:^|;)\s*style-src\s+([^;]+)/u.exec(csp)?.[1] ?? "";
  const scriptDirective = /(?:^|;)\s*script-src\s+([^;]+)/u.exec(csp)?.[1] ?? "";
  for (const source of styles) assert.ok(styleDirective.includes(`'${sha256Source(source)}'`));
  assert.ok(scriptDirective.includes(`'${sha256Source(script)}'`));
  assert.equal(csp.includes("unsafe-inline"), false);
  const secondDocument = parseDocument(second);
  const secondCsp = descendants(secondDocument, (node) => node.tag === "meta" && node.attrs["http-equiv"]?.toLowerCase() === "content-security-policy")[0]?.attrs.content;
  assert.equal(typeof secondCsp, "string");
  const secondStyleDirective = /(?:^|;)\s*style-src\s+([^;]+)/u.exec(secondCsp)?.[1] ?? "";
  for (const source of secondStyles) assert.ok(secondStyleDirective.includes(`'${sha256Source(source)}'`));

  for (const node of descendants(document, (candidate) => candidate.tag !== "#text")) {
    assert.equal(Object.hasOwn(node.attrs, "style"), false, "inline style attribute found");
    for (const name of Object.keys(node.attrs)) assert.equal(/^on/iu.test(name), false, `inline handler ${name} found`);
  }
  assert.equal(descendants(document, (node) => ["form", "iframe", "img", "link", "object", "embed", "audio", "video", "source"].includes(node.tag)).length, 0);
  const scriptNode = descendants(document, (node) => node.tag === "script")[0];
  assert.equal(Object.hasOwn(scriptNode.attrs, "src"), false);
  assert.doesNotMatch(script, /\binnerHTML\b|\beval\s*\(|\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b|\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/iu);

  const labels = descendants(document, (node) => node.tag === "label");
  const controls = descendants(document, (node) => ["input", "select", "textarea"].includes(node.tag) && node.attrs.type !== "hidden");
  assert.ok(controls.some((node) => node.tag === "input" && [undefined, "search", "text"].includes(node.attrs.type?.toLowerCase())));
  for (const control of controls) {
    const id = control.attrs.id;
    const namedByFor = id && labels.some((label) => label.attrs.for === id);
    let ancestor = control.parent;
    let nested = false;
    while (ancestor) {
      if (ancestor.tag === "label") nested = true;
      ancestor = ancestor.parent;
    }
    assert.ok(namedByFor || nested || control.attrs["aria-label"] || control.attrs["aria-labelledby"], `unlabelled ${control.tag}`);
  }
  const buttons = descendants(document, (node) => node.tag === "button");
  assert.ok(buttons.length >= 3);
  for (const button of buttons) assert.ok(nodeText(button).trim() || button.attrs["aria-label"]);
  assert.ok(descendants(document, (node) => node.attrs?.["aria-live"] !== undefined).length >= 1);

  for (const color of ["#257de0", "#338ced", "#ffffff", "#191919"]) assert.ok(style.toLowerCase().includes(color));
  assert.match(style, /prefers-color-scheme\s*:\s*dark/iu);
  assert.match(style, /:focus-visible|:focus\b/iu);
  assert.match(style, /overflow-wrap\s*:\s*(?:anywhere|break-word)|word-break\s*:\s*(?:break-word|break-all)/iu);
  assert.match(style, /@media\s+print/iu);
  assert.match(style, /@media\s*\([^)]*max-width\s*:/iu);
  const stickyBlocks = [...style.matchAll(/([^{}]+)\{([^{}]*position\s*:\s*sticky[^{}]*)\}/giu)];
  assert.ok(stickyBlocks.length >= 1, "filter bar is not sticky");
  assert.ok(stickyBlocks.some((match) => /background(?:-color)?\s*:\s*(?!transparent)[^;]+/iu.test(match[2])), "sticky filter has no opaque background declaration");
  assert.ok(
    /@media\s*\(\s*scripting\s*:\s*enabled\s*\)/iu.test(style) || /classList|removeAttribute\s*\(\s*["']hidden["']/u.test(script),
    "filter controls have no detectable no-JavaScript hiding mechanism",
  );
  assert.match(script, /beforeprint/u);
  assert.match(script, /afterprint/u);
  assert.match(style.slice(style.search(/@media\s+print/iu)), /details/iu);
  assert.match(style.slice(style.search(/@media\s+print/iu)), /display\s*:\s*block/iu);
  assert.ok(first.includes("app-unique.js"), "complete tree is not present before JavaScript runs");
});

test("renderer rejects malformed snapshots/options with INVALID_ARGUMENT without mutating inputs or touching the filesystem", async (t) => {
  const { renderRepoHtml } = await import(REPO_VIEW_URL);
  const snapshot = repoSnapshot();
  const before = structuredClone(snapshot);
  const observed = temporaryDirectory(t, "pm-repo-render-pure-");
  const entriesBefore = readdirSync(observed);
  const valid = renderRepoHtml(snapshot, { generatedAt: GENERATED_AT });
  assert.equal(typeof valid, "string");
  assert.deepEqual(snapshot, before);
  assert.deepEqual(readdirSync(observed), entriesBefore);

  const invalidSnapshots = [
    null,
    {},
    { ...snapshot, contract: "wrong" },
    { ...snapshot, version: 2 },
    { ...snapshot, extra: true },
    { ...snapshot, entries: null },
    { ...snapshot, entries: [{ path: "bad", kind: "unknown", size: 1 }] },
    { ...snapshot, entries: [{ path: "bad", kind: "submodule", size: 1 }] },
    { ...snapshot, entries: [{ path: "bad", kind: "file", size: null }] },
    { ...snapshot, entries: [{ path: "bad//path.txt", kind: "file", size: 1 }] },
    { ...snapshot, changes: [{ path: "bad", from: null, index: "X", worktree: " " }] },
  ];
  for (const invalid of invalidSnapshots) {
    assert.throws(
      () => renderRepoHtml(invalid, { generatedAt: GENERATED_AT }),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
  for (const options of [null, {}, { generatedAt: "not-a-time" }, { generatedAt: GENERATED_AT, extra: true }]) {
    assert.throws(
      () => renderRepoHtml(snapshot, options),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
  }
});
