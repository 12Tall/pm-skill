import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";

import { sameFileIdentity } from "./file-identity.js";
import { pathLayout } from "./project-path.js";
import { ProjectStore } from "./project-store.js";
import { stateRoot } from "./state-dir.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 30;
const DEFAULT_ITEM_LIMIT = 20;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

function codedError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function invalid(message, extra) {
  return codedError("INVALID_ARGUMENT", message, extra);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function lstatOrNull(path, options) {
  try {
    return lstatSync(path, options);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function validateDays(value) {
  if (value === undefined) return DEFAULT_DAYS;
  if (!Number.isSafeInteger(value) || value < 1 || value > 36500) {
    throw invalid("days is out of range", { required: "integer", allowed: "1..36500" });
  }
  return value;
}

function directoryChain(path) {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  const parts = absolute.slice(root.length).split(sep).filter(Boolean);
  const paths = [];
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    paths.push(current);
  }
  return paths;
}

function inspectDirectory(path) {
  for (const current of directoryChain(path)) {
    const stat = lstatOrNull(current);
    if (stat === null) return false;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw codedError("UNSAFE_PROJECT_PATH", "cleanup directory path is unsafe");
    }
  }
  return true;
}

function identity(stat) {
  return {
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    bytes: Number(stat.size),
  };
}

function sameIdentity(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
    && left.bytes === right.bytes;
}

function flattenNodes(nodes, output = []) {
  for (const node of nodes) {
    output.push(node);
    flattenNodes(node.children, output);
  }
  return output;
}

function referenceStrings(store) {
  const values = [];
  for (const verification of store.verifications()) {
    if (typeof verification.artifact === "string" && verification.artifact.length > 0) {
      values.push(verification.artifact);
    }
  }
  for (const node of flattenNodes(store.tree())) {
    if (typeof node.evidence === "string" && node.evidence.length > 0) {
      values.push(node.evidence);
    }
  }
  return values;
}

// 任务证据是自由文本，兼容相对路径、绝对路径及不同平台的分隔符。
function normalized(value) {
  return value.replaceAll("\\", "/").normalize("NFC").toLowerCase();
}

function isReferenced(root, path, references) {
  const full = normalized(path);
  const local = normalized(relative(root, path));
  const name = normalized(basename(path));
  return references.some((text) => text.includes(full) || text.includes(local) || text.includes(name));
}

function projectCacheDirectory(root, options) {
  const projectHash = sha256(realpathSync(root)).slice(0, 32);
  return join(stateRoot(options), "test-cache", projectHash);
}

function directorySpecs(layout, options) {
  return [
    {
      kind: "cache",
      directory: projectCacheDirectory(layout.root, options),
      pattern: /^[0-9a-f]{64}\.json$/u,
      keepLatest: false,
    },
    {
      kind: "cache",
      directory: join(layout.pmDir, "cache"),
      pattern: /^[^/]+\.cache$/u,
      keepLatest: false,
    },
    {
      kind: "session",
      directory: join(layout.pmDir, "sessions"),
      pattern: /^[^/]+\.closed\.jsonl$/u,
      keepLatest: true,
    },
    {
      kind: "intermediate",
      directory: join(layout.pmDir, "tmp"),
      pattern: /^[^/]+\.tmp$/u,
      keepLatest: false,
    },
    {
      kind: "result",
      directory: join(layout.pmDir, "results"),
      pattern: /^[^/]+\.result$/u,
      keepLatest: true,
    },
  ];
}

function scanDirectory(spec) {
  if (!inspectDirectory(spec.directory)) return [];
  const matches = [];
  for (const name of readdirSync(spec.directory)) {
    if (!spec.pattern.test(name)) continue;
    const path = join(spec.directory, name);
    let stat;
    try {
      stat = lstatSync(path, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) continue;
    matches.push({ kind: spec.kind, path, identity: identity(stat) });
  }
  matches.sort((left, right) => {
    const byTime = BigInt(right.identity.mtimeNs) - BigInt(left.identity.mtimeNs);
    if (byTime < 0n) return -1;
    if (byTime > 0n) return 1;
    return left.path.localeCompare(right.path);
  });
  return spec.keepLatest ? matches.slice(1) : matches;
}

function publicItem(item) {
  return { kind: item.kind, path: item.path, bytes: item.identity.bytes };
}

function digestPayload(plan) {
  return {
    version: 1,
    project: { id: plan.projectId, root: plan.root },
    days: plan.days,
    // M7 会在用户确认时写入原话。摘要只绑定项目、策略和实际候选。
    items: plan.candidates.map((item) => ({
      kind: item.kind,
      path: item.path,
      ...item.identity,
    })),
  };
}

function scan(project, { days, env = process.env, now = Date.now() } = {}) {
  const checkedDays = validateDays(days);
  if (!Number.isFinite(now)) throw invalid("now is invalid");
  const layout = pathLayout(project);
  const store = new ProjectStore(layout.root, { readOnly: true });
  try {
    const info = store.info();
    const references = referenceStrings(store).map(normalized);
    const cutoffNs = BigInt(Math.trunc(now - checkedDays * DAY_MS)) * 1_000_000n;
    const candidates = directorySpecs(layout, { env })
      .flatMap(scanDirectory)
      .filter((item) => BigInt(item.identity.mtimeNs) < cutoffNs)
      .filter((item) => lstatOrNull(`${item.path}.lock`) === null)
      .filter((item) => !isReferenced(layout.root, item.path, references))
      .sort((left, right) => left.path.localeCompare(right.path));
    const plan = {
      root: layout.root,
      projectId: info.id,
      revision: info.revision,
      days: checkedDays,
      candidates,
    };
    return { ...plan, digest: sha256(JSON.stringify(digestPayload(plan))) };
  } finally {
    store.close();
  }
}

function resultFor(plan, list) {
  const allItems = plan.candidates.map(publicItem);
  return {
    digest: plan.digest,
    count: allItems.length,
    bytes: allItems.reduce((sum, item) => sum + item.bytes, 0),
    items: list ? allItems : allItems.slice(0, DEFAULT_ITEM_LIMIT),
  };
}

export function previewCleanup(project, options = {}) {
  const { list = false, ...scanOptions } = options;
  if (typeof list !== "boolean") throw invalid("list must be a boolean");
  return resultFor(scan(project, scanOptions), list);
}

function verifyApprovedItem(plan, item, store) {
  const info = store.info();
  if (info.id !== plan.projectId || info.revision !== plan.revision
      || !inspectDirectory(dirname(item.path)) || lstatOrNull(item.path + ".lock")) {
    throw codedError("STALE_APPROVAL", "项目或文件锁发生变化，请重新预览");
  }
  const descriptor = openSync(item.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    // Windows Node 22 的 lstat 可能返回卷号 0，fstat 则返回真实卷号。
    // 跨接口核对文件身份，随后用同一 lstat 接口逐项核对时间和大小。
    const expected = { dev: BigInt(item.identity.dev), ino: BigInt(item.identity.ino) };
    if (!opened.isFile() || opened.nlink !== 1n || !sameFileIdentity(opened, expected)) {
      throw codedError("STALE_APPROVAL", "cleanup item identity changed");
    }
  } finally {
    closeSync(descriptor);
  }
  const finalStat = lstatSync(item.path, { bigint: true });
  if (!inspectDirectory(dirname(item.path)) || lstatOrNull(item.path + ".lock")
      || !finalStat.isFile() || finalStat.isSymbolicLink() || finalStat.nlink !== 1n
      || !sameIdentity(identity(finalStat), item.identity)) {
    throw codedError("STALE_APPROVAL", "cleanup item identity changed");
  }
}

export function applyCleanup(project, approve, options = {}) {
  if (typeof approve !== "string" || !SHA256_PATTERN.test(approve)) {
    throw invalid("approve must be a lowercase SHA-256 digest");
  }
  const { list = false, env = process.env, ...scanOptions } = options;
  if (typeof list !== "boolean") throw invalid("list must be a boolean");
  const plan = scan(project, { ...scanOptions, env });
  if (plan.digest !== approve) {
    throw codedError("APPROVAL_MISMATCH", "cleanup approval does not match preview");
  }

  const removed = [];
  const failed = [];
  const store = new ProjectStore(plan.root, { readOnly: true });
  try {
    for (const item of plan.candidates) {
      try {
        verifyApprovedItem(plan, item, store);
        unlinkSync(item.path);
        removed.push(publicItem(item));
      } catch (error) {
        failed.push({ ...publicItem(item), code: error.code ?? "DELETE_FAILED" });
        break;
      }
    }
  } finally {
    store.close();
  }
  const shownRemoved = list ? removed : removed.slice(0, DEFAULT_ITEM_LIMIT);
  const shownFailed = list ? failed : failed.slice(0, DEFAULT_ITEM_LIMIT);
  return {
    digest: plan.digest,
    count: plan.candidates.length,
    bytes: plan.candidates.reduce((sum, item) => sum + item.identity.bytes, 0),
    removedCount: removed.length,
    removedBytes: removed.reduce((sum, item) => sum + item.bytes, 0),
    unattemptedCount: plan.candidates.length - removed.length - failed.length,
    failedCount: failed.length,
    items: shownRemoved,
    failures: shownFailed,
  };
}
