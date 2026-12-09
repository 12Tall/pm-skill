import { invalidKeysMessage } from "./key-errors.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { dirname, win32 } from "node:path";
import { ProjectStore, projectDatabasePath } from "./project-store.js";
import { gitEnvironment } from "./repo-snapshot.js";

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const NODE_STATES = new Set([
  "planned",
  "in_progress",
  "blocked",
  "done",
  "cancelled",
]);
const MAX_FILES = 200;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_INPUT_TEXT = 100000;
const GIT_TIMEOUT_MS = 15000;
const GIT_TREE_BUFFER = 32 * 1024 * 1024;
const GIT_BLOB_BUFFER = MAX_FILE_BYTES + 1024 * 1024;
const BINDING_SOURCE = "evidence-cli bind";

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function invalidState(message = "project evidence binding data is invalid") {
  return codedError("INVALID_STATE", message);
}

function gitFailed(message) {
  return codedError("GIT_FAILED", message);
}

function dataObject(value, allowed, required, name) {
  let prototype;
  let keys;
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("not an object");
    }
    prototype = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
  } catch {
    throw invalid(`${name} must be an object`);
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  const allowedSet = new Set(allowed);
  const keysMessage = () =>
    invalidKeysMessage(
      name,
      keys,
      required,
      allowed.filter((key) => !required.includes(key)),
    );
  const result = {};
  for (const key of keys) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw invalid(`${name} has invalid keys`);
    }
    if (
      typeof key !== "string" ||
      !allowedSet.has(key) ||
      !descriptor?.enumerable ||
      !("value" in descriptor)
    ) {
      throw invalid(keysMessage());
    }
    result[key] = descriptor.value;
  }
  if (required.some((key) => !Object.hasOwn(result, key))) {
    throw invalid(keysMessage());
  }
  return result;
}

function denseArray(value, name, minimum, maximum) {
  let keys;
  let lengthDescriptor;
  try {
    if (!Array.isArray(value)) throw new Error("not an array");
    keys = Reflect.ownKeys(value);
    lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  } catch {
    throw invalid(`${name} must be an array`);
  }
  if (!lengthDescriptor || !("value" in lengthDescriptor)) {
    throw invalid(`${name} must be a dense array`);
  }
  const length = lengthDescriptor.value;
  if (
    !Number.isSafeInteger(length) ||
    length < minimum ||
    length > maximum ||
    keys.length !== length + 1
  ) {
    throw invalid(`${name} has invalid length`);
  }
  const result = new Array(length);
  for (let index = 0; index < length; index += 1) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    } catch {
      throw invalid(`${name} must be a dense array`);
    }
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid(`${name} must be a dense array`);
    }
    result[index] = descriptor.value;
  }
  for (const key of keys) {
    if (key === "length") continue;
    if (
      typeof key !== "string" ||
      !/^(?:0|[1-9][0-9]*)$/.test(key) ||
      Number(key) >= length
    ) {
      throw invalid(`${name} has invalid properties`);
    }
  }
  return result;
}

function entityId(value, name) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function revisionName(value, name, fallback) {
  const result = value === undefined ? fallback : value;
  if (
    typeof result !== "string" ||
    result.length === 0 ||
    result.includes("\0") ||
    result.startsWith("-")
  ) {
    throw invalid(`${name} is invalid`);
  }
  return result;
}

function compareCodePoints(left, right) {
  const leftIterator = left[Symbol.iterator]();
  const rightIterator = right[Symbol.iterator]();
  while (true) {
    const leftPart = leftIterator.next();
    const rightPart = rightIterator.next();
    if (leftPart.done || rightPart.done) {
      if (leftPart.done && rightPart.done) return 0;
      return leftPart.done ? -1 : 1;
    }
    const leftCodePoint = leftPart.value.codePointAt(0);
    const rightCodePoint = rightPart.value.codePointAt(0);
    if (leftCodePoint < rightCodePoint) return -1;
    if (leftCodePoint > rightCodePoint) return 1;
  }
}

function hasUnpairedSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function bindingPath(value, name) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.startsWith("/") ||
    win32.isAbsolute(value) ||
    win32.parse(value).root !== "" ||
    /[\\\p{Cc}]/u.test(value) ||
    hasUnpairedSurrogate(value)
  ) {
    throw invalid(`${name} is invalid`);
  }
  const segments = value.split("/");
  if (
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.toLowerCase() === ".git" ||
        segment.toLowerCase() === ".pm",
    )
  ) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function createOptions(value) {
  const options = dataObject(
    value,
    ["nodeId", "commit", "paths"],
    ["nodeId", "paths"],
    "options",
  );
  const paths = denseArray(options.paths, "options.paths", 1, MAX_FILES).map(
    (path, index) => bindingPath(path, `options.paths[${index}]`),
  );
  paths.sort(compareCodePoints);
  for (let index = 1; index < paths.length; index += 1) {
    if (paths[index - 1] === paths[index]) {
      throw invalid("options.paths contains duplicate paths");
    }
  }
  return {
    nodeId: entityId(options.nodeId, "options.nodeId"),
    commit: revisionName(options.commit, "options.commit", "HEAD"),
    paths,
  };
}

function checkOptions(value) {
  const options = dataObject(
    value,
    ["nodeId", "ref"],
    [],
    "options",
  );
  return {
    nodeId: Object.hasOwn(options, "nodeId")
      ? entityId(options.nodeId, "options.nodeId")
      : null,
    ref: revisionName(options.ref, "options.ref", "HEAD"),
  };
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const keys = Object.keys(value).sort(compareCodePoints);
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function nodeDigest(node) {
  return sha256(
    Buffer.from(
      canonicalJson({
        acceptance: node.acceptance,
        description: node.description,
        title: node.title,
      }),
      "utf8",
    ),
  );
}

function storedString(value) {
  if (typeof value !== "string") throw invalidState();
  return value;
}

function storedId(value) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw invalidState();
  }
  return value;
}

function storedNullableId(value) {
  return value === null ? null : storedId(value);
}

function storedRevision(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw invalidState();
  return value;
}

function storedIndex(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalidState();
  return value;
}

function storedState(value) {
  if (typeof value !== "string" || !NODE_STATES.has(value)) {
    throw invalidState();
  }
  return value;
}

function readTransaction(db, operation) {
  db.exec("BEGIN");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the query error.
    }
    throw error;
  }
}

function withProjectSnapshot(projectDir, operation) {
  const store = new ProjectStore(projectDir);
  let db;
  try {
    const dbPath = projectDatabasePath(projectDir);
    const root = dirname(dirname(dbPath));
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    return readTransaction(db, () => operation(db, root));
  } finally {
    try {
      store.close();
    } finally {
      db?.close();
    }
  }
}

function readMeta(db) {
  const row = db
    .prepare("SELECT project_id, revision FROM pm_project_meta WHERE id = 1")
    .get();
  if (!row) throw invalidState();
  return {
    projectId: storedString(row.project_id),
    revision: storedRevision(row.revision),
  };
}

function readCreateSnapshot(db, nodeId) {
  const meta = readMeta(db);
  const row = db
    .prepare(`
      SELECT id, title, description, acceptance
      FROM pm_project_nodes
      WHERE id = ?
    `)
    .get(nodeId);
  if (!row) throw codedError("NOT_FOUND", "node was not found");
  return {
    ...meta,
    node: {
      id: storedId(row.id),
      title: storedString(row.title),
      description: storedString(row.description),
      acceptance: storedString(row.acceptance),
    },
  };
}

function readCheckSnapshot(db, selectedNodeId) {
  const meta = readMeta(db);
  const nodes = db
    .prepare(`
      SELECT id, parent_id, title, description, state, acceptance
      FROM pm_project_nodes
      ORDER BY id ASC
    `)
    .all()
    .map((row) => ({
      id: storedId(row.id),
      parentId: storedNullableId(row.parent_id),
      title: storedString(row.title),
      description: storedString(row.description),
      state: storedState(row.state),
      acceptance: storedString(row.acceptance),
    }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (selectedNodeId !== null && !byId.has(selectedNodeId)) {
    throw codedError("NOT_FOUND", "node was not found");
  }
  const childCounts = new Map(nodes.map((node) => [node.id, 0]));
  for (const node of nodes) {
    if (node.parentId === null) continue;
    if (!childCounts.has(node.parentId)) throw invalidState();
    childCounts.set(node.parentId, childCounts.get(node.parentId) + 1);
  }

  const inputs = db
    .prepare(`
      SELECT id, kind, text, source, created_revision, created_index
      FROM pm_project_inputs
      WHERE source = ?
      ORDER BY created_revision ASC, created_index ASC, id ASC
    `)
    .all(BINDING_SOURCE)
    .map((row) => ({
      id: storedId(row.id),
      kind: storedString(row.kind),
      text: storedString(row.text),
      source: storedString(row.source),
      createdRevision: storedRevision(row.created_revision),
      createdIndex: storedIndex(row.created_index),
    }));

  return { ...meta, nodes, byId, childCounts, inputs };
}

function runGit(root, args, maxBuffer = GIT_TREE_BUFFER) {
  const result = spawnSync(
    "git",
    [
      "--no-pager",
      "--no-replace-objects",
      "--literal-pathspecs",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    {
      cwd: root,
      env: gitEnvironment(),
      encoding: null,
      shell: false,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer,
      windowsHide: true,
    },
  );
  return {
    error: result.error,
    status: result.status,
    signal: result.signal,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
  };
}

function gitSucceeded(result) {
  return !result.error && result.signal === null && result.status === 0;
}

function stripLineEnding(value) {
  let end = value.length;
  if (end > 0 && value[end - 1] === 0x0a) end -= 1;
  if (end > 0 && value[end - 1] === 0x0d) end -= 1;
  return value.subarray(0, end);
}

function assertRepositoryRoot(root) {
  const inside = runGit(root, ["rev-parse", "--is-inside-work-tree"]);
  if (
    !gitSucceeded(inside) ||
    stripLineEnding(inside.stdout).toString("ascii") !== "true"
  ) {
    throw codedError(
      "NOT_A_REPOSITORY",
      "project must be a Git worktree top-level directory",
    );
  }
  const prefix = runGit(root, ["rev-parse", "--show-prefix"]);
  if (!gitSucceeded(prefix) || stripLineEnding(prefix.stdout).length !== 0) {
    throw codedError(
      "NOT_A_REPOSITORY",
      "project must be a Git worktree top-level directory",
    );
  }
}

function resolveCommit(root, ref, { missing = false, name = "revision" } = {}) {
  const result = runGit(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);
  if (!gitSucceeded(result)) {
    if (result.error || result.signal !== null) {
      throw gitFailed("Git could not resolve a commit");
    }
    if (missing) return null;
    throw invalid(`${name} cannot be resolved to a commit`);
  }
  const commit = stripLineEnding(result.stdout).toString("ascii");
  if (!COMMIT_PATTERN.test(commit)) {
    throw gitFailed("Git returned an invalid commit ID");
  }
  return commit;
}

function splitNul(value) {
  if (value.length === 0) return [];
  if (value[value.length - 1] !== 0) {
    throw gitFailed("Git returned an invalid tree listing");
  }
  const result = [];
  let start = 0;
  while (start < value.length) {
    const end = value.indexOf(0, start);
    if (end <= start) throw gitFailed("Git returned an invalid tree listing");
    result.push(value.subarray(start, end));
    start = end + 1;
  }
  return result;
}

function hexByte(value) {
  return value.toString(16).toUpperCase().padStart(2, "0");
}

function validUtf8Length(value, index) {
  const first = value[index];
  const second = value[index + 1];
  const third = value[index + 2];
  const fourth = value[index + 3];
  const continuation = (byte) => byte >= 0x80 && byte <= 0xbf;
  if (first <= 0x7f) return 1;
  if (first >= 0xc2 && first <= 0xdf && continuation(second)) return 2;
  if (first === 0xe0 && second >= 0xa0 && second <= 0xbf && continuation(third)) {
    return 3;
  }
  if (
    ((first >= 0xe1 && first <= 0xec) || (first >= 0xee && first <= 0xef)) &&
    continuation(second) &&
    continuation(third)
  ) {
    return 3;
  }
  if (first === 0xed && second >= 0x80 && second <= 0x9f && continuation(third)) {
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
    const length = validUtf8Length(value, index);
    if (length > 0) {
      index += length;
      continue;
    }
    if (textStart < index) result += value.subarray(textStart, index).toString("utf8");
    result += `\\x${hexByte(value[index])}`;
    index += 1;
    textStart = index;
  }
  if (textStart < value.length) result += value.subarray(textStart).toString("utf8");
  return result;
}

function readTreeEntries(root, commit, paths, { tolerateFailure = false } = {}) {
  if (paths.length === 0) return new Map();
  const result = runGit(root, [
    "ls-tree",
    "-r",
    "-l",
    "-z",
    "--full-tree",
    commit,
    "--",
    ...paths,
  ]);
  if (!gitSucceeded(result)) {
    if (tolerateFailure && !result.error && result.signal === null) return null;
    if (result.error || result.signal !== null) {
      throw gitFailed("Git could not read a commit tree");
    }
    if (tolerateFailure) return null;
    throw invalid("files could not be read from the requested commit");
  }

  const entries = new Map();
  for (const record of splitNul(result.stdout)) {
    const separator = record.indexOf(0x09);
    if (separator <= 0 || separator === record.length - 1) {
      throw gitFailed("Git returned an invalid tree listing");
    }
    const header = record.subarray(0, separator).toString("ascii");
    const match = /^(\d{6}) (blob|commit) ([0-9a-f]{40}|[0-9a-f]{64}) +([0-9]+|-|BAD)$/.exec(
      header,
    );
    if (!match) throw gitFailed("Git returned an invalid tree listing");
    const [, mode, type, object, sizeText] = match;
    const path = decodeGitPath(record.subarray(separator + 1));
    let size = null;
    if (sizeText !== "-" && sizeText !== "BAD") {
      size = Number(sizeText);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw gitFailed("Git returned an invalid blob size");
      }
    }
    const kind =
      type === "blob" &&
      sizeText !== "BAD" &&
      (mode === "100644" || mode === "100755")
        ? "file"
        : "other";
    if (entries.has(path)) throw gitFailed("Git returned duplicate tree paths");
    entries.set(path, { path, kind, object, size });
  }
  return entries;
}

function readBlobMetadata(root, entry, { tolerateFailure = false } = {}) {
  const result = runGit(root, ["cat-file", "blob", entry.object], GIT_BLOB_BUFFER);
  if (!gitSucceeded(result)) {
    if (tolerateFailure && !result.error && result.signal === null) return null;
    if (result.error || result.signal !== null) {
      throw gitFailed("Git could not read a blob");
    }
    if (tolerateFailure) return null;
    throw invalid("a file blob could not be read from the requested commit");
  }
  if (result.stdout.length !== entry.size) {
    if (tolerateFailure) return null;
    throw invalid("a file blob size did not match the commit tree");
  }
  return {
    bytes: result.stdout.length,
    sha256: sha256(result.stdout),
  };
}

function parseStoredBinding(text, projectId) {
  try {
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
    const record = dataObject(
      value,
      [
        "contract",
        "version",
        "projectId",
        "nodeId",
        "nodeSha256",
        "commit",
        "files",
      ],
      [
        "contract",
        "version",
        "projectId",
        "nodeId",
        "nodeSha256",
        "commit",
        "files",
      ],
      "binding",
    );
    if (
      record.contract !== "pm.evidence-binding" ||
      record.version !== 1 ||
      typeof record.projectId !== "string" ||
      record.projectId !== projectId ||
      typeof record.nodeSha256 !== "string" ||
      !SHA256_PATTERN.test(record.nodeSha256) ||
      typeof record.commit !== "string" ||
      !COMMIT_PATTERN.test(record.commit)
    ) {
      return null;
    }
    const nodeId = entityId(record.nodeId, "binding.nodeId");
    const rawFiles = denseArray(record.files, "binding.files", 1, MAX_FILES);
    let total = 0;
    const files = rawFiles.map((raw, index) => {
      const file = dataObject(
        raw,
        ["path", "bytes", "sha256"],
        ["path", "bytes", "sha256"],
        `binding.files[${index}]`,
      );
      const path = bindingPath(file.path, `binding.files[${index}].path`);
      if (
        !Number.isSafeInteger(file.bytes) ||
        file.bytes < 0 ||
        file.bytes > MAX_FILE_BYTES ||
        typeof file.sha256 !== "string" ||
        !SHA256_PATTERN.test(file.sha256)
      ) {
        throw invalid("binding file metadata is invalid");
      }
      total += file.bytes;
      if (total > MAX_TOTAL_BYTES) throw invalid("binding total size is invalid");
      return { path, bytes: file.bytes, sha256: file.sha256 };
    });
    for (let index = 1; index < files.length; index += 1) {
      if (compareCodePoints(files[index - 1].path, files[index].path) >= 0) {
        throw invalid("binding files are not sorted and unique");
      }
    }
    const binding = {
      contract: "pm.evidence-binding",
      version: 1,
      projectId: record.projectId,
      nodeId,
      nodeSha256: record.nodeSha256,
      commit: record.commit,
      files,
    };
    if (canonicalJson(binding) !== text) return null;
    return binding;
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") return null;
    throw error;
  }
}

function latestBindings(snapshot) {
  const ignoredInputs = [];
  const byNode = new Map();
  for (const input of snapshot.inputs) {
    const binding =
      input.kind === "observation"
        ? parseStoredBinding(input.text, snapshot.projectId)
        : null;
    if (binding === null || !snapshot.byId.has(binding.nodeId)) {
      ignoredInputs.push(input.id);
      continue;
    }
    const current = byNode.get(binding.nodeId);
    if (
      current === undefined ||
      input.createdRevision > current.createdRevision ||
      (input.createdRevision === current.createdRevision &&
        input.createdIndex > current.createdIndex)
    ) {
      byNode.set(binding.nodeId, {
        inputId: input.id,
        createdRevision: input.createdRevision,
        createdIndex: input.createdIndex,
        binding,
      });
    }
  }
  ignoredInputs.sort(compareCodePoints);
  return { byNode, ignoredInputs };
}

function cacheEntries(root, commit, paths, cache) {
  let state = cache.get(commit);
  if (state === undefined) {
    state = { entries: new Map() };
    cache.set(commit, state);
  }
  const unresolved = paths.filter((path) => !state.entries.has(path));
  if (unresolved.length > 0) {
    const read = readTreeEntries(root, commit, unresolved, {
      tolerateFailure: true,
    });
    if (read === null) {
      for (const path of unresolved) {
        const isolated = readTreeEntries(root, commit, [path], {
          tolerateFailure: true,
        });
        state.entries.set(path, isolated?.get(path) ?? null);
      }
    } else {
      for (const path of unresolved) {
        state.entries.set(path, read.get(path) ?? null);
      }
    }
  }
  return paths.map((path) => ({
    path,
    entry: state.entries.get(path) ?? null,
  }));
}

function cachedBlob(root, entry, cache) {
  if (!cache.has(entry.object)) {
    cache.set(
      entry.object,
      readBlobMetadata(root, entry, { tolerateFailure: true }),
    );
  }
  return cache.get(entry.object);
}

function isAncestor(root, ancestor, descendant, cache) {
  if (cache.has(ancestor)) return cache.get(ancestor);
  const result = runGit(root, [
    "merge-base",
    "--is-ancestor",
    ancestor,
    descendant,
  ]);
  if (result.error || result.signal !== null) {
    throw gitFailed("Git could not compare commits");
  }
  if (result.status !== 0 && result.status !== 1) {
    throw gitFailed("Git could not compare commits");
  }
  const answer = result.status === 0;
  cache.set(ancestor, answer);
  return answer;
}

function sortedReasons(reasons) {
  return [...new Set(reasons)].sort(compareCodePoints);
}

function assessBinding(root, node, selected, refCommit, caches) {
  const { binding } = selected;
  let boundCommit;
  if (caches.commit.has(binding.commit)) {
    boundCommit = caches.commit.get(binding.commit);
  } else {
    boundCommit = resolveCommit(root, binding.commit, { missing: true });
    if (boundCommit !== binding.commit) boundCommit = null;
    caches.commit.set(binding.commit, boundCommit);
  }
  if (boundCommit === null) {
    return { status: "invalid", reasons: ["COMMIT_MISSING"] };
  }

  const originalReasons = [];
  const paths = binding.files.map(({ path }) => path);
  const originalEntries = cacheEntries(root, boundCommit, paths, caches.originalTrees);
  for (let index = 0; index < binding.files.length; index += 1) {
    const file = binding.files[index];
    const entry = originalEntries[index].entry;
    if (
      entry === null ||
      entry.kind !== "file" ||
      entry.size !== file.bytes
    ) {
      originalReasons.push(`BOUND_FILE_MISMATCH:${file.path}`);
      continue;
    }
    const metadata = cachedBlob(root, entry, caches.blobs);
    if (
      metadata === null ||
      metadata.bytes !== file.bytes ||
      metadata.sha256 !== file.sha256
    ) {
      originalReasons.push(`BOUND_FILE_MISMATCH:${file.path}`);
    }
  }
  if (originalReasons.length > 0) {
    return { status: "invalid", reasons: sortedReasons(originalReasons) };
  }

  const changedReasons = [];
  if (!isAncestor(root, boundCommit, refCommit, caches.ancestry)) {
    changedReasons.push("COMMIT_NOT_IN_REF");
  }
  const refEntries = cacheEntries(root, refCommit, paths, caches.refTrees);
  for (let index = 0; index < binding.files.length; index += 1) {
    const file = binding.files[index];
    const entry = refEntries[index].entry;
    if (entry === null || entry.kind !== "file") {
      changedReasons.push(`FILE_MISSING:${file.path}`);
      continue;
    }
    if (entry.size !== file.bytes) {
      changedReasons.push(`FILE_CHANGED:${file.path}`);
      continue;
    }
    const metadata = cachedBlob(root, entry, caches.blobs);
    if (metadata === null) {
      changedReasons.push(`FILE_MISSING:${file.path}`);
    } else if (metadata.bytes !== file.bytes || metadata.sha256 !== file.sha256) {
      changedReasons.push(`FILE_CHANGED:${file.path}`);
    }
  }
  if (nodeDigest(node) !== binding.nodeSha256) {
    changedReasons.push("NODE_CHANGED");
  }
  const reasons = sortedReasons(changedReasons);
  return {
    status: reasons.length === 0 ? "current" : "changed",
    reasons,
  };
}

export function createBinding(projectDir, options) {
  const checked = createOptions(options);
  const snapshot = withProjectSnapshot(projectDir, (db, root) => ({
    root,
    ...readCreateSnapshot(db, checked.nodeId),
  }));

  assertRepositoryRoot(snapshot.root);
  const commit = resolveCommit(snapshot.root, checked.commit, {
    name: "commit",
  });
  const entries = readTreeEntries(snapshot.root, commit, checked.paths);
  let total = 0;
  const selectedEntries = checked.paths.map((path) => {
    const entry = entries.get(path);
    if (entry === undefined || entry.kind !== "file" || entry.size === null) {
      throw invalid(`file is missing or has an unsupported type: ${path}`);
    }
    if (entry.size > MAX_FILE_BYTES) {
      throw invalid(`file exceeds 64 MiB: ${path}`);
    }
    total += entry.size;
    if (total > MAX_TOTAL_BYTES) {
      throw invalid("files exceed the 256 MiB total limit");
    }
    return entry;
  });

  const files = selectedEntries.map((entry, index) => {
    const metadata = readBlobMetadata(snapshot.root, entry);
    return {
      path: checked.paths[index],
      bytes: metadata.bytes,
      sha256: metadata.sha256,
    };
  });
  const binding = {
    contract: "pm.evidence-binding",
    version: 1,
    projectId: snapshot.projectId,
    nodeId: snapshot.node.id,
    nodeSha256: nodeDigest(snapshot.node),
    commit,
    files,
  };
  if (canonicalJson(binding).length > MAX_INPUT_TEXT) {
    throw invalid("binding record exceeds the project input limit");
  }
  return { revision: snapshot.revision, binding };
}

export function checkBindings(projectDir, options) {
  const checked = checkOptions(options);
  const snapshot = withProjectSnapshot(projectDir, (db, root) => ({
    root,
    ...readCheckSnapshot(db, checked.nodeId),
  }));
  const found = latestBindings(snapshot);

  assertRepositoryRoot(snapshot.root);
  const refCommit = resolveCommit(snapshot.root, checked.ref, { name: "ref" });

  const selectedIds = new Set();
  if (checked.nodeId !== null) {
    selectedIds.add(checked.nodeId);
  } else {
    for (const nodeId of found.byNode.keys()) selectedIds.add(nodeId);
    for (const node of snapshot.nodes) {
      if (
        node.state === "done" &&
        snapshot.childCounts.get(node.id) === 0 &&
        !found.byNode.has(node.id)
      ) {
        selectedIds.add(node.id);
      }
    }
  }

  const counts = { current: 0, changed: 0, invalid: 0, unbound: 0 };
  const caches = {
    commit: new Map(),
    originalTrees: new Map(),
    refTrees: new Map(),
    blobs: new Map(),
    ancestry: new Map(),
  };
  const nodes = [...selectedIds]
    .sort(compareCodePoints)
    .map((id) => {
      const node = snapshot.byId.get(id);
      if (!node) throw invalidState();
      const selected = found.byNode.get(id);
      if (selected === undefined) {
        counts.unbound += 1;
        return {
          id,
          state: node.state,
          status: "unbound",
          inputId: null,
          commit: null,
          reasons: [],
        };
      }
      const assessment = assessBinding(
        snapshot.root,
        node,
        selected,
        refCommit,
        caches,
      );
      counts[assessment.status] += 1;
      return {
        id,
        state: node.state,
        status: assessment.status,
        inputId: selected.inputId,
        commit: selected.binding.commit,
        reasons: assessment.reasons,
      };
    });

  return {
    projectId: snapshot.projectId,
    revision: snapshot.revision,
    ref: checked.ref,
    refCommit,
    counts,
    nodes,
    ignoredInputs: found.ignoredInputs,
  };
}
