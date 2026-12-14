import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { ensurePrivateDirectoryTree, stateRoot } from "./state-dir.js";

const MAX_ENTRY_BYTES = 4 * 1024;
const DEFAULT_MAX_ENTRIES = 2000;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function fileHash(root, path) {
  try {
    return sha256(readFileSync(resolve(root, path)));
  } catch {
    return null;
  }
}

export function cacheKey({
  root,
  test,
  files,
  node = process.version,
  platform = process.platform,
  arch = process.arch,
}) {
  const rows = [...files]
    .sort()
    .map((path) => [path, fileHash(root, path)]);
  return sha256(JSON.stringify({ version: 1, test, node, platform, arch, files: rows }));
}

export function cacheDirectory(root, { env = process.env } = {}) {
  const project = sha256(realpathSync(root)).slice(0, 32);
  return ensurePrivateDirectoryTree(join(stateRoot({ env }), "test-cache", project));
}

function entryPath(directory, key) {
  if (!/^[a-f0-9]{64}$/u.test(key)) return null;
  return join(directory, `${key}.json`);
}

function validEntry(value) {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === "passedAt,test,version"
    && value.version === 1
    && typeof value.test === "string"
    && value.test !== ""
    && typeof value.passedAt === "string"
    && value.passedAt !== "";
}

export function lookup(directory, key) {
  const path = entryPath(directory, key);
  if (path === null) return null;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_ENTRY_BYTES) return null;
    const value = JSON.parse(readFileSync(path, "utf8"));
    return validEntry(value) ? value : null;
  } catch {
    return null;
  }
}

function prune(directory, maxEntries) {
  const entries = [];
  for (const name of readdirSync(directory)) {
    if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
    const path = join(directory, name);
    try {
      const stat = lstatSync(path);
      if (stat.isFile()) entries.push({ path, mtimeMs: stat.mtimeMs });
    } catch {
      // 并发清理或写入可使条目在扫描期间消失。
    }
  }
  entries.sort((left, right) => left.mtimeMs - right.mtimeMs || left.path.localeCompare(right.path));
  for (const entry of entries.slice(0, Math.max(0, entries.length - maxEntries))) {
    try {
      unlinkSync(entry.path);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

export function recordPass(directory, key, test, { maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const path = entryPath(directory, key);
  if (path === null) throw new Error("缓存键无效");
  ensurePrivateDirectoryTree(directory);
  const temporary = join(directory, `.${key}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const content = `${JSON.stringify({ version: 1, test, passedAt: new Date().toISOString() })}\n`;
  try {
    writeFileSync(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    chmodSync(temporary, 0o600);
    try {
      renameSync(temporary, path);
    } catch (error) {
      if (!new Set(["EEXIST", "EPERM"]).has(error?.code)) throw error;
      rmSync(path, { force: true });
      renameSync(temporary, path);
    }
    chmodSync(path, 0o600);
  } finally {
    rmSync(temporary, { force: true });
  }
  prune(directory, maxEntries);
}

export function clear(directory) {
  let removed = 0;
  try {
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".json")) continue;
      try {
        unlinkSync(join(directory, name));
        removed += 1;
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return removed;
}
