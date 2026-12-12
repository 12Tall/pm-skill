process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "cgroup v2 is Linux-only");

import {
  assertCgroupRoot,
  createTaskCgroup,
  enrollProcessInCgroup,
  freezeTaskCgroup,
  removeTaskCgroup,
  terminateTaskCgroup,
  unfreezeTaskCgroup,
} from "../src/cgroup-freeze.js";
import { runWorker } from "../src/headless.js";
import { run as runCli } from "../src/headless-cli.js";
import { runJobs } from "../src/headless-jobs.js";
import { addQueueJobs, runQueue } from "../src/headless-queue.js";
import { controlStatus, createRunController, holdControlledJob, resumeControlledJob, runControlledWorker } from "../src/run-control.js";

const CGROUP_LINUX_SKIP = process.platform === "linux" ? false : "cgroup v2 is Linux-only; other platforms report CGROUP_UNAVAILABLE first";

const CLI_PATH = resolve("src/headless-cli.js");

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

async function waitForCondition(check, timeoutMs = 8000, pollMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) {
      throw new Error(`condition timed out after ${timeoutMs}ms`);
    }
    await sleep(pollMs);
  }
}

function createFakeCgroupFs(config = {}) {
  const mountPoint = resolve(config.mountPoint ?? "/sys/fs/cgroup");
  const mountRoot = posix.normalize(config.mountRoot ?? "/");
  const selfCoord = posix.normalize(config.selfCoord ?? "/user.slice/session.scope");
  const extraMountinfo = config.extraMountinfo ?? "";
  const hasKill = config.hasKill ?? true;
  const cgroupType = config.cgroupType ?? "domain";
  const dirs = new Map();
  const files = new Map();
  const symlinks = new Map();
  const unwritable = new Set(config.unwritable ?? []);
  const procs = new Map();
  const killedSignals = [];

  function norm(p) {
    return resolve(p);
  }
  function coordOf(dir) {
    const rel = relative(mountPoint, dir).split(sep).join("/");
    return posix.normalize(posix.join(mountRoot, rel));
  }
  function ensureCgDir(dir, opts = {}) {
    const full = norm(dir);
    dirs.set(full, {
      frozen: opts.frozen ?? 0,
      freezeVal: opts.freezeVal ?? "0",
      pids: new Set(opts.pids ?? []),
      type: opts.type ?? cgroupType,
      hasKill: opts.hasKill ?? hasKill,
      hasProcs: opts.hasProcs ?? true,
      hasControllers: opts.hasControllers ?? true,
      hasFreeze: opts.hasFreeze ?? true,
      hasEvents: opts.hasEvents ?? true,
      eventsOverride: opts.eventsOverride ?? null,
    });
    return full;
  }

  ensureCgDir(mountPoint);
  for (const dir of config.dirs ?? []) {
    if (typeof dir === "string") ensureCgDir(dir);
    else ensureCgDir(dir.path, dir);
  }
  for (const [linkPath, target] of Object.entries(config.symlinks ?? {})) {
    symlinks.set(norm(linkPath), target);
  }
  for (const [pid, info] of Object.entries(config.procs ?? {})) {
    procs.set(Number(pid), {
      startTime: info.startTime ?? "100",
      state: info.state ?? "S",
      coord: info.coord ?? selfCoord,
    });
  }

  function populatedOf(dir) {
    for (const [candidate, meta] of dirs.entries()) {
      if ((candidate === dir || candidate.startsWith(`${dir}${sep}`)) && meta.pids.size > 0) {
        return 1;
      }
    }
    return 0;
  }

  function encodedMount(str) {
    return str.replace(/ /g, "\\040");
  }

  const mountinfoPath = "/proc/self/mountinfo";
  const selfCgroupPath = "/proc/self/cgroup";

  files.set(
    mountinfoPath,
    `${extraMountinfo}28 1 0:25 / /tmp rw,nosuid - tmpfs tmpfs rw\n` +
      `29 1 0:26 ${encodedMount(mountRoot)} ${encodedMount(mountPoint)} rw,nosuid - cgroup2 cgroup2 rw\n`,
  );
  files.set(selfCgroupPath, `0::${selfCoord}\n`);

  const hooks = config.hooks ?? {};

  const fs = {
    lstatSync(p) {
      const full = norm(p);
      if (symlinks.has(full)) {
        return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
      }
      if (dirs.has(full)) {
        return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
      }
      const parent = dirname(full);
      const name = basename(full);
      const meta = dirs.get(parent);
      if (meta) {
        if (
          (name === "cgroup.procs" && meta.hasProcs) ||
          (name === "cgroup.controllers" && meta.hasControllers) ||
          (name === "cgroup.freeze" && meta.hasFreeze) ||
          (name === "cgroup.events" && meta.hasEvents) ||
          (name === "cgroup.kill" && meta.hasKill) ||
          (name === "cgroup.type" && meta.type !== null)
        ) {
          return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true };
        }
      }
      if (files.has(full)) {
        return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true };
      }
      const err = new Error(`ENOENT: ${full}`);
      err.code = "ENOENT";
      throw err;
    },
    accessSync(p) {
      const full = norm(p);
      if (unwritable.has(full)) {
        const err = new Error(`EACCES: ${full}`);
        err.code = "EACCES";
        throw err;
      }
      fs.lstatSync(full);
    },
    mkdirSync(p) {
      const full = norm(p);
      if (hooks.mkdirSync) hooks.mkdirSync(full);
      if (!dirs.has(dirname(full))) {
        const err = new Error(`ENOENT: ${dirname(full)}`);
        err.code = "ENOENT";
        throw err;
      }
      if (dirs.has(full)) {
        const err = new Error(`EEXIST: ${full}`);
        err.code = "EEXIST";
        throw err;
      }
      ensureCgDir(full);
    },
    chmodSync() {},
    readdirSync(p) {
      const full = norm(p);
      if (!dirs.has(full)) {
        const err = new Error(`ENOENT: ${full}`);
        err.code = "ENOENT";
        throw err;
      }
      const out = [];
      for (const candidate of dirs.keys()) {
        if (dirname(candidate) === full && candidate !== full) {
          out.push({
            name: basename(candidate),
            isSymbolicLink: () => false,
            isDirectory: () => true,
          });
        }
      }
      for (const linkPath of symlinks.keys()) {
        if (dirname(linkPath) === full) {
          out.push({
            name: basename(linkPath),
            isSymbolicLink: () => true,
            isDirectory: () => false,
          });
        }
      }
      return out;
    },
    rmdirSync(p) {
      const full = norm(p);
      if (hooks.rmdirSync) hooks.rmdirSync(full);
      if (!dirs.has(full)) {
        const err = new Error(`ENOENT: ${full}`);
        err.code = "ENOENT";
        throw err;
      }
      if (populatedOf(full) !== 0) {
        const err = new Error(`EBUSY: ${full}`);
        err.code = "EBUSY";
        throw err;
      }
      for (const candidate of dirs.keys()) {
        if (dirname(candidate) === full && candidate !== full) {
          const err = new Error(`ENOTEMPTY: ${full}`);
          err.code = "ENOTEMPTY";
          throw err;
        }
      }
      dirs.delete(full);
    },
    readFileSync(p) {
      const full = norm(p);
      if (hooks.readFileSync) {
        const custom = hooks.readFileSync(full);
        if (custom !== undefined) return custom;
      }
      if (files.has(full)) return files.get(full);
      const statMatch = /^\/proc\/(\d+)\/stat$/.exec(full);
      if (statMatch) {
        const info = procs.get(Number(statMatch[1]));
        if (!info) {
          const err = new Error("ENOENT");
          err.code = "ENOENT";
          throw err;
        }
        const fields = [info.state, ...Array(18).fill("0"), info.startTime];
        return `${statMatch[1]} (node) ${fields.join(" ")}\n`;
      }
      const cgMatch = /^\/proc\/(\d+)\/cgroup$/.exec(full);
      if (cgMatch) {
        const info = procs.get(Number(cgMatch[1]));
        if (!info) {
          const err = new Error("ENOENT");
          err.code = "ENOENT";
          throw err;
        }
        return `0::${info.coord}\n`;
      }
      const parent = dirname(full);
      const name = basename(full);
      const meta = dirs.get(parent);
      if (!meta) {
        const err = new Error(`ENOENT: ${full}`);
        err.code = "ENOENT";
        throw err;
      }
      if (name === "cgroup.procs" && meta.hasProcs) {
        return [...meta.pids].map((id) => `${id}\n`).join("");
      }
      if (name === "cgroup.controllers" && meta.hasControllers) {
        return "cpu io memory pids\n";
      }
      if (name === "cgroup.freeze" && meta.hasFreeze) {
        return `${meta.freezeVal}\n`;
      }
      if (name === "cgroup.events" && meta.hasEvents) {
        if (meta.eventsOverride !== null) return meta.eventsOverride;
        return `populated ${populatedOf(parent)}\nfrozen ${meta.frozen}\n`;
      }
      if (name === "cgroup.type" && meta.type !== null) {
        return `${meta.type}\n`;
      }
      const err = new Error(`ENOENT: ${full}`);
      err.code = "ENOENT";
      throw err;
    },
    writeFileSync(p, value) {
      const full = norm(p);
      if (hooks.writeFileSync) {
        const handled = hooks.writeFileSync(full, String(value), { dirs, procs });
        if (handled === true) return;
      }
      if (unwritable.has(full)) {
        const err = new Error(`EACCES: ${full}`);
        err.code = "EACCES";
        throw err;
      }
      const parent = dirname(full);
      const name = basename(full);
      const meta = dirs.get(parent);
      if (!meta) {
        const err = new Error(`ENOENT: ${full}`);
        err.code = "ENOENT";
        throw err;
      }
      const text = String(value).trim();
      if (name === "cgroup.procs" && meta.hasProcs) {
        const pid = Number(text);
        for (const other of dirs.values()) other.pids.delete(pid);
        meta.pids.add(pid);
        const info = procs.get(pid) ?? { startTime: "100", state: "S", coord: selfCoord };
        info.coord = coordOf(parent);
        procs.set(pid, info);
        return;
      }
      if (name === "cgroup.freeze" && meta.hasFreeze) {
        meta.freezeVal = text;
        meta.frozen = text === "1" ? 1 : 0;
        return;
      }
      if (name === "cgroup.kill" && meta.hasKill) {
        for (const [candidate, candidateMeta] of dirs.entries()) {
          if (candidate === parent || candidate.startsWith(`${parent}${sep}`)) {
            for (const pid of [...candidateMeta.pids]) {
              candidateMeta.pids.delete(pid);
              procs.delete(pid);
            }
          }
        }
        return;
      }
      const err = new Error(`ENOENT: ${full}`);
      err.code = "ENOENT";
      throw err;
    },
  };

  let nextProbePid = 41000;
  function spawnProbe() {
    const pid = nextProbePid++;
    procs.set(pid, { startTime: "500", state: "S", coord: selfCoord });
    let exited = false;
    const listeners = [];
    return {
      pid,
      get exitCode() {
        return exited ? 0 : null;
      },
      signalCode: null,
      once(event, fn) {
        if (event === "exit") {
          if (exited) fn();
          else listeners.push(fn);
        }
      },
      kill() {
        exited = true;
        for (const meta of dirs.values()) meta.pids.delete(pid);
        procs.delete(pid);
        while (listeners.length > 0) listeners.shift()();
      },
    };
  }

  function kill(pid, signal) {
    killedSignals.push({ pid, signal });
    if (hooks.kill) {
      const handled = hooks.kill(pid, signal, { dirs, procs });
      if (handled === true) return;
    }
    if (!procs.has(pid)) {
      const err = new Error("ESRCH");
      err.code = "ESRCH";
      throw err;
    }
    if (signal === "SIGKILL" || (signal === "SIGTERM" && config.exitOnSigterm !== false)) {
      for (const meta of dirs.values()) meta.pids.delete(pid);
      procs.delete(pid);
    }
  }

  let clock = 1000;
  return {
    fs,
    dirs,
    procs,
    unwritable,
    killedSignals,
    mountPoint,
    mountRoot,
    selfCoord,
    ensureCgDir,
    coordOf,
    deps(overrides = {}) {
      return {
        platform: "linux",
        geteuid: () => 1000,
        mountinfoPath,
        selfCgroupPath,
        fs,
        spawnProbe,
        kill,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        timeoutMs: 100,
        pollMs: 10,
        ...overrides,
      };
    },
  };
}

function getRealDelegatedCgroupRoot() {
  if (process.platform !== "linux") return null;
  const configured = process.env.PM_CGROUP_TEST_ROOT ?? null;
  if (configured && configured.trim() !== "") return configured;
  return null;
}

test("cgroup module exports the seven frozen interfaces and enforces closed option/deps keys", async () => {
  for (const value of [
    assertCgroupRoot,
    createTaskCgroup,
    enrollProcessInCgroup,
    freezeTaskCgroup,
    unfreezeTaskCgroup,
    terminateTaskCgroup,
    removeTaskCgroup,
  ]) {
    assert.equal(typeof value, "function");
  }

  let getterInvoked = false;
  const badDeps = {};
  Object.defineProperty(badDeps, "platform", {
    enumerable: true,
    get() {
      getterInvoked = true;
      return "linux";
    },
  });
  await assert.rejects(assertCgroupRoot("/sys/fs/cgroup/sub", [], badDeps), {
    code: "INVALID_ARGUMENT",
  });
  assert.equal(getterInvoked, false);

  await assert.rejects(assertCgroupRoot("/sys/fs/cgroup/sub", [], { extraKey: true }), {
    code: "INVALID_ARGUMENT",
  });
  await assert.rejects(freezeTaskCgroup({ dir: "/x" }, { unknown: 1 }), {
    code: "INVALID_ARGUMENT",
  });
  await assert.rejects(unfreezeTaskCgroup({ dir: "/x" }, { unknown: 1 }), {
    code: "INVALID_ARGUMENT",
  });
  await assert.rejects(terminateTaskCgroup({ dir: "/x" }, { unknown: 1 }), {
    code: "INVALID_ARGUMENT",
  });
  await assert.rejects(removeTaskCgroup({ dir: "/x" }, { unknown: 1 }), {
    code: "INVALID_ARGUMENT",
  });
});

test("assertCgroupRoot enforces exact validation order, symlink, overlap, mountRoot, type, LCA, and probe cleanup", async () => {
  // 1. Syntax & platform before filesystem
  await assert.rejects(assertCgroupRoot(""), { code: "INVALID_ARGUMENT" });
  await assert.rejects(assertCgroupRoot("   "), { code: "INVALID_ARGUMENT" });
  await assert.rejects(assertCgroupRoot("/cg\0bad"), { code: "INVALID_ARGUMENT" });
  await assert.rejects(assertCgroupRoot("/delegated", [], { platform: "darwin" }), {
    code: "CGROUP_UNAVAILABLE",
  });
  await assert.rejects(assertCgroupRoot("/delegated", [], { platform: "win32" }), {
    code: "CGROUP_UNAVAILABLE",
  });

  // 2. Overlap beats ENOENT (INVALID_ARGUMENT before CGROUP_UNAVAILABLE)
  const fake = createFakeCgroupFs({
    dirs: ["/sys/fs/cgroup/user.slice", "/sys/fs/cgroup/user.slice/delegated"],
    selfCoord: "/user.slice/session.scope",
  });
  await assert.rejects(
    assertCgroupRoot("/nonexistent/cg", ["/nonexistent/cg/sub"], fake.deps()),
    { code: "INVALID_ARGUMENT" },
  );
  await assert.rejects(
    assertCgroupRoot("/sys/fs/cgroup/user.slice/delegated", ["/sys/fs/cgroup/user.slice"], fake.deps()),
    { code: "INVALID_ARGUMENT" },
  );

  // 3. Symlink target & internal symlink segment -> INVALID_ARGUMENT
  const symlinkFake = createFakeCgroupFs({
    dirs: ["/sys/fs/cgroup/linkdir/delegated"],
    symlinks: {
      "/sys/fs/cgroup/direct-link": "/sys/fs/cgroup/real",
      "/sys/fs/cgroup/linkdir": "/sys/fs/cgroup/real",
    },
  });
  await assert.rejects(
    assertCgroupRoot("/sys/fs/cgroup/direct-link", [], symlinkFake.deps()),
    { code: "INVALID_ARGUMENT" },
  );
  await assert.rejects(
    assertCgroupRoot("/sys/fs/cgroup/linkdir/delegated", [], symlinkFake.deps()),
    { code: "INVALID_ARGUMENT" },
  );

  // 4. Missing dir, non-cgroup2 (/tmp), bare mountPoint root -> CGROUP_UNAVAILABLE
  await assert.rejects(
    assertCgroupRoot("/sys/fs/cgroup/missing", [], fake.deps()),
    { code: "CGROUP_UNAVAILABLE" },
  );
  await assert.rejects(
    assertCgroupRoot("/tmp/not-cgroup", [], fake.deps()),
    { code: "CGROUP_UNAVAILABLE" },
  );
  await assert.rejects(
    assertCgroupRoot("/sys/fs/cgroup", [], fake.deps()),
    { code: "CGROUP_UNAVAILABLE" },
  );

  // 5. threaded / domain invalid -> CGROUP_UNAVAILABLE and cleans up probe
  for (const badType of ["threaded", "domain invalid", "domain threaded"]) {
    const typeFake = createFakeCgroupFs({
      dirs: ["/sys/fs/cgroup/user.slice", "/sys/fs/cgroup/user.slice/delegated"],
      cgroupType: badType,
    });
    await assert.rejects(
      assertCgroupRoot("/sys/fs/cgroup/user.slice/delegated", [], typeFake.deps()),
      { code: "CGROUP_UNAVAILABLE" },
    );
    const leftovers = [...typeFake.dirs.keys()].filter((d) => basename(d).startsWith(".pm-probe-"));
    assert.deepEqual(leftovers, []);
  }

  // 6. Non-root LCA rule: read-only selfCgroup leaf is allowed if LCA & probe are writable; unwritable LCA rejects
  const lcaOk = createFakeCgroupFs({
    dirs: [
      "/sys/fs/cgroup/user.slice",
      "/sys/fs/cgroup/user.slice/session.scope",
      "/sys/fs/cgroup/user.slice/delegated",
    ],
    selfCoord: "/user.slice/session.scope",
    unwritable: ["/sys/fs/cgroup/user.slice/session.scope/cgroup.procs"],
  });
  const okInfo = await assertCgroupRoot("/sys/fs/cgroup/user.slice/delegated", [], lcaOk.deps());
  assert.equal(okInfo.rootCoord, "/user.slice/delegated");
  assert.equal(okInfo.mountRoot, "/");
  assert.equal(
    [...lcaOk.dirs.keys()].filter((d) => basename(d).startsWith(".pm-probe-")).length,
    0,
  );

  const lcaBlocked = createFakeCgroupFs({
    dirs: [
      "/sys/fs/cgroup/user.slice",
      "/sys/fs/cgroup/user.slice/session.scope",
      "/sys/fs/cgroup/user.slice/delegated",
    ],
    selfCoord: "/user.slice/session.scope",
    unwritable: ["/sys/fs/cgroup/user.slice/cgroup.procs"],
  });
  await assert.rejects(
    assertCgroupRoot("/sys/fs/cgroup/user.slice/delegated", [], lcaBlocked.deps()),
    { code: "CGROUP_UNAVAILABLE" },
  );
  assert.equal(
    [...lcaBlocked.dirs.keys()].filter((d) => basename(d).startsWith(".pm-probe-")).length,
    0,
  );

  // 7. Non-"/" mountRoot bind-mount with octal space escape (\040) maps exact unified coord
  const bindFake = createFakeCgroupFs({
    mountPoint: "/mnt/cg root",
    mountRoot: "/delegated/sub",
    dirs: ["/mnt/cg root/work"],
    selfCoord: "/delegated/sub/session",
  });
  const bindInfo = await assertCgroupRoot("/mnt/cg root/work", [], bindFake.deps());
  assert.equal(bindInfo.mountRoot, "/delegated/sub");
  assert.equal(bindInfo.mountPoint, "/mnt/cg root");
  assert.equal(bindInfo.rootCoord, "/delegated/sub/work");

  // 8. Live probe freeze failure cleans up probe dir & unfreezes before exit
  const probeFreezeFail = createFakeCgroupFs({
    dirs: ["/sys/fs/cgroup/user.slice", "/sys/fs/cgroup/user.slice/delegated"],
    hooks: {
      writeFileSync(full, val, state) {
        if (basename(full) === "cgroup.freeze" && val.trim() === "1") {
          const meta = state.dirs.get(dirname(full));
          if (meta) {
            meta.freezeVal = "1";
            meta.frozen = 0; // never transitions to frozen 1
          }
          return true;
        }
        return false;
      },
    },
  });
  await assert.rejects(
    assertCgroupRoot("/sys/fs/cgroup/user.slice/delegated", [], probeFreezeFail.deps()),
    { code: "CGROUP_UNAVAILABLE" },
  );
  assert.equal(
    [...probeFreezeFail.dirs.keys()].filter((d) => basename(d).startsWith(".pm-probe-")).length,
    0,
  );
});

test("freezeTaskCgroup, unfreezeTaskCgroup, terminateTaskCgroup, and removeTaskCgroup handle full fault matrix", async () => {
  const fake = createFakeCgroupFs({
    dirs: ["/sys/fs/cgroup/user.slice", "/sys/fs/cgroup/user.slice/delegated"],
    procs: {
      1001: { startTime: "777", state: "S", coord: "/user.slice/session.scope" },
    },
  });
  const info = await assertCgroupRoot("/sys/fs/cgroup/user.slice/delegated", [], fake.deps());
  const handle = createTaskCgroup(info, "Task / Name!", fake.deps());
  assert.equal(handle.kind, "cgroup");
  assert.equal(handle.hasKill, true);
  assert.match(basename(handle.dir), /^pm-task-task-name-[0-9a-f]{16}$/);

  // Empty cgroup cannot pause
  await assert.rejects(freezeTaskCgroup(handle, { deps: fake.deps() }), {
    code: "CANNOT_PAUSE",
  });

  // Enroll & verify coord
  enrollProcessInCgroup(handle, 1001, fake.deps());
  assert.equal(fake.procs.get(1001).coord, handle.coord);

  // Normal freeze & unfreeze
  await freezeTaskCgroup(handle, { deps: fake.deps(), timeoutMs: 100, pollMs: 10 });
  assert.equal(fake.dirs.get(handle.dir).frozen, 1);
  await unfreezeTaskCgroup(handle, { deps: fake.deps(), timeoutMs: 100, pollMs: 10 });
  assert.equal(fake.dirs.get(handle.dir).frozen, 0);

  // Freeze timeout -> rollback succeeds -> CANNOT_PAUSE without unresumed
  const rollbackOk = createFakeCgroupFs({
    dirs: [
      { path: "/sys/fs/cgroup/d/t1", pids: [2001] },
    ],
    procs: { 2001: { startTime: "200", state: "S", coord: "/d/t1" } },
    hooks: {
      writeFileSync(full, val, state) {
        if (basename(full) === "cgroup.freeze" && val.trim() === "1") {
          const meta = state.dirs.get(dirname(full));
          meta.freezeVal = "1";
          meta.frozen = 0; // stays unfrozen -> times out
          return true;
        }
        return false;
      },
    },
  });
  await assert.rejects(
    freezeTaskCgroup(
      { kind: "cgroup", dir: "/sys/fs/cgroup/d/t1", rootDir: "/sys/fs/cgroup/d", coord: "/d/t1", hasKill: true },
      { deps: rollbackOk.deps(), timeoutMs: 40, pollMs: 10 },
    ),
    (err) => err.code === "CANNOT_PAUSE" && err.unresumed === undefined,
  );
  assert.equal(rollbackOk.dirs.get("/sys/fs/cgroup/d/t1").freezeVal, "0");

  // Freeze timeout -> rollback ALSO fails -> attaches unresumed & unresumedHandle (excluding zombies)
  const rollbackFail = createFakeCgroupFs({
    dirs: [{ path: "/sys/fs/cgroup/d/t2", pids: [3001, 3002] }],
    procs: {
      3001: { startTime: "301", state: "S", coord: "/d/t2" },
      3002: { startTime: "302", state: "Z", coord: "/d/t2" },
    },
    hooks: {
      writeFileSync(full, val, state) {
        if (basename(full) === "cgroup.freeze") {
          const meta = state.dirs.get(dirname(full));
          if (val.trim() === "1") {
            meta.freezeVal = "1";
            meta.frozen = 0;
            return true;
          }
          // Rollback write "0" fails EACCES
          const err = new Error("EACCES");
          err.code = "EACCES";
          throw err;
        }
        return false;
      },
    },
  });
  const t2Handle = {
    kind: "cgroup",
    dir: "/sys/fs/cgroup/d/t2",
    rootDir: "/sys/fs/cgroup/d",
    coord: "/d/t2",
    hasKill: true,
  };
  await assert.rejects(
    freezeTaskCgroup(t2Handle, { deps: rollbackFail.deps(), timeoutMs: 40, pollMs: 10 }),
    (err) => {
      assert.equal(err.code, "CANNOT_PAUSE");
      assert.deepEqual(err.unresumed, [{ pid: 3001, startTime: "301" }]);
      assert.equal(err.unresumedHandle, t2Handle);
      return true;
    },
  );

  // Unfreeze failure attaches unresumed & unresumedHandle; ENOENT is idempotent
  await assert.rejects(
    unfreezeTaskCgroup(t2Handle, { deps: rollbackFail.deps(), timeoutMs: 40, pollMs: 10 }),
    (err) => err.code === "CANNOT_PAUSE" && err.unresumed.length === 1 && err.unresumedHandle === t2Handle,
  );
  const removedResult = await unfreezeTaskCgroup(
    { kind: "cgroup", dir: "/sys/fs/cgroup/d/gone", rootDir: "/sys/fs/cgroup/d", coord: "/d/gone", hasKill: true },
    { deps: fake.deps() },
  );
  assert.equal(removedResult.dir, "/sys/fs/cgroup/d/gone");

  // terminateTaskCgroup: identity + coord re-verification skips migrated/reused PIDs, falls back to SIGKILL when no cgroup.kill, removes nested sub-cgroups bottom-up
  let statReadCount4001 = 0;
  const termFake = createFakeCgroupFs({
    hasKill: false,
    exitOnSigterm: false,
    dirs: [
      { path: "/sys/fs/cgroup/d/t3", pids: [4001, 4002], hasKill: false, frozen: 1, freezeVal: "1" },
      { path: "/sys/fs/cgroup/d/t3/child", pids: [4003], hasKill: false },
    ],
    symlinks: { "/sys/fs/cgroup/d/t3/link": "/sys/fs/cgroup/d" },
    procs: {
      4001: { startTime: "401", state: "S", coord: "/d/t3" }, // startTime mutates before kill -> skipped
      4002: { startTime: "402", state: "S", coord: "/other/outside" }, // outside coord -> skipped
      4003: { startTime: "403", state: "S", coord: "/d/t3/child" }, // genuine member -> SIGTERM then SIGKILL
    },
    hooks: {
      readFileSync(full) {
        if (full === "/proc/4001/stat") {
          statReadCount4001 += 1;
          const st = statReadCount4001 % 2 === 1 ? "401" : "999";
          return `4001 (node) S ${Array(18).fill("0").join(" ")} ${st}\n`;
        }
        return undefined;
      },
      kill(pid, signal, state) {
        if (pid === 4003 && signal === "SIGKILL") {
          // Clear 4003 and also clear the escaped/reused entries from cgroup.procs so populated reaches 0
          state.dirs.get("/sys/fs/cgroup/d/t3").pids.clear();
          state.dirs.get("/sys/fs/cgroup/d/t3/child").pids.clear();
          state.procs.delete(4003);
          return true;
        }
        return false;
      },
    },
  });
  const t3Handle = {
    kind: "cgroup",
    dir: "/sys/fs/cgroup/d/t3",
    rootDir: "/sys/fs/cgroup/d",
    coord: "/d/t3",
    hasKill: false,
  };
  await terminateTaskCgroup(t3Handle, { deps: termFake.deps(), killGraceMs: 20, pollMs: 10 });
  assert.equal(termFake.killedSignals.some((s) => s.pid === 4001), false);
  assert.equal(termFake.killedSignals.some((s) => s.pid === 4002), false);
  assert.equal(termFake.killedSignals.some((s) => s.pid === 4003 && s.signal === "SIGTERM"), true);
  assert.equal(termFake.killedSignals.some((s) => s.pid === 4003 && s.signal === "SIGKILL"), true);
  assert.equal(termFake.dirs.has("/sys/fs/cgroup/d/t3"), false);
  assert.equal(termFake.dirs.has("/sys/fs/cgroup/d/t3/child"), false);
});

test("CLI run, jobs, and queue reject invalid or unavailable --cgroup-root BEFORE creating any files or directories", { skip: CGROUP_LINUX_SKIP }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "pm-cgroup-cli-"));
  try {
    // run/jobs without --control-dir -> INVALID_ARGUMENT
    const outFile = join(scratch, "run-out.txt");
    await assert.rejects(
      runCli(["run", "--cwd", scratch, "--out", outFile, "--cgroup-root", "/cg", "--", "true"]),
      (error) => error?.code === "INVALID_ARGUMENT" && error.message === "--cgroup-root requires --control-dir",
    );
    assert.equal(existsSync(outFile), false);

    const jobsFile = join(scratch, "jobs.json");
    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [{ name: "a", cwd: scratch, command: [process.execPath, "-e", "process.exit(0)"] }],
      }),
    );
    const outDir = join(scratch, "jobs-out");
    await assert.rejects(
      runCli(["jobs", "--file", jobsFile, "--out-dir", outDir, "--cgroup-root", "/cg"]),
      (error) => error?.code === "INVALID_ARGUMENT" && error.message === "--cgroup-root requires --control-dir",
    );
    assert.equal(existsSync(outDir), false);

    // run --out overlap -> INVALID_ARGUMENT before creating controlDir or outFile
    const ctrlDir = join(scratch, "ctrl");
    await assert.rejects(
      runCli([
        "run",
        "--cwd",
        join(scratch, "work"),
        "--out",
        outFile,
        "--control-dir",
        ctrlDir,
        "--cgroup-root",
        outFile,
        "--",
        "true",
      ]),
      { code: "INVALID_ARGUMENT" },
    );
    assert.equal(existsSync(ctrlDir), false);
    assert.equal(existsSync(outFile), false);

    // run/jobs/queue with non-cgroup2 path (/tmp/...) -> CGROUP_UNAVAILABLE before creating controlDir/outDir/queueDir
    const notCg = join(scratch, "not-cg");
    mkdirSync(notCg);
    await assert.rejects(
      runCli([
        "run",
        "--cwd",
        scratch,
        "--out",
        outFile,
        "--control-dir",
        ctrlDir,
        "--cgroup-root",
        notCg,
        "--",
        "true",
      ]),
      { code: "INVALID_ARGUMENT" }, // overlaps scratch (cwd)
    );
    const sepWork = join(scratch, "work-sep");
    mkdirSync(sepWork);
    await assert.rejects(
      runCli([
        "run",
        "--cwd",
        sepWork,
        "--out",
        outFile,
        "--control-dir",
        ctrlDir,
        "--cgroup-root",
        notCg,
        "--",
        "true",
      ]),
      { code: "CGROUP_UNAVAILABLE" },
    );
    assert.equal(existsSync(ctrlDir), false);
    assert.equal(existsSync(outFile), false);

    // jobs with --control-dir + non-cgroup2 -> CGROUP_UNAVAILABLE before creating outDir/ctrlDir
    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [{ name: "a", cwd: sepWork, command: [process.execPath, "-e", "process.exit(0)"] }],
      }),
    );
    await assert.rejects(
      runCli([
        "jobs",
        "--file",
        jobsFile,
        "--out-dir",
        outDir,
        "--control-dir",
        ctrlDir,
        "--cgroup-root",
        notCg,
      ]),
      { code: "CGROUP_UNAVAILABLE" },
    );
    assert.equal(existsSync(outDir), false);
    assert.equal(existsSync(ctrlDir), false);

    // queue start with non-cgroup2 -> CGROUP_UNAVAILABLE before creating queueDir
    const qDir = join(scratch, "q1");
    await assert.rejects(
      runCli(["queue", "start", "--dir", qDir, "--file", jobsFile, "--cgroup-root", notCg]),
      { code: "CGROUP_UNAVAILABLE" },
    );
    assert.equal(existsSync(qDir), false);

    // queue start without --file when existing state.json job cwd overlaps --cgroup-root -> INVALID_ARGUMENT
    const qExisting = join(scratch, "q-existing");
    await runQueue({
      dir: qExisting,
      jobs: [{ name: "done1", cwd: sepWork, command: [process.execPath, "-e", "process.exit(0)"] }],
      exitWhenIdle: true,
    });
    await assert.rejects(
      runCli(["queue", "start", "--dir", qExisting, "--cgroup-root", join(sepWork, "nested")]),
      { code: "INVALID_ARGUMENT" },
    );

    // symlink --cgroup-root -> INVALID_ARGUMENT
    const linkCg = join(scratch, "link-cg");
    symlinkSync(notCg, linkCg);
    await assert.rejects(
      runCli(["queue", "start", "--dir", qDir, "--cgroup-root", linkCg]),
      { code: "INVALID_ARGUMENT" },
    );
    assert.equal(existsSync(qDir), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("help advertises cgroup strict mode without adding pause words to run/jobs lines", async () => {
  const { result } = await runCli(["--help"]);
  for (const line of [...result.commands.run, result.commands.jobs]) {
    assert.match(line, /\[--control-dir DIR\] \[--cgroup-root DIR\]/);
    assert.doesNotMatch(line, /hold|resume|pause/);
  }
  assert.match(result.commands.queue[0], /\[--cgroup-root DIR\]/);
});

test("real Linux delegated cgroup v2 E2E: run, jobs, queue with setsid() daemon, Gate Shim, timeout, live add overlap, and runner SIGKILL recovery", {
  skip: process.platform !== "linux" ? "Linux only" : false,
}, async (t) => {
  const cgroupRoot = getRealDelegatedCgroupRoot();
  if (!cgroupRoot) {
    t.skip("no writable delegated cgroup v2 directory; set PM_CGROUP_TEST_ROOT");
    return;
  }

  const scratch = mkdtempSync(join(tmpdir(), "pm-cgroup-e2e-"));
  const work = join(scratch, "work");
  mkdirSync(work);
  try {
    // Verify preflight succeeds and leaves zero probe directories
    const info = await assertCgroupRoot(cgroupRoot, [scratch]);
    assert.equal(
      readdirSync(cgroupRoot).filter((name) => name.startsWith(".pm-probe-")).length,
      0,
    );

    // 1. Gate Shim: SPAWN_ERROR -> spawn_failed (not CGROUP_UNAVAILABLE) & early abort -> stopped
    const missingResult = await runWorker(
      { cwd: work, command: ["/nonexistent-pm-cgroup-binary-xyz"], timeoutSeconds: 5 },
      { cgroupRoot },
    );
    assert.equal(missingResult.ok, false);
    assert.equal(missingResult.reason, "spawn_failed");

    const ac = new AbortController();
    const abortPromise = runWorker(
      { cwd: work, command: [process.execPath, "-e", "setTimeout(()=>{}, 5000)"], timeoutSeconds: 5 },
      { cgroupRoot, signal: ac.signal },
    );
    ac.abort();
    const abortResult = await abortPromise;
    assert.equal(abortResult.ok, false);
    assert.equal(abortResult.reason, "stopped");

    // 2. run --control-dir --cgroup-root: Gate Shim enrollment before first instruction + setsid() daemon freeze/thaw + pause excludes timeout + timeout kills setsid() daemon
    const beatFile = join(scratch, "run-daemon.beat");
    const pidFile = join(scratch, "run-daemon.pid");
    const cgFile = join(scratch, "run-task.cg");
    const ctrlRun = join(scratch, "ctrl-run");
    const runOut = join(scratch, "run-out.txt");

    // Parent verifies /proc/self/cgroup at startup, spawns setsid() detached daemon writing heartbeats, then sleeps
    const setsidScript = `
      import { spawn } from "node:child_process";
      import { readFileSync, writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(cgFile)}, readFileSync("/proc/self/cgroup", "utf8"));
      const daemon = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(`
        import { appendFileSync, writeFileSync } from "node:fs";
        writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        setInterval(() => { appendFileSync(${JSON.stringify(beatFile)}, "b\\n"); }, 35);
      `)}], { detached: true, stdio: "ignore" });
      daemon.unref();
      setInterval(() => {}, 1000);
    `;
    const runPromise = runControlledWorker(
      {
        cwd: work,
        command: [process.execPath, "--input-type=module", "-e", setsidScript],
        timeoutSeconds: 2,
      },
      { logFile: runOut, killGraceMs: 500 },
      { controlDir: ctrlRun, cgroupRoot },
    );

    await waitForCondition(() => existsSync(pidFile) && existsSync(beatFile) && readFileSync(beatFile, "utf8").length >= 4);
    const taskCgText = readFileSync(cgFile, "utf8").trim();
    assert.match(taskCgText, /^0::.*\/pm-task-/);
    // Runner (this process) must NOT be inside the task cgroup
    assert.notEqual(readFileSync("/proc/self/cgroup", "utf8").trim(), taskCgText);
    const daemonPid = Number(readFileSync(pidFile, "utf8").trim());

    // Pause for 2.3s (> timeoutSeconds=2s) -> must NOT time out while paused, and setsid() daemon must freeze!
    const holdRes = await holdControlledJob(ctrlRun);
    assert.equal(holdRes.action, "hold");
    const statusPaused = controlStatus(ctrlRun);
    assert.equal(statusPaused.jobs[0].state, "running");
    assert.equal(typeof statusPaused.jobs[0].pausedAt, "string");

    await sleep(120);
    const beatsWhilePausedStart = readFileSync(beatFile, "utf8").length;
    await sleep(2200);
    const beatsWhilePausedEnd = readFileSync(beatFile, "utf8").length;
    assert.equal(beatsWhilePausedEnd, beatsWhilePausedStart, "setsid() detached daemon must stay frozen during hold");

    // Resume -> daemon resumes writing heartbeats, then task hits remaining timeoutSeconds and kills BOTH parent & setsid() daemon
    const resumeRes = await resumeControlledJob(ctrlRun);
    assert.equal(resumeRes.action, "resume");
    await waitForCondition(() => readFileSync(beatFile, "utf8").length > beatsWhilePausedEnd + 2, 2000);

    const runOutcome = await runPromise;
    assert.equal(runOutcome.ok, false);
    assert.equal(runOutcome.reason, "timeout");
    // Verify setsid() daemon is dead (ESRCH)
    assert.throws(() => process.kill(daemonPid, 0), { code: "ESRCH" });

    // 3. jobs --control-dir --cgroup-root: pausing job A + setsid() daemon does not freeze concurrent job B
    const ctrlJobs = join(scratch, "ctrl-jobs");
    const jobsOut = join(scratch, "jobs-out");
    const jobABeat = join(scratch, "job-a.beat");
    const jobAPid = join(scratch, "job-a.pid");
    const jobBDone = join(scratch, "job-b.done");
    const jobAScript = `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      const d = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(`
        import { appendFileSync, writeFileSync } from "node:fs";
        writeFileSync(${JSON.stringify(jobAPid)}, String(process.pid));
        setInterval(() => { appendFileSync(${JSON.stringify(jobABeat)}, "a\\n"); }, 35);
      `)}], { detached: true, stdio: "ignore" });
      d.unref();
      setInterval(() => {}, 1000);
    `;
    const jobBScript = `
      import { writeFileSync } from "node:fs";
      setTimeout(() => { writeFileSync(${JSON.stringify(jobBDone)}, "ok"); process.exit(0); }, 250);
    `;
    const jobsAc = new AbortController();
    const jobsPromise = runJobs(
      {
        jobs: [
          { name: "job-a", cwd: work, command: [process.execPath, "--input-type=module", "-e", jobAScript], timeoutSeconds: 30 },
          { name: "job-b", cwd: work, command: [process.execPath, "--input-type=module", "-e", jobBScript], timeoutSeconds: 30 },
        ],
      },
      { outDir: jobsOut, concurrency: 2, controlDir: ctrlJobs, cgroupRoot, signal: jobsAc.signal },
    );
    await waitForCondition(() => existsSync(jobAPid) && existsSync(jobABeat) && readFileSync(jobABeat, "utf8").length >= 4);
    const jobADaemonPid = Number(readFileSync(jobAPid, "utf8").trim());
    await holdControlledJob(ctrlJobs, { job: "job-a" });
    await sleep(100);
    const aStart = readFileSync(jobABeat, "utf8").length;
    await waitForCondition(() => existsSync(jobBDone), 4000);
    assert.equal(readFileSync(jobABeat, "utf8").length, aStart, "jobA setsid() daemon stayed frozen while jobB completed");
    jobsAc.abort();
    await jobsPromise;
    assert.throws(() => process.kill(jobADaemonPid, 0), { code: "ESRCH" });

    // 4. queue start --dir --cgroup-root: freeze/thaw setsid() daemon + reject overlapping live queue add
    const qDir = join(scratch, "q-e2e");
    const qBeat = join(scratch, "q.beat");
    const qPid = join(scratch, "q.pid");
    const qScript = `
      import { spawn } from "node:child_process";
      const d = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(`
        import { appendFileSync, writeFileSync } from "node:fs";
        writeFileSync(${JSON.stringify(qPid)}, String(process.pid));
        setInterval(() => { appendFileSync(${JSON.stringify(qBeat)}, "q\\n"); }, 35);
      `)}], { detached: true, stdio: "ignore" });
      d.unref();
      setInterval(() => {}, 1000);
    `;
    const qAc = new AbortController();
    const qPromise = runQueue({
      dir: qDir,
      jobs: {
        jobs: [{ name: "qtask", cwd: work, command: [process.execPath, "--input-type=module", "-e", qScript], timeoutSeconds: 3 }],
      },
      cgroupRoot,
      signal: qAc.signal,
    });
    await waitForCondition(() => existsSync(qPid) && existsSync(qBeat) && readFileSync(qBeat, "utf8").length >= 4);
    const qDaemonPid = Number(readFileSync(qPid, "utf8").trim());

    // Live queue add overlapping cgroupRoot must be rejected with INVALID_ARGUMENT
    await assert.rejects(
      addQueueJobs(
        qDir,
        { jobs: [{ name: "overlap", cwd: cgroupRoot, command: [process.execPath, "-e", "process.exit(0)"] }] },
        { baseDir: scratch },
      ),
      { code: "INVALID_ARGUMENT" },
    );

    await runCli(["queue", "hold", "--dir", qDir, "--job", "qtask"]);
    await sleep(100);
    const qStart = readFileSync(qBeat, "utf8").length;
    await sleep(300);
    assert.equal(readFileSync(qBeat, "utf8").length, qStart, "queue setsid() daemon frozen");
    await runCli(["queue", "resume", "--dir", qDir, "--job", "qtask"]);
    await waitForCondition(() => readFileSync(qBeat, "utf8").length > qStart + 2, 2000);
    qAc.abort();
    await qPromise;
    assert.throws(() => process.kill(qDaemonPid, 0), { code: "ESRCH" });

    // 5. Runner SIGKILL while paused -> hosted worker outside taskCgroup auto-unfreezes (does NOT kill) so task completes
    const sigkillCtrl = join(scratch, "ctrl-sigkill");
    const sigkillOut = join(scratch, "sigkill-out.txt");
    const sigkillReady = join(scratch, "sigkill.ready");
    const sigkillDone = join(scratch, "sigkill.done");
    const sigkillScript = `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(sigkillReady)}, "ready");
      setTimeout(() => { writeFileSync(${JSON.stringify(sigkillDone)}, "done"); process.exit(0); }, 600);
    `;
    const runnerProc = spawn(
      process.execPath,
      [
        CLI_PATH,
        "run",
        "--cwd",
        work,
        "--out",
        sigkillOut,
        "--control-dir",
        sigkillCtrl,
        "--cgroup-root",
        cgroupRoot,
        "--timeout",
        "15",
        "--",
        process.execPath,
        "--input-type=module",
        "-e",
        sigkillScript,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await waitForCondition(() => existsSync(sigkillReady), 6000);
    await holdControlledJob(sigkillCtrl);
    await sleep(100);
    // SIGKILL the runner process directly
    runnerProc.kill("SIGKILL");
    await new Promise((done) => runnerProc.once("exit", done));
    // Hosted worker outside cgroup must auto-thaw and let task complete cleanly
    await waitForCondition(() => existsSync(sigkillDone), 6000);
    assert.equal(readFileSync(sigkillDone, "utf8"), "done");

    // Verify no leaked pm-task-* directories remain under cgroupRoot
    await waitForCondition(
      () => readdirSync(cgroupRoot).filter((name) => name.startsWith("pm-task-") || name.startsWith(".pm-probe-")).length === 0,
      4000,
    );

    // 6. C2-R1-04: NODE_OPTIONS in host env must NOT execute inside probe or Gate Shim
    const hookMarker = join(scratch, "r1-04-hook.ran");
    const hookScript = join(scratch, "r1-04-hook.cjs");
    writeFileSync(hookScript, `require("node:fs").writeFileSync(${JSON.stringify(hookMarker)}, "ran");`);
    const prevNodeOpts = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--require ${hookScript}`;
    try {
      await assertCgroupRoot(cgroupRoot, [scratch]);
      assert.equal(existsSync(hookMarker), false, "probe must not inherit NODE_OPTIONS");
      // Also run a non-Node command (e.g., /bin/true or env check) via Gate Shim -> Gate Shim must NOT run NODE_OPTIONS!
      const gateCleanRes = await runWorker(
        { cwd: work, command: ["/usr/bin/env", "true"], timeoutSeconds: 10 },
        { cgroupRoot },
      );
      assert.equal(gateCleanRes.ok, true);
      assert.equal(existsSync(hookMarker), false, "Gate Shim must not inherit NODE_OPTIONS");
    } finally {
      if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = prevNodeOpts;
    }

    // 7. C2-R1-05: relative --cgroup-root resolves against caller cwd, not task.cwd
    const relCg = relative(process.cwd(), cgroupRoot);
    const relCtrl = join(scratch, "ctrl-rel");
    const relOut = join(scratch, "rel-out.txt");
    const relRes = await runControlledWorker(
      { cwd: work, command: [process.execPath, "-e", "process.stdout.write('rel-ok')"], timeoutSeconds: 10 },
      { logFile: relOut },
      { controlDir: relCtrl, cgroupRoot: relCg },
    );
    assert.equal(relRes.ok, true, `relative cgroupRoot failed: ${relRes.reason} ${relRes.stderr}`);
    assert.equal(relRes.text, "rel-ok");

    // 8. C2-R1-07: legal 100KB prompt argv passes through Gate Shim without E2BIG
    const bigArg = "a".repeat(100_000);
    const bigRes = await runWorker(
      { cwd: work, command: [process.execPath, "-e", "process.stdout.write(String(process.argv[1].length))", bigArg], timeoutSeconds: 10 },
      { cgroupRoot },
    );
    assert.equal(bigRes.ok, true, `100KB argv failed: ${bigRes.reason} ${bigRes.stderr}`);
    assert.equal(bigRes.text, "100000");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("R1 regression tests: C2-R1-02 EPERM SIGTERM still runs cgroup.kill, C2-R1-03 empty unresumed recovery, C2-R1-08 probe rmdir failure, C2-R1-09 omitted cgroupRoot key", async () => {
  // C2-R1-02: EPERM on SIGTERM must NOT skip cgroup.kill = "1"
  let cgroupKillWritten = false;
  const epermFake = createFakeCgroupFs({
    hasKill: true,
    dirs: [{ path: "/sys/fs/cgroup/d/t-eperm", pids: [5001], hasKill: true }],
    procs: { 5001: { startTime: "501", state: "S", coord: "/d/t-eperm" } },
    hooks: {
      kill(pid, signal) {
        if (signal === "SIGTERM") {
          const err = new Error("EPERM");
          err.code = "EPERM";
          throw err;
        }
        return false;
      },
      writeFileSync(full, val, state) {
        if (basename(full) === "cgroup.kill" && val.trim() === "1") {
          cgroupKillWritten = true;
          state.dirs.get("/sys/fs/cgroup/d/t-eperm").pids.clear();
          state.procs.delete(5001);
          return true;
        }
        return false;
      },
    },
  });
  const epermHandle = {
    kind: "cgroup",
    dir: "/sys/fs/cgroup/d/t-eperm",
    rootDir: "/sys/fs/cgroup/d",
    coord: "/d/t-eperm",
    hasKill: true,
  };
  await terminateTaskCgroup(epermHandle, { deps: epermFake.deps(), killGraceMs: 20, pollMs: 10 });
  assert.equal(cgroupKillWritten, true, "cgroup.kill must still execute after SIGTERM EPERM");
  assert.equal(epermFake.dirs.has("/sys/fs/cgroup/d/t-eperm"), false);

  // C2-R1-03: freeze+rollback failure with empty unresumed[] + unresumedHandle must still register retryable recovery
  const scratch = mkdtempSync(join(tmpdir(), "pm-r1-03-"));
  try {
    const ctrlDir = join(scratch, "ctrl");
    const controller = createRunController({
      controlDir: ctrlDir,
      mode: "run",
      jobNames: ["run"],
    });
    let resumeCalls = 0;
    try {
      controller.markJobRunning("run");
      controller.setControl("run", {
        async pause() {
          const err = new Error("cgroup could not be frozen and resumed");
          err.code = "CANNOT_PAUSE";
          err.unresumed = [];
          err.unresumedHandle = { kind: "cgroup", dir: "/sys/fs/cgroup/d/t" };
          err.unresumedNeedsRecovery = true;
          throw err;
        },
        async resume() {
          resumeCalls += 1;
        },
        async stop() {},
      });
      await assert.rejects(holdControlledJob(ctrlDir), { code: "CANNOT_PAUSE" });
      const snapAfterFail = controlStatus(ctrlDir);
      assert.equal(Object.hasOwn(snapAfterFail.jobs[0], "pausedAt"), false);
      assert.ok(snapAfterFail.warnings.length > 0, "warning must be recorded even when PID enumeration failed");
      const retryRes = await resumeControlledJob(ctrlDir);
      assert.equal(retryRes.action, "resume");
      assert.equal(resumeCalls, 1);
    } finally {
      controller.finalize();
    }

    // C2-R1-08: probe rmdirSync failure must reject assertCgroupRoot with CGROUP_UNAVAILABLE
    const rmdirFailFake = createFakeCgroupFs({
      dirs: ["/sys/fs/cgroup/user.slice", "/sys/fs/cgroup/user.slice/delegated"],
      hooks: {
        rmdirSync(full) {
          if (basename(full).startsWith(".pm-probe-")) {
            const err = new Error("EACCES: cannot remove probe");
            err.code = "EACCES";
            throw err;
          }
        },
      },
    });
    await assert.rejects(
      assertCgroupRoot("/sys/fs/cgroup/user.slice/delegated", [], rmdirFailFake.deps()),
      (err) => err?.code === "CGROUP_UNAVAILABLE" && err.message.includes(".pm-probe-"),
    );

    // C2-R1-09: runJobs (uncontrolled & controlled) & runQueue omit cgroupRoot key when cgroupRoot is omitted/null
    const work = join(scratch, "work");
    mkdirSync(work);
    const seenJobOpts = [];
    await runJobs(
      { jobs: [{ name: "a", cwd: work, command: [process.execPath, "-e", "process.exit(0)"] }] },
      { outDir: join(scratch, "j-out") },
      {
        async runWorker(_task, opts) {
          seenJobOpts.push(opts);
          return { ok: true, reason: null, text: "ok", stderr: "", exitCode: 0, signal: null, durationMs: 1, stdoutBytes: 2, stdoutTruncated: false, model: null, turns: 0, usage: null };
        },
      },
    );
    assert.equal(Object.hasOwn(seenJobOpts[0], "cgroupRoot"), false, "runJobs without cgroupRoot must not inject cgroupRoot key");

    const seenControlledJobOpts = [];
    await runJobs(
      { jobs: [{ name: "a", cwd: work, command: [process.execPath, "-e", "process.exit(0)"] }] },
      { outDir: join(scratch, "j-ctrl-out"), controlDir: join(scratch, "j-ctrl-dir") },
      {
        async runWorker(_task, opts) {
          seenControlledJobOpts.push(opts);
          return { ok: true, reason: null, text: "ok", stderr: "", exitCode: 0, signal: null, durationMs: 1, stdoutBytes: 2, stdoutTruncated: false, model: null, turns: 0, usage: null };
        },
      },
    );
    assert.equal(Object.hasOwn(seenControlledJobOpts[0], "cgroupRoot"), false, "runControlledJobs without cgroupRoot must not inject cgroupRoot key");

    const seenQueueOpts = [];
    await runQueue(
      {
        dir: join(scratch, "q-out"),
        jobs: { jobs: [{ name: "q1", cwd: work, command: [process.execPath, "-e", "process.exit(0)"] }] },
        exitWhenIdle: true,
      },
      {
        async runWorker(_task, opts) {
          seenQueueOpts.push(opts);
          return { ok: true, reason: null, text: "ok", stderr: "", exitCode: 0, signal: null, durationMs: 1, stdoutBytes: 2, stdoutTruncated: false, model: null, turns: 0, usage: null };
        },
      },
    );
    assert.equal(Object.hasOwn(seenQueueOpts[0], "cgroupRoot"), false, "runQueue without cgroupRoot must not inject cgroupRoot key");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("R2 regression tests: C2-R2-01 per-member EACCES still terminates sibling without cgroup.kill, C2-R2-02 probe failure + rmdir failure reports leftover probeDir", async () => {
  // C2-R2-01: member 6001 /proc/6001/stat throws EACCES, member 6002 is valid, hasKill: false -> 6002 must STILL receive SIGTERM and SIGKILL
  const r2MemberFake = createFakeCgroupFs({
    hasKill: false,
    exitOnSigterm: false,
    dirs: [{ path: "/sys/fs/cgroup/d/t-r2", pids: [6001, 6002], hasKill: false }],
    procs: {
      6001: { startTime: "601", state: "S", coord: "/d/t-r2" },
      6002: { startTime: "602", state: "S", coord: "/d/t-r2" },
    },
    hooks: {
      readFileSync(full) {
        if (full === "/proc/6001/stat") {
          const err = new Error("EACCES: /proc/6001/stat");
          err.code = "EACCES";
          throw err;
        }
        return undefined;
      },
      kill(pid, signal, state) {
        if (pid === 6002 && signal === "SIGKILL") {
          state.dirs.get("/sys/fs/cgroup/d/t-r2").pids.delete(6002);
          state.procs.delete(6002);
          return true;
        }
        return false;
      },
    },
  });
  const r2Handle = {
    kind: "cgroup",
    dir: "/sys/fs/cgroup/d/t-r2",
    rootDir: "/sys/fs/cgroup/d",
    coord: "/d/t-r2",
    hasKill: false,
  };
  await assert.rejects(
    terminateTaskCgroup(r2Handle, { deps: r2MemberFake.deps(), killGraceMs: 20, pollMs: 10 }),
    (err) => err?.code === "EACCES" || err?.code === "TIMEOUT",
  );
  assert.equal(r2MemberFake.killedSignals.some((s) => s.pid === 6002 && s.signal === "SIGTERM"), true, "sibling 6002 must receive SIGTERM despite 6001 EACCES");
  assert.equal(r2MemberFake.killedSignals.some((s) => s.pid === 6002 && s.signal === "SIGKILL"), true, "sibling 6002 must receive SIGKILL despite 6001 EACCES");

  // C2-R2-02: probe fails (cgroupType: "threaded") AND finally rmdirSync also throws EACCES -> must report both original cause and leftover probeDir path
  const r2ProbeFailFake = createFakeCgroupFs({
    dirs: ["/sys/fs/cgroup/user.slice", "/sys/fs/cgroup/user.slice/delegated"],
    cgroupType: "threaded",
    hooks: {
      rmdirSync(full) {
        if (basename(full).startsWith(".pm-probe-")) {
          const err = new Error("EACCES: rmdir blocked");
          err.code = "EACCES";
          throw err;
        }
      },
    },
  });
  await assert.rejects(
    assertCgroupRoot("/sys/fs/cgroup/user.slice/delegated", [], r2ProbeFailFake.deps()),
    (err) =>
      err?.code === "CGROUP_UNAVAILABLE" &&
      err.message.includes("domain") &&
      err.message.includes(".pm-probe-"),
  );
});
