import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { basename, resolve, win32 } from "node:path";

const MAX_ENTRIES = 20000;
const GIT_TIMEOUT_MS = 15000;
const GIT_MAX_BUFFER = 128 * 1024 * 1024;
const OPTION_KEYS = ["projectDir", "ref", "exclude", "worktree"];
const STATUS_BYTES = new Set(
  [..." MADRCUT?!"].map((value) => value.charCodeAt(0)),
);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function plainOptions(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("options must be an object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid("options must be an object");
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.some((key) => typeof key !== "string" || !OPTION_KEYS.includes(key)) ||
    keys.some((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return !descriptor?.enumerable || !("value" in descriptor);
    })
  ) {
    throw invalid("options have invalid keys");
  }
  if (!Object.hasOwn(value, "projectDir")) {
    throw invalid("projectDir is required");
  }
  return value;
}

function denseArray(value, name) {
  if (!Array.isArray(value)) throw invalid(`${name} must be an array`);
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) {
    throw invalid(`${name} must be a dense array`);
  }
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} must be a dense data array`);
    }
  }
  if (
    keys.some(
      (key) =>
        typeof key === "symbol" ||
        (key !== "length" &&
          (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)),
    )
  ) {
    throw invalid(`${name} has invalid properties`);
  }
  return [...value];
}

function projectRoot(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw invalid("projectDir must be a non-empty string");
  }
  let root;
  try {
    root = realpathSync(resolve(value));
    if (!statSync(root).isDirectory()) throw new Error("not a directory");
  } catch {
    throw invalid("projectDir must be an existing directory");
  }
  return root;
}

function refValue(value) {
  const ref = value === undefined ? "HEAD" : value;
  if (
    typeof ref !== "string" ||
    ref.length === 0 ||
    ref.includes("\0") ||
    ref.startsWith("-")
  ) {
    throw invalid("ref is invalid");
  }
  return ref;
}

function excludePath(value, index) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw invalid(`exclude[${index}] is invalid`);
  }
  if (
    value.startsWith("/") ||
    win32.isAbsolute(value) ||
    win32.parse(value).root !== ""
  ) {
    throw invalid(`exclude[${index}] must be repository-relative`);
  }
  const segments = value.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    throw invalid(`exclude[${index}] has an invalid path segment`);
  }
  return value;
}

function checkedOptions(value) {
  const options = plainOptions(value);
  const exclude = denseArray(
    options.exclude === undefined ? [] : options.exclude,
    "exclude",
  ).map(excludePath);
  const worktree = options.worktree === undefined ? false : options.worktree;
  if (typeof worktree !== "boolean") {
    throw invalid("worktree must be a boolean");
  }
  return {
    root: projectRoot(options.projectDir),
    ref: refValue(options.ref),
    exclude,
    worktree,
  };
}

export function gitEnvironment() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.LC_ALL = "C";
  return env;
}

function runGit(root, args) {
  const result = spawnSync(
    "git",
    ["-c", "core.fsmonitor=false", ...args],
    {
      cwd: root,
      env: gitEnvironment(),
      encoding: null,
      shell: false,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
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

function gitFailure(message) {
  throw codedError("GIT_FAILED", message);
}

function requireGitSuccess(result, message) {
  if (result.error || result.signal !== null || result.status !== 0) {
    gitFailure(message);
  }
  return result.stdout;
}

function stripLineEnding(value) {
  let end = value.length;
  if (end > 0 && value[end - 1] === 0x0a) end -= 1;
  if (end > 0 && value[end - 1] === 0x0d) end -= 1;
  return value.subarray(0, end);
}

function assertRepositoryRoot(root) {
  const inside = runGit(root, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.error || inside.signal !== null) {
    gitFailure("Git could not inspect the repository");
  }
  if (inside.status !== 0) {
    const message = inside.stderr.toString("utf8").toLowerCase();
    if (
      message.includes("not a git repository") ||
      message.includes("not in a git directory") ||
      message.includes("must be run in a work tree")
    ) {
      throw codedError("NOT_GIT_REPOSITORY", "project is not a Git repository");
    }
    gitFailure("Git could not inspect the repository");
  }
  if (stripLineEnding(inside.stdout).toString("ascii") !== "true") {
    throw codedError("NOT_GIT_REPOSITORY", "project is not a Git worktree");
  }

  const prefix = requireGitSuccess(
    runGit(root, ["rev-parse", "--show-prefix"]),
    "Git could not locate the worktree root",
  );
  if (stripLineEnding(prefix).length !== 0) {
    throw invalid("projectDir must be the Git worktree top-level directory");
  }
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
    result += `\\x${hexByte(value[index])}`;
    index += 1;
    textStart = index;
  }
  if (textStart < value.length) {
    result += value.subarray(textStart).toString("utf8");
  }
  return result;
}

function snapshotPath(value, message) {
  const segments = value.split("/");
  if (
    value.startsWith("/") ||
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    throw invalid(message);
  }
  return value;
}

function matchesExclude(path, excludes) {
  return excludes.some(
    (excluded) => path === excluded || path.startsWith(`${excluded}/`),
  );
}

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function parseTree(root, commit, excludes) {
  const output = requireGitSuccess(
    runGit(root, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit]),
    "Git could not read the requested tree",
  );
  const records = splitNul(output, "Git returned an invalid tree listing");
  const entries = [];
  let excluded = 0;

  for (const record of records) {
    const separator = record.indexOf(0x09);
    if (separator <= 0 || separator === record.length - 1) {
      gitFailure("Git returned an invalid tree listing");
    }
    const header = record.subarray(0, separator).toString("ascii");
    const match = /^(\d{6}) (blob|commit) ([0-9a-f]{40}|[0-9a-f]{64}) +([0-9]+|-)$/.exec(
      header,
    );
    if (!match) gitFailure("Git returned an invalid tree listing");
    const [, mode, type, , sizeText] = match;
    const path = snapshotPath(
      decodeGitPath(record.subarray(separator + 1)),
      "Git returned an invalid tree path",
    );

    let kind;
    let size;
    if (mode === "100644" && type === "blob") {
      kind = "file";
    } else if (mode === "100755" && type === "blob") {
      kind = "executable";
    } else if (mode === "120000" && type === "blob") {
      kind = "symlink";
    } else if (mode === "160000" && type === "commit") {
      kind = "submodule";
    } else {
      gitFailure("Git returned an unsupported tree entry");
    }

    if (kind === "submodule") {
      if (sizeText !== "-") gitFailure("Git returned an invalid submodule size");
      size = null;
    } else {
      if (!/^\d+$/.test(sizeText)) gitFailure("Git returned an invalid blob size");
      size = Number(sizeText);
      if (!Number.isSafeInteger(size) || size < 0) {
        gitFailure("Git returned an unsupported blob size");
      }
    }

    if (matchesExclude(path, excludes)) {
      excluded += 1;
      continue;
    }
    entries.push({ path, kind, size });
    if (entries.length > MAX_ENTRIES) {
      throw codedError("TOO_LARGE", "repository snapshot exceeds 20000 entries");
    }
  }

  entries.sort((left, right) => compareUtf8(left.path, right.path));
  return { entries, excluded };
}

function statusCharacter(value, message) {
  if (!STATUS_BYTES.has(value)) gitFailure(message);
  return String.fromCharCode(value);
}

function parseChanges(root, excludes) {
  const output = requireGitSuccess(
    runGit(root, [
      "-c",
      "status.renames=copies",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignored=no",
      "--ignore-submodules=none",
    ]),
    "Git could not read worktree status",
  );
  const records = splitNul(output, "Git returned an invalid worktree status");
  const changes = [];

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length < 4 || record[2] !== 0x20) {
      gitFailure("Git returned an invalid worktree status");
    }
    const indexStatus = statusCharacter(
      record[0],
      "Git returned an invalid worktree status",
    );
    const worktreeStatus = statusCharacter(
      record[1],
      "Git returned an invalid worktree status",
    );
    const path = snapshotPath(
      decodeGitPath(record.subarray(3)),
      "Git returned an invalid worktree path",
    );
    const renamed = [indexStatus, worktreeStatus].some((value) =>
      ["R", "C"].includes(value),
    );
    let from = null;
    if (renamed) {
      index += 1;
      if (index >= records.length || records[index].length === 0) {
        gitFailure("Git returned an invalid rename status");
      }
      from = snapshotPath(
        decodeGitPath(records[index]),
        "Git returned an invalid rename path",
      );
    }
    if (
      matchesExclude(path, excludes) ||
      (from !== null && matchesExclude(from, excludes))
    ) {
      continue;
    }
    changes.push({ path, from, index: indexStatus, worktree: worktreeStatus });
    if (changes.length > MAX_ENTRIES) {
      throw codedError("TOO_LARGE", "worktree snapshot exceeds 20000 entries");
    }
  }

  changes.sort((left, right) => {
    const pathOrder = compareUtf8(left.path, right.path);
    if (pathOrder !== 0) return pathOrder;
    return compareUtf8(left.from ?? "", right.from ?? "");
  });
  return changes;
}

export function readRepoSnapshot(options) {
  const checked = checkedOptions(options);
  assertRepositoryRoot(checked.root);
  const commit = resolveCommit(checked.root, checked.ref);
  const { entries, excluded } = parseTree(
    checked.root,
    commit,
    checked.exclude,
  );
  const changes = checked.worktree
    ? parseChanges(checked.root, checked.exclude)
    : null;
  return {
    contract: "pm.repo-snapshot",
    version: 1,
    name: basename(checked.root),
    commit,
    excluded,
    entries,
    changes,
  };
}
