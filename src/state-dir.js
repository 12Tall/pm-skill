import { chmodSync, lstatSync, mkdirSync, statSync } from "node:fs";
import os from "node:os";
import nodePath, { isAbsolute, join, parse, resolve, sep } from "node:path";

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

// Path rules follow the given platform, not the host, so stateRoot is a pure
// function (tests simulate win32 on Linux and vice versa).
function pathFor(platform) {
  return platform === "win32" ? nodePath.win32 : nodePath.posix;
}

function absoluteNonEmpty(value, rules) {
  return typeof value === "string" && value.length > 0 && rules.isAbsolute(value);
}

export function stateRoot({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  const rules = pathFor(platform);
  if (absoluteNonEmpty(env?.PM_SKILL_STATE_DIR, rules)) {
    return env.PM_SKILL_STATE_DIR;
  }
  if (platform === "win32") {
    const base = absoluteNonEmpty(env?.LOCALAPPDATA, rules)
      ? env.LOCALAPPDATA
      : rules.join(home, "AppData", "Local");
    return rules.join(base, "pm-skill");
  }
  if (absoluteNonEmpty(env?.XDG_STATE_HOME, rules)) {
    return rules.join(env.XDG_STATE_HOME, "pm-skill");
  }
  return rules.join(home, ".local", "state", "pm-skill");
}

export function projectBackupDir(projectId, options) {
  if (
    typeof projectId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(projectId)
  ) {
    throw invalid("projectId is invalid");
  }
  return join(stateRoot(options), "backups", projectId);
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw invalid("state directory could not be inspected");
  }
}

export function ensurePrivateDirectoryTree(path) {
  if (typeof path !== "string" || path.length === 0 || !isAbsolute(path)) {
    throw invalid("state directory must be an absolute path");
  }

  const absolute = resolve(path);
  const root = parse(absolute).root;
  // resolve() already normalises separators for this platform; on POSIX a
  // backslash is an ordinary filename character.
  const parts = absolute.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    let stat = lstatOrNull(current);
    let created = false;
    if (stat === null) {
      try {
        mkdirSync(current, { mode: 0o700 });
        created = true;
      } catch (error) {
        if (error?.code !== "EEXIST") {
          throw invalid("state directory could not be created");
        }
      }
      stat = lstatOrNull(current);
    }
    if (stat === null) throw invalid("state directory path is unsafe");
    const isFinal = current === join(root, ...parts);
    if (stat.isSymbolicLink()) {
      // Existing ancestors may be symlinks (for example a symlinked $HOME);
      // the final directory and anything created here must be real.
      if (isFinal || created) throw invalid("state directory path is unsafe");
      let target;
      try {
        target = statSync(current);
      } catch {
        throw invalid("state directory path is unsafe");
      }
      if (!target.isDirectory()) throw invalid("state directory path is unsafe");
      continue;
    }
    if (!stat.isDirectory()) {
      throw invalid("state directory path is unsafe");
    }
    if (created) {
      try {
        chmodSync(current, 0o700);
      } catch {
        throw invalid("state directory permissions could not be set");
      }
    }
  }
  return absolute;
}
