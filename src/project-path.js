import { lstatSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

// 计划库路径布局与安全检查；不加载node:sqlite，宿主守卫可在模块加载时安全导入。

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

export function pathLayout(projectDir) {
  if (typeof projectDir !== "string" || projectDir.trim().length === 0) {
    throw invalid("projectDir must be a non-empty string");
  }

  let root;
  try {
    root = realpathSync(resolve(projectDir));
  } catch {
    throw invalid("projectDir must be an existing directory");
  }
  let rootStat;
  try {
    rootStat = statSync(root);
  } catch {
    throw invalid("projectDir must be an existing directory");
  }
  if (!rootStat.isDirectory()) {
    throw codedError("UNSAFE_PROJECT_PATH", "projectDir is not a directory");
  }

  const pmDir = join(root, ".pm");
  const dbPath = join(pmDir, "project.sqlite");
  let pmStat = null;
  try {
    pmStat = lstatSync(pmDir);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw codedError("UNSAFE_PROJECT_PATH", "project metadata path is unsafe");
    }
  }
  if (pmStat && (pmStat.isSymbolicLink() || !pmStat.isDirectory())) {
    throw codedError("UNSAFE_PROJECT_PATH", "project metadata path is unsafe");
  }

  let dbStat = null;
  try {
    dbStat = lstatSync(dbPath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw codedError("UNSAFE_PROJECT_PATH", "project database path is unsafe");
    }
  }
  if (dbStat && (dbStat.isSymbolicLink() || !dbStat.isFile() || dbStat.nlink > 1)) {
    throw codedError("UNSAFE_PROJECT_PATH", "project database path is unsafe");
  }
  return { root, pmDir, dbPath };
}

export function projectDatabasePath(projectDir) {
  return pathLayout(projectDir).dbPath;
}
