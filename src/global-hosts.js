import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

export const HOSTS = Object.freeze({
  "claude-code": Object.freeze([".claude", "skills", "pm-skill"]),
  codex: Object.freeze([".codex", "skills", "pm-skill"]),
  gemini: Object.freeze([".gemini", "skills", "pm-skill"]),
  opencode: Object.freeze([".config", "opencode", "skills", "pm-skill"]),
  agents: Object.freeze([".agents", "skills", "pm-skill"]),
});

export const HOST_NAMES = Object.freeze(Object.keys(HOSTS));

export function hostPaths(home, host) {
  const target = path.resolve(home, ...HOSTS[host]);
  const skillsDirectory = path.dirname(target);
  const hostDirectory = path.dirname(skillsDirectory);
  const stateDirectory = path.join(hostDirectory, ".pm-skill-global");
  return {
    target,
    skillsDirectory,
    hostDirectory,
    stateDirectory,
    record: path.join(stateDirectory, `${host}.json`),
    backup: path.join(stateDirectory, `${host}.previous`),
  };
}

export function samePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  if (process.platform === "win32") {
    return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
  }
  return path.resolve(left) === path.resolve(right);
}

async function plainDirectory(target) {
  const stat = await lstat(target);
  return stat.isDirectory() && !stat.isSymbolicLink();
}

async function hasSafeParents(home, target) {
  const relative = path.relative(home, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false;
  }
  let cursor = home;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    try {
      if (!await plainDirectory(cursor)) return false;
    } catch (error) {
      if (error?.code === "ENOENT") return true;
      return false;
    }
  }
  return true;
}

async function readManagedRecord(paths) {
  const stat = await lstat(paths.record);
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  const value = JSON.parse(await readFile(paths.record, "utf8"));
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

async function isManagedLink(home, host, source) {
  const paths = hostPaths(home, host);
  if (!await hasSafeParents(home, path.dirname(paths.target))) return false;
  if (!await hasSafeParents(home, paths.stateDirectory)) return false;
  const record = await readManagedRecord(paths);
  if (record?.format !== 1
      || record.host !== host
      || !samePath(record.source, source)
      || !samePath(record.target, paths.target)) {
    return false;
  }
  const stat = await lstat(paths.target);
  if (!stat.isSymbolicLink()) return false;
  return samePath(await realpath(paths.target), source);
}

function currentGlobalHost(host) {
  if (host === "pi" || host === "antigravity") return "agents";
  return HOSTS[host] ? host : null;
}

export async function discoverGlobalHostCandidates({ home, source, currentHost } = {}) {
  if (typeof home !== "string" || typeof source !== "string") return [];
  const resolvedHome = path.resolve(home);
  const resolvedSource = path.resolve(source);
  let managed = false;
  for (const host of HOST_NAMES) {
    try {
      if (await isManagedLink(resolvedHome, host, resolvedSource)) {
        managed = true;
        break;
      }
    } catch {
      // 启动发现是尽力而为的只读检查，异常不能影响启动。
    }
  }
  if (!managed) return [];

  const activeHost = currentGlobalHost(currentHost);
  const candidates = [];
  for (const host of HOST_NAMES) {
    if (host === "agents" || host === activeHost) continue;
    const paths = hostPaths(resolvedHome, host);
    try {
      if (!await hasSafeParents(resolvedHome, path.dirname(paths.target))) continue;
      if (!await plainDirectory(paths.hostDirectory)) continue;
      try {
        await lstat(paths.target);
      } catch (error) {
        if (error?.code === "ENOENT") candidates.push(host);
      }
    } catch {
      // 跳过不安全路径和无法检查的宿主线索。
    }
  }
  return candidates;
}
