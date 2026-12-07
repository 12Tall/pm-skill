import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import {
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("INVALID_ARGUMENT", message);
}

function plainDataObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${name} must be an object`);
  }
  return value;
}

function denseStringArray(value, name) {
  if (!Array.isArray(value)) throw invalid(`${name} must be an array`);
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (
      !descriptor?.enumerable ||
      !("value" in descriptor) ||
      typeof descriptor.value !== "string"
    ) {
      throw invalid(`${name} must be a dense string array`);
    }
    result.push(descriptor.value);
  }
  if (Reflect.ownKeys(value).length !== value.length + 1) {
    throw invalid(`${name} must be a dense string array`);
  }
  return result;
}

function existingDirectory(value, name) {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw invalid(`${name} must be an absolute path`);
  }
  try {
    const path = realpathSync(value);
    if (!statSync(path).isDirectory()) throw new Error("not a directory");
    return path;
  } catch {
    throw invalid(`${name} must be an existing directory`);
  }
}

function absoluteParts(value) {
  const root = parse(value).root;
  const rest = relative(root, value);
  return {
    root,
    parts: rest.length === 0 ? [] : rest.split(sep).filter(Boolean),
  };
}

export function canonicalProspectivePath(value) {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw invalid("path must be absolute");
  }
  let { root, parts } = absoluteParts(resolve(value));
  let current = root;
  let links = 0;

  while (parts.length > 0) {
    const part = parts.shift();
    const candidate = join(current, part);
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        return join(current, part, ...parts);
      }
      throw invalid("path could not be resolved");
    }
    if (!stat.isSymbolicLink()) {
      current = candidate;
      continue;
    }
    links += 1;
    if (links > 40) throw invalid("path could not be resolved");
    let target;
    try {
      target = resolve(dirname(candidate), readlinkSync(candidate));
    } catch {
      throw invalid("path could not be resolved");
    }
    const targetParts = absoluteParts(target);
    root = targetParts.root;
    current = root;
    parts = [...targetParts.parts, ...parts];
  }
  return current;
}

export function pathContains(parent, candidate) {
  const relation = relative(parent, candidate);
  return (
    relation === "" ||
    (!isAbsolute(relation) &&
      relation !== ".." &&
      !relation.startsWith(`..${sep}`))
  );
}

function checkedWritePath(cwd, value, name) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    isAbsolute(value)
  ) {
    throw invalid(`${name} must contain relative paths`);
  }
  return canonicalProspectivePath(resolve(cwd, value));
}

export function resolveJobWriteScope(value, name = "job") {
  const job = plainDataObject(value, name);
  const cwd = existingDirectory(job.cwd, `${name}.cwd`);
  const hasWrites = Object.hasOwn(job, "writes");
  const readOnlyPi = job.cli === "pi" && job.mode === "read-only";

  if (hasWrites) {
    const writes = denseStringArray(job.writes, `${name}.writes`);
    if (readOnlyPi && writes.length > 0) {
      throw invalid(`${name}.writes must be empty for read-only tasks`);
    }
    return {
      paths: [...new Set(
        writes.map((entry, index) =>
          checkedWritePath(cwd, entry, `${name}.writes[${index}]`),
        ),
      )].sort(),
      declared: true,
    };
  }

  if (readOnlyPi) {
    return { paths: [], declared: true };
  }
  return { paths: [cwd], declared: false };
}

function intersectionPath(left, right) {
  if (pathContains(left, right)) return right;
  if (pathContains(right, left)) return left;
  return null;
}

export function findConflicts(newJobValue, othersValue) {
  const newJob = plainDataObject(newJobValue, "newJob");
  if (!Array.isArray(othersValue)) {
    throw invalid("others must be an array");
  }
  const left = resolveJobWriteScope(newJob, "newJob");
  if (left.paths.length === 0) return [];

  const conflicts = [];
  for (let index = 0; index < othersValue.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(
      othersValue,
      String(index),
    );
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw invalid("others must be a dense array");
    }
    const other = plainDataObject(descriptor.value, `others[${index}]`);
    if (typeof other.name !== "string" || other.name.length === 0) {
      throw invalid(`others[${index}].name is invalid`);
    }
    const right = resolveJobWriteScope(other, `others[${index}]`);
    const paths = new Set();
    for (const leftPath of left.paths) {
      for (const rightPath of right.paths) {
        const overlap = intersectionPath(leftPath, rightPath);
        if (overlap !== null) paths.add(overlap);
      }
    }
    if (paths.size > 0) {
      conflicts.push({
        job: other.name,
        paths: [...paths].sort(),
        declared: left.declared && right.declared,
      });
    }
  }
  if (Reflect.ownKeys(othersValue).length !== othersValue.length + 1) {
    throw invalid("others must be a dense array");
  }
  conflicts.sort((leftConflict, rightConflict) => {
    if (leftConflict.job < rightConflict.job) return -1;
    if (leftConflict.job > rightConflict.job) return 1;
    return 0;
  });
  return conflicts;
}
