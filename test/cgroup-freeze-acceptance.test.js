process.env.PM_SKILL_USAGE_LOG = "0";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "cgroup v2 is Linux-only");
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import {
  assertCgroupRoot,
  createTaskCgroup,
  enrollProcessInCgroup,
  freezeTaskCgroup,
  unfreezeTaskCgroup,
  terminateTaskCgroup,
  removeTaskCgroup,
} from "../src/cgroup-freeze.js";
import { runWorker } from "../src/headless.js";
import { runJobs } from "../src/headless-jobs.js";
import { run as runCli } from "../src/headless-cli.js";

const CLI = resolve("src/headless-cli.js");
const errorIs = (code, message) => (error) => {
  assert.equal(error?.code, code);
  if (message !== undefined) assert.equal(error.message, message);
  return true;
};
const commandTask = (cwd, command = [process.execPath, "-e", "process.stdout.write('ok')"]) => ({
  command,
  cwd,
  timeoutSeconds: 2,
});

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "pm-cgroup-accept-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function child(pid = 4242) {
  const value = new EventEmitter();
  value.pid = pid;
  value.exitCode = null;
  value.signalCode = null;
  value.kill = () => {
    value.exitCode = 0;
    queueMicrotask(() => value.emit("exit", 0, null));
    return true;
  };
  return value;
}

function statLine(pid, state = "S", startTime = "777") {
  return `${pid} (worker) ${state} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${startTime} 0\n`;
}

async function syntheticRoot(t, options = {}) {
  const base = await temp(t);
  const mountPoint = join(base, options.mountName ?? "cg mount");
  const root = join(mountPoint, "delegated");
  await mkdir(root, { recursive: true });
  for (const dir of [mountPoint, root]) {
    for (const name of ["cgroup.procs", "cgroup.controllers"]) await writeFile(join(dir, name), "");
  }
  const mountRoot = options.mountRoot ?? "/";
  const escapedPoint = mountPoint.replaceAll(" ", "\\040");
  const escapedRoot = mountRoot.replaceAll(" ", "\\040");
  const mountinfo = join(base, "mountinfo");
  await writeFile(mountinfo, `31 22 0:28 ${escapedRoot} ${escapedPoint} rw - cgroup2 cgroup rw\n`);
  const selfCgroup = join(base, "self-cgroup");
  await writeFile(selfCgroup, `0::${options.selfCoord ?? "/self"}\n`);

  const states = new Map();
  const real = fs;
  const mock = { ...real };
  mock.mkdirSync = (path, config) => {
    real.mkdirSync(path, config);
    if (String(path).includes(".pm-probe-") || String(path).includes("pm-task-")) {
      states.set(path, { populated: String(path).includes("pm-task-") ? "1" : "1", frozen: "0" });
      for (const name of ["cgroup.freeze", "cgroup.events", "cgroup.procs", "cgroup.type", "cgroup.kill"]) {
        real.writeFileSync(
          join(path, name),
          name === "cgroup.type"
            ? (options.type ?? "domain")
            : name === "cgroup.procs" && String(path).includes("pm-task-")
              ? "4242\n"
              : "",
        );
      }
    }
  };
  mock.readFileSync = (path, encoding) => {
    const name = String(path);
    const dir = name.endsWith("/cgroup.events") ? name.slice(0, -"/cgroup.events".length) : null;
    if (dir && states.has(dir)) {
      const state = states.get(dir);
      return `populated ${state.populated}\nfrozen ${state.frozen}\n`;
    }
    if (name.startsWith("/proc/") && name.endsWith("/cgroup")) {
      const pid = Number(name.split("/")[2]);
      const probeDir = [...states.keys()].find((entry) => entry.includes(".pm-probe-"));
      const taskDir = [...states.keys()].find((entry) => entry.includes("pm-task-"));
      const dirValue = taskDir ?? probeDir;
      const rel = dirValue ? dirValue.slice(mountPoint.length).replaceAll("\\", "/") : "/self";
      return `0::${mountRoot === "/" ? "" : mountRoot}${rel}\n`;
    }
    if (name.startsWith("/proc/") && name.endsWith("/stat")) {
      const pid = Number(name.split("/")[2]);
      return statLine(pid, options.zombie ? "Z" : "S", options.startTime ?? "777");
    }
    return real.readFileSync(path, encoding);
  };
  mock.writeFileSync = (path, value, encoding) => {
    const name = String(path);
    const dir = name.endsWith("/cgroup.freeze") ? name.slice(0, -"/cgroup.freeze".length) : null;
    if (dir && states.has(dir)) {
      if (options.freezeWriteError) throw Object.assign(new Error("denied"), { code: "EACCES" });
      if (!options.freezeStuck) states.get(dir).frozen = String(value).trim();
    }
    if (name.endsWith("/cgroup.kill") && options.kernelKillClears) states.get(name.slice(0, -"/cgroup.kill".length)).populated = "0";
    return real.writeFileSync(path, value, encoding);
  };
  mock.accessSync = (path, mode) => {
    if (options.denyWritable?.some((part) => String(path).includes(part))) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return real.accessSync(path, mode);
  };
  mock.rmdirSync = (path) => {
    states.delete(path);
    for (const name of ["cgroup.freeze", "cgroup.events", "cgroup.procs", "cgroup.type", "cgroup.kill"]) {
      try { real.unlinkSync(join(path, name)); } catch {}
    }
    return real.rmdirSync(path);
  };
  const spawnProbe = async () => {
    const probe = child(options.probePid ?? 4242);
    const originalKill = probe.kill;
    probe.kill = (...args) => {
      for (const [dir, state] of states) if (dir.includes(".pm-probe-")) state.populated = "0";
      return originalKill(...args);
    };
    return probe;
  };
  return {
    base, mountPoint, root, mountRoot, mountinfo, selfCgroup, fs: mock, states,
    deps: {
      platform: options.platform ?? "linux",
      geteuid: () => options.euid ?? 0,
      mountinfoPath: mountinfo,
      selfCgroupPath: selfCgroup,
      fs: mock,
      spawnProbe,
      timeoutMs: options.timeoutMs ?? 5,
      pollMs: 1,
      sleep: async () => {},
      now: (() => { let n = 0; return () => ++n; })(),
      randomUUID: () => "00000000-0000-0000-0000-000000000001",
      randomBytes: () => Buffer.from("0011223344556677", "hex"),
    },
  };
}

function handle(dir, overrides = {}) {
  return {
    kind: "cgroup", dir, rootDir: join(dir, ".."), mountPoint: "/cg", mountRoot: "/",
    coord: "/delegated/task", label: "task", hasKill: true, ...overrides,
  };
}

test("CLI run/jobs require --control-dir before creating output", async (t) => {
  const root = await temp(t);
  const cwd = join(root, "cwd");
  await mkdir(cwd);
  const out = join(root, "out.txt");
  await assert.rejects(
    runCli(["run", "--cwd", cwd, "--out", out, "--cgroup-root", join(root, "missing"), "--", process.execPath, "-e", "0"]),
    errorIs("INVALID_ARGUMENT", "--cgroup-root requires --control-dir"),
  );
  assert.equal(fs.existsSync(out), false);

  const jobsFile = join(root, "jobs.json");
  const outDir = join(root, "out-dir");
  await writeFile(jobsFile, JSON.stringify({ jobs: [{ name: "a", command: [process.execPath, "-e", "0"], cwd }] }));
  await assert.rejects(
    runCli(["jobs", "--file", jobsFile, "--out-dir", outDir, "--cgroup-root", join(root, "missing")]),
    errorIs("INVALID_ARGUMENT", "--cgroup-root requires --control-dir"),
  );
  assert.equal(fs.existsSync(outDir), false);
});

test("runJobs API requires controlDir and has zero output side effects", async (t) => {
  const root = await temp(t);
  const cwd = join(root, "cwd");
  await mkdir(cwd);
  const outDir = join(root, "out");
  await assert.rejects(
    runJobs([{ name: "a", ...commandTask(cwd) }], { outDir, cgroupRoot: join(root, "cg") }),
    errorIs("INVALID_ARGUMENT", "cgroupRoot requires controlDir"),
  );
  assert.equal(fs.existsSync(outDir), false);
});

test("closed options reject unknown/accessor keys without invoking getters", async (t) => {
  const root = await temp(t);
  let calls = 0;
  const accessor = {};
  Object.defineProperty(accessor, "platform", { enumerable: true, get() { calls += 1; return "linux"; } });
  await assert.rejects(assertCgroupRoot(root, [], accessor), errorIs("INVALID_ARGUMENT"));
  assert.equal(calls, 0);
  await assert.rejects(assertCgroupRoot(root, [], { surprise: true }), errorIs("INVALID_ARGUMENT"));
  await assert.rejects(freezeTaskCgroup(handle(root), { unknown: true }), errorIs("INVALID_ARGUMENT"));
});

test("empty, whitespace, NUL and non-Linux roots are rejected", async () => {
  for (const value of ["", "  ", "x\0y"]) await assert.rejects(assertCgroupRoot(value), errorIs("INVALID_ARGUMENT"));
  for (const platform of ["darwin", "win32"]) {
    await assert.rejects(assertCgroupRoot("/any", [], { platform }), errorIs("CGROUP_UNAVAILABLE"));
  }
});

test("overlap and symlinks are INVALID_ARGUMENT before environment availability", async (t) => {
  const root = await temp(t);
  const missing = join(root, "missing");
  await assert.rejects(assertCgroupRoot(missing, [join(missing, "child")], { platform: "linux" }), errorIs("INVALID_ARGUMENT"));
  await assert.rejects(assertCgroupRoot(join(root, "child"), [root], { platform: "linux" }), errorIs("INVALID_ARGUMENT"));
  const target = join(root, "target");
  const link = join(root, "link");
  await mkdir(target);
  await symlink(target, link);
  await assert.rejects(assertCgroupRoot(link, [], { platform: "linux" }), errorIs("INVALID_ARGUMENT"));
});

test("missing, non-cgroup2, and naked mount roots are CGROUP_UNAVAILABLE", async (t) => {
  const root = await temp(t);
  await assert.rejects(assertCgroupRoot(join(root, "missing"), [], { platform: "linux" }), errorIs("CGROUP_UNAVAILABLE"));
  await assert.rejects(assertCgroupRoot(tmpdir(), [], { platform: "linux" }), errorIs("CGROUP_UNAVAILABLE"));
  const env = await syntheticRoot(t);
  await assert.rejects(assertCgroupRoot(env.mountPoint, [], env.deps), errorIs("CGROUP_UNAVAILABLE"));
});

test("probe rejects invalid cgroup types and always removes .pm-probe directories", async (t) => {
  for (const type of ["threaded", "domain invalid", "domain threaded"]) {
    const env = await syntheticRoot(t, { type });
    await assert.rejects(assertCgroupRoot(env.root, [], env.deps), errorIs("CGROUP_UNAVAILABLE"));
    assert.deepEqual((await readdir(env.root)).filter((name) => name.startsWith(".pm-probe-")), []);
  }
  const env = await syntheticRoot(t, { freezeWriteError: true });
  await assert.rejects(assertCgroupRoot(env.root, [], env.deps), errorIs("CGROUP_UNAVAILABLE"));
  assert.deepEqual((await readdir(env.root)).filter((name) => name.startsWith(".pm-probe-")), []);
});

test("non-/ mountRoot with octal escaped mount point maps exact coordinates", async (t) => {
  const env = await syntheticRoot(t, { mountRoot: "/delegated space" });
  const info = await assertCgroupRoot(env.root, [], env.deps);
  assert.equal(info.mountPoint, env.mountPoint);
  assert.equal(info.mountRoot, "/delegated space");
  assert.equal(info.rootCoord, "/delegated space/delegated");
});

test("non-root checks LCA writability, not source leaf writability", async (t) => {
  const pass = await syntheticRoot(t, { euid: 1000, selfCoord: "/self/leaf", mountRoot: "/" });
  const info = await assertCgroupRoot(pass.root, [], pass.deps);
  assert.equal(info.rootCoord.endsWith("/delegated"), true);
  const fail = await syntheticRoot(t, { euid: 1000, selfCoord: "/self/leaf", denyWritable: ["cgroup.procs"] });
  await assert.rejects(assertCgroupRoot(fail.root, [], fail.deps), errorIs("CGROUP_UNAVAILABLE"));
});

test("createTaskCgroup and enrollProcessInCgroup succeed and clean failed creation", async (t) => {
  const env = await syntheticRoot(t);
  const info = await assertCgroupRoot(env.root, [], env.deps);
  const cg = createTaskCgroup(info, "A bad label!", env.deps);
  assert.match(cg.dir, /pm-task-a-bad-label-[0-9a-f]{16}$/);
  assert.equal(cg.hasKill, true);
  assert.equal(enrollProcessInCgroup(cg, 99, env.deps), cg);

  const bad = await syntheticRoot(t, { type: "threaded" });
  const badInfo = { rootDir: bad.root, mountPoint: bad.mountPoint, mountRoot: "/", rootCoord: "/delegated", selfCoord: "/self" };
  assert.throws(() => createTaskCgroup(badInfo, "x", bad.deps), errorIs("CGROUP_UNAVAILABLE"));
  assert.deepEqual((await readdir(bad.root)).filter((name) => name.startsWith("pm-task-")), []);
});

test("freeze: empty, process exit, timeout rollback, and rollback failure diagnostics", async (t) => {
  const env = await syntheticRoot(t);
  const info = await assertCgroupRoot(env.root, [], env.deps);
  const cg = createTaskCgroup(info, "freeze", env.deps);
  env.states.get(cg.dir).populated = "0";
  await assert.rejects(freezeTaskCgroup(cg, { deps: env.deps }), errorIs("CANNOT_PAUSE", "task process has not started or is ending"));

  env.states.get(cg.dir).populated = "1";
  let reads = 0;
  const originalRead = env.fs.readFileSync;
  env.fs.readFileSync = (path, encoding) => {
    if (String(path).endsWith("cgroup.events") && String(path).startsWith(cg.dir) && ++reads === 2) env.states.get(cg.dir).populated = "0";
    return originalRead(path, encoding);
  };
  await assert.rejects(freezeTaskCgroup(cg, { deps: env.deps }), errorIs("CANNOT_PAUSE", "task process is no longer running"));
  assert.equal((await readFile(join(cg.dir, "cgroup.freeze"), "utf8")).trim(), "0");

  const stuck = await syntheticRoot(t, { freezeStuck: true });
  const stuckInfo = await assertCgroupRoot(stuck.root, [], { ...stuck.deps, freezeStuck: undefined }).catch(() => null);
  const stuckCg = createTaskCgroup(stuckInfo ?? { rootDir: stuck.root, mountPoint: stuck.mountPoint, mountRoot: "/", rootCoord: "/delegated", selfCoord: "/self" }, "stuck", stuck.deps);
  stuck.states.get(stuckCg.dir).populated = "1";
  await assert.rejects(freezeTaskCgroup(stuckCg, { timeoutMs: 2, pollMs: 1, deps: stuck.deps }), errorIs("CANNOT_PAUSE", "cgroup could not be frozen within 3 seconds"));

  let freezeWrites = 0;
  const rollback = await syntheticRoot(t);
  const rollbackInfo = await assertCgroupRoot(rollback.root, [], rollback.deps);
  const rollbackCg = createTaskCgroup(rollbackInfo, "rollback", rollback.deps);
  rollback.states.get(rollbackCg.dir).populated = "1";
  const write = rollback.fs.writeFileSync;
  rollback.fs.writeFileSync = (path, value, encoding) => {
    if (String(path) === join(rollbackCg.dir, "cgroup.freeze")) {
      freezeWrites += 1;
      if (String(value) === "1") {
        const result = write(path, value, encoding);
        rollback.states.get(rollbackCg.dir).frozen = "0";
        return result;
      }
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    return write(path, value, encoding);
  };
  rollback.states.get(rollbackCg.dir).frozen = "0";
  await assert.rejects(
    freezeTaskCgroup(rollbackCg, { timeoutMs: 2, pollMs: 1, deps: rollback.deps }),
    (error) => {
      assert.equal(error.code, "CANNOT_PAUSE");
      assert.deepEqual(error.unresumed, [{ pid: 4242, startTime: "777" }]);
      assert.equal(error.unresumedHandle, rollbackCg);
      return true;
    },
  );
  assert.ok(freezeWrites >= 2);
});

test("unfreeze is successful, ENOENT-idempotent, and reports live non-zombie members", async (t) => {
  const env = await syntheticRoot(t);
  const info = await assertCgroupRoot(env.root, [], env.deps);
  const cg = createTaskCgroup(info, "resume", env.deps);
  env.states.get(cg.dir).frozen = "1";
  assert.equal(await unfreezeTaskCgroup(cg, { deps: env.deps }), cg);
  const missing = handle(join(env.root, "gone"));
  assert.equal(await unfreezeTaskCgroup(missing, { deps: env.deps }), missing);

  env.states.get(cg.dir).frozen = "1";
  const write = env.fs.writeFileSync;
  env.fs.writeFileSync = (path, value, encoding) => {
    if (String(path) === join(cg.dir, "cgroup.freeze")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return write(path, value, encoding);
  };
  await assert.rejects(unfreezeTaskCgroup(cg, { deps: env.deps }), (error) => {
    assert.equal(error.code, "CANNOT_PAUSE");
    assert.deepEqual(error.unresumed, [{ pid: 4242, startTime: "777" }]);
    assert.equal(error.unresumedHandle, cg);
    return true;
  });
});

test("terminate verifies identity/ownership, prefers cgroup.kill, and recursively removes without following symlinks", async (t) => {
  const env = await syntheticRoot(t, { kernelKillClears: true });
  const info = await assertCgroupRoot(env.root, [], env.deps);
  const cg = createTaskCgroup(info, "terminate", env.deps);
  const childDir = join(cg.dir, "child");
  await mkdir(childDir);
  await writeFile(join(childDir, "cgroup.procs"), "");
  const signals = [];
  await terminateTaskCgroup(cg, { killGraceMs: 1, pollMs: 1, deps: { ...env.deps, kill: (pid, signal) => signals.push([pid, signal]) } });
  assert.deepEqual(signals, [[4242, "SIGTERM"]]);
  assert.equal(fs.existsSync(cg.dir), false);
  assert.equal(fs.existsSync(env.root), true);

  const linked = createTaskCgroup(info, "linked", env.deps);
  env.states.get(linked.dir).populated = "0";
  await symlink(env.root, join(linked.dir, "escape"));
  const removal = await removeTaskCgroup(linked, { deps: env.deps });
  assert.equal(removal.removed, false);
  assert.equal(fs.existsSync(env.root), true);
});

test("terminate falls back to identity-checked SIGKILL and skips reused/migrated PIDs", async (t) => {
  const env = await syntheticRoot(t);
  const info = await assertCgroupRoot(env.root, [], env.deps);
  const cg = createTaskCgroup(info, "fallback", env.deps);
  cg.hasKill = false;
  const signals = [];
  const originalRead = env.fs.readFileSync;
  let statReads = 0;
  env.fs.readFileSync = (path, encoding) => {
    if (String(path) === `/proc/4242/stat` && ++statReads > 1) return statLine(4242, "S", "reused");
    return originalRead(path, encoding);
  };
  env.states.get(cg.dir).populated = "0";
  await terminateTaskCgroup(cg, { killGraceMs: 0, deps: { ...env.deps, kill: (pid, signal) => signals.push([pid, signal]) } });
  assert.deepEqual(signals, []);
});

test("removeTaskCgroup reports removed versus populated", async (t) => {
  const env = await syntheticRoot(t);
  const info = await assertCgroupRoot(env.root, [], env.deps);
  const empty = createTaskCgroup(info, "empty", env.deps);
  env.states.get(empty.dir).populated = "0";
  assert.deepEqual(await removeTaskCgroup(empty, { deps: env.deps }), { removed: true, reason: null });
  const busy = createTaskCgroup(info, "busy", env.deps);
  env.states.get(busy.dir).populated = "1";
  assert.deepEqual(await removeTaskCgroup(busy, { timeoutMs: 1, pollMs: 1, deps: env.deps }), { removed: false, reason: "populated" });
});

test("help exposes cgroup options without pause words on run/jobs lines", async () => {
  const { result } = await runCli(["--help"]);
  assert.equal(result.commands.run.length, 4);
  for (const line of result.commands.run) {
    assert.match(line, /\[--control-dir DIR\] \[--cgroup-root DIR\]/);
    assert.doesNotMatch(line, /hold|resume|pause/i);
  }
  assert.match(result.commands.jobs, /\[--control-dir DIR\] \[--cgroup-root DIR\]/);
  assert.doesNotMatch(result.commands.jobs, /hold|resume|pause/i);
  assert.match(result.commands.queue[0], /\[--cgroup-root DIR\]/);
});

test("legacy run without cgroupRoot creates no pm-task cgroup and preserves result shape", async (t) => {
  const root = await temp(t);
  const result = await runWorker(commandTask(root));
  assert.equal(result.ok, true);
  assert.equal(result.text, "ok");
  assert.deepEqual(Object.keys(result).sort(), ["durationMs", "exitCode", "model", "ok", "reason", "signal", "stderr", "stdoutBytes", "stdoutTruncated", "text", "turns", "usage"].sort());
  assert.deepEqual((await readdir(root)).filter((name) => name.startsWith("pm-task-")), []);
});

test("real Linux delegated cgroup v2 lifecycle", { timeout: 60_000 }, async (t) => {
  const delegated = process.env.PM_CGROUP_TEST_ROOT;
  if (process.platform !== "linux" || !delegated) {
    t.skip("requires Linux delegated cgroup v2 via PM_CGROUP_TEST_ROOT");
    return;
  }
  const root = await temp(t);
  const work = join(root, "work");
  await mkdir(work);
  const control = join(root, "control");
  const out = join(root, "out.json");
  const script = `const fs=require('fs'); const line=fs.readFileSync('/proc/self/cgroup','utf8'); if(!line.includes('pm-task-')) process.exit(9); process.stdout.write('inside');`;
  const childResult = spawnSync(process.execPath, [CLI, "run", "--cwd", work, "--out", out, "--control-dir", control, "--cgroup-root", delegated, "--", process.execPath, "-e", script], { encoding: "utf8", timeout: 30_000 });
  assert.equal(childResult.status, 0, childResult.stderr);
  assert.equal(await readFile(out, "utf8"), "inside");
  const leftovers = (await readdir(delegated)).filter((name) => name.startsWith("pm-task-"));
  assert.deepEqual(leftovers, []);
});
