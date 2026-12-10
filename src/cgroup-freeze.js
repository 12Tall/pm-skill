import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import * as realFs from "node:fs";
import { basename, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { invalidKeysMessage } from "./key-errors.js";
import { canonicalProspectivePath, pathContains } from "./task-conflict.js";

const TYPE_VALUES = new Set(["domain"]);
const ZOMBIES = new Set(["Z", "X", "x"]);
const SAFE_CONTROL_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "TZ", "LANG", "USER", "LOGNAME"];
export const CGROUP_CONTROL_BUDGET_MS = 9000;
export const DISCONNECT_UNFREEZE_RETRY_DELAYS_MS = Object.freeze([
  200,
  400,
  800,
  1000,
  1000,
]);

export function sanitizedControlEnv(sourceEnv = process.env) {
  const env = {};
  if (sourceEnv && typeof sourceEnv === "object") {
    for (const key of SAFE_CONTROL_ENV_KEYS) {
      if (typeof sourceEnv[key] === "string") env[key] = sourceEnv[key];
    }
  }
  return env;
}

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
function invalid(message) {
  return coded("INVALID_ARGUMENT", message);
}
function unavailable(message = "cgroup v2 is unavailable") {
  return coded("CGROUP_UNAVAILABLE", message);
}
function cannot(message) {
  return coded("CANNOT_PAUSE", message);
}

function plain(value, allowed, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw invalid(`${name} must be an object`);
  }
  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      !allowed.includes(key) ||
      !descriptor?.enumerable ||
      !("value" in descriptor)
    ) {
      throw invalid(invalidKeysMessage(name, keys, [], allowed));
    }
  }
  return value;
}

function dependencySet(value = {}) {
  const deps = plain(
    value,
    [
      "platform",
      "geteuid",
      "mountinfoPath",
      "selfCgroupPath",
      "fs",
      "spawnProbe",
      "timeoutMs",
      "pollMs",
      "kill",
      "sleep",
      "now",
      "randomUUID",
      "randomBytes",
    ],
    "cgroup deps",
  );
  return {
    platform: deps.platform ?? process.platform,
    geteuid: deps.geteuid ?? (() => process.geteuid?.() ?? 0),
    mountinfoPath: deps.mountinfoPath ?? "/proc/self/mountinfo",
    selfCgroupPath: deps.selfCgroupPath ?? "/proc/self/cgroup",
    fs: deps.fs ?? realFs,
    spawnProbe: deps.spawnProbe ?? defaultProbe,
    timeoutMs: deps.timeoutMs,
    pollMs: deps.pollMs,
    kill: deps.kill ?? process.kill.bind(process),
    sleep: deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
    now: deps.now ?? Date.now,
    randomUUID: deps.randomUUID ?? randomUUID,
    randomBytes: deps.randomBytes ?? randomBytes,
  };
}

function decodeMount(value) {
  return value.replace(/\\([0-7]{3})/g, (_, octal) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}
function contains(parent, child) {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
  );
}
function read(fs, path) {
  return fs.readFileSync(path, "utf8");
}
function write(fs, path, value) {
  fs.writeFileSync(path, value, "utf8");
}
function regular(fs, path) {
  try {
    const stat = fs.lstatSync(path);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}
function directory(fs, path) {
  try {
    const stat = fs.lstatSync(path);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}
function writable(fs, path) {
  try {
    fs.accessSync(path, realFs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
function noSymlinks(fs, root, target) {
  let current = root;
  if (fs.lstatSync(current).isSymbolicLink()) return false;
  const rel = relative(root, target);
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) return false;
  }
  return true;
}
function parseMounts(text) {
  const mounts = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const fields = line.split(" ");
    const divider = fields.indexOf("-");
    if (divider < 6 || fields[divider + 1] !== "cgroup2") continue;
    mounts.push({
      mountRoot: posix.normalize(decodeMount(fields[3])),
      mountPoint: resolve(decodeMount(fields[4])),
    });
  }
  return mounts;
}
function coordFor(mount, dir) {
  const rel = relative(mount.mountPoint, dir).split(sep).join("/");
  return posix.normalize(posix.join(mount.mountRoot, rel));
}
function parseCoord(text) {
  const line = text.split("\n").find((entry) => entry.startsWith("0::"));
  if (!line) throw unavailable("unified cgroup coordinate is unavailable");
  const value = line.slice(3);
  return posix.normalize(value.startsWith("/") ? value : `/${value}`);
}
function events(fs, dir) {
  const values = new Map();
  for (const line of read(fs, join(dir, "cgroup.events")).trim().split("\n")) {
    const [key, value] = line.trim().split(/\s+/);
    if (key) values.set(key, value);
  }
  if (!values.has("populated") || !values.has("frozen")) {
    throw unavailable("cgroup.events is incomplete");
  }
  return values;
}
function assertType(fs, dir) {
  const path = join(dir, "cgroup.type");
  try {
    if (!TYPE_VALUES.has(read(fs, path).trim())) {
      throw unavailable("cgroup is not a domain cgroup");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
function lca(left, right) {
  const a = posix.normalize(left).split("/").filter(Boolean);
  const b = posix.normalize(right).split("/").filter(Boolean);
  let index = 0;
  while (index < a.length && a[index] === b[index]) index += 1;
  return `/${a.slice(0, index).join("/")}`;
}
function dirForCoord(mount, coord) {
  const rel = posix.relative(mount.mountRoot, coord);
  if (rel === ".." || rel.startsWith("../")) return null;
  return join(mount.mountPoint, ...rel.split("/").filter(Boolean));
}
async function waitFor(check, timeoutMs, pollMs, deps) {
  const deadline = deps.now() + timeoutMs;
  while (true) {
    if (check()) return;
    if (deps.now() >= deadline) {
      throw coded("TIMEOUT", "cgroup operation timed out");
    }
    await deps.sleep(pollMs);
  }
}
function defaultProbe() {
  return spawn(
    process.execPath,
    ["--input-type=module", "--eval", "setInterval(()=>{}, 1<<30)"],
    { stdio: "ignore", env: sanitizedControlEnv(process.env) },
  );
}
async function waitChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((done) => {
    child.once("exit", done);
    child.once("error", done);
  });
}
function stopChild(child) {
  try {
    child?.kill("SIGKILL");
  } catch {}
}
function procCoord(fs, pid) {
  return parseCoord(read(fs, `/proc/${pid}/cgroup`));
}
function procStart(fs, pid) {
  const text = read(fs, `/proc/${pid}/stat`);
  const end = text.lastIndexOf(")");
  if (end === -1) throw Object.assign(new Error("gone"), { code: "ESRCH" });
  const fields = text.slice(end + 2).trim().split(/\s+/);
  if (fields.length < 20 || ZOMBIES.has(fields[0])) {
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  }
  return fields[19];
}
function withinCoord(root, value) {
  return value === root || value.startsWith(`${root}/`);
}
function listCgroupDirs(fs, root) {
  const result = [root];
  for (let index = 0; index < result.length; index += 1) {
    const dir = result[index];
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) result.push(join(dir, entry.name));
    }
  }
  return result;
}
function collectCgroupMembers(handle, deps) {
  const found = new Map();
  let firstError = null;
  const dirs = [handle.dir];
  for (let index = 0; index < dirs.length; index += 1) {
    const dir = dirs[index];
    let entries;
    try {
      entries = deps.fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== "ENOENT" && firstError === null) firstError = error;
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) dirs.push(join(dir, entry.name));
    }
  }
  for (const dir of dirs) {
    let text;
    try {
      text = read(deps.fs, join(dir, "cgroup.procs"));
    } catch (error) {
      if (error?.code !== "ENOENT" && firstError === null) firstError = error;
      continue;
    }
    for (const value of text.trim().split(/\s+/).filter(Boolean)) {
      const pid = Number(value);
      if (!Number.isSafeInteger(pid) || pid <= 0 || found.has(pid)) continue;
      try {
        found.set(pid, { pid, startTime: procStart(deps.fs, pid) });
      } catch (error) {
        if (!["ENOENT", "ESRCH"].includes(error?.code) && firstError === null) {
          firstError = error;
        }
      }
    }
  }
  return {
    members: [...found.values()].sort((a, b) => a.pid - b.pid),
    firstError,
  };
}
export function readCgroupMembers(handle, depsValue = {}) {
  const deps = dependencySet(depsValue);
  return collectCgroupMembers(handle, deps).members;
}
function attachUnresumed(error, handle, deps) {
  try {
    error.unresumed = readCgroupMembers(handle, deps);
  } catch {
    error.unresumed = [];
  }
  error.unresumedHandle = handle;
  error.unresumedNeedsRecovery = true;
  return error;
}

export function assertCgroupOutsidePaths(cgroupRoot, forbiddenPaths = []) {
  if (
    typeof cgroupRoot !== "string" ||
    cgroupRoot.trim() === "" ||
    cgroupRoot.includes("\0")
  ) {
    throw invalid("cgroupRoot is invalid");
  }
  if (
    !Array.isArray(forbiddenPaths) ||
    forbiddenPaths.some((value) => typeof value !== "string")
  ) {
    throw invalid("forbiddenPaths is invalid");
  }
  const resolvedRoot = resolve(cgroupRoot);
  const canonicalRoot = canonicalProspectivePath(resolvedRoot);
  for (const value of forbiddenPaths) {
    if (!value) continue;
    const resolvedCandidate = resolve(value);
    const canonicalCandidate = canonicalProspectivePath(resolvedCandidate);
    if (
      contains(resolvedRoot, resolvedCandidate) ||
      contains(resolvedCandidate, resolvedRoot) ||
      pathContains(canonicalRoot, canonicalCandidate) ||
      pathContains(canonicalCandidate, canonicalRoot)
    ) {
      throw invalid("cgroupRoot overlaps a task or state path");
    }
  }
}

export async function assertCgroupRoot(
  cgroupRoot,
  forbiddenPaths = [],
  depsValue = {},
) {
  if (
    typeof cgroupRoot !== "string" ||
    cgroupRoot.trim() === "" ||
    cgroupRoot.includes("\0")
  ) {
    throw invalid("cgroupRoot is invalid");
  }
  if (
    !Array.isArray(forbiddenPaths) ||
    forbiddenPaths.some((value) => typeof value !== "string")
  ) {
    throw invalid("forbiddenPaths is invalid");
  }
  const deps = dependencySet(depsValue);
  if (deps.platform !== "linux") {
    throw unavailable("cgroup v2 is only available on Linux");
  }

  const rootDir = resolve(cgroupRoot);
  let exists = true;
  try {
    if (deps.fs.lstatSync(rootDir).isSymbolicLink()) {
      throw invalid("cgroupRoot must not be a symbolic link");
    }
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw error;
    if (error?.code === "ENOENT") exists = false;
    else throw unavailable(error?.message);
  }

  assertCgroupOutsidePaths(rootDir, forbiddenPaths);

  if (!exists) throw unavailable("cgroupRoot does not exist");

  let mounts;
  try {
    mounts = parseMounts(read(deps.fs, deps.mountinfoPath));
  } catch {
    throw unavailable("cgroup2 mount information could not be read");
  }
  const matches = mounts
    .filter((item) => contains(item.mountPoint, rootDir))
    .sort((a, b) => b.mountPoint.length - a.mountPoint.length);
  const mount = matches[0];
  if (!mount || rootDir === mount.mountPoint || !directory(deps.fs, rootDir)) {
    throw unavailable("cgroupRoot must be an existing delegated cgroup v2 subtree");
  }
  try {
    if (!noSymlinks(deps.fs, mount.mountPoint, rootDir)) {
      throw invalid("cgroupRoot path must not contain symbolic links");
    }
  } catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw error;
    throw unavailable();
  }
  if (
    !regular(deps.fs, join(rootDir, "cgroup.procs")) ||
    !regular(deps.fs, join(rootDir, "cgroup.controllers"))
  ) {
    throw unavailable("cgroupRoot is missing required cgroup v2 control files");
  }
  const rootCoord = coordFor(mount, rootDir);
  let selfCoord;
  try {
    selfCoord = parseCoord(read(deps.fs, deps.selfCgroupPath));
  } catch {
    throw unavailable("self cgroup coordinate is unavailable");
  }

  const probeDir = join(rootDir, `.pm-probe-${process.pid}-${deps.randomUUID()}`);
  let probe = null;
  let probeCreated = false;
  let probeRemoved = false;
  let probeError = null;
  let cleanupError = null;
  try {
    deps.fs.mkdirSync(probeDir, { mode: 0o700 });
    probeCreated = true;
    deps.fs.chmodSync?.(probeDir, 0o700);
    for (const name of ["cgroup.freeze", "cgroup.events", "cgroup.procs"]) {
      if (!regular(deps.fs, join(probeDir, name))) {
        throw unavailable(`cgroup probe missing ${name}`);
      }
    }
    if (
      !writable(deps.fs, join(probeDir, "cgroup.freeze")) ||
      !writable(deps.fs, join(probeDir, "cgroup.procs"))
    ) {
      throw unavailable("cgroup probe control files are not writable");
    }
    assertType(deps.fs, probeDir);
    const probeCoord = coordFor(mount, probeDir);
    if (deps.geteuid() !== 0) {
      const common = lca(selfCoord, probeCoord);
      const commonDir = dirForCoord(mount, common);
      if (
        commonDir !== null &&
        (!writable(deps.fs, join(commonDir, "cgroup.procs")) ||
          !writable(deps.fs, join(probeDir, "cgroup.procs")))
      ) {
        throw unavailable("lca or destination cgroup.procs is not writable");
      }
    }
    probe = await deps.spawnProbe();
    if (!Number.isSafeInteger(probe?.pid) || probe.pid <= 0) {
      throw unavailable("cgroup probe process could not be started");
    }
    write(deps.fs, join(probeDir, "cgroup.procs"), `${probe.pid}\n`);
    if (procCoord(deps.fs, probe.pid) !== probeCoord) {
      throw unavailable("cgroup probe migration could not be verified");
    }
    write(deps.fs, join(probeDir, "cgroup.freeze"), "1");
    await waitFor(
      () => events(deps.fs, probeDir).get("frozen") === "1",
      deps.timeoutMs ?? 3000,
      deps.pollMs ?? 10,
      deps,
    );
    write(deps.fs, join(probeDir, "cgroup.freeze"), "0");
    await waitFor(
      () => events(deps.fs, probeDir).get("frozen") === "0",
      deps.timeoutMs ?? 3000,
      deps.pollMs ?? 10,
      deps,
    );
    stopChild(probe);
    await waitChild(probe);
    probe = null;
    await waitFor(
      () => events(deps.fs, probeDir).get("populated") === "0",
      deps.timeoutMs ?? 3000,
      deps.pollMs ?? 10,
      deps,
    );
  } catch (error) {
    probeError = error;
  } finally {
    if (probeCreated && !probeRemoved) {
      try {
        write(deps.fs, join(probeDir, "cgroup.freeze"), "0");
      } catch {}
    }
    stopChild(probe);
    await waitChild(probe);
    if (probeCreated && !probeRemoved) {
      try {
        await waitFor(
          () => events(deps.fs, probeDir).get("populated") === "0",
          Math.min(deps.timeoutMs ?? 1000, 1000),
          deps.pollMs ?? 10,
          deps,
        );
      } catch {}
      try {
        deps.fs.rmdirSync(probeDir);
        probeRemoved = true;
      } catch (error) {
        if (error?.code !== "ENOENT") cleanupError = error;
        else probeRemoved = true;
      }
    }
  }
  if (probeError !== null) {
    if (probeError?.code === "INVALID_ARGUMENT") throw probeError;
    const baseMessage = probeError?.message ?? "cgroup v2 is unavailable";
    if (cleanupError !== null) {
      throw unavailable(
        `${baseMessage}; cgroup probe cleanup failed (${probeDir}): ${cleanupError?.message ?? "rmdir failed"}`,
      );
    }
    throw unavailable(baseMessage);
  }
  if (cleanupError !== null) {
    throw unavailable(
      `cgroup probe cleanup failed (${probeDir}): ${cleanupError?.message ?? "rmdir failed"}`,
    );
  }
  return {
    rootDir,
    mountPoint: mount.mountPoint,
    mountRoot: mount.mountRoot,
    rootCoord,
    selfCoord,
  };
}

export function createTaskCgroup(infoValue, label, depsValue = {}) {
  const info = plain(
    infoValue,
    ["rootDir", "mountPoint", "mountRoot", "rootCoord", "selfCoord"],
    "cgroup root info",
  );
  for (const key of ["rootDir", "mountPoint", "mountRoot", "rootCoord", "selfCoord"]) {
    if (typeof info[key] !== "string" || info[key].length === 0) {
      throw invalid(`cgroup root info.${key} is invalid`);
    }
  }
  if (typeof label !== "string") throw invalid("cgroup label is invalid");
  const deps = dependencySet(depsValue);
  const safe =
    label
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "task";
  const suffix = deps.randomBytes(8).toString("hex");
  const dir = join(info.rootDir, `pm-task-${safe}-${suffix}`);
  try {
    deps.fs.mkdirSync(dir, { mode: 0o700 });
    deps.fs.chmodSync?.(dir, 0o700);
    for (const name of ["cgroup.freeze", "cgroup.events", "cgroup.procs"]) {
      if (!regular(deps.fs, join(dir, name))) {
        throw unavailable(`task cgroup missing ${name}`);
      }
    }
    assertType(deps.fs, dir);
    return {
      kind: "cgroup",
      dir,
      rootDir: info.rootDir,
      mountPoint: info.mountPoint,
      mountRoot: info.mountRoot,
      coord: coordFor(info, dir),
      label,
      hasKill: regular(deps.fs, join(dir, "cgroup.kill")),
    };
  } catch (error) {
    try {
      deps.fs.rmdirSync(dir);
    } catch {}
    throw error?.code === "CGROUP_UNAVAILABLE"
      ? error
      : unavailable(error?.message);
  }
}

export function enrollProcessInCgroup(handle, pid, depsValue = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw invalid("pid is invalid");
  const deps = dependencySet(depsValue);
  try {
    write(deps.fs, join(handle.dir, "cgroup.procs"), `${pid}\n`);
    if (procCoord(deps.fs, pid) !== handle.coord) {
      throw unavailable("process cgroup migration could not be verified");
    }
  } catch (error) {
    throw error?.code === "CGROUP_UNAVAILABLE"
      ? error
      : unavailable(error?.message);
  }
  return handle;
}

export async function freezeTaskCgroup(handle, optionsValue = {}) {
  const options = plain(
    optionsValue,
    ["timeoutMs", "pollMs", "deps"],
    "freeze options",
  );
  const deps = dependencySet(options.deps ?? {});
  const timeout = options.timeoutMs ?? 3000;
  const poll = options.pollMs ?? 10;
  try {
    if (events(deps.fs, handle.dir).get("populated") !== "1") {
      throw cannot("task process has not started or is ending");
    }
  } catch (error) {
    if (error?.code === "CANNOT_PAUSE") throw error;
    throw cannot("task process has not started or is ending");
  }
  try {
    write(deps.fs, join(handle.dir, "cgroup.freeze"), "1");
    await waitFor(
      () => {
        const state = events(deps.fs, handle.dir);
        if (state.get("populated") === "0") {
          throw cannot("task process is no longer running");
        }
        return (
          state.get("frozen") === "1" &&
          read(deps.fs, join(handle.dir, "cgroup.freeze")).trim() === "1"
        );
      },
      timeout,
      poll,
      deps,
    );
    return handle;
  } catch (cause) {
    try {
      write(deps.fs, join(handle.dir, "cgroup.freeze"), "0");
      await waitFor(
        () => events(deps.fs, handle.dir).get("frozen") === "0",
        timeout,
        poll,
        deps,
      );
    } catch (rollbackError) {
      if (rollbackError?.code !== "ENOENT") {
        throw attachUnresumed(
          cannot("cgroup could not be frozen and resumed within 3 seconds"),
          handle,
          deps,
        );
      }
    }
    if (cause?.code === "CANNOT_PAUSE") throw cause;
    throw cannot("cgroup could not be frozen within 3 seconds");
  }
}

export async function unfreezeTaskCgroup(handle, optionsValue = {}) {
  const options = plain(
    optionsValue,
    ["timeoutMs", "pollMs", "deps"],
    "unfreeze options",
  );
  const deps = dependencySet(options.deps ?? {});
  const timeout = options.timeoutMs ?? 3000;
  const poll = options.pollMs ?? 10;
  try {
    write(deps.fs, join(handle.dir, "cgroup.freeze"), "0");
    await waitFor(
      () => events(deps.fs, handle.dir).get("frozen") === "0",
      timeout,
      poll,
      deps,
    );
    return handle;
  } catch (error) {
    if (error?.code === "ENOENT") return handle;
    throw attachUnresumed(
      cannot("cgroup could not be resumed within 3 seconds"),
      handle,
      deps,
    );
  }
}

async function signalMembers(handle, signal, deps) {
  const { members, firstError: collectError } = collectCgroupMembers(handle, deps);
  let firstError = collectError;
  for (const identity of members) {
    try {
      if (
        procStart(deps.fs, identity.pid) !== identity.startTime ||
        !withinCoord(handle.coord, procCoord(deps.fs, identity.pid))
      ) {
        continue;
      }
      deps.kill(identity.pid, signal);
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes(error?.code) && firstError === null) {
        firstError = error;
      }
    }
  }
  return firstError;
}

export async function terminateTaskCgroup(handle, optionsValue = {}) {
  const options = plain(
    optionsValue,
    ["killGraceMs", "pollMs", "deps"],
    "terminate options",
  );
  const deps = dependencySet(options.deps ?? {});
  const grace = options.killGraceMs ?? 5000;
  const poll = options.pollMs ?? 10;
  try {
    try {
      await unfreezeTaskCgroup(handle, { deps, timeoutMs: 3000, pollMs: poll });
    } catch {}
    await signalMembers(handle, "SIGTERM", deps);
    try {
      await waitFor(
        () => events(deps.fs, handle.dir).get("populated") === "0",
        grace,
        poll,
        deps,
      );
      return;
    } catch (error) {
      if (error?.code === "ENOENT") return;
    }
    let usedKernelKill = false;
    if (handle.hasKill) {
      try {
        write(deps.fs, join(handle.dir, "cgroup.kill"), "1");
        usedKernelKill = true;
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
    if (!usedKernelKill) {
      const deadline = deps.now() + 3000;
      let lastSignalError = null;
      while (true) {
        let state;
        try {
          state = events(deps.fs, handle.dir);
        } catch (error) {
          if (error?.code === "ENOENT") return;
          throw error;
        }
        if (state.get("populated") === "0") return;
        const sigErr = await signalMembers(handle, "SIGKILL", deps);
        if (sigErr !== null) lastSignalError = sigErr;
        if (deps.now() >= deadline) {
          throw lastSignalError ?? coded("TIMEOUT", "cgroup termination timed out");
        }
        await deps.sleep(poll);
      }
    }
    try {
      await waitFor(
        () => events(deps.fs, handle.dir).get("populated") === "0",
        3000,
        poll,
        deps,
      );
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  } finally {
    await removeTaskCgroup(handle, { deps });
  }
}

export async function removeTaskCgroup(handle, optionsValue = {}) {
  const options = plain(
    optionsValue,
    ["timeoutMs", "pollMs", "deps"],
    "remove options",
  );
  const deps = dependencySet(options.deps ?? {});
  const timeout = options.timeoutMs ?? 2000;
  const poll = options.pollMs ?? 10;
  try {
    await waitFor(
      () => events(deps.fs, handle.dir).get("populated") === "0",
      timeout,
      poll,
      deps,
    );
  } catch (error) {
    if (error?.code === "ENOENT") return { removed: true, reason: null };
    return { removed: false, reason: "populated" };
  }
  try {
    const dirs = listCgroupDirs(deps.fs, handle.dir).sort(
      (a, b) => b.length - a.length,
    );
    for (const dir of dirs) {
      if (
        !contains(handle.dir, dir) ||
        dir === handle.rootDir ||
        deps.fs.lstatSync(dir).isSymbolicLink()
      ) {
        continue;
      }
      deps.fs.rmdirSync(dir);
    }
    return { removed: true, reason: null };
  } catch (error) {
    if (error?.code === "ENOENT") return { removed: true, reason: null };
    return { removed: false, reason: error?.code ?? "not_empty" };
  }
}
