process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { markAgentPromptIndex, runWorker } from "../src/headless.js";
import {
  freezeProcessTree,
  resumeProcessTree,
} from "../src/process-freeze.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const headlessCli = fileURLToPath(
  new URL("../src/headless-cli.js", import.meta.url),
);

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitUntil(predicate, timeout = 7000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(20);
  }
  return predicate();
}

function processInfo(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = text.lastIndexOf(")");
    const fields = text.slice(close + 2).trim().split(/\s+/);
    return {
      state: fields[0],
      ppid: Number(fields[1]),
      processGroupId: Number(fields[2]),
      sessionId: Number(fields[3]),
      startTime: fields[19],
    };
  } catch {
    return null;
  }
}

function processRunning(pid) {
  const info = processInfo(pid);
  return info !== null && !["Z", "X", "x"].includes(info.state);
}

function heartbeatSize(path) {
  return existsSync(path) ? statSync(path).size : 0;
}

function stopProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return;
  try {
    process.kill(pid, "SIGCONT");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [headlessCli, ...args], {
    cwd: repositoryRoot,
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: options.timeout ?? 10000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function spawnCli(args, options = {}) {
  const child = spawn(process.execPath, [headlessCli, ...args], {
    cwd: repositoryRoot,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`queue runner exceeded ${options.timeout ?? 20000}ms`));
    }, options.timeout ?? 20000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
  return { child, result, stderr: () => stderr };
}

function singleJsonLine(text) {
  const lines = text.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, text);
  return JSON.parse(lines[0]);
}

function queueJob(queueDir, name) {
  const result = runCli(["queue", "status", "--dir", queueDir]);
  assert.equal(result.status, 0, result.stderr);
  const status = singleJsonLine(result.stdout);
  const job = status.jobs.find((entry) => entry.name === name);
  assert.ok(job, `missing queue job ${name}`);
  return job;
}

function writeHeartbeatLeaf(path) {
  writeFileSync(
    path,
    [
      'import { appendFileSync, existsSync } from "node:fs";',
      "const [heartbeat, release, finalOutput = ''] = process.argv.slice(2);",
      "const timer = setInterval(() => appendFileSync(heartbeat, '.'), 20);",
      "while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 15));",
      "clearInterval(timer);",
      "if (finalOutput) process.stdout.write(finalOutput);",
      "",
    ].join("\n"),
  );
}

test("queue help lists every Linux running-task class and control help lists shared run/jobs controls", () => {
  const result = runCli(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = singleJsonLine(result.stdout);
  const help = JSON.stringify(payload.commands.queue);
  assert.match(help, /linux/i);
  assert.match(help, /bwrap\/none/i);
  assert.match(help, /agent/i);
  assert.match(help, /command/i);
  assert.doesNotMatch(help, /not run\/jobs/i);
  const controlHelp = JSON.stringify(payload.commands.control);
  assert.match(controlHelp, /control status --dir DIR/);
  assert.match(controlHelp, /control hold --dir DIR \[--job NAME\]/);
  assert.match(controlHelp, /control resume --dir DIR \[--job NAME\]/);
});

test(
  "a command pause follows descendants and the task session without touching detached or unrelated processes",
  { skip: process.platform !== "linux", timeout: 25000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pm-pause-more-command-"));
    const work = join(root, "work");
    const queueDir = join(root, "queue");
    const leaf = join(root, "heartbeat.mjs");
    const launcher = join(root, "launcher.mjs");
    const jobsFile = join(root, "jobs.json");
    const pidsFile = join(root, "pids.json");
    const sameHeartbeat = join(root, "same.log");
    const daemonHeartbeat = join(root, "daemon.log");
    const unrelatedHeartbeat = join(root, "unrelated.log");
    const sameRelease = join(root, "same.release");
    const daemonRelease = join(root, "daemon.release");
    const unrelatedRelease = join(root, "unrelated.release");
    mkdirSync(work);
    writeHeartbeatLeaf(leaf);
    writeFileSync(
      launcher,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        "const [leaf, pidsFile, sameHeartbeat, sameRelease, daemonHeartbeat, daemonRelease] = process.argv.slice(2);",
        "const same = spawn(process.execPath, [leaf, sameHeartbeat, sameRelease], { stdio: ['ignore', 'inherit', 'inherit'] });",
        "const daemon = spawn(process.execPath, [leaf, daemonHeartbeat, daemonRelease], { detached: true, stdio: 'ignore' });",
        "writeFileSync(pidsFile, JSON.stringify({ root: process.pid, same: same.pid, daemon: daemon.pid }));",
        "process.exit(0);",
        "",
      ].join("\n"),
    );
    writeFileSync(
      jobsFile,
      `${JSON.stringify({
        jobs: [
          {
            name: "command",
            command: [
              process.execPath,
              launcher,
              leaf,
              pidsFile,
              sameHeartbeat,
              sameRelease,
              daemonHeartbeat,
              daemonRelease,
            ],
            cwd: work,
            timeoutSeconds: 0,
            writes: [],
          },
        ],
      })}\n`,
    );

    const unrelated = spawn(
      process.execPath,
      [leaf, unrelatedHeartbeat, unrelatedRelease],
      { detached: true, stdio: "ignore" },
    );
    unrelated.unref();
    const runner = spawnCli(
      [
        "queue",
        "start",
        "--dir",
        queueDir,
        "--file",
        jobsFile,
        "--exit-when-idle",
      ],
      { timeout: 22000 },
    );
    let taskPids = null;

    t.after(async () => {
      for (const release of [sameRelease, daemonRelease, unrelatedRelease]) {
        try {
          writeFileSync(release, "release");
        } catch {}
      }
      try {
        runner.child.kill("SIGKILL");
      } catch {}
      for (const pid of [
        taskPids?.root,
        taskPids?.same,
        taskPids?.daemon,
        unrelated.pid,
      ]) {
        stopProcess(pid);
      }
      try {
        await runner.result;
      } catch {}
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });

    assert.equal(
      await waitUntil(
        () =>
          existsSync(pidsFile) &&
          heartbeatSize(sameHeartbeat) > 0 &&
          heartbeatSize(daemonHeartbeat) > 0 &&
          heartbeatSize(unrelatedHeartbeat) > 0,
      ),
      true,
      runner.stderr(),
    );
    taskPids = JSON.parse(readFileSync(pidsFile, "utf8"));
    assert.equal(
      await waitUntil(() => !processRunning(taskPids.root)),
      true,
      "task root did not exit",
    );
    assert.equal(queueJob(queueDir, "command").state, "running");

    const sameInfo = processInfo(taskPids.same);
    const daemonInfo = processInfo(taskPids.daemon);
    assert.ok(sameInfo);
    assert.ok(daemonInfo);
    assert.equal(sameInfo.sessionId, taskPids.root);
    assert.equal(daemonInfo.sessionId, taskPids.daemon);

    const held = runCli([
      "queue",
      "hold",
      "--dir",
      queueDir,
      "--job",
      "command",
    ]);
    assert.equal(held.status, 0, held.stderr);
    const heldJob = singleJsonLine(held.stdout).jobs.find(
      (entry) => entry.name === "command",
    );
    assert.equal(heldJob.state, "running");
    assert.equal(typeof heldJob.pausedAt, "string");
    assert.equal(processInfo(taskPids.same)?.state, "T");
    assert.notEqual(processInfo(taskPids.daemon)?.state, "T");
    assert.notEqual(processInfo(unrelated.pid)?.state, "T");

    const frozenSame = heartbeatSize(sameHeartbeat);
    const liveDaemon = heartbeatSize(daemonHeartbeat);
    const liveUnrelated = heartbeatSize(unrelatedHeartbeat);
    await delay(250);
    assert.equal(heartbeatSize(sameHeartbeat), frozenSame);
    assert.ok(heartbeatSize(daemonHeartbeat) > liveDaemon);
    assert.ok(heartbeatSize(unrelatedHeartbeat) > liveUnrelated);

    const resumed = runCli([
      "queue",
      "resume",
      "--dir",
      queueDir,
      "--job",
      "command",
    ]);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(
      Object.hasOwn(
        singleJsonLine(resumed.stdout).jobs.find(
          (entry) => entry.name === "command",
        ),
        "pausedAt",
      ),
      false,
    );
    assert.equal(
      await waitUntil(() => heartbeatSize(sameHeartbeat) > frozenSame),
      true,
    );

    writeFileSync(sameRelease, "release");
    writeFileSync(daemonRelease, "release");
    writeFileSync(unrelatedRelease, "release");
    const outcome = await runner.result;
    assert.equal(outcome.status, 0, outcome.stderr);
    assert.equal(queueJob(queueDir, "command").state, "done");
  },
);

test(
  "timeout after resume terminates every process captured by the pause",
  { skip: process.platform !== "linux", timeout: 12000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pm-pause-more-timeout-cleanup-"));
    const pidsFile = join(root, "pids.json");
    const leaf = [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify([process.ppid, process.pid]));`,
      "setInterval(() => {}, 1000);",
      "setTimeout(() => process.exit(0), 15000);",
    ].join("\n");
    const launcher = [
      'import { spawn } from "node:child_process";',
      `const child = spawn(process.execPath, ["--input-type=module", "--eval", ${JSON.stringify(leaf)}], { detached: true, stdio: "ignore" });`,
      "child.unref();",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    let control = null;
    let pids = [];
    let identities = [];
    const worker = runWorker(
      {
        command: [
          process.execPath,
          "--input-type=module",
          "--eval",
          launcher,
        ],
        cwd: root,
        timeoutSeconds: 2,
      },
      {
        killGraceMs: 0,
        onControl(value) {
          if (value !== null) control = value;
        },
      },
    );

    t.after(async () => {
      try {
        await control?.stop();
      } catch {}
      for (const identity of identities) {
        if (processInfo(identity.pid)?.startTime !== identity.startTime) continue;
        stopProcess(identity.pid);
      }
      try {
        await worker;
      } catch {}
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });

    assert.equal(
      await waitUntil(() => {
        if (control === null || !existsSync(pidsFile)) return false;
        pids = JSON.parse(readFileSync(pidsFile, "utf8"));
        return pids.length === 2;
      }),
      true,
    );
    identities = pids.map((pid) => ({
      pid,
      startTime: processInfo(pid)?.startTime,
    }));

    await control.pause();
    assert.equal(processInfo(pids[1])?.state, "T");
    await control.resume();

    const result = await worker;
    assert.equal(result.reason, "timeout");
    assert.equal(processRunning(pids[1]), false);
  },
);

test(
  "freeze revalidates ancestry before stopping a process that left the task session",
  { skip: process.platform !== "linux", timeout: 5000 },
  async () => {
    const rootPid = 51001;
    const parentPid = 51002;
    const daemonPid = 51003;
    const rows = new Map([
      [rootPid, { ppid: 1, sid: rootPid, state: "S", birth: "100" }],
      [parentPid, { ppid: rootPid, sid: rootPid, state: "S", birth: "101" }],
      [daemonPid, { ppid: parentPid, sid: daemonPid, state: "S", birth: "102" }],
    ]);
    const saved = {
      readFileSync: fs.readFileSync,
      readdirSync: fs.readdirSync,
      kill: process.kill,
    };
    const stopped = [];
    let handle = null;

    try {
      fs.readdirSync = (path, ...args) =>
        String(path) === "/proc"
          ? [...rows.keys()].map(String)
          : saved.readdirSync(path, ...args);
      fs.readFileSync = (path, ...args) => {
        const match = /^\/proc\/(\d+)\/stat$/.exec(String(path));
        if (match === null) return saved.readFileSync(path, ...args);
        const pid = Number(match[1]);
        const row = rows.get(pid);
        if (row === undefined) {
          throw Object.assign(new Error("process exited"), { code: "ENOENT" });
        }
        const fields = Array(20).fill("0");
        fields[0] = row.state;
        fields[1] = String(row.ppid);
        fields[2] = String(row.sid);
        fields[3] = String(row.sid);
        fields[19] = row.birth;
        return `${pid} (synthetic) ${fields.join(" ")}`;
      };
      process.kill = (pid, signal) => {
        const row = rows.get(pid);
        if (row === undefined) {
          throw Object.assign(new Error("process exited"), { code: "ESRCH" });
        }
        if (signal === "SIGSTOP") {
          stopped.push(pid);
          row.state = "T";
          if (pid === rootPid) {
            rows.delete(parentPid);
            rows.get(daemonPid).ppid = 1;
          }
        } else if (signal === "SIGCONT") {
          row.state = "S";
        }
        return true;
      };
      syncBuiltinESMExports();

      handle = await freezeProcessTree({
        pid: rootPid,
        startTime: "100",
        sessionId: rootPid,
      });
      assert.deepEqual(stopped, [rootPid]);
    } finally {
      if (handle !== null) resumeProcessTree(handle);
      fs.readFileSync = saved.readFileSync;
      fs.readdirSync = saved.readdirSync;
      process.kill = saved.kill;
      syncBuiltinESMExports();
    }
  },
);

test(
  "freeze revalidates final scope after ancestry validation and before SIGSTOP",
  { skip: process.platform !== "linux", timeout: 5000 },
  async () => {
    const rootPid = 51001;
    const parentPid = 51002;
    const daemonPid = 51003;
    const rows = new Map([
      [rootPid, { ppid: 1, sid: rootPid, state: "S", birth: "100" }],
      [parentPid, { ppid: rootPid, sid: rootPid, state: "S", birth: "101" }],
      [daemonPid, { ppid: parentPid, sid: daemonPid, state: "S", birth: "102" }],
    ]);
    const saved = {
      readFileSync: fs.readFileSync,
      readdirSync: fs.readdirSync,
      kill: process.kill,
    };
    const stopped = [];
    let daemonReads = 0;
    let handle = null;

    try {
      fs.readdirSync = (path, ...args) =>
        String(path) === "/proc"
          ? [...rows.keys()].map(String)
          : saved.readdirSync(path, ...args);
      fs.readFileSync = (path, ...args) => {
        const match = /^\/proc\/(\d+)\/stat$/.exec(String(path));
        if (match === null) return saved.readFileSync(path, ...args);
        const pid = Number(match[1]);
        if (pid === daemonPid && ++daemonReads === 3) {
          rows.delete(parentPid);
          rows.get(daemonPid).ppid = 1;
        }
        const row = rows.get(pid);
        if (row === undefined) {
          throw Object.assign(new Error("process exited"), { code: "ENOENT" });
        }
        const fields = Array(20).fill("0");
        fields[0] = row.state;
        fields[1] = String(row.ppid);
        fields[2] = String(row.sid);
        fields[3] = String(row.sid);
        fields[19] = row.birth;
        return `${pid} (synthetic) ${fields.join(" ")}`;
      };
      process.kill = (pid, signal) => {
        const row = rows.get(pid);
        if (row === undefined) {
          throw Object.assign(new Error("process exited"), { code: "ESRCH" });
        }
        if (signal === "SIGSTOP") {
          stopped.push(pid);
          row.state = "T";
        } else if (signal === "SIGCONT") {
          row.state = "S";
        }
        return true;
      };
      syncBuiltinESMExports();

      handle = await freezeProcessTree({
        pid: rootPid,
        startTime: "100",
        sessionId: rootPid,
      });
      assert.equal(stopped.includes(daemonPid), false);
    } finally {
      if (handle !== null) resumeProcessTree(handle);
      fs.readFileSync = saved.readFileSync;
      fs.readdirSync = saved.readdirSync;
      process.kill = saved.kill;
      syncBuiltinESMExports();
    }
  },
);

test(
  "freeze derives the live root session when sessionId is omitted",
  { skip: process.platform !== "linux", timeout: 5000 },
  async () => {
    const rootPid = 52001;
    const orphanPid = 52002;
    const rows = new Map([
      [rootPid, { birth: "100", state: "S" }],
      [orphanPid, { birth: "101", state: "S" }],
    ]);
    const saved = {
      readFileSync: fs.readFileSync,
      readdirSync: fs.readdirSync,
      kill: process.kill,
    };
    const stopped = [];
    let handle = null;

    try {
      fs.readdirSync = (path, ...args) =>
        String(path) === "/proc"
          ? [...rows.keys()].map(String)
          : saved.readdirSync(path, ...args);
      fs.readFileSync = (path, ...args) => {
        const match = /^\/proc\/(\d+)\/stat$/.exec(String(path));
        if (match === null) return saved.readFileSync(path, ...args);
        const pid = Number(match[1]);
        const row = rows.get(pid);
        if (row === undefined) {
          throw Object.assign(new Error("process exited"), { code: "ENOENT" });
        }
        const fields = Array(20).fill("0");
        fields[0] = row.state;
        fields[1] = "1";
        fields[2] = String(rootPid);
        fields[3] = String(rootPid);
        fields[19] = row.birth;
        return `${pid} (synthetic) ${fields.join(" ")}`;
      };
      process.kill = (pid, signal) => {
        const row = rows.get(pid);
        if (signal === "SIGSTOP") {
          stopped.push(pid);
          row.state = "T";
        } else if (signal === "SIGCONT") {
          row.state = "S";
        }
        return true;
      };
      syncBuiltinESMExports();

      handle = await freezeProcessTree(
        { pid: rootPid, startTime: "100" },
        { timeoutMs: 100, pollMs: 1 },
      );
      assert.deepEqual(stopped, [rootPid, orphanPid]);
    } finally {
      if (handle !== null) resumeProcessTree(handle);
      fs.readFileSync = saved.readFileSync;
      fs.readdirSync = saved.readdirSync;
      process.kill = saved.kill;
      syncBuiltinESMExports();
    }
  },
);

test(
  "an agent command exposes the same freeze control",
  { skip: process.platform !== "linux", timeout: 12000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pm-pause-more-agent-"));
    const work = join(root, "work");
    const leaf = join(root, "agent.mjs");
    const heartbeat = join(root, "heartbeat.log");
    const release = join(root, "release");
    const pidFile = join(root, "pid");
    mkdirSync(work);
    writeFileSync(
      leaf,
      [
        'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
        "const [heartbeat, release, pidFile] = process.argv.slice(2);",
        "writeFileSync(pidFile, String(process.pid));",
        "const timer = setInterval(() => appendFileSync(heartbeat, '.'), 20);",
        "while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 15));",
        "clearInterval(timer);",
        "process.stdout.write('agent-ok');",
        "",
      ].join("\n"),
    );
    const task = {
      command: [process.execPath, leaf, heartbeat, release, pidFile],
      cwd: work,
      prompt: "synthetic agent prompt",
      timeoutSeconds: 0,
    };
    markAgentPromptIndex(task, -1);
    let control = null;
    let pid = null;
    const worker = runWorker(task, {
      onControl(value) {
        if (value !== null) control = value;
      },
    });

    t.after(async () => {
      try {
        writeFileSync(release, "release");
      } catch {}
      stopProcess(pid);
      try {
        await worker;
      } catch {}
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });

    assert.equal(
      await waitUntil(() => control !== null && existsSync(pidFile) && heartbeatSize(heartbeat) > 0),
      true,
    );
    pid = Number(readFileSync(pidFile, "utf8"));
    await control.pause();
    assert.equal(processInfo(pid)?.state, "T");
    const frozenSize = heartbeatSize(heartbeat);
    await delay(200);
    assert.equal(heartbeatSize(heartbeat), frozenSize);
    await control.resume();
    assert.equal(
      await waitUntil(() => heartbeatSize(heartbeat) > frozenSize),
      true,
    );
    writeFileSync(release, "release");
    const result = await worker;
    assert.equal(result.ok, true, result.stderr);
    assert.equal(result.text, "agent-ok");
  },
);
