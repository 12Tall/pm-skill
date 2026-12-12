import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { gitEnvironment } from "./repo-snapshot.js";

const SKILL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TAG_PATTERN = /^refs\/tags\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_BUFFER = 8 * 1024 * 1024;

function result(skillDir, current, latest, status, remote, reason) {
  return { skillDir, current, latest, status, remote, reason };
}

function safeEnvironment() {
  return {
    ...gitEnvironment(),
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
  };
}

function runGit(args, timeoutMs) {
  return spawnSync("git", args, {
    env: safeEnvironment(),
    encoding: "utf8",
    shell: false,
    timeout: timeoutMs,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  });
}

function failureReason(run) {
  if (run.error?.code === "ENOENT") return "git_missing";
  if (run.error?.code === "ETIMEDOUT" || run.signal !== null) return "timeout";
  return "remote_error";
}

function readCurrentVersion(skillDir) {
  try {
    const parsed = JSON.parse(readFileSync(resolve(skillDir, "package.json"), "utf8"));
    return typeof parsed?.version === "string" && VERSION_PATTERN.test(parsed.version)
      ? parsed.version
      : null;
  } catch {
    return null;
  }
}

function sameDirectory(left, right) {
  if (left.length === 0) return false;
  try {
    return realpathSync.native(left) === realpathSync.native(right);
  } catch {
    return false;
  }
}

function findOrigin(skillDir, timeoutMs) {
  const top = runGit(["-C", skillDir, "rev-parse", "--show-toplevel"], timeoutMs);
  if (top.error?.code === "ENOENT") return { reason: "git_missing", remote: null };
  if (top.error?.code === "ETIMEDOUT" || top.signal !== null) {
    return { reason: "timeout", remote: null };
  }
  // Only the skill folder's own clone counts; an enclosing project repository has other tags.
  if (top.status !== 0 || !sameDirectory(top.stdout.trim(), skillDir)) {
    return { reason: "no_remote", remote: null };
  }

  const origin = runGit(["-C", skillDir, "remote", "get-url", "origin"], timeoutMs);
  if (origin.error?.code === "ENOENT") return { reason: "git_missing", remote: null };
  if (origin.error?.code === "ETIMEDOUT" || origin.signal !== null) {
    return { reason: "timeout", remote: null };
  }
  if (origin.status !== 0 || origin.stdout.trim().length === 0) {
    return { reason: "no_remote", remote: null };
  }
  return { reason: null, remote: origin.stdout.trim() };
}

function compareVersions(left, right) {
  const a = left.split(".");
  const b = right.split(".");
  for (let index = 0; index < 3; index += 1) {
    if (a[index].length !== b[index].length) {
      return a[index].length < b[index].length ? -1 : 1;
    }
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

function latestRelease(stdout) {
  let latest = null;
  for (const line of stdout.split(/\r?\n/u)) {
    const separator = line.indexOf("\t");
    if (separator === -1) continue;
    const match = TAG_PATTERN.exec(line.slice(separator + 1));
    if (match === null) continue;
    const version = `${match[1]}.${match[2]}.${match[3]}`;
    if (latest === null || compareVersions(version, latest) > 0) latest = version;
  }
  return latest;
}

export function checkRelease({ skillDir, remote, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const resolvedSkillDir = resolve(skillDir ?? SKILL_ROOT);
  const selectedRemote = remote === undefined ? null : remote;
  const current = readCurrentVersion(resolvedSkillDir);
  if (current === null) {
    return result(resolvedSkillDir, null, null, "unknown", selectedRemote, "no_version");
  }

  let effectiveRemote = selectedRemote;
  if (effectiveRemote === null) {
    const origin = findOrigin(resolvedSkillDir, timeoutMs);
    if (origin.reason !== null) {
      return result(resolvedSkillDir, current, null, "unknown", null, origin.reason);
    }
    effectiveRemote = origin.remote;
  }

  // A configured origin may be relative; resolve it inside the skill clone, like git does.
  const tags = runGit(
    selectedRemote === null
      ? ["-C", resolvedSkillDir, "ls-remote", "--tags", "--refs", "origin"]
      : ["ls-remote", "--tags", "--refs", effectiveRemote],
    timeoutMs,
  );
  if (tags.error || tags.status !== 0 || tags.signal !== null) {
    return result(
      resolvedSkillDir,
      current,
      null,
      "unknown",
      effectiveRemote,
      failureReason(tags),
    );
  }

  const latest = latestRelease(tags.stdout);
  if (latest === null) {
    return result(
      resolvedSkillDir,
      current,
      null,
      "unknown",
      effectiveRemote,
      "no_release_tags",
    );
  }
  return result(
    resolvedSkillDir,
    current,
    latest,
    compareVersions(latest, current) > 0 ? "update_available" : "current",
    effectiveRemote,
    null,
  );
}
