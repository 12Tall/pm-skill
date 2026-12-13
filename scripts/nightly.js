#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { gitEnvironment, readRepoSnapshot } from "../src/repo-snapshot.js";

let renderReleaseNotes;
try {
  ({ renderReleaseNotes } = await import("../src/release-notes.js"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  const groups = [
    ["feature", "新功能"],
    ["fix", "修复"],
    ["docs", "文档"],
    ["other", "其它"],
  ];
  const cell = (value) => String(value)
    .replace(/\r\n|\r|\n/gu, " ")
    .replaceAll("|", "\\|");
  const classify = (subject) => {
    const match = /^([a-z][a-z0-9-]*)(?:\(([^)]+)\))?!?: (.*)$/su.exec(subject);
    if (match === null) return { group: "other", scope: null, text: subject };
    const [, type, scope = null, text] = match;
    return {
      group: type === "feat" ? "feature" : type === "fix" ? "fix" : type === "docs" ? "docs" : "other",
      scope,
      text,
    };
  };
  renderReleaseNotes = ({ tag, commit, previous, changedFiles, commits }) => {
    const buckets = new Map(groups.map(([id]) => [id, []]));
    for (const item of commits) {
      const classified = classify(item.subject);
      buckets.get(classified.group).push({ ...item, ...classified });
    }
    const lines = [
      `# ${cell(tag)}`,
      "",
      "| 提交 | 上一版 | 改动文件数 | 提交数 |",
      "| --- | --- | ---: | ---: |",
      `| \`${cell(commit)}\` | ${previous === null ? "无基准" : `\`${cell(previous)}\``} | ${changedFiles} | ${commits.length} |`,
    ];
    if (commits.length === 0) lines.push("", "无新增提交。");
    for (const [id, name] of commits.length === 0 ? [] : groups) {
      const items = buckets.get(id);
      if (items.length === 0) continue;
      lines.push("", `## ${name}（${items.length}）`, "", "| 提交 | 范围 | 说明 |", "| --- | --- | --- |");
      for (const item of items) {
        lines.push(`| \`${cell(item.sha.slice(0, 12))}\` | ${item.scope === null ? "—" : cell(item.scope)} | ${cell(item.text)} |`);
      }
    }
    lines.push("", "由提交标题自动生成，效果未另行核验。", "");
    return lines.join("\n");
  };
}

const GIT_TIMEOUT_MS = 15000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const MAX_ENTRIES = 20000;
const MAX_RELEASE_PAGE_BYTES = 16 * 1024 * 1024;
const RELEASE_PAGES = [
  {
    name: "plan.html",
    path: "progress/plan.html",
    marker: "<!doctype html>\n<!-- pm-skill:plan-html v1 -->\n",
    label: "plan",
  },
  {
    name: "gantt.html",
    path: "progress/gantt.html",
    marker: "<!doctype html>\n<!-- pm-skill:gantt-html v1 -->\n",
    label: "gantt",
  },
];
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const TAG_PATTERN = /^nightly-(\d{8})-([0-9a-f]{12})$/u;
const ROOT_FILES = new Set(["README.md", "SKILL.md", "package.json"]);
const ROOT_DIRECTORIES = new Set([
  "src",
  "hosts",
  "config",
  "docs",
  "examples",
  "roles",
  "scripts",
  "test",
]);
const EXCLUDED_SEGMENTS = new Set([".pm", ".pi", ".github", ".git"]);
const REQUIRED_FILES = new Set([
  "SKILL.md",
  "package.json",
  "src/project-cli.js",
]);
const HELP = {
  usage: [
    "node scripts/nightly.js plan --repo DIR --ref REF [--previous REF]",
    "node scripts/nightly.js pack --repo DIR --ref REF --out DIR [--previous REF]",
    "node scripts/nightly.js verify --dir DIR [--commit SHA]",
  ],
};

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  throw codedError("INVALID_ARGUMENT", message);
}

function invalidSource(message) {
  throw codedError("INVALID_SOURCE", message);
}

function invalidPackage(message) {
  throw codedError("INVALID_PACKAGE", message);
}

function ioError(message) {
  throw codedError("IO_ERROR", message);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function compareBytes(left, right) {
  return Buffer.compare(left, right);
}

function stripLineEnding(value) {
  let end = value.length;
  if (end > 0 && value[end - 1] === 0x0a) end -= 1;
  if (end > 0 && value[end - 1] === 0x0d) end -= 1;
  return value.subarray(0, end);
}

function runGit(root, args, options = {}) {
  const result = spawnSync(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "i18n.logOutputEncoding=UTF-8",
      ...args,
    ],
    {
      cwd: root,
      env: gitEnvironment(),
      encoding: null,
      input: options.input,
      shell: false,
      timeout: options.timeout ?? GIT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER,
      windowsHide: true,
    },
  );
  return {
    error: result.error,
    status: result.status,
    signal: result.signal,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.alloc(0),
  };
}

function requireGitSuccess(result, message) {
  if (result.error || result.signal !== null || result.status !== 0) {
    throw codedError("GIT_FAILED", message);
  }
  return result.stdout;
}

function checkedRef(value, name) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    value.startsWith("-")
  ) {
    invalid(`${name} is invalid`);
  }
  return value;
}

function resolveCommit(root, value, name) {
  const ref = checkedRef(value, name);
  const result = runGit(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);
  if (result.error || result.signal !== null) {
    throw codedError("GIT_FAILED", `Git could not resolve ${name}`);
  }
  if (result.status === 1) {
    throw codedError("NOT_FOUND", `${name} was not found`);
  }
  if (result.status !== 0) {
    throw codedError("GIT_FAILED", `Git could not resolve ${name}`);
  }
  const commit = stripLineEnding(result.stdout).toString("ascii");
  if (!SHA_PATTERN.test(commit)) {
    throw codedError("GIT_FAILED", `Git returned an invalid ${name}`);
  }
  return commit;
}

function repository(value, ref) {
  const snapshot = readRepoSnapshot({ projectDir: value, ref });
  let root;
  try {
    root = realpathSync(resolve(value));
  } catch {
    invalid("repo must be an existing repository directory");
  }
  return { root, commit: snapshot.commit };
}

function splitNul(value, message) {
  if (value.length === 0) return [];
  if (value[value.length - 1] !== 0) {
    throw codedError("GIT_FAILED", message);
  }
  const result = [];
  let start = 0;
  while (start < value.length) {
    const end = value.indexOf(0, start);
    if (end < 0 || end === start) {
      throw codedError("GIT_FAILED", message);
    }
    result.push(value.subarray(start, end));
    start = end + 1;
  }
  return result;
}

function validSequenceLength(value, index) {
  const first = value[index];
  const second = value[index + 1];
  const third = value[index + 2];
  const fourth = value[index + 3];
  const continuation = (byte) => byte >= 0x80 && byte <= 0xbf;
  if (first <= 0x7f) return 1;
  if (first >= 0xc2 && first <= 0xdf && continuation(second)) return 2;
  if (
    first === 0xe0 &&
    second >= 0xa0 &&
    second <= 0xbf &&
    continuation(third)
  ) return 3;
  if (
    ((first >= 0xe1 && first <= 0xec) ||
      (first >= 0xee && first <= 0xef)) &&
    continuation(second) &&
    continuation(third)
  ) return 3;
  if (
    first === 0xed &&
    second >= 0x80 &&
    second <= 0x9f &&
    continuation(third)
  ) return 3;
  if (
    first === 0xf0 &&
    second >= 0x90 &&
    second <= 0xbf &&
    continuation(third) &&
    continuation(fourth)
  ) return 4;
  if (
    first >= 0xf1 &&
    first <= 0xf3 &&
    continuation(second) &&
    continuation(third) &&
    continuation(fourth)
  ) return 4;
  if (
    first === 0xf4 &&
    second >= 0x80 &&
    second <= 0x8f &&
    continuation(third) &&
    continuation(fourth)
  ) return 4;
  return 0;
}

function decodeGitPath(value) {
  let result = "";
  let textStart = 0;
  let index = 0;
  while (index < value.length) {
    const length = validSequenceLength(value, index);
    if (length > 0) {
      index += length;
      continue;
    }
    if (textStart < index) {
      result += value.subarray(textStart, index).toString("utf8");
    }
    result += `\\x${value[index].toString(16).toUpperCase().padStart(2, "0")}`;
    index += 1;
    textStart = index;
  }
  if (textStart < value.length) {
    result += value.subarray(textStart).toString("utf8");
  }
  return result;
}

function splitPathBytes(value) {
  const segments = [];
  let start = 0;
  for (let index = 0; index <= value.length; index += 1) {
    if (index !== value.length && value[index] !== 0x2f) continue;
    const segment = value.subarray(start, index);
    if (
      segment.length === 0 ||
      segment.equals(Buffer.from(".")) ||
      segment.equals(Buffer.from(".."))
    ) {
      invalidSource("the Git tree contains an invalid path");
    }
    segments.push(segment);
    start = index + 1;
  }
  return segments;
}

function checkedTreePath(value) {
  if (value.length === 0 || value[0] === 0x2f) {
    invalidSource("the Git tree contains an invalid path");
  }
  splitPathBytes(value);
  return value;
}

function listTree(root, commit) {
  const output = requireGitSuccess(
    runGit(root, ["ls-tree", "-r", "-z", "--full-tree", commit]),
    "Git could not read the requested tree",
  );
  const records = splitNul(output, "Git returned an invalid tree listing");
  if (records.length > MAX_ENTRIES) {
    throw codedError("TOO_LARGE", "repository snapshot exceeds 20000 entries");
  }
  const entries = records.map((record) => {
    const tab = record.indexOf(0x09);
    if (tab <= 0 || tab === record.length - 1) {
      throw codedError("GIT_FAILED", "Git returned an invalid tree listing");
    }
    const header = record.subarray(0, tab).toString("ascii");
    const match = /^(\d{6}) (blob|commit) ([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(header);
    if (!match) {
      throw codedError("GIT_FAILED", "Git returned an invalid tree listing");
    }
    const rawPath = Buffer.from(checkedTreePath(record.subarray(tab + 1)));
    const [, mode, type, oid] = match;
    let kind;
    if (mode === "100644" && type === "blob") kind = "file";
    else if (mode === "100755" && type === "blob") kind = "executable";
    else if (mode === "120000" && type === "blob") kind = "symlink";
    else if (mode === "160000" && type === "commit") kind = "submodule";
    else throw codedError("GIT_FAILED", "Git returned an unsupported tree entry");
    return {
      rawPath,
      path: decodeGitPath(rawPath),
      mode,
      kind,
      oid,
    };
  });
  entries.sort((left, right) => compareBytes(left.rawPath, right.rawPath));
  for (let index = 1; index < entries.length; index += 1) {
    if (entries[index - 1].rawPath.equals(entries[index].rawPath)) {
      throw codedError("GIT_FAILED", "Git returned duplicate tree paths");
    }
  }
  return entries;
}

function commitTimestamp(root, commit) {
  const output = requireGitSuccess(
    runGit(root, ["show", "-s", "--no-show-signature", "--format=%ct", commit]),
    "Git could not read the commit time",
  );
  const text = stripLineEnding(output).toString("ascii");
  if (!/^(?:0|[1-9]\d*)$/u.test(text)) {
    invalidSource("the commit has an unsupported timestamp");
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    invalidSource("the commit has an unsupported timestamp");
  }
  const date = new Date(value * 1000);
  if (!Number.isFinite(date.valueOf())) {
    invalidSource("the commit has an unsupported timestamp");
  }
  return value;
}

function dateStamp(timestamp) {
  const date = new Date(timestamp * 1000);
  return [
    date.getUTCFullYear().toString().padStart(4, "0"),
    (date.getUTCMonth() + 1).toString().padStart(2, "0"),
    date.getUTCDate().toString().padStart(2, "0"),
  ].join("");
}

function tagFor(commit, timestamp) {
  return `nightly-${dateStamp(timestamp)}-${commit.slice(0, 12)}`;
}

function changedPathBuffers(root, previous, commit, tree = null) {
  if (previous === null) {
    const entries = tree ?? listTree(root, commit);
    return entries.map(({ rawPath }) => Buffer.from(rawPath));
  }
  if (previous === commit) return [];
  const output = requireGitSuccess(
    runGit(root, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      previous,
      commit,
      "--",
    ]),
    "Git could not compare the requested trees",
  );
  const paths = splitNul(output, "Git returned an invalid tree comparison")
    .map((value) => Buffer.from(checkedTreePath(value)));
  const unique = new Map();
  for (const value of paths) unique.set(value.toString("hex"), value);
  return [...unique.values()].sort(compareBytes);
}

function isAncestor(root, previous, commit) {
  const result = runGit(root, ["merge-base", "--is-ancestor", previous, commit]);
  if (result.error || result.signal !== null) {
    throw codedError("GIT_FAILED", "Git could not compare commit ancestry");
  }
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw codedError("GIT_FAILED", "Git could not compare commit ancestry");
}

function rawEquals(value, text) {
  return value.equals(Buffer.from(text, "utf8"));
}

function functionalPath(value) {
  if (rawEquals(value, "SKILL.md") || rawEquals(value, "package.json")) {
    return true;
  }
  if (rawEquals(value, "scripts/nightly.js")) return false;
  for (const prefix of ["src/", "hosts/", "config/", "scripts/"]) {
    if (value.subarray(0, Buffer.byteLength(prefix)).equals(Buffer.from(prefix))) {
      return true;
    }
  }
  return false;
}

function plan(options) {
  const selected = repository(options.repo, options.ref);
  const tree = listTree(selected.root, selected.commit);
  const timestamp = commitTimestamp(selected.root, selected.commit);
  const tag = tagFor(selected.commit, timestamp);
  if (options.previous === undefined) {
    const functional = changedPathBuffers(
      selected.root,
      null,
      selected.commit,
      tree,
    ).filter(functionalPath).map(decodeGitPath);
    return {
      release: true,
      reason: "first",
      commit: selected.commit,
      previous: null,
      tag,
      functional,
    };
  }
  const previous = resolveCommit(selected.root, options.previous, "previous");
  if (previous === selected.commit) {
    return {
      release: false,
      reason: "same_commit",
      commit: selected.commit,
      previous,
      tag,
      functional: [],
    };
  }
  if (!isAncestor(selected.root, previous, selected.commit)) {
    const functional = changedPathBuffers(
      selected.root,
      previous,
      selected.commit,
    ).filter(functionalPath).map(decodeGitPath);
    return {
      release: false,
      reason: "not_descendant",
      commit: selected.commit,
      previous,
      tag,
      functional,
    };
  }
  const functional = changedPathBuffers(
    selected.root,
    previous,
    selected.commit,
  ).filter(functionalPath).map(decodeGitPath);
  return {
    release: functional.length > 0,
    reason: functional.length > 0 ? "functional" : "documentation_only",
    commit: selected.commit,
    previous,
    tag,
    functional,
  };
}

function isWhitelisted(value) {
  const segments = splitPathBytes(value);
  const first = segments[0].toString("utf8");
  if (segments.length === 1) return ROOT_FILES.has(first);
  return ROOT_DIRECTORIES.has(first);
}

function excludedPayload(value) {
  const segments = splitPathBytes(value);
  for (const segment of segments) {
    const text = segment.toString("utf8");
    if (EXCLUDED_SEGMENTS.has(text) || text === "AGENTS.md") return true;
  }
  const name = segments.at(-1).toString("utf8").toLowerCase();
  return (
    name.endsWith(".log") ||
    /\.(?:db|sqlite|sqlite3)(?:-.+)?$/u.test(name) ||
    name.endsWith(".backup")
  );
}

function payloadEntries(tree) {
  const selected = tree.filter(({ rawPath }) =>
    isWhitelisted(rawPath) && !excludedPayload(rawPath));
  const displays = new Set();
  for (const entry of selected) {
    if (entry.kind === "symlink" || entry.kind === "submodule") {
      invalidSource("the package source contains a symbolic link or submodule");
    }
    if (displays.has(entry.path)) {
      invalidSource("the package source contains ambiguous path bytes");
    }
    displays.add(entry.path);
  }
  for (const required of REQUIRED_FILES) {
    if (!selected.some(({ rawPath }) => rawEquals(rawPath, required))) {
      invalidSource("the package source is missing a required file");
    }
  }
  return selected;
}

function readBlob(root, oid) {
  return requireGitSuccess(
    runGit(root, ["cat-file", "blob", oid]),
    "Git could not read a package blob",
  );
}

function blobSize(root, oid) {
  const output = requireGitSuccess(
    runGit(root, ["cat-file", "-s", oid]),
    "Git could not read a package blob size",
  ).toString("ascii").trim();
  if (!/^\d+$/u.test(output)) {
    throw codedError("GIT_FAILED", "Git returned an invalid blob size");
  }
  return Number(output);
}

function readPayloadBlobs(root, entries) {
  const cache = new Map();
  return entries.map((entry) => {
    let bytes = cache.get(entry.oid);
    if (bytes === undefined) {
      bytes = readBlob(root, entry.oid);
      cache.set(entry.oid, bytes);
    }
    return { ...entry, bytes };
  });
}

function pageMarkerValid(bytes, page) {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  return bytes.subarray(0, Buffer.byteLength(page.marker)).equals(
    Buffer.from(page.marker, "utf8"),
  );
}

function releasePageAssets(root, tree) {
  return RELEASE_PAGES.map((page) => {
    const entry = tree.find(({ rawPath }) => rawEquals(rawPath, page.path));
    if (entry === undefined) {
      const prefix = Buffer.from(`${page.path}/`, "utf8");
      if (tree.some(({ rawPath }) => rawPath.subarray(0, prefix.length).equals(prefix))) {
        invalidSource(`${page.path} is not a regular file`);
      }
      invalidSource(`the package source is missing ${page.path}`);
    }
    if (entry.kind !== "file" && entry.kind !== "executable") {
      invalidSource(`${page.path} is not a regular file`);
    }
    if (blobSize(root, entry.oid) > MAX_RELEASE_PAGE_BYTES) {
      invalidSource(`${page.path} is too large`);
    }
    const bytes = readBlob(root, entry.oid);
    if (bytes.length > MAX_RELEASE_PAGE_BYTES) {
      invalidSource(`${page.path} is too large`);
    }
    if (!pageMarkerValid(bytes, page)) {
      invalidSource(`${page.path} is not a pm-skill ${page.label} page`);
    }
    return { name: page.name, bytes };
  });
}

function revisionRange(previous, commit) {
  return previous === null ? commit : `${previous}..${commit}`;
}

function releaseCommits(root, range) {
  const output = requireGitSuccess(
    runGit(root, ["rev-list", "--reverse", range]),
    "Git could not list release commits",
  );
  const text = output.toString("ascii").trim();
  if (text.length === 0) return [];
  const commits = text.split("\n");
  if (commits.some((value) => !SHA_PATTERN.test(value))) {
    throw codedError("GIT_FAILED", "Git returned an invalid commit list");
  }
  return commits;
}

function commitSubject(root, commit) {
  const output = requireGitSuccess(
    runGit(root, ["show", "-s", "--no-show-signature", "--format=%s", commit]),
    "Git could not read a commit title",
  );
  return stripLineEnding(output).toString("utf8");
}

function createNotes(root, commit, previous, tag, changedFiles) {
  const commits = releaseCommits(root, revisionRange(previous, commit))
    .map((sha) => ({ sha, subject: commitSubject(root, sha) }));
  return Buffer.from(renderReleaseNotes({
    tag,
    commit,
    previous,
    changedFiles,
    commits,
  }), "utf8");
}

function writeOctal(header, offset, length, value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    invalidSource("the package contains unsupported tar metadata");
  }
  const digits = value.toString(8);
  if (digits.length > length - 1) {
    invalidSource("the package contains unsupported tar metadata");
  }
  header.fill(0x30, offset, offset + length - 1);
  header.write(digits, offset + length - 1 - digits.length, digits.length, "ascii");
  header[offset + length - 1] = 0;
}

function splitTarPath(value) {
  if (value.length <= 100) {
    return { name: value, prefix: Buffer.alloc(0) };
  }
  for (let index = value.length - 1; index > 0; index -= 1) {
    if (value[index] !== 0x2f) continue;
    const prefix = value.subarray(0, index);
    const name = value.subarray(index + 1);
    if (name.length > 0 && name.length <= 100 && prefix.length <= 155) {
      return { name, prefix };
    }
  }
  return null;
}

function tarHeader(pathBytes, mode, size, timestamp, type) {
  const split = splitTarPath(pathBytes);
  if (split === null) {
    invalidSource("an internal tar path was too long");
  }
  const header = Buffer.alloc(512);
  split.name.copy(header, 0);
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, timestamp);
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  Buffer.from("ustar\0", "ascii").copy(header, 257);
  Buffer.from("00", "ascii").copy(header, 263);
  split.prefix.copy(header, 345);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  const checksumText = checksum.toString(8).padStart(6, "0");
  header.write(checksumText, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function paddedData(value) {
  const padding = (512 - (value.length % 512)) % 512;
  return padding === 0 ? value : Buffer.concat([value, Buffer.alloc(padding)]);
}

function paxPathRecord(pathBytes) {
  const prefix = Buffer.from(" path=", "ascii");
  const suffix = Buffer.from("\n", "ascii");
  let digits = 1;
  while (true) {
    const length = digits + prefix.length + pathBytes.length + suffix.length;
    const text = String(length);
    if (text.length === digits) {
      return Buffer.concat([
        Buffer.from(text, "ascii"),
        prefix,
        pathBytes,
        suffix,
      ]);
    }
    digits = text.length;
  }
}

function tarEntry(pathBytes, mode, timestamp, type, data, sequence) {
  const split = splitTarPath(pathBytes);
  const parts = [];
  let headerPath = pathBytes;
  if (split === null) {
    const pax = paxPathRecord(pathBytes);
    const paxName = Buffer.from(
      `PaxHeaders/${String(sequence).padStart(8, "0")}`,
      "ascii",
    );
    parts.push(
      tarHeader(paxName, 0o644, pax.length, timestamp, "x"),
      paddedData(pax),
    );
    headerPath = Buffer.from(
      `PaxFiles/${String(sequence).padStart(8, "0")}${type === "5" ? "/" : ""}`,
      "ascii",
    );
  }
  parts.push(
    tarHeader(headerPath, mode, data.length, timestamp, type),
    paddedData(data),
  );
  return parts;
}

function payloadTar(files, timestamp) {
  const prefix = Buffer.from("pm-skill/", "utf8");
  const logical = new Map();
  logical.set(prefix.toString("hex"), {
    pathBytes: prefix,
    type: "5",
    mode: 0o755,
    data: Buffer.alloc(0),
  });
  for (const file of files) {
    const fullPath = Buffer.concat([prefix, file.rawPath]);
    for (let index = 0; index < fullPath.length; index += 1) {
      if (fullPath[index] !== 0x2f) continue;
      const directory = Buffer.from(fullPath.subarray(0, index + 1));
      logical.set(directory.toString("hex"), {
        pathBytes: directory,
        type: "5",
        mode: 0o755,
        data: Buffer.alloc(0),
      });
    }
    logical.set(fullPath.toString("hex"), {
      pathBytes: fullPath,
      type: "0",
      mode: file.mode === "100755" ? 0o755 : 0o644,
      data: file.bytes,
    });
  }
  const entries = [...logical.values()].sort((left, right) =>
    compareBytes(left.pathBytes, right.pathBytes));
  const parts = [];
  entries.forEach((entry, index) => {
    parts.push(...tarEntry(
      entry.pathBytes,
      entry.mode,
      timestamp,
      entry.type,
      entry.data,
      index,
    ));
  });
  parts.push(Buffer.alloc(1024));
  const tar = Buffer.concat(parts);
  const gzip = gzipSync(tar, { level: 9, mtime: 0 });
  if (gzip.length < 18 || gzip[3] !== 0) {
    throw codedError("INTERNAL_ERROR", "Node produced an unsupported gzip header");
  }
  gzip.fill(0, 4, 8);
  gzip[9] = 0xff;
  return gzip;
}

function manifestFor(commit, previous, tag, files) {
  const ordered = [...files].sort((left, right) =>
    compareBytes(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")));
  return {
    contract: "pm.nightly",
    version: 1,
    commit,
    previous,
    tag,
    files: ordered.map((file) => ({
      path: file.path,
      mode: file.mode,
      bytes: file.bytes.length,
      sha256: sha256(file.bytes),
    })),
  };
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

function assetsPayload(tag, tar, manifest, notes, pages) {
  const names = assetNames(tag);
  const values = new Map([
    [names[0], tar],
    [names[1], manifest],
    [names[2], notes],
    ...pages.map(({ name, bytes }) => [name, bytes]),
  ]);
  const sums = Buffer.from(
    names.slice(0, 5).map((name) => `${sha256(values.get(name))}  ${name}`).join("\n") + "\n",
    "utf8",
  );
  values.set(names[5], sums);
  return names.map((name) => ({ name, bytes: values.get(name) }));
}

function statOrNull(value) {
  try {
    return lstatSync(value);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    invalid("a filesystem path could not be inspected");
  }
}

function inside(root, target) {
  const path = relative(root, target);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function checkedOutputDirectory(repoRoot, value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    invalid("out must be a non-empty path");
  }
  const requested = resolve(value);
  const parent = dirname(requested);
  const parentStat = statOrNull(parent);
  if (parentStat === null || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    invalid("out parent must be an existing non-symbolic directory");
  }
  let realParent;
  try {
    realParent = realpathSync(parent);
  } catch {
    invalid("out parent could not be resolved");
  }
  const target = resolve(realParent, basename(requested));
  if (target !== requested) {
    invalid("out must not traverse symbolic path components");
  }
  if (statOrNull(target) !== null) invalid("out must not already exist");
  if (inside(repoRoot, target)) invalid("out must be outside the repository");
  return target;
}

function writeAssets(directory, assets) {
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error?.code === "EEXIST") invalid("out must not already exist");
    ioError("the output directory could not be created");
  }
  let complete = false;
  try {
    for (const asset of assets) {
      writeFileSync(resolve(directory, asset.name), asset.bytes, {
        flag: "wx",
        mode: 0o600,
      });
    }
    complete = true;
  } catch {
    ioError("the package assets could not be written");
  } finally {
    if (!complete) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // Preserve the original write failure.
      }
    }
  }
}

function pack(options) {
  const selected = repository(options.repo, options.ref);
  const previous = options.previous === undefined
    ? null
    : resolveCommit(selected.root, options.previous, "previous");
  const out = checkedOutputDirectory(selected.root, options.out);
  const tree = listTree(selected.root, selected.commit);
  const source = readPayloadBlobs(selected.root, payloadEntries(tree));
  const pages = releasePageAssets(selected.root, tree);
  const timestamp = commitTimestamp(selected.root, selected.commit);
  const tag = tagFor(selected.commit, timestamp);
  const manifestValue = manifestFor(selected.commit, previous, tag, source);
  const manifest = Buffer.from(`${JSON.stringify(manifestValue)}\n`, "utf8");
  const changedFiles = changedPathBuffers(
    selected.root,
    previous,
    selected.commit,
    tree,
  ).length;
  const notes = createNotes(
    selected.root,
    selected.commit,
    previous,
    tag,
    changedFiles,
  );
  const tar = payloadTar(source, timestamp);
  const assets = assetsPayload(tag, tar, manifest, notes, pages);
  writeAssets(out, assets);
  return {
    dir: out,
    commit: selected.commit,
    previous,
    tag,
    assets: assets.map(({ name, bytes }) => ({
      name,
      bytes: bytes.length,
      sha256: sha256(bytes),
    })),
  };
}

function exactObject(value, keys, message) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalidPackage(message);
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    invalidPackage(message);
  }
  return value;
}

function decodeUtf8(value, message) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    invalidPackage(message);
  }
}

function parseManifest(value) {
  let parsed;
  try {
    parsed = JSON.parse(decodeUtf8(value, "manifest.json is not valid UTF-8"));
  } catch (error) {
    if (error?.code === "INVALID_PACKAGE") throw error;
    invalidPackage("manifest.json is not valid JSON");
  }
  exactObject(
    parsed,
    ["contract", "version", "commit", "previous", "tag", "files"],
    "manifest.json has an invalid shape",
  );
  if (parsed.contract !== "pm.nightly" || parsed.version !== 1) {
    invalidPackage("manifest.json has an unsupported contract");
  }
  if (!SHA_PATTERN.test(parsed.commit)) invalidPackage("manifest commit is invalid");
  if (parsed.previous !== null && !SHA_PATTERN.test(parsed.previous)) {
    invalidPackage("manifest previous is invalid");
  }
  const tagMatch = typeof parsed.tag === "string" ? TAG_PATTERN.exec(parsed.tag) : null;
  if (tagMatch === null || tagMatch[2] !== parsed.commit.slice(0, 12)) {
    invalidPackage("manifest tag is invalid");
  }
  if (!Array.isArray(parsed.files) || parsed.files.length > MAX_ENTRIES) {
    invalidPackage("manifest files are invalid");
  }
  let prior = null;
  const paths = new Set();
  for (const file of parsed.files) {
    exactObject(file, ["path", "mode", "bytes", "sha256"], "manifest file entry is invalid");
    if (
      typeof file.path !== "string" ||
      file.path.length === 0 ||
      file.path.includes("\0")
    ) invalidPackage("manifest file path is invalid");
    const rawPath = Buffer.from(file.path, "utf8");
    try {
      checkedTreePath(rawPath);
    } catch {
      invalidPackage("manifest file path is invalid");
    }
    if (!isWhitelisted(rawPath) || excludedPayload(rawPath)) {
      invalidPackage("manifest contains an excluded file path");
    }
    if (prior !== null && compareBytes(prior, rawPath) >= 0) {
      invalidPackage("manifest file paths are not strictly sorted");
    }
    prior = rawPath;
    if (paths.has(file.path)) invalidPackage("manifest contains duplicate file paths");
    paths.add(file.path);
    if (file.mode !== "100644" && file.mode !== "100755") {
      invalidPackage("manifest file mode is invalid");
    }
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0) {
      invalidPackage("manifest file size is invalid");
    }
    if (typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(file.sha256)) {
      invalidPackage("manifest file digest is invalid");
    }
  }
  for (const required of REQUIRED_FILES) {
    if (!paths.has(required)) invalidPackage("manifest is missing a required file");
  }
  return parsed;
}

function parseOctal(field, message) {
  let end = field.length;
  while (end > 0 && (field[end - 1] === 0 || field[end - 1] === 0x20)) end -= 1;
  let start = 0;
  while (start < end && field[start] === 0x20) start += 1;
  const text = field.subarray(start, end).toString("ascii");
  if (!/^[0-7]+$/u.test(text)) invalidPackage(message);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) invalidPackage(message);
  return value;
}

function zeroBlock(value) {
  return value.every((byte) => byte === 0);
}

function headerPath(header) {
  const trim = (value) => {
    const nul = value.indexOf(0);
    return Buffer.from(nul < 0 ? value : value.subarray(0, nul));
  };
  const name = trim(header.subarray(0, 100));
  const prefix = trim(header.subarray(345, 500));
  return prefix.length === 0 ? name : Buffer.concat([prefix, Buffer.from("/"), name]);
}

function parsePaxPath(value) {
  let offset = 0;
  let path = null;
  while (offset < value.length) {
    const space = value.indexOf(0x20, offset);
    if (space <= offset) invalidPackage("tar PAX data is invalid");
    const lengthText = value.subarray(offset, space).toString("ascii");
    if (!/^[1-9]\d*$/u.test(lengthText)) invalidPackage("tar PAX data is invalid");
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length) || offset + length > value.length) {
      invalidPackage("tar PAX data is invalid");
    }
    const record = value.subarray(space + 1, offset + length);
    if (record.at(-1) !== 0x0a) invalidPackage("tar PAX data is invalid");
    const equals = record.indexOf(0x3d);
    if (equals <= 0) invalidPackage("tar PAX data is invalid");
    const key = record.subarray(0, equals).toString("ascii");
    if (key !== "path" || path !== null) invalidPackage("tar PAX data is unsupported");
    path = Buffer.from(record.subarray(equals + 1, record.length - 1));
    if (offset + length !== space + 1 + record.length) {
      invalidPackage("tar PAX data is invalid");
    }
    offset += length;
  }
  if (path === null || path.length === 0) invalidPackage("tar PAX path is invalid");
  return path;
}

function parseTar(gzip) {
  if (
    gzip.length < 18 ||
    gzip[0] !== 0x1f ||
    gzip[1] !== 0x8b ||
    gzip[2] !== 8 ||
    gzip[3] !== 0 ||
    gzip.readUInt32LE(4) !== 0
  ) invalidPackage("the gzip header is not reproducible");
  let tar;
  try {
    tar = gunzipSync(gzip);
  } catch {
    invalidPackage("the tar.gz asset could not be decompressed");
  }
  if (tar.length < 1024 || tar.length % 512 !== 0) {
    invalidPackage("the tar archive has an invalid length");
  }
  const entries = [];
  let pendingPath = null;
  let pendingMtime = null;
  let offset = 0;
  let zeroCount = 0;
  while (offset < tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (zeroBlock(header)) {
      zeroCount += 1;
      if (zeroCount >= 2) {
        if (!zeroBlock(tar.subarray(offset))) invalidPackage("the tar archive has trailing data");
        break;
      }
      continue;
    }
    if (zeroCount !== 0) invalidPackage("the tar archive has an invalid terminator");
    const checksum = parseOctal(header.subarray(148, 156), "tar checksum is invalid");
    const copy = Buffer.from(header);
    copy.fill(0x20, 148, 156);
    let computed = 0;
    for (const byte of copy) computed += byte;
    if (checksum !== computed) invalidPackage("tar checksum does not match");
    if (
      header.subarray(257, 263).toString("ascii") !== "ustar\0" ||
      header.subarray(263, 265).toString("ascii") !== "00"
    ) invalidPackage("tar format is unsupported");
    const mode = parseOctal(header.subarray(100, 108), "tar mode is invalid");
    const uid = parseOctal(header.subarray(108, 116), "tar uid is invalid");
    const gid = parseOctal(header.subarray(116, 124), "tar gid is invalid");
    const size = parseOctal(header.subarray(124, 136), "tar size is invalid");
    const mtime = parseOctal(header.subarray(136, 148), "tar mtime is invalid");
    const type = String.fromCharCode(header[156] || 0x30);
    if (uid !== 0 || gid !== 0) invalidPackage("tar ownership is invalid");
    if (
      !zeroBlock(header.subarray(157, 257)) ||
      !zeroBlock(header.subarray(265, 345)) ||
      !zeroBlock(header.subarray(500, 512))
    ) invalidPackage("tar identity metadata is invalid");
    const storedSize = Math.ceil(size / 512) * 512;
    if (offset + storedSize > tar.length) invalidPackage("tar entry is truncated");
    const data = Buffer.from(tar.subarray(offset, offset + size));
    offset += storedSize;
    if (!zeroBlock(tar.subarray(offset - ((512 - (size % 512)) % 512), offset))) {
      invalidPackage("tar padding is invalid");
    }
    if (type === "x") {
      if (pendingPath !== null || mode !== 0o644) invalidPackage("tar PAX header is invalid");
      pendingPath = parsePaxPath(data);
      pendingMtime = mtime;
      continue;
    }
    const pathBytes = pendingPath ?? headerPath(header);
    if (pendingMtime !== null && pendingMtime !== mtime) {
      invalidPackage("tar PAX mtime does not match its entry");
    }
    pendingPath = null;
    pendingMtime = null;
    try {
      checkedTreePath(pathBytes.at(-1) === 0x2f ? pathBytes.subarray(0, -1) : pathBytes);
    } catch {
      invalidPackage("tar entry path is invalid");
    }
    if (type !== "0" && type !== "5") invalidPackage("tar entry type is unsupported");
    if (type === "5" && (size !== 0 || mode !== 0o755)) {
      invalidPackage("tar directory metadata is invalid");
    }
    if (type === "0" && mode !== 0o644 && mode !== 0o755) {
      invalidPackage("tar file mode is invalid");
    }
    entries.push({ pathBytes: Buffer.from(pathBytes), mode, mtime, type, data });
  }
  if (zeroCount < 2 || pendingPath !== null || pendingMtime !== null) {
    invalidPackage("the tar archive is incomplete");
  }
  return entries;
}

function expectedDirectories(filePaths) {
  const directories = new Map();
  const root = Buffer.from("pm-skill/");
  directories.set(root.toString("hex"), root);
  for (const value of filePaths) {
    for (let index = 0; index < value.length; index += 1) {
      if (value[index] !== 0x2f) continue;
      const directory = Buffer.from(value.subarray(0, index + 1));
      directories.set(directory.toString("hex"), directory);
    }
  }
  return [...directories.values()].sort(compareBytes);
}

function verifyTar(gzip, manifest) {
  const entries = parseTar(gzip);
  for (let index = 1; index < entries.length; index += 1) {
    if (compareBytes(entries[index - 1].pathBytes, entries[index].pathBytes) >= 0) {
      invalidPackage("tar entries are not strictly sorted");
    }
  }
  const files = entries.filter(({ type }) => type === "0");
  const directories = entries.filter(({ type }) => type === "5");
  if (files.length !== manifest.files.length) invalidPackage("tar file count does not match manifest");
  const prefix = Buffer.from("pm-skill/");
  const manifestByPath = new Map(manifest.files.map((file) => [file.path, file]));
  const tarPaths = new Set();
  for (const file of files) {
    if (!file.pathBytes.subarray(0, prefix.length).equals(prefix) || file.pathBytes.length === prefix.length) {
      invalidPackage("tar file is outside pm-skill/");
    }
    const rawPath = file.pathBytes.subarray(prefix.length);
    const display = decodeGitPath(rawPath);
    if (tarPaths.has(display)) invalidPackage("tar contains ambiguous file paths");
    tarPaths.add(display);
    const expected = manifestByPath.get(display);
    if (expected === undefined) invalidPackage("tar contains a file absent from manifest");
    if (file.mode !== (expected.mode === "100755" ? 0o755 : 0o644)) {
      invalidPackage("tar mode does not match manifest");
    }
    if (file.data.length !== expected.bytes || sha256(file.data) !== expected.sha256) {
      invalidPackage("tar content does not match manifest");
    }
  }
  const expectedDirs = expectedDirectories(files.map(({ pathBytes }) => pathBytes));
  if (
    directories.length !== expectedDirs.length ||
    directories.some(({ pathBytes }, index) => !pathBytes.equals(expectedDirs[index]))
  ) invalidPackage("tar directories are incomplete or excessive");
  const mtimes = new Set(entries.map(({ mtime }) => mtime));
  if (mtimes.size !== 1) invalidPackage("tar mtimes are inconsistent");
  const timestamp = entries[0]?.mtime;
  if (!Number.isSafeInteger(timestamp)) invalidPackage("tar has no entries");
  const match = TAG_PATTERN.exec(manifest.tag);
  if (match === null || dateStamp(timestamp) !== match[1]) {
    invalidPackage("tar mtime does not match the nightly tag");
  }
}

function readAsset(directory, name) {
  const path = resolve(directory, name);
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    invalidPackage("a package asset is missing");
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    invalidPackage("a package asset is not a standalone regular file");
  }
  try {
    return readFileSync(path);
  } catch {
    invalidPackage("a package asset could not be read");
  }
}

function parseSums(value, expectedNames, assets) {
  const text = decodeUtf8(value, "SHA256SUMS is not valid UTF-8");
  if (!text.endsWith("\n")) invalidPackage("SHA256SUMS must end with a newline");
  const lines = text.slice(0, -1).split("\n");
  if (lines.length !== expectedNames.length) invalidPackage("SHA256SUMS has an invalid entry count");
  const seen = new Set();
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  ([A-Za-z0-9._-]+)$/u.exec(line);
    if (match === null || !expectedNames.includes(match[2]) || seen.has(match[2])) {
      invalidPackage("SHA256SUMS has an invalid entry");
    }
    seen.add(match[2]);
    if (sha256(assets.get(match[2])) !== match[1]) {
      invalidPackage("SHA256SUMS does not match an asset");
    }
  }
}

function checkedPackageDirectory(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    invalid("dir must be a non-empty path");
  }
  const directory = resolve(value);
  let stat;
  try {
    stat = lstatSync(directory);
  } catch {
    invalid("dir must be an existing directory");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    invalid("dir must be an existing non-symbolic directory");
  }
  try {
    return realpathSync(directory);
  } catch {
    invalid("dir could not be resolved");
  }
}

function verify(options) {
  const directory = checkedPackageDirectory(options.dir);
  const manifestBytes = readAsset(directory, "manifest.json");
  const manifest = parseManifest(manifestBytes);
  if (options.commit !== undefined) {
    if (typeof options.commit !== "string" || !SHA_PATTERN.test(options.commit)) {
      invalid("commit must be a full lowercase commit ID");
    }
    if (options.commit !== manifest.commit) invalidPackage("package commit does not match --commit");
  }
  const names = assetNames(manifest.tag);
  let actualNames;
  try {
    actualNames = readdirSync(directory).sort((left, right) =>
      compareBytes(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")));
  } catch {
    invalidPackage("package directory could not be listed");
  }
  const expectedSorted = [...names].sort((left, right) =>
    compareBytes(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")));
  if (
    actualNames.length !== expectedSorted.length ||
    actualNames.some((name, index) => name !== expectedSorted[index])
  ) invalidPackage("package assets are missing or excessive");
  const assets = new Map();
  for (const name of names) assets.set(name, readAsset(directory, name));
  parseSums(assets.get("SHA256SUMS"), names.slice(0, 5), assets);
  for (const page of RELEASE_PAGES) {
    if (!pageMarkerValid(assets.get(page.name), page)) {
      invalidPackage(`${page.path} is not a pm-skill ${page.label} page`);
    }
  }
  verifyTar(assets.get(names[0]), manifest);
  return {
    dir: directory,
    commit: manifest.commit,
    ok: true,
    assets: names.map((name) => ({
      name,
      bytes: assets.get(name).length,
      sha256: sha256(assets.get(name)),
    })),
  };
}

function parseOptions(command, argv) {
  const allowed = command === "plan"
    ? new Set(["--repo", "--ref", "--previous"])
    : command === "pack"
      ? new Set(["--repo", "--ref", "--out", "--previous"])
      : new Set(["--dir", "--commit"]);
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const option = argv[index];
    const value = argv[index + 1];
    if (!allowed.has(option)) invalid("unknown option or positional argument");
    if (value === undefined || value.startsWith("--")) invalid("option value is missing");
    const key = option.slice(2);
    if (Object.hasOwn(options, key)) invalid("duplicate option");
    options[key] = value;
  }
  const required = command === "plan"
    ? ["repo", "ref"]
    : command === "pack"
      ? ["repo", "ref", "out"]
      : ["dir"];
  if (required.some((key) => !Object.hasOwn(options, key))) {
    invalid("required option is missing");
  }
  return options;
}

export function run(argv) {
  if (
    (argv.length === 1 && argv[0] === "--help") ||
    (argv.length === 2 && ["plan", "pack", "verify"].includes(argv[0]) && argv[1] === "--help")
  ) return HELP;
  if (argv.includes("--help")) invalid("--help must be used alone");
  if (argv.length === 0) invalid("a command is required");
  const command = argv[0];
  if (!["plan", "pack", "verify"].includes(command)) invalid("unknown command");
  const options = parseOptions(command, argv.slice(1));
  if (command === "plan") return plan(options);
  if (command === "pack") return pack(options);
  return verify(options);
}

function printFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "operation failed";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(run(process.argv.slice(2)))}\n`);
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
