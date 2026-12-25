import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { gitEnvironment } from "../src/repo-snapshot.js";

const MANIFEST_NAME = ".pm-skill-install.json";
const MANIFEST_CONTRACT = "pm.skill-install";
const MANIFEST_VERSION = 1;
const DIRECTORY_MODE = 0o755;
const LOCK_MODE = 0o700;
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 128 * 1024 * 1024;
const EXACT_WHITELIST = new Set(["README.md", "SKILL.md", "package.json"]);
const DIRECTORY_WHITELIST = new Set([
  "src",
  "hosts",
  "config",
  "docs",
  "examples",
  "roles",
  "scripts",
  "test",
]);
const REQUIRED_FILES = ["SKILL.md", "package.json", "src/project-cli.js"];
const KNOWN_CODES = new Set([
  "INVALID_ARGUMENT",
  "NOT_GIT_REPOSITORY",
  "NOT_FOUND",
  "GIT_FAILED",
  "INVALID_SOURCE",
  "TARGET_EXISTS",
  "NOT_INSTALLED",
  "MODIFIED",
  "NO_PREVIOUS",
  "BUSY",
  "PMP_TARGET_CONFLICT",
  "PMP_TARGET_CHANGED",
  "INTERNAL_ERROR",
]);
const SCRIPT_REPOSITORY = fileURLToPath(new URL("..", import.meta.url));
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function normalizeError(error, fallback = "operation failed") {
  if (KNOWN_CODES.has(error?.code)) return error;
  const message =
    typeof error?.message === "string" && error.message.length > 0
      ? `${fallback}: ${error.message}`
      : fallback;
  const normalized = codedError("INTERNAL_ERROR", message);
  if (error?.partialDeletion === true) normalized.partialDeletion = true;
  return normalized;
}

function annotateError(error, suffix) {
  const normalized = normalizeError(error);
  const annotated = codedError(
    normalized.code,
    `${normalized.message}; ${suffix}`,
  );
  if (normalized.partialDeletion === true) annotated.partialDeletion = true;
  return annotated;
}

function helpPayload() {
  return {
    usage: "node scripts/install.js <command> [options]",
    commands: {
      install: "install --ref REF --to DIR [--from REPO]",
      update: "update --ref REF --to DIR [--from REPO]",
      rollback: "rollback --to DIR",
      verify: "verify --to DIR",
    },
  };
}

function parseArguments(argv) {
  if (
    (argv.length === 1 && ["--help", "help"].includes(argv[0])) ||
    (argv.length === 2 &&
      ["install", "update", "rollback", "verify"].includes(argv[0]) &&
      argv[1] === "--help")
  ) {
    return { help: true };
  }
  if (argv.length === 0) throw invalid("a command is required");
  const command = argv[0];
  if (!["install", "update", "rollback", "verify"].includes(command)) {
    throw invalid("unknown command");
  }

  const valueOptions =
    command === "install" || command === "update"
      ? new Set(["ref", "to", "from"])
      : new Set(["to"]);
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--") || token.length === 2) {
      throw invalid("unexpected positional argument");
    }
    const name = token.slice(2);
    if (!valueOptions.has(name)) throw invalid("unknown option");
    if (Object.hasOwn(options, name)) throw invalid("duplicate option");
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid("option value is missing");
    }
    options[name] = value;
    index += 1;
  }

  const required =
    command === "install" || command === "update" ? ["ref", "to"] : ["to"];
  for (const name of required) {
    if (!Object.hasOwn(options, name)) throw invalid("required option is missing");
  }
  return { command, options };
}

function exactPath(value, name) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw invalid(`${name} must be a non-empty path`);
  }
  return value;
}

function checkedRef(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    value.startsWith("-")
  ) {
    throw invalid("ref is invalid");
  }
  return value;
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function stripLineEnding(value) {
  let end = value.length;
  if (end > 0 && value[end - 1] === 0x0a) end -= 1;
  if (end > 0 && value[end - 1] === 0x0d) end -= 1;
  return value.subarray(0, end);
}

function runGit(root, args) {
  const result = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: root,
    env: gitEnvironment(),
    encoding: null,
    shell: false,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
  });
  return {
    error: result.error,
    status: result.status,
    signal: result.signal,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.alloc(0),
  };
}

function gitFailure(message) {
  throw codedError("GIT_FAILED", message);
}

function requireGitSuccess(result, message) {
  if (result.error || result.signal !== null || result.status !== 0) {
    gitFailure(message);
  }
  return result.stdout;
}

function repositoryRoot(value) {
  const candidate = resolve(exactPath(value, "from"));
  let root;
  try {
    root = realpathSync(candidate);
    if (!lstatSync(root).isDirectory()) throw new Error("not a directory");
  } catch {
    throw codedError("NOT_GIT_REPOSITORY", "source is not a Git repository");
  }

  const inside = runGit(root, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.error || inside.signal !== null) {
    gitFailure("Git could not inspect the source repository");
  }
  if (inside.status !== 0) {
    const message = inside.stderr.toString("utf8").toLowerCase();
    if (
      message.includes("not a git repository") ||
      message.includes("not in a git directory") ||
      message.includes("must be run in a work tree")
    ) {
      throw codedError("NOT_GIT_REPOSITORY", "source is not a Git repository");
    }
    gitFailure("Git could not inspect the source repository");
  }
  if (stripLineEnding(inside.stdout).toString("ascii") !== "true") {
    throw codedError("NOT_GIT_REPOSITORY", "source is not a Git worktree");
  }

  const prefix = requireGitSuccess(
    runGit(root, ["rev-parse", "--show-prefix"]),
    "Git could not locate the source worktree root",
  );
  if (stripLineEnding(prefix).length !== 0) {
    throw invalid("from must be the Git worktree top-level directory");
  }
  return root;
}

function resolveCommit(root, ref) {
  const result = runGit(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);
  if (result.error || result.signal !== null) {
    gitFailure("Git could not resolve the requested ref");
  }
  if (result.status === 1) {
    throw codedError("NOT_FOUND", "the requested commit was not found");
  }
  if (result.status !== 0) {
    gitFailure("Git could not resolve the requested ref");
  }
  const commit = stripLineEnding(result.stdout).toString("ascii");
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
    gitFailure("Git returned an invalid commit ID");
  }
  return commit;
}

function splitNul(value, message) {
  if (value.length === 0) return [];
  if (value[value.length - 1] !== 0) gitFailure(message);
  const records = [];
  let start = 0;
  while (start < value.length) {
    const end = value.indexOf(0, start);
    if (end < 0 || end === start) gitFailure(message);
    records.push(value.subarray(start, end));
    start = end + 1;
  }
  return records;
}

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function hexByte(value) {
  return value.toString(16).toUpperCase().padStart(2, "0");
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
  ) {
    return 3;
  }
  if (
    ((first >= 0xe1 && first <= 0xec) || (first >= 0xee && first <= 0xef)) &&
    continuation(second) &&
    continuation(third)
  ) {
    return 3;
  }
  if (
    first === 0xed &&
    second >= 0x80 &&
    second <= 0x9f &&
    continuation(third)
  ) {
    return 3;
  }
  if (
    first === 0xf0 &&
    second >= 0x90 &&
    second <= 0xbf &&
    continuation(third) &&
    continuation(fourth)
  ) {
    return 4;
  }
  if (
    first >= 0xf1 &&
    first <= 0xf3 &&
    continuation(second) &&
    continuation(third) &&
    continuation(fourth)
  ) {
    return 4;
  }
  if (
    first === 0xf4 &&
    second >= 0x80 &&
    second <= 0x8f &&
    continuation(third) &&
    continuation(fourth)
  ) {
    return 4;
  }
  return 0;
}

function decodePathBytes(value) {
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
    result += `\\x${hexByte(value[index])}`;
    index += 1;
    textStart = index;
  }
  if (textStart < value.length) {
    result += value.subarray(textStart).toString("utf8");
  }
  return result;
}

function selectedPathBytes(path) {
  const slash = path.indexOf(0x2f);
  const first = slash < 0 ? path : path.subarray(0, slash);
  const top = first.toString("ascii");
  if (slash < 0 && EXACT_WHITELIST.has(top) && first.equals(Buffer.from(top))) {
    return true;
  }
  return DIRECTORY_WHITELIST.has(top) && first.equals(Buffer.from(top));
}

function safeRelativePath(value, code = "INVALID_SOURCE") {
  const fail = (message) => {
    throw codedError(code, message);
  };
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    Buffer.from(value, "utf8").toString("utf8") !== value ||
    (process.platform === "win32" && value.includes("\\")) ||
    value.startsWith("/") ||
    win32.isAbsolute(value) ||
    win32.parse(value).root !== ""
  ) {
    fail("installation contains an unsafe path");
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    fail("installation contains an unsafe path");
  }
  return value;
}

function whitelistedPath(path) {
  if (EXACT_WHITELIST.has(path)) return true;
  const slash = path.indexOf("/");
  const top = slash < 0 ? path : path.slice(0, slash);
  return DIRECTORY_WHITELIST.has(top);
}

function readSourceTree(root, commit) {
  const output = requireGitSuccess(
    runGit(root, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit]),
    "Git could not read the requested source tree",
  );
  const records = splitNul(output, "Git returned an invalid source tree");
  const entries = [];
  const paths = new Set();

  for (const record of records) {
    const separator = record.indexOf(0x09);
    if (separator <= 0 || separator === record.length - 1) {
      gitFailure("Git returned an invalid source tree");
    }
    const rawPath = record.subarray(separator + 1);
    if (!selectedPathBytes(rawPath)) continue;

    const header = record.subarray(0, separator).toString("ascii");
    const match = /^(\d{6}) (blob|commit) ([0-9a-f]{40}|[0-9a-f]{64}) +([0-9]+|-)$/.exec(
      header,
    );
    if (!match) gitFailure("Git returned an invalid source tree");
    const [, gitMode, type, oid, sizeText] = match;

    let path;
    try {
      path = UTF8_DECODER.decode(rawPath);
    } catch {
      throw codedError("INVALID_SOURCE", "source paths must be valid UTF-8");
    }
    safeRelativePath(path);
    if (!whitelistedPath(path)) continue;
    if (paths.has(path)) {
      throw codedError("INVALID_SOURCE", "source contains duplicate paths");
    }
    paths.add(path);

    if (type !== "blob" || !["100644", "100755"].includes(gitMode)) {
      throw codedError(
        "INVALID_SOURCE",
        "source contains a symlink, submodule, or unsupported entry",
      );
    }
    if (!/^\d+$/.test(sizeText)) {
      gitFailure("Git returned an invalid source blob size");
    }
    const bytes = Number(sizeText);
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw codedError("INVALID_SOURCE", "source contains an unsupported blob size");
    }
    entries.push({
      path,
      oid,
      bytes,
      mode: gitMode === "100755" ? 0o755 : 0o644,
    });
  }

  entries.sort((left, right) => compareUtf8(left.path, right.path));
  for (const path of REQUIRED_FILES) {
    if (!paths.has(path)) {
      throw codedError("INVALID_SOURCE", `source is missing required file ${path}`);
    }
  }
  return entries;
}

function readBlob(root, entry) {
  const data = requireGitSuccess(
    runGit(root, ["cat-file", "blob", entry.oid]),
    "Git could not read a source blob",
  );
  if (data.length !== entry.bytes) {
    gitFailure("Git returned source bytes inconsistent with its tree");
  }
  return data;
}

function pathContains(parent, child) {
  const value = relative(parent, child);
  return (
    value === "" ||
    (value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value))
  );
}

function pathsOverlap(left, right) {
  return pathContains(left, right) || pathContains(right, left);
}

function prepareTarget(value, sourceRoot, command) {
  const requested = resolve(exactPath(value, "to"));
  const requestedParent = dirname(requested);
  let parentStat;
  let parent;
  try {
    parentStat = lstatSync(requestedParent);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new Error("unsafe parent");
    }
    parent = realpathSync(requestedParent);
  } catch {
    throw invalid("to parent must be an existing non-symbolic directory");
  }
  const name = basename(requested);
  if (name.length === 0) throw invalid("to is invalid");
  const target = join(parent, name);
  let targetStat;
  try {
    targetStat = lstatOrNull(target);
  } catch {
    throw invalid("to could not be inspected");
  }
  if (targetStat?.isSymbolicLink()) throw invalid("to must not be a symbolic link");

  const previous = `${target}.previous`;
  const lock = `${target}.lock`;
  if (sourceRoot !== null) {
    if (pathsOverlap(sourceRoot, target)) {
      throw invalid("to must be outside and must not contain from");
    }
    if (pathsOverlap(sourceRoot, lock)) {
      throw invalid("the lock path conflicts with from");
    }
    if (command === "update" && pathsOverlap(sourceRoot, previous)) {
      throw invalid("the previous path conflicts with from");
    }
  }
  return { target, parent, previous, lock, sourceRoot };
}

function samePath(left, right) {
  const resolvedLeft = resolve(left);
  const resolvedRight = resolve(right);
  return process.platform === "win32"
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

function standardPmpContext(context) {
  let home;
  try {
    home = realpathSync(resolve(homedir()));
  } catch {
    return null;
  }
  const claudeTarget = resolve(home, ".claude", "skills", "pm-skill");
  const targets = [
    [".codex", "skills", "pm-skill"],
    [".claude", "skills", "pm-skill"],
    [".agents", "skills", "pm-skill"],
    [".gemini", "config", "skills", "pm-skill"],
  ].map((parts) => resolve(home, ...parts));
  if (!targets.some((target) => samePath(target, context.target))) return null;
  return {
    claude: samePath(claudeTarget, context.target),
    target: join(context.parent, "pmp"),
    record: `${context.target}.pmp.json`,
  };
}

function installationFiles(value) {
  return Array.isArray(value) ? value : value?.manifest?.files;
}

function installationHasPmp(value) {
  const files = installationFiles(value);
  return Array.isArray(files) && files.some((file) => file.path === "hosts/pmp/SKILL.md"
    || file.path === "hosts/claude-code/pmp/.claude-plugin/plugin.json");
}

function installationPmpSource(value, context, pmp) {
  if (!installationHasPmp(value)) return null;
  const files = installationFiles(value);
  const hasClaudeMod = Array.isArray(files)
    && files.some((file) => file.path === "hosts/claude-code/pmp/.claude-plugin/plugin.json");
  return join(context.target, "hosts", pmp.claude && hasClaudeMod ? "claude-code/pmp" : "pmp");
}

function readPmpRecord(pmp) {
  const stat = lstatOrNull(pmp.record);
  if (stat === null) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw codedError("PMP_TARGET_CHANGED", `pmp record is not a regular file at ${pmp.record}`);
  }
  let value;
  try {
    value = JSON.parse(readFileSync(pmp.record, "utf8"));
  } catch {
    throw codedError("PMP_TARGET_CHANGED", `pmp record is invalid at ${pmp.record}`);
  }
  if (
    !exactKeys(value, ["contract", "version", "source", "target"]) ||
    value.contract !== "pm.pmp-link" ||
    value.version !== 1 ||
    !pmp.sources.some((source) => samePath(value.source ?? "", source)) ||
    !samePath(value.target ?? "", pmp.target)
  ) {
    throw codedError("PMP_TARGET_CHANGED", `pmp record is invalid at ${pmp.record}`);
  }
  return value;
}

function pmpLinkState(pmp) {
  const stat = lstatOrNull(pmp.target);
  if (stat === null) return "missing";
  if (!stat.isSymbolicLink()) return "conflict";
  let raw;
  try {
    raw = readlinkSync(pmp.target);
  } catch {
    return "conflict";
  }
  const resolved = resolve(dirname(pmp.target), raw);
  if (pmp.source && samePath(resolved, pmp.source)) return "linked";
  if (pmp.sources.some((source) => samePath(resolved, source))) return "legacy";
  return "conflict";
}

function writePmpRecord(pmp, value) {
  const descriptor = openSync(pmp.record, "wx", 0o600);
  let owned;
  try {
    try {
      owned = identity(fstatSync(descriptor));
      const data = Buffer.from(JSON.stringify(value), "utf8");
      let offset = 0;
      while (offset < data.length) {
        const written = writeSync(descriptor, data, offset, data.length - offset, null);
        if (written <= 0) throw new Error("record write made no progress");
        offset += written;
      }
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    const current = owned && lstatOrNull(pmp.record);
    if (current?.isFile() && sameIdentity(current, owned)) unlinkSync(pmp.record);
    throw error;
  }
}

function preparePmpTransition(context, currentValue, nextValue) {
  const base = standardPmpContext(context);
  if (base === null) return null;
  const currentSource = installationPmpSource(currentValue, context, base);
  const nextSource = installationPmpSource(nextValue, context, base);
  const sources = [...new Set([currentSource, nextSource].filter(Boolean))];
  const pmp = { ...base, source: nextSource ?? currentSource, sources };
  const record = readPmpRecord(pmp);
  const state = pmpLinkState(pmp);
  if (record !== null) {
    const expected = samePath(record.source, pmp.source) ? "linked" : "legacy";
    if (state !== expected) {
      throw codedError("PMP_TARGET_CHANGED", `managed pmp link changed at ${pmp.target}`);
    }
  }
  const managed = record !== null;
  const manual = record === null && (state === "linked" || state === "legacy");
  // 手工链接仍指向旧技能时会挡住 mod，须由用户先移除，不能静默更新。
  const blocksMod = manual && state === "legacy" && base.claude &&
    samePath(nextSource ?? "", join(context.target, "hosts", "claude-code/pmp"));
  if (blocksMod || (nextSource && !managed && !manual && state !== "missing")) {
    throw codedError("PMP_TARGET_CONFLICT", `pmp target already exists at ${pmp.target}`);
  }
  return {
    pmp,
    currentHasPmp: currentSource !== null,
    nextHasPmp: nextSource !== null,
    managed,
    manual,
    state,
    change: null,
  };
}

function beginPmpTransition(transition) {
  if (transition === null || transition.manual) return;
  const { pmp } = transition;
  if (transition.nextHasPmp && transition.managed && transition.state === "legacy") {
    const record = readPmpRecord(pmp);
    unlinkSync(pmp.target);
    unlinkSync(pmp.record);
    try {
      symlinkSync(pmp.source, pmp.target, process.platform === "win32" ? "junction" : "dir");
      writePmpRecord(pmp, {
        contract: "pm.pmp-link",
        version: 1,
        source: pmp.source,
        target: pmp.target,
      });
    } catch (error) {
      if (pmpLinkState(pmp) === "linked") unlinkSync(pmp.target);
      symlinkSync(record.source, pmp.target, process.platform === "win32" ? "junction" : "dir");
      writePmpRecord({ ...pmp, source: record.source, sources: [record.source] }, record);
      throw error;
    }
    transition.record = record;
    transition.change = "migrated";
  } else if (transition.nextHasPmp && !transition.managed) {
    symlinkSync(pmp.source, pmp.target, process.platform === "win32" ? "junction" : "dir");
    try {
      writePmpRecord(pmp, {
        contract: "pm.pmp-link",
        version: 1,
        source: pmp.source,
        target: pmp.target,
      });
    } catch (error) {
      unlinkSync(pmp.target);
      throw error;
    }
    transition.change = "created";
  } else if (!transition.nextHasPmp && transition.managed) {
    const record = readPmpRecord(pmp);
    unlinkSync(pmp.target);
    try {
      unlinkSync(pmp.record);
    } catch (error) {
      symlinkSync(pmp.source, pmp.target, process.platform === "win32" ? "junction" : "dir");
      throw error;
    }
    transition.record = record;
    transition.change = "removed";
  }
}

function revertPmpTransition(transition) {
  if (transition?.change === "created") {
    if (readPmpRecord(transition.pmp) !== null) unlinkSync(transition.pmp.record);
    if (pmpLinkState(transition.pmp) === "linked") unlinkSync(transition.pmp.target);
  } else if (transition?.change === "migrated") {
    if (readPmpRecord(transition.pmp) !== null) unlinkSync(transition.pmp.record);
    if (pmpLinkState(transition.pmp) === "linked") unlinkSync(transition.pmp.target);
    symlinkSync(
      transition.record.source,
      transition.pmp.target,
      process.platform === "win32" ? "junction" : "dir",
    );
    writePmpRecord(
      { ...transition.pmp, source: transition.record.source, sources: [transition.record.source] },
      transition.record,
    );
  } else if (transition?.change === "removed") {
    symlinkSync(
      transition.pmp.source,
      transition.pmp.target,
      process.platform === "win32" ? "junction" : "dir",
    );
    try {
      writePmpRecord(transition.pmp, transition.record);
    } catch (error) {
      unlinkSync(transition.pmp.target);
      throw error;
    }
  }
}

function identity(stat) {
  return { dev: stat.dev, ino: stat.ino };
}

// 与 src/file-identity.js 同一规则；安装器只依赖 src/repo-snapshot.js，故内联。
// Windows 上 Node 22 的 lstat 把 dev 报成 0：此时只比较 ino。
function sameIdentity(stat, expected) {
  if (stat.ino !== expected.ino) return false;
  if (stat.dev === expected.dev) return true;
  const zero = (value) => value === 0 || value === 0n;
  return process.platform === "win32" && (zero(stat.dev) || zero(expected.dev));
}

function modeOf(stat) {
  return stat.mode & 0o7777;
}

// Windows 没有 POSIX 权限位（stat 一律报 0o666 等）：只在其它平台比较权限
function modeMatches(stat, expected) {
  return process.platform === "win32" || modeOf(stat) === expected;
}

function ownedRoot(path, mode) {
  let createdIdentity = null;
  try {
    mkdirSync(path, { mode });
    const first = lstatSync(path);
    if (!first.isDirectory() || first.isSymbolicLink()) {
      throw new Error("created path is not a directory");
    }
    createdIdentity = identity(first);
    chmodSync(path, mode);
    const stat = lstatSync(path);
    if (!sameIdentity(stat, createdIdentity)) {
      throw new Error("created directory changed before initialization");
    }
    return {
      root: path,
      entries: new Map([
        [".", { kind: "directory", identity: identity(stat), mode }],
      ]),
    };
  } catch (error) {
    if (createdIdentity !== null) {
      try {
        const stat = lstatSync(path);
        if (
          stat.isDirectory() &&
          !stat.isSymbolicLink() &&
          sameIdentity(stat, createdIdentity) &&
          readdirSync(path).length === 0
        ) {
          rmdirSync(path);
        }
      } catch {
        // Leave anything that is no longer the empty directory just created.
      }
    }
    throw error;
  }
}

function createPlaceholder(path, mode, existsCode, existsMessage) {
  try {
    return ownedRoot(path, mode);
  } catch (error) {
    if (error?.code === "EEXIST") {
      const stat = lstatOrNull(path);
      if (existsCode !== "BUSY" && stat?.isSymbolicLink()) {
        throw invalid(`${path} must not be a symbolic link`);
      }
      throw codedError(existsCode, existsMessage);
    }
    throw normalizeError(error, `could not create directory ${path}`);
  }
}

function temporaryName(parent, target, purpose) {
  const stem = basename(target) || "pm-skill";
  return join(
    parent,
    `.${stem}.${purpose}-${process.pid}-${randomBytes(12).toString("hex")}`,
  );
}

function createTemporaryTree(context, purpose, mode = DIRECTORY_MODE) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const path = temporaryName(context.parent, context.target, purpose);
    if (context.sourceRoot !== null && pathsOverlap(path, context.sourceRoot)) {
      continue;
    }
    try {
      return ownedRoot(path, mode);
    } catch (error) {
      if (error?.code === "EEXIST") continue;
      throw normalizeError(error, "could not create a temporary directory");
    }
  }
  throw codedError("INTERNAL_ERROR", "could not allocate a temporary directory");
}

function ownedEntry(tree, relativePath) {
  return tree.entries.get(relativePath) ?? null;
}

function recordOwnedDirectory(tree, relativePath) {
  if (ownedEntry(tree, relativePath)) return;
  const absolute = join(tree.root, ...relativePath.split("/"));
  mkdirSync(absolute, { mode: DIRECTORY_MODE });
  const first = lstatSync(absolute);
  if (!first.isDirectory() || first.isSymbolicLink()) {
    throw new Error("created path is not a directory");
  }
  const createdIdentity = identity(first);
  chmodSync(absolute, DIRECTORY_MODE);
  const stat = lstatSync(absolute);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    !sameIdentity(stat, createdIdentity)
  ) {
    throw new Error("created directory changed before initialization");
  }
  tree.entries.set(relativePath, {
    kind: "directory",
    identity: identity(stat),
    mode: DIRECTORY_MODE,
  });
}

function ensureOwnedParents(tree, relativePath) {
  const segments = relativePath.split("/");
  segments.pop();
  let current = "";
  for (const segment of segments) {
    current = current.length === 0 ? segment : `${current}/${segment}`;
    recordOwnedDirectory(tree, current);
  }
}

function writeOwnedFile(tree, relativePath, data, mode) {
  ensureOwnedParents(tree, relativePath);
  const absolute = join(tree.root, ...relativePath.split("/"));
  let descriptor;
  try {
    descriptor = openSync(absolute, "wx", mode);
    const first = fstatSync(descriptor);
    if (!first.isFile()) throw new Error("created path is not a regular file");
    fchmodSync(descriptor, mode);
    const expected = {
      kind: "file",
      identity: identity(first),
      mode,
      bytes: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    };
    tree.entries.set(relativePath, expected);
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(
        descriptor,
        data,
        offset,
        data.length - offset,
        null,
      );
      if (written <= 0) throw new Error("file write made no progress");
      offset += written;
    }
    fsyncSync(descriptor);
    const completedDescriptor = descriptor;
    descriptor = undefined;
    closeSync(completedDescriptor);
    const stat = lstatSync(absolute);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      !sameIdentity(stat, expected.identity) ||
      !modeMatches(stat, mode)
    ) {
      throw new Error("created file changed before verification");
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function appendPathBytes(parent, name) {
  const parentBytes = Buffer.isBuffer(parent) ? parent : Buffer.from(parent);
  return Buffer.concat([parentBytes, Buffer.from(sep), name]);
}

function scanTree(root) {
  const result = new Map();
  const visit = (directory, rawPrefix) => {
    const names = readdirSync(directory, { encoding: "buffer" }).sort(Buffer.compare);
    for (const name of names) {
      const rawPath =
        rawPrefix.length === 0
          ? name
          : Buffer.concat([rawPrefix, Buffer.from("/"), name]);
      let relativePath;
      let validUtf8 = true;
      try {
        relativePath = UTF8_DECODER.decode(rawPath);
      } catch {
        validUtf8 = false;
        relativePath = decodePathBytes(rawPath);
      }
      const absolute = appendPathBytes(directory, name);
      const stat = lstatSync(absolute);
      const key = validUtf8 ? relativePath : `\0${rawPath.toString("hex")}`;
      result.set(key, { absolute, stat, path: relativePath, validUtf8 });
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        visit(absolute, rawPath);
      }
    }
  };
  visit(Buffer.from(root), Buffer.alloc(0));
  return result;
}

function assertOwnedEntry(path, expected) {
  const stat = lstatSync(path);
  if (!sameIdentity(stat, expected.identity) || !modeMatches(stat, expected.mode)) {
    throw codedError(
      "INTERNAL_ERROR",
      `temporary content changed and was left in place at ${path}`,
    );
  }
  if (expected.kind === "directory") {
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw codedError(
        "INTERNAL_ERROR",
        `temporary content changed and was left in place at ${path}`,
      );
    }
    return;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw codedError(
      "INTERNAL_ERROR",
      `temporary content changed and was left in place at ${path}`,
    );
  }
  const data = readFileSync(path);
  const hash = createHash("sha256").update(data).digest("hex");
  if (data.length !== expected.bytes || hash !== expected.sha256) {
    throw codedError(
      "INTERNAL_ERROR",
      `temporary content changed and was left in place at ${path}`,
    );
  }
}

function assertOwnedTree(tree) {
  const rootExpected = ownedEntry(tree, ".");
  assertOwnedEntry(tree.root, rootExpected);
  const actual = scanTree(tree.root);
  const expectedPaths = [...tree.entries.keys()].filter((path) => path !== ".");
  if (
    actual.size !== expectedPaths.length ||
    expectedPaths.some((path) => !actual.has(path))
  ) {
    throw codedError(
      "INTERNAL_ERROR",
      `temporary directory changed and was left in place at ${tree.root}`,
    );
  }
  for (const path of expectedPaths) {
    assertOwnedEntry(actual.get(path).absolute, tree.entries.get(path));
  }
}

function removeEmptyOwnedRoot(tree) {
  const expected = ownedEntry(tree, ".");
  const stat = lstatOrNull(tree.root);
  if (stat === null) return;
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    !sameIdentity(stat, expected.identity) ||
    !modeMatches(stat, expected.mode) ||
    readdirSync(tree.root).length !== 0
  ) {
    throw codedError(
      "INTERNAL_ERROR",
      `owned directory changed and was left in place at ${tree.root}`,
    );
  }
  rmdirSync(tree.root);
}

function removeOwnedTree(tree) {
  const stat = lstatOrNull(tree.root);
  if (stat === null) return;
  assertOwnedTree(tree);
  let removed = 0;
  try {
    const files = [...tree.entries.entries()]
      .filter(([, value]) => value.kind === "file")
      .map(([path]) => path);
    files.sort((left, right) => {
      if (left === MANIFEST_NAME) return -1;
      if (right === MANIFEST_NAME) return 1;
      return compareUtf8(left, right);
    });
    for (const path of files) {
      const expected = tree.entries.get(path);
      const absolute = join(tree.root, ...path.split("/"));
      assertOwnedEntry(absolute, expected);
      unlinkSync(absolute);
      removed += 1;
    }

    const directories = [...tree.entries.entries()]
      .filter(([path, value]) => path !== "." && value.kind === "directory")
      .map(([path]) => path)
      .sort((left, right) => {
        const depth = right.split("/").length - left.split("/").length;
        return depth !== 0 ? depth : compareUtf8(right, left);
      });
    for (const path of directories) {
      const expected = tree.entries.get(path);
      const absolute = join(tree.root, ...path.split("/"));
      assertOwnedEntry(absolute, expected);
      if (readdirSync(absolute).length !== 0) {
        throw new Error("owned directory is not empty");
      }
      rmdirSync(absolute);
      removed += 1;
    }
    removeEmptyOwnedRoot(tree);
  } catch (error) {
    const failure = normalizeError(error, `could not remove temporary directory ${tree.root}`);
    if (removed > 0) failure.partialDeletion = true;
    throw failure;
  }
}

function renameToPlaceholder(source, placeholder) {
  assertOwnedTree(placeholder);
  if (placeholder.entries.size !== 1) {
    throw codedError("INTERNAL_ERROR", "rename destination is not empty");
  }
  // POSIX 的 rename 可覆盖空目录；Windows 在目标存在时一律失败（不覆盖）。
  // 因此 Windows 上先删除自己的空占位目录，再 rename；若期间有人占用目标，rename 失败而不覆盖。
  let placeholderRemoved = false;
  try {
    if (process.platform === "win32") {
      removeEmptyOwnedRoot(placeholder);
      placeholderRemoved = true;
    }
    renameSync(source, placeholder.root);
  } catch (error) {
    let failure = normalizeError(error, `could not rename ${source}`);
    if (!placeholderRemoved) {
      try {
        removeEmptyOwnedRoot(placeholder);
      } catch (cleanupError) {
        failure = annotateError(failure, normalizeError(cleanupError).message);
      }
    }
    throw failure;
  }
}

function moveToAbsent(source, destination, existsCode, existsMessage) {
  const placeholder = createPlaceholder(
    destination,
    DIRECTORY_MODE,
    existsCode,
    existsMessage,
  );
  renameToPlaceholder(source, placeholder);
}

function buildInstallation(context, sourceRoot, commit, entries) {
  const tree = createTemporaryTree(context, "install-tmp");
  try {
    const files = [];
    for (const entry of entries) {
      const data = readBlob(sourceRoot, entry);
      const sha256 = createHash("sha256").update(data).digest("hex");
      writeOwnedFile(tree, entry.path, data, entry.mode);
      files.push({
        path: entry.path,
        mode: entry.mode,
        bytes: data.length,
        sha256,
      });
    }
    const manifest = {
      contract: MANIFEST_CONTRACT,
      version: MANIFEST_VERSION,
      commit,
      files,
    };
    writeOwnedFile(
      tree,
      MANIFEST_NAME,
      Buffer.from(JSON.stringify(manifest), "utf8"),
      0o644,
    );
    const checked = inspectInstallation(tree.root);
    if (!checked.public.ok || checked.public.commit !== commit) {
      throw codedError("INTERNAL_ERROR", "new installation did not verify");
    }
    return { tree, manifest };
  } catch (error) {
    let failure = normalizeError(error, "could not build the installation");
    try {
      removeOwnedTree(tree);
    } catch (cleanupError) {
      failure = annotateError(failure, normalizeError(cleanupError).message);
    }
    throw failure;
  }
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value, expected) {
  if (!plainObject(value)) return false;
  const keys = Object.keys(value).sort();
  return (
    keys.length === expected.length &&
    keys.every((key, index) => key === [...expected].sort()[index])
  );
}

function invalidManifest(message = "installation manifest is invalid") {
  throw codedError("NOT_INSTALLED", message);
}

function parseManifest(data) {
  let value;
  try {
    value = JSON.parse(data.toString("utf8"));
  } catch {
    invalidManifest();
  }
  if (
    !exactKeys(value, ["contract", "version", "commit", "files"]) ||
    value.contract !== MANIFEST_CONTRACT ||
    value.version !== MANIFEST_VERSION ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.commit) ||
    !Array.isArray(value.files)
  ) {
    invalidManifest();
  }

  const paths = new Set();
  let previousPath = null;
  for (const file of value.files) {
    if (!exactKeys(file, ["path", "mode", "bytes", "sha256"])) {
      invalidManifest();
    }
    try {
      safeRelativePath(file.path, "NOT_INSTALLED");
    } catch {
      invalidManifest();
    }
    if (!whitelistedPath(file.path) || file.path === MANIFEST_NAME) {
      invalidManifest();
    }
    if (
      ![0o644, 0o755].includes(file.mode) ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      typeof file.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(file.sha256) ||
      paths.has(file.path) ||
      (previousPath !== null && compareUtf8(previousPath, file.path) >= 0)
    ) {
      invalidManifest();
    }
    paths.add(file.path);
    previousPath = file.path;
  }
  if (REQUIRED_FILES.some((path) => !paths.has(path))) invalidManifest();
  return value;
}

function expectedDirectories(files) {
  const result = new Set();
  for (const file of files) {
    const segments = file.path.split("/");
    segments.pop();
    let current = "";
    for (const segment of segments) {
      current = current.length === 0 ? segment : `${current}/${segment}`;
      result.add(current);
    }
  }
  return result;
}

function sorted(values) {
  return [...new Set(values)].sort(compareUtf8);
}

function inspectInstallation(root) {
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch {
    invalidManifest("installation directory does not exist");
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    invalidManifest("installation directory is not a regular directory");
  }

  const manifestPath = join(root, MANIFEST_NAME);
  let manifestStat;
  let manifestData;
  try {
    manifestStat = lstatSync(manifestPath);
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) invalidManifest();
    manifestData = readFileSync(manifestPath);
  } catch (error) {
    if (error?.code === "NOT_INSTALLED") throw error;
    invalidManifest();
  }
  const manifest = parseManifest(manifestData);

  let actual;
  try {
    actual = scanTree(root);
  } catch {
    throw codedError("MODIFIED", "installation contents could not be inspected");
  }
  const expectedFiles = new Map(manifest.files.map((file) => [file.path, file]));
  const directories = expectedDirectories(manifest.files);
  const modified = [];
  const missing = [];
  const extra = [];

  if (!modeMatches(rootStat, DIRECTORY_MODE)) modified.push(".");
  const actualManifest = actual.get(MANIFEST_NAME);
  if (
    !actualManifest ||
    !actualManifest.stat.isFile() ||
    actualManifest.stat.isSymbolicLink() ||
    !modeMatches(actualManifest.stat, 0o644) ||
    actualManifest.stat.nlink !== 1
  ) {
    modified.push(MANIFEST_NAME);
  }

  for (const path of directories) {
    const entry = actual.get(path);
    if (entry === undefined) continue;
    if (
      !entry.stat.isDirectory() ||
      entry.stat.isSymbolicLink() ||
      !modeMatches(entry.stat, DIRECTORY_MODE)
    ) {
      modified.push(path);
    }
  }

  for (const file of manifest.files) {
    const entry = actual.get(file.path);
    if (entry === undefined) {
      missing.push(file.path);
      continue;
    }
    if (
      !entry.stat.isFile() ||
      entry.stat.isSymbolicLink() ||
      !modeMatches(entry.stat, file.mode) ||
      entry.stat.nlink !== 1
    ) {
      modified.push(file.path);
      continue;
    }
    try {
      const data = readFileSync(entry.absolute);
      const sha256 = createHash("sha256").update(data).digest("hex");
      if (data.length !== file.bytes || sha256 !== file.sha256) {
        modified.push(file.path);
      }
    } catch {
      modified.push(file.path);
    }
  }

  for (const entry of actual.values()) {
    if (
      !entry.validUtf8 ||
      (entry.path !== MANIFEST_NAME &&
        !expectedFiles.has(entry.path) &&
        !directories.has(entry.path))
    ) {
      extra.push(entry.path);
    }
  }

  const publicResult = {
    dir: root,
    commit: manifest.commit,
    files: manifest.files.length,
    ok: modified.length === 0 && missing.length === 0 && extra.length === 0,
    modified: sorted(modified),
    missing: sorted(missing),
    extra: sorted(extra),
  };
  return {
    public: publicResult,
    manifest,
    manifestData,
    manifestStat,
    rootStat,
    actual,
    directories,
  };
}

function requireInstalled(root, expectedCommit = null) {
  const checked = inspectInstallation(root);
  if (!checked.public.ok) {
    throw codedError("MODIFIED", `installation is modified at ${root}`);
  }
  if (expectedCommit !== null && checked.public.commit !== expectedCommit) {
    throw codedError("MODIFIED", `installation changed at ${root}`);
  }
  return checked;
}

function assertCurrentFile(path, statSnapshot, mode, bytes, sha256) {
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    !sameIdentity(stat, identity(statSnapshot)) ||
    !modeMatches(stat, mode)
  ) {
    throw codedError("MODIFIED", `refusing to delete changed file ${path}`);
  }
  const data = readFileSync(path);
  const hash = createHash("sha256").update(data).digest("hex");
  if (data.length !== bytes || hash !== sha256) {
    throw codedError("MODIFIED", `refusing to delete changed file ${path}`);
  }
}

function deleteVerifiedInstallation(root) {
  const checked = requireInstalled(root);
  let removed = 0;
  try {
    const manifestEntry = checked.actual.get(MANIFEST_NAME);
    const manifestHash = createHash("sha256")
      .update(checked.manifestData)
      .digest("hex");
    assertCurrentFile(
      manifestEntry.absolute,
      manifestEntry.stat,
      0o644,
      checked.manifestData.length,
      manifestHash,
    );
    unlinkSync(manifestEntry.absolute);
    removed += 1;

    for (const file of checked.manifest.files) {
      const entry = checked.actual.get(file.path);
      assertCurrentFile(
        entry.absolute,
        entry.stat,
        file.mode,
        file.bytes,
        file.sha256,
      );
      unlinkSync(entry.absolute);
      removed += 1;
    }

    const directories = [...checked.directories].sort((left, right) => {
      const depth = right.split("/").length - left.split("/").length;
      return depth !== 0 ? depth : compareUtf8(right, left);
    });
    for (const path of directories) {
      const entry = checked.actual.get(path);
      const stat = lstatSync(entry.absolute);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        !sameIdentity(stat, identity(entry.stat)) ||
        !modeMatches(stat, DIRECTORY_MODE) ||
        readdirSync(entry.absolute).length !== 0
      ) {
        throw codedError("MODIFIED", `refusing to delete changed directory ${entry.absolute}`);
      }
      rmdirSync(entry.absolute);
      removed += 1;
    }

    const currentRoot = lstatSync(root);
    if (
      !currentRoot.isDirectory() ||
      currentRoot.isSymbolicLink() ||
      !sameIdentity(currentRoot, identity(checked.rootStat)) ||
      !modeMatches(currentRoot, DIRECTORY_MODE) ||
      readdirSync(root).length !== 0
    ) {
      throw codedError("MODIFIED", `refusing to delete changed directory ${root}`);
    }
    rmdirSync(root);
  } catch (error) {
    const failure = normalizeError(error, `could not delete verified installation ${root}`);
    if (removed > 0) failure.partialDeletion = true;
    throw failure;
  }
}

function pathLocations(context, extras = []) {
  const values = [
    ["dir", context.target],
    ["previous", context.previous],
    ...extras,
  ];
  return values
    .map(([label, path]) => {
      let state = "unknown";
      try {
        state = lstatOrNull(path) === null ? "missing" : "present";
      } catch {
        state = "uninspectable";
      }
      return `${label}=${path} (${state})`;
    })
    .join(", ");
}

function cleanupOwnedAfterFailure(tree, error) {
  let failure = normalizeError(error);
  if (tree === null) return failure;
  try {
    removeOwnedTree(tree);
  } catch (cleanupError) {
    failure = annotateError(failure, normalizeError(cleanupError).message);
  }
  return failure;
}

function withLock(context, operation) {
  let lock;
  try {
    lock = createPlaceholder(
      context.lock,
      LOCK_MODE,
      "BUSY",
      `another operation holds the lock at ${context.lock}`,
    );
  } catch (error) {
    throw normalizeError(error);
  }

  let result;
  let operationError = null;
  try {
    result = operation();
  } catch (error) {
    operationError = normalizeError(error);
  }

  let releaseError = null;
  try {
    removeEmptyOwnedRoot(lock);
  } catch (error) {
    releaseError = normalizeError(error, `could not release lock ${context.lock}`);
  }

  if (operationError !== null) {
    if (releaseError !== null) {
      operationError = annotateError(operationError, releaseError.message);
    }
    throw operationError;
  }
  if (releaseError !== null) throw releaseError;
  return result;
}

function installCommand(context, sourceRoot, commit) {
  const existing = lstatOrNull(context.target);
  if (existing !== null) {
    if (existing.isSymbolicLink()) throw invalid("to must not be a symbolic link");
    throw codedError("TARGET_EXISTS", "install target already exists");
  }

  const entries = readSourceTree(sourceRoot, commit);
  const transition = preparePmpTransition(context, [], entries);
  beginPmpTransition(transition);
  let built = null;
  try {
    built = buildInstallation(context, sourceRoot, commit, entries);
    moveToAbsent(
      built.tree.root,
      context.target,
      "TARGET_EXISTS",
      "install target already exists",
    );
  } catch (rawError) {
    let error = built === null
      ? normalizeError(rawError)
      : cleanupOwnedAfterFailure(built.tree, rawError);
    try {
      revertPmpTransition(transition);
    } catch (revertError) {
      error = annotateError(error, normalizeError(revertError).message);
    }
    throw error;
  }
  return {
    dir: context.target,
    commit,
    files: built.manifest.files.length,
  };
}

function updateRestored(context, currentCommit, oldPreviousCommit, oldTemporary) {
  try {
    requireInstalled(context.target, currentCommit);
    if (oldPreviousCommit === null) {
      if (lstatOrNull(context.previous) !== null) return false;
    } else {
      requireInstalled(context.previous, oldPreviousCommit);
    }
    if (lstatOrNull(oldTemporary) !== null) return false;
    return true;
  } catch {
    return false;
  }
}

function updateCommand(context, sourceRoot, commit) {
  const current = requireInstalled(context.target);
  if (current.public.commit === commit) {
    const transition = preparePmpTransition(context, current, current);
    beginPmpTransition(transition);
    return {
      dir: context.target,
      commit,
      files: current.public.files,
      previous: null,
    };
  }

  let oldPrevious = null;
  const previousStat = lstatOrNull(context.previous);
  if (previousStat !== null) oldPrevious = requireInstalled(context.previous);

  const entries = readSourceTree(sourceRoot, commit);
  const transition = preparePmpTransition(context, current, entries);
  beginPmpTransition(transition);
  let built = null;
  let oldTemporaryTree;
  try {
    built = buildInstallation(context, sourceRoot, commit, entries);
    oldTemporaryTree = createTemporaryTree(context, "previous-tmp");
  } catch (rawError) {
    let error = built === null
      ? normalizeError(rawError)
      : cleanupOwnedAfterFailure(built.tree, rawError);
    try {
      revertPmpTransition(transition);
    } catch (revertError) {
      error = annotateError(error, normalizeError(revertError).message);
    }
    throw error;
  }
  const oldTemporary = oldTemporaryTree.root;
  let oldTemporaryReserved = true;
  let oldMoved = false;
  let currentMoved = false;
  let newMoved = false;
  let deletionStarted = false;

  try {
    if (oldPrevious !== null) {
      requireInstalled(context.previous, oldPrevious.public.commit);
      renameToPlaceholder(context.previous, oldTemporaryTree);
      oldTemporaryReserved = false;
      oldMoved = true;
    } else {
      removeEmptyOwnedRoot(oldTemporaryTree);
      oldTemporaryReserved = false;
    }

    requireInstalled(context.target, current.public.commit);
    moveToAbsent(
      context.target,
      context.previous,
      "INTERNAL_ERROR",
      `previous destination unexpectedly exists at ${context.previous}`,
    );
    currentMoved = true;

    assertOwnedTree(built.tree);
    requireInstalled(built.tree.root, commit);
    moveToAbsent(
      built.tree.root,
      context.target,
      "INTERNAL_ERROR",
      `target destination unexpectedly exists at ${context.target}`,
    );
    newMoved = true;

    if (oldMoved) {
      try {
        deleteVerifiedInstallation(oldTemporary);
      } catch (error) {
        deletionStarted = error?.partialDeletion === true;
        throw error;
      }
      oldMoved = false;
    }

    return {
      dir: context.target,
      commit,
      files: built.manifest.files.length,
      previous: {
        dir: context.previous,
        commit: current.public.commit,
      },
    };
  } catch (rawError) {
    let error = normalizeError(rawError);
    let recoveryPossible = !deletionStarted;

    if (oldTemporaryReserved) {
      try {
        removeEmptyOwnedRoot(oldTemporaryTree);
        oldTemporaryReserved = false;
      } catch (cleanupError) {
        recoveryPossible = false;
        error = annotateError(error, normalizeError(cleanupError).message);
      }
    }

    if (recoveryPossible && oldMoved) {
      try {
        requireInstalled(oldTemporary, oldPrevious.public.commit);
      } catch {
        recoveryPossible = false;
      }
    }

    if (recoveryPossible && newMoved) {
      try {
        requireInstalled(context.target, commit);
        moveToAbsent(
          context.target,
          built.tree.root,
          "INTERNAL_ERROR",
          `new-version recovery destination exists at ${built.tree.root}`,
        );
        newMoved = false;
      } catch (recoveryError) {
        recoveryPossible = false;
        error = annotateError(error, normalizeError(recoveryError).message);
      }
    }

    if (recoveryPossible && currentMoved) {
      try {
        requireInstalled(context.previous, current.public.commit);
        moveToAbsent(
          context.previous,
          context.target,
          "INTERNAL_ERROR",
          `target recovery destination exists at ${context.target}`,
        );
        currentMoved = false;
      } catch (recoveryError) {
        recoveryPossible = false;
        error = annotateError(error, normalizeError(recoveryError).message);
      }
    }

    if (recoveryPossible && oldMoved) {
      try {
        requireInstalled(oldTemporary, oldPrevious.public.commit);
        moveToAbsent(
          oldTemporary,
          context.previous,
          "INTERNAL_ERROR",
          `previous recovery destination exists at ${context.previous}`,
        );
        oldMoved = false;
      } catch (recoveryError) {
        recoveryPossible = false;
        error = annotateError(error, normalizeError(recoveryError).message);
      }
    }

    const restored =
      recoveryPossible &&
      updateRestored(
        context,
        current.public.commit,
        oldPrevious?.public.commit ?? null,
        oldTemporary,
      );
    if (restored) {
      error = cleanupOwnedAfterFailure(built.tree, error);
      try {
        revertPmpTransition(transition);
      } catch (revertError) {
        error = annotateError(error, normalizeError(revertError).message);
      }
    } else {
      error = annotateError(
        error,
        `recovery incomplete: ${pathLocations(context, [
          ["new-temporary", built.tree.root],
          ["old-temporary", oldTemporary],
        ])}`,
      );
    }
    throw error;
  }
}

function rollbackRestored(context, currentCommit, previousCommit, temporary) {
  try {
    requireInstalled(context.target, currentCommit);
    requireInstalled(context.previous, previousCommit);
    return lstatOrNull(temporary) === null;
  } catch {
    return false;
  }
}

function rollbackCommand(context) {
  const current = requireInstalled(context.target);
  if (lstatOrNull(context.previous) === null) {
    throw codedError("NO_PREVIOUS", "no previous installation exists");
  }
  const previous = requireInstalled(context.previous);
  const transition = preparePmpTransition(context, current, previous);
  beginPmpTransition(transition);
  let temporaryTree;
  try {
    temporaryTree = createTemporaryTree(context, "rollback-tmp");
  } catch (error) {
    try {
      revertPmpTransition(transition);
    } catch (revertError) {
      throw annotateError(error, normalizeError(revertError).message);
    }
    throw error;
  }
  const temporary = temporaryTree.root;
  let temporaryReserved = true;
  let currentAtTemporary = false;
  let previousAtTarget = false;

  try {
    requireInstalled(context.target, current.public.commit);
    renameToPlaceholder(context.target, temporaryTree);
    temporaryReserved = false;
    currentAtTemporary = true;

    requireInstalled(context.previous, previous.public.commit);
    moveToAbsent(
      context.previous,
      context.target,
      "INTERNAL_ERROR",
      `target destination unexpectedly exists at ${context.target}`,
    );
    previousAtTarget = true;

    requireInstalled(temporary, current.public.commit);
    moveToAbsent(
      temporary,
      context.previous,
      "INTERNAL_ERROR",
      `previous destination unexpectedly exists at ${context.previous}`,
    );
    currentAtTemporary = false;

    return {
      dir: context.target,
      commit: previous.public.commit,
      previous: {
        dir: context.previous,
        commit: current.public.commit,
      },
    };
  } catch (rawError) {
    let error = normalizeError(rawError);
    let recoveryPossible = true;

    if (temporaryReserved) {
      try {
        removeEmptyOwnedRoot(temporaryTree);
        temporaryReserved = false;
      } catch (cleanupError) {
        recoveryPossible = false;
        error = annotateError(error, normalizeError(cleanupError).message);
      }
    }

    if (recoveryPossible && previousAtTarget) {
      try {
        requireInstalled(context.target, previous.public.commit);
        moveToAbsent(
          context.target,
          context.previous,
          "INTERNAL_ERROR",
          `previous recovery destination exists at ${context.previous}`,
        );
        previousAtTarget = false;
      } catch (recoveryError) {
        recoveryPossible = false;
        error = annotateError(error, normalizeError(recoveryError).message);
      }
    }

    if (recoveryPossible && currentAtTemporary) {
      try {
        requireInstalled(temporary, current.public.commit);
        moveToAbsent(
          temporary,
          context.target,
          "INTERNAL_ERROR",
          `target recovery destination exists at ${context.target}`,
        );
        currentAtTemporary = false;
      } catch (recoveryError) {
        recoveryPossible = false;
        error = annotateError(error, normalizeError(recoveryError).message);
      }
    }

    if (
      !recoveryPossible ||
      !rollbackRestored(
        context,
        current.public.commit,
        previous.public.commit,
        temporary,
      )
    ) {
      error = annotateError(
        error,
        `recovery incomplete: ${pathLocations(context, [["temporary", temporary]])}`,
      );
    } else {
      try {
        revertPmpTransition(transition);
      } catch (revertError) {
        error = annotateError(error, normalizeError(revertError).message);
      }
    }
    throw error;
  }
}

function assertNoObservedLock(context) {
  let stat;
  try {
    stat = lstatOrNull(context.lock);
  } catch {
    throw codedError("BUSY", `lock path could not be inspected at ${context.lock}`);
  }
  if (stat !== null) {
    throw codedError("BUSY", `another operation holds the lock at ${context.lock}`);
  }
}

function verifyCommand(context) {
  assertNoObservedLock(context);
  const checked = inspectInstallation(context.target);
  assertNoObservedLock(context);
  let currentRoot;
  try {
    currentRoot = lstatSync(context.target);
  } catch {
    throw codedError("BUSY", `installation changed during verification at ${context.target}`);
  }
  if (!sameIdentity(currentRoot, identity(checked.rootStat))) {
    throw codedError("BUSY", `installation changed during verification at ${context.target}`);
  }
  return checked.public;
}

export function run(argv) {
  try {
    const parsed = parseArguments(argv);
    if (parsed.help) return helpPayload();

    if (parsed.command === "install" || parsed.command === "update") {
      const ref = checkedRef(parsed.options.ref);
      const sourceRoot = repositoryRoot(
        Object.hasOwn(parsed.options, "from")
          ? parsed.options.from
          : SCRIPT_REPOSITORY,
      );
      const commit = resolveCommit(sourceRoot, ref);
      const context = prepareTarget(parsed.options.to, sourceRoot, parsed.command);
      return withLock(context, () =>
        parsed.command === "install"
          ? installCommand(context, sourceRoot, commit)
          : updateCommand(context, sourceRoot, commit),
      );
    }

    const context = prepareTarget(parsed.options.to, null, parsed.command);
    return parsed.command === "rollback"
      ? withLock(context, () => rollbackCommand(context))
      : verifyCommand(context);
  } catch (error) {
    throw normalizeError(error);
  }
}

function printFailure(error) {
  const normalized = normalizeError(error);
  process.stderr.write(
    `${JSON.stringify({
      error: { code: normalized.code, message: normalized.message },
    })}\n`,
  );
}

const isMain =
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isMain) {
  try {
    const result = run(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (Object.hasOwn(result, "ok") && result.ok === false) {
      process.exitCode = 2;
    }
  } catch (error) {
    printFailure(error);
    process.exitCode = 1;
  }
}
