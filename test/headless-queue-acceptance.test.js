process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { assertPosixMode } from "./fs-capabilities.js";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import baseTest from "node:test";
import { skipOnWindows } from "./platform.js";
const test = skipOnWindows(baseTest, "headless dispatch, sandbox and pause are not part of the Windows core scope");

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const headlessCli = fileURLToPath(
  new URL("../src/headless-cli.js", import.meta.url),
);

function temporaryDirectory(t, prefix = "pm-headless-queue-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function parseJsonLines(text) {
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function parseSingleJsonLine(text) {
  const lines = parseJsonLines(text);
  assert.equal(lines.length, 1, text);
  return lines[0];
}

function parseError(result, expectedCode = null) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.equal(typeof payload.error?.code, "string");
  assert.equal(typeof payload.error?.message, "string");
  if (expectedCode !== null) assert.equal(payload.error.code, expectedCode);
  return payload.error;
}

function runNode(args, options = {}) {
  return spawnSync(process.execPath, [headlessCli, ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 20000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function spawnNode(args, options = {}) {
  const child = spawn(process.execPath, [headlessCli, ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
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
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error(`child process exceeded ${options.timeout ?? 20000}ms`));
    }, options.timeout ?? 20000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ status: code, signal, stdout, stderr });
    });
  });
  return { child, result };
}

function trackChild(t, running) {
  t.after(() => {
    try {
      running.child.kill("SIGKILL");
    } catch {}
  });
  return running;
}

function trackPid(t, pid) {
  t.after(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  });
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      try {
        const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(" ");
        if (fields[2] === "Z") return false;
      } catch {}
    }
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

function readEvents(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function waitForObservation({
  watchPath,
  observe,
  running = null,
  timeout = 6000,
  description,
}) {
  const immediate = observe();
  if (immediate !== null && immediate !== undefined && immediate !== false) {
    return Promise.resolve(immediate);
  }

  return new Promise((resolve, reject) => {
    let finished = false;
    let watcher = null;
    const timer = setTimeout(() => {
      finish(reject, new Error(`timed out waiting for ${description}`));
    }, timeout);

    function finish(callback, value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        watcher?.close();
      } catch {}
      callback(value);
    }

    function check() {
      if (finished) return;
      let value;
      try {
        value = observe();
      } catch {
        return;
      }
      if (value !== null && value !== undefined && value !== false) {
        finish(resolve, value);
      }
    }

    try {
      watcher = watch(watchPath, check);
    } catch (error) {
      finish(reject, error);
      return;
    }
    check();

    if (running !== null) {
      running.result.then(
        (outcome) => {
          if (finished) return;
          check();
          if (!finished) {
            finish(
              reject,
              new Error(
                `runner exited before ${description}: status=${String(outcome.status)} signal=${String(outcome.signal)} stderr=${outcome.stderr}`,
              ),
            );
          }
        },
        (error) => finish(reject, error),
      );
    }
  });
}

function waitForEvent(path, predicate, running = null, description = basename(path)) {
  return waitForObservation({
    watchPath: dirname(path),
    running,
    description,
    observe() {
      return readEvents(path).find(predicate) ?? null;
    },
  });
}

function readState(queueDir) {
  const path = join(queueDir, "state.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function waitForState(queueDir, predicate, running = null, description = "queue state") {
  return waitForObservation({
    watchPath: queueDir,
    running,
    description,
    observe() {
      const state = readState(queueDir);
      return state !== null && predicate(state) ? state : null;
    },
  });
}

function boundedDelay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function writeControlledWorker(directory) {
  const script = join(directory, "controlled-worker.mjs");
  writeFileSync(
    script,
    `
      import { appendFileSync, existsSync, watch, writeSync } from "node:fs";
      import { dirname } from "node:path";

      const [events, name, release, signalAction, exitCodeText, stderrText] = process.argv.slice(2);
      const exitCode = Number(exitCodeText);
      let ending = false;
      let watcher = null;
      const record = (type, details = {}) => {
        appendFileSync(events, JSON.stringify({ type, name, pid: process.pid, ...details }) + "\\n");
      };
      const finish = (why, code = exitCode) => {
        if (ending) return;
        ending = true;
        try { watcher?.close(); } catch {}
        record("end", { why, code });
        try { writeSync(1, "output:" + name + ":" + process.pid); } catch {}
        if (stderrText) {
          try { writeSync(2, stderrText); } catch {}
        }
        process.exit(code);
      };
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
        process.on(signal, () => {
          record("signal", { signal });
          if (signalAction === "exit") finish("signal", 0);
        });
      }

      let stdin = "";
      for await (const chunk of process.stdin) stdin += chunk;
      record("start", { ppid: process.ppid, stdinBytes: Buffer.byteLength(stdin) });
      if (release === "-") {
        finish("immediate");
      } else if (existsSync(release)) {
        finish("release");
      } else {
        const check = () => {
          if (existsSync(release)) finish("release");
        };
        watcher = watch(dirname(release), check);
        check();
      }
    `,
  );
  return script;
}

function controlledJob({
  name,
  cwd,
  script,
  events,
  release,
  writes,
  signalAction = "ignore",
  exitCode = 0,
  stderr = "",
  prompt,
}) {
  return {
    name,
    command: [
      process.execPath,
      script,
      events,
      name,
      release,
      signalAction,
      String(exitCode),
      stderr,
    ],
    cwd,
    timeoutSeconds: 0,
    ...(prompt === undefined ? {} : { prompt }),
    ...(writes === undefined ? {} : { writes }),
  };
}

function queueStatus(queueDir, options = {}) {
  const result = runNode(["queue", "status", "--dir", queueDir], options);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return parseSingleJsonLine(result.stdout);
}

function statusJob(status, name) {
  const job = status.jobs.find((entry) => entry.name === name);
  assert.ok(job, `missing status for ${name}`);
  return job;
}

function assertStatusShape(status) {
  assert.deepEqual(Object.keys(status).sort(), [
    "dir",
    "jobs",
    "needsDecision",
    "runner",
  ]);
  assert.deepEqual(Object.keys(status.runner), ["active"]);
  assert.equal(typeof status.runner.active, "boolean");
  assert.equal(Array.isArray(status.jobs), true);
  assert.equal(Array.isArray(status.needsDecision), true);
  for (const job of status.jobs) {
    assert.deepEqual(Object.keys(job).sort(), [
      "after",
      "conflicts",
      "finishedAt",
      "name",
      "ok",
      "out",
      "reason",
      "startedAt",
      "state",
    ]);
  }
}

function assertPrivateFile(path) {
  assert.equal(statSync(path).mode & 0o777, 0o600, path);
}

function allRegularFiles(root) {
  const result = [];
  function visit(directory) {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(path);
      else if (stat.isFile()) result.push(path);
    }
  }
  visit(root);
  return result;
}

function createFiles(cwd, names) {
  for (const name of names) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), name);
  }
}

function initializeQueue(queueDir, options = {}) {
  const result = runNode(
    ["queue", "start", "--dir", queueDir, "--exit-when-idle"],
    options,
  );
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function startRunner(t, queueDir, jobsFile, options = {}) {
  const args = [
    "queue",
    "start",
    "--dir",
    queueDir,
    ...(jobsFile === null ? [] : ["--file", jobsFile]),
    "--concurrency",
    String(options.concurrency ?? 1),
    ...(options.exitWhenIdle === false ? [] : ["--exit-when-idle"]),
  ];
  return trackChild(
    t,
    spawnNode(args, { timeout: options.timeout ?? 20000, env: options.env }),
  );
}

test("a compatible insertion starts beside a running task; active locks reject a second runner while running hold round-trips", { timeout: 20000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  const eventsA = join(eventsDir, "running.jsonl");
  const eventsB = join(eventsDir, "compatible.jsonl");
  const releaseA = join(releases, "running");
  const releaseB = join(releases, "compatible");
  const initialFile = join(directory, "initial.json");
  const addFile = join(directory, "add.json");
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/a.txt", "src/b.txt"]);
  writeJson(initialFile, {
    jobs: [
      controlledJob({
        name: "running",
        cwd: work,
        script,
        events: eventsA,
        release: releaseA,
        writes: ["src/a.txt"],
      }),
    ],
  });
  writeJson(addFile, {
    jobs: [
      controlledJob({
        name: "compatible",
        cwd: work,
        script,
        events: eventsB,
        release: releaseB,
        writes: ["src/b.txt"],
      }),
    ],
  });

  const runner = startRunner(t, queueDir, initialFile, { concurrency: 2 });
  const startedA = await waitForEvent(
    eventsA,
    (event) => event.type === "start",
    runner,
    "the original task to start",
  );
  trackPid(t, startedA.pid);

  const hold = runNode(["queue", "hold", "--dir", queueDir, "--job", "running"]);
  if (process.platform === "linux") {
    assert.equal(hold.status, 0, hold.stderr);
    assert.equal(
      typeof statusJob(parseSingleJsonLine(hold.stdout), "running").pausedAt,
      "string",
    );
    const resume = runNode([
      "queue",
      "resume",
      "--dir",
      queueDir,
      "--job",
      "running",
    ]);
    assert.equal(resume.status, 0, resume.stderr);
    assert.equal(
      Object.hasOwn(statusJob(parseSingleJsonLine(resume.stdout), "running"), "pausedAt"),
      false,
    );
  } else {
    parseError(hold, "CANNOT_PAUSE");
  }

  const secondRunner = runNode(
    ["queue", "start", "--dir", queueDir, "--exit-when-idle"],
    { timeout: 5000 },
  );
  const secondError = parseError(secondRunner);
  assert.ok(secondError.code.length > 0);

  const added = runNode(["queue", "add", "--dir", queueDir, "--file", addFile]);
  assert.equal(added.status, 0, added.stderr);
  parseSingleJsonLine(added.stdout);
  const startedB = await waitForEvent(
    eventsB,
    (event) => event.type === "start",
    runner,
    "the compatible task to start",
  );
  trackPid(t, startedB.pid);

  assert.equal(processExists(startedA.pid), true);
  assert.equal(readEvents(eventsA).filter((event) => event.type === "start").length, 1);
  assert.deepEqual(
    readEvents(eventsA).filter((event) => event.type === "signal"),
    [],
  );
  const active = queueStatus(queueDir);
  assert.equal(statusJob(active, "running").state, "running");
  assert.equal(statusJob(active, "compatible").state, "running");

  writeFileSync(releaseA, "release");
  writeFileSync(releaseB, "release");
  const result = await runner.result;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.signal, null);
  assert.deepEqual(
    readEvents(eventsA).filter((event) => event.type === "signal"),
    [],
  );
  const final = queueStatus(queueDir);
  assert.equal(statusJob(final, "running").state, "done");
  assert.equal(statusJob(final, "compatible").state, "done");
});

test("an insertion conflicting with running and waiting tasks needs a decision while unrelated work continues", { timeout: 25000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  mkdirSync(join(work, "src", "shared"), { recursive: true });
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, [
    "src/shared/old.txt",
    "src/blocker.txt",
    "src/unrelated.txt",
  ]);

  const files = Object.fromEntries(
    ["running", "blocker", "waiting", "unrelated", "urgent"].map((name) => [
      name,
      {
        events: join(eventsDir, `${name}.jsonl`),
        release: join(releases, name),
      },
    ]),
  );
  const initialFile = join(directory, "initial.json");
  const addFile = join(directory, "urgent.json");
  writeJson(initialFile, {
    jobs: [
      controlledJob({
        name: "running",
        cwd: work,
        script,
        ...files.running,
        writes: ["src/shared"],
      }),
      controlledJob({
        name: "blocker",
        cwd: work,
        script,
        ...files.blocker,
        writes: ["src/blocker.txt"],
      }),
      controlledJob({
        name: "waiting",
        cwd: work,
        script,
        ...files.waiting,
        writes: ["src/shared/old.txt"],
      }),
      controlledJob({
        name: "unrelated",
        cwd: work,
        script,
        ...files.unrelated,
        writes: ["src/unrelated.txt"],
      }),
    ],
  });
  writeJson(addFile, {
    jobs: [
      controlledJob({
        name: "urgent",
        cwd: work,
        script,
        ...files.urgent,
        writes: ["src/shared/old.txt"],
      }),
    ],
  });

  const runner = startRunner(t, queueDir, initialFile, { concurrency: 2 });
  const runningStart = await waitForEvent(
    files.running.events,
    (event) => event.type === "start",
    runner,
    "the conflicting running task",
  );
  const blockerStart = await waitForEvent(
    files.blocker.events,
    (event) => event.type === "start",
    runner,
    "the second occupied slot",
  );
  trackPid(t, runningStart.pid);
  trackPid(t, blockerStart.pid);

  const added = runNode(["queue", "add", "--dir", queueDir, "--file", addFile]);
  assert.equal(added.status, 0, added.stderr);
  parseSingleJsonLine(added.stdout);
  let status = queueStatus(queueDir);
  assert.equal(statusJob(status, "urgent").state, "needs_decision");
  assert.equal(statusJob(status, "waiting").state, "held");
  assert.equal(statusJob(status, "waiting").reason, "urgent");
  assert.equal(status.needsDecision.includes("urgent"), true);
  const conflictText = JSON.stringify(statusJob(status, "urgent").conflicts);
  assert.equal(conflictText.includes("running"), true);
  assert.equal(conflictText.includes("waiting"), true);

  const first = runNode([
    "queue",
    "decide",
    "--dir",
    queueDir,
    "--job",
    "urgent",
    "--action",
    "first",
  ]);
  parseError(first, "CANNOT_PAUSE");
  assert.equal(processExists(runningStart.pid), true);
  assert.deepEqual(
    readEvents(files.running.events).filter((event) => event.type === "signal"),
    [],
  );

  writeFileSync(files.blocker.release, "release");
  const unrelatedStart = await waitForEvent(
    files.unrelated.events,
    (event) => event.type === "start",
    runner,
    "unrelated work to use the free slot",
  );
  trackPid(t, unrelatedStart.pid);
  assert.equal(existsSync(files.waiting.events), false);
  assert.equal(existsSync(files.urgent.events), false);
  assert.equal(processExists(runningStart.pid), true);
  writeFileSync(files.unrelated.release, "release");
  await waitForEvent(
    files.unrelated.events,
    (event) => event.type === "end",
    runner,
    "unrelated work to finish",
  );

  const after = runNode([
    "queue",
    "decide",
    "--dir",
    queueDir,
    "--job",
    "urgent",
    "--action",
    "after",
  ]);
  assert.equal(after.status, 0, after.stderr);
  parseSingleJsonLine(after.stdout);
  status = queueStatus(queueDir);
  assert.equal(statusJob(status, "waiting").state, "queued");
  assert.equal(statusJob(status, "urgent").state, "queued");

  writeFileSync(files.running.release, "release");
  const waitingStart = await waitForEvent(
    files.waiting.events,
    (event) => event.type === "start",
    runner,
    "the older waiting task to resume first",
  );
  trackPid(t, waitingStart.pid);
  assert.equal(existsSync(files.urgent.events), false);
  writeFileSync(files.waiting.release, "release");
  const urgentStart = await waitForEvent(
    files.urgent.events,
    (event) => event.type === "start",
    runner,
    "the after-decision task",
  );
  trackPid(t, urgentStart.pid);
  writeFileSync(files.urgent.release, "release");

  const result = await runner.result;
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    readEvents(files.running.events).filter((event) => event.type === "signal"),
    [],
  );
  status = queueStatus(queueDir);
  for (const name of ["running", "blocker", "waiting", "unrelated", "urgent"]) {
    assert.equal(statusJob(status, name).state, "done", name);
  }
});

test("indirect conflicts do not hold an unstarted task that does not overlap the insertion", { timeout: 20000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  const runningEvents = join(eventsDir, "running.jsonl");
  const waitingEvents = join(eventsDir, "waiting.jsonl");
  const urgentEvents = join(eventsDir, "urgent.jsonl");
  const runningRelease = join(releases, "running");
  const waitingRelease = join(releases, "waiting");
  const urgentRelease = join(releases, "urgent");
  const initialFile = join(directory, "initial.json");
  const addFile = join(directory, "urgent.json");
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/shared/old.txt", "src/shared/new.txt"]);
  writeJson(initialFile, {
    jobs: [
      controlledJob({
        name: "running",
        cwd: work,
        script,
        events: runningEvents,
        release: runningRelease,
        writes: ["src/shared"],
      }),
      controlledJob({
        name: "waiting",
        cwd: work,
        script,
        events: waitingEvents,
        release: waitingRelease,
        writes: ["src/shared/old.txt"],
      }),
    ],
  });
  writeJson(addFile, {
    jobs: [
      controlledJob({
        name: "urgent",
        cwd: work,
        script,
        events: urgentEvents,
        release: urgentRelease,
        writes: ["src/shared/new.txt"],
      }),
    ],
  });

  const runner = startRunner(t, queueDir, initialFile, { concurrency: 1 });
  const runningStart = await waitForEvent(
    runningEvents,
    (event) => event.type === "start",
    runner,
    "the common conflicting task",
  );
  trackPid(t, runningStart.pid);

  const added = runNode(["queue", "add", "--dir", queueDir, "--file", addFile]);
  assert.equal(added.status, 0, added.stderr);
  parseSingleJsonLine(added.stdout);
  let status = queueStatus(queueDir);
  assert.equal(statusJob(status, "running").state, "running");
  assert.equal(statusJob(status, "waiting").state, "queued");
  assert.equal(statusJob(status, "urgent").state, "needs_decision");
  const conflictText = JSON.stringify(statusJob(status, "urgent").conflicts);
  assert.equal(conflictText.includes("running"), true);
  assert.equal(conflictText.includes("waiting"), false);
  assert.equal(existsSync(waitingEvents), false);
  assert.equal(existsSync(urgentEvents), false);

  writeFileSync(runningRelease, "release");
  const waitingStart = await waitForEvent(
    waitingEvents,
    (event) => event.type === "start",
    runner,
    "the indirectly related waiting task",
  );
  trackPid(t, waitingStart.pid);
  status = queueStatus(queueDir);
  assert.equal(statusJob(status, "running").state, "done");
  assert.equal(statusJob(status, "waiting").state, "running");
  assert.equal(statusJob(status, "urgent").state, "needs_decision");
  assert.equal(existsSync(urgentEvents), false);

  const dropped = runNode([
    "queue",
    "decide",
    "--dir",
    queueDir,
    "--job",
    "urgent",
    "--action",
    "drop",
  ]);
  assert.equal(dropped.status, 0, dropped.stderr);
  parseSingleJsonLine(dropped.stdout);
  writeFileSync(waitingRelease, "release");

  const result = await runner.result;
  assert.equal(result.status, 0, result.stderr);
  status = queueStatus(queueDir);
  assert.equal(statusJob(status, "running").state, "done");
  assert.equal(statusJob(status, "waiting").state, "done");
  assert.equal(statusJob(status, "urgent").state, "dropped");
  assert.equal(existsSync(urgentEvents), false);
});

test("first can reorder only unstarted conflicts added without a runner", { timeout: 20000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  const oldEvents = join(eventsDir, "old.jsonl");
  const newEvents = join(eventsDir, "new.jsonl");
  const oldRelease = join(releases, "old");
  const newRelease = join(releases, "new");
  const oldFile = join(directory, "old.json");
  const newFile = join(directory, "new.json");
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/shared.txt"]);
  writeJson(oldFile, {
    jobs: [
      controlledJob({
        name: "old",
        cwd: work,
        script,
        events: oldEvents,
        release: oldRelease,
        writes: ["src/shared.txt"],
      }),
    ],
  });
  writeJson(newFile, {
    jobs: [
      controlledJob({
        name: "new",
        cwd: work,
        script,
        events: newEvents,
        release: newRelease,
        writes: ["src/shared.txt"],
      }),
    ],
  });

  initializeQueue(queueDir);
  const oldAdded = runNode(["queue", "add", "--dir", queueDir, "--file", oldFile]);
  assert.equal(oldAdded.status, 0, oldAdded.stderr);
  const newAdded = runNode(["queue", "add", "--dir", queueDir, "--file", newFile]);
  assert.equal(newAdded.status, 0, newAdded.stderr);
  let status = queueStatus(queueDir);
  assert.equal(statusJob(status, "new").state, "needs_decision");
  assert.equal(statusJob(status, "old").state, "held");

  const decided = runNode([
    "queue",
    "decide",
    "--dir",
    queueDir,
    "--job",
    "new",
    "--action",
    "first",
  ]);
  assert.equal(decided.status, 0, decided.stderr);
  parseSingleJsonLine(decided.stdout);

  const runner = startRunner(t, queueDir, null, { concurrency: 2 });
  const newStart = await waitForEvent(
    newEvents,
    (event) => event.type === "start",
    runner,
    "the first-decided task",
  );
  trackPid(t, newStart.pid);
  assert.equal(existsSync(oldEvents), false);
  writeFileSync(newRelease, "release");
  const oldStart = await waitForEvent(
    oldEvents,
    (event) => event.type === "start",
    runner,
    "the displaced task",
  );
  trackPid(t, oldStart.pid);
  writeFileSync(oldRelease, "release");
  const result = await runner.result;
  assert.equal(result.status, 0, result.stderr);
  status = queueStatus(queueDir);
  assert.equal(statusJob(status, "new").state, "done");
  assert.equal(statusJob(status, "old").state, "done");
});

test("drop withdraws a needs-decision job and automatically restores the held task", { timeout: 15000 }, (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  const oldEvents = join(eventsDir, "old.jsonl");
  const droppedEvents = join(eventsDir, "dropped.jsonl");
  const oldRelease = join(releases, "old");
  const oldFile = join(directory, "old.json");
  const droppedFile = join(directory, "dropped.json");
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/shared.txt"]);
  writeJson(oldFile, {
    jobs: [
      controlledJob({
        name: "old",
        cwd: work,
        script,
        events: oldEvents,
        release: oldRelease,
        writes: ["src/shared.txt"],
      }),
    ],
  });
  writeJson(droppedFile, {
    jobs: [
      controlledJob({
        name: "withdrawn",
        cwd: work,
        script,
        events: droppedEvents,
        release: join(releases, "withdrawn"),
        writes: ["src/shared.txt"],
      }),
    ],
  });

  initializeQueue(queueDir);
  assert.equal(
    runNode(["queue", "add", "--dir", queueDir, "--file", oldFile]).status,
    0,
  );
  assert.equal(
    runNode(["queue", "add", "--dir", queueDir, "--file", droppedFile]).status,
    0,
  );
  const dropped = runNode([
    "queue",
    "decide",
    "--dir",
    queueDir,
    "--job",
    "withdrawn",
    "--action",
    "drop",
  ]);
  assert.equal(dropped.status, 0, dropped.stderr);
  let status = queueStatus(queueDir);
  assert.equal(statusJob(status, "withdrawn").state, "dropped");
  assert.equal(statusJob(status, "old").state, "queued");

  writeFileSync(oldRelease, "release");
  const result = runNode([
    "queue",
    "start",
    "--dir",
    queueDir,
    "--concurrency",
    "1",
    "--exit-when-idle",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(oldEvents), true);
  assert.equal(existsSync(droppedEvents), false);
  status = queueStatus(queueDir);
  assert.equal(statusJob(status, "old").state, "done");
  assert.equal(statusJob(status, "withdrawn").state, "dropped");
});

test("hold and resume work without a runner, and an idle held queue exits 3", { timeout: 15000 }, (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  const events = join(eventsDir, "held.jsonl");
  const release = join(releases, "held");
  const jobsFile = join(directory, "jobs.json");
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/held.txt"]);
  writeJson(jobsFile, {
    jobs: [
      controlledJob({
        name: "held-job",
        cwd: work,
        script,
        events,
        release,
        writes: ["src/held.txt"],
      }),
    ],
  });

  initializeQueue(queueDir);
  assert.equal(
    runNode(["queue", "add", "--dir", queueDir, "--file", jobsFile]).status,
    0,
  );
  const held = runNode(["queue", "hold", "--dir", queueDir, "--job", "held-job"]);
  assert.equal(held.status, 0, held.stderr);
  assert.equal(statusJob(queueStatus(queueDir), "held-job").state, "held");

  const idle = runNode([
    "queue",
    "start",
    "--dir",
    queueDir,
    "--exit-when-idle",
  ]);
  assert.equal(idle.status, 3, idle.stderr);
  assert.equal(existsSync(events), false);

  const resumed = runNode([
    "queue",
    "resume",
    "--dir",
    queueDir,
    "--job",
    "held-job",
  ]);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(statusJob(queueStatus(queueDir), "held-job").state, "queued");
  writeFileSync(release, "release");
  const completed = runNode([
    "queue",
    "start",
    "--dir",
    queueDir,
    "--exit-when-idle",
  ]);
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(statusJob(queueStatus(queueDir), "held-job").state, "done");
});

test("retry requeues a failed task, increments its output attempt, and clears exit code 2 on success", { timeout: 15000 }, (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const events = join(directory, "attempts.jsonl");
  const counter = join(directory, "counter.txt");
  const script = join(directory, "retry-worker.mjs");
  const jobsFile = join(directory, "jobs.json");
  mkdirSync(work);
  createFiles(work, ["src/retry.txt"]);
  writeFileSync(counter, "0");
  writeFileSync(
    script,
    `
      import { appendFileSync, readFileSync, writeFileSync, writeSync } from "node:fs";
      const [counter, events] = process.argv.slice(2);
      const record = (type, details = {}) => appendFileSync(events, JSON.stringify({ type, pid: process.pid, ...details }) + "\\n");
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
        process.on(signal, () => record("signal", { signal }));
      }
      const attempt = Number(readFileSync(counter, "utf8")) + 1;
      writeFileSync(counter, String(attempt));
      record("start", { attempt });
      writeSync(1, "attempt-" + attempt);
      writeSync(2, "stderr-" + attempt);
      record("end", { attempt, code: attempt === 1 ? 7 : 0 });
      process.exit(attempt === 1 ? 7 : 0);
    `,
  );
  writeJson(jobsFile, {
    jobs: [
      {
        name: "retry-job",
        command: [process.execPath, script, counter, events],
        cwd: work,
        timeoutSeconds: 0,
        writes: ["src/retry.txt"],
      },
    ],
  });

  initializeQueue(queueDir);
  assert.equal(
    runNode(["queue", "add", "--dir", queueDir, "--file", jobsFile]).status,
    0,
  );
  const first = runNode([
    "queue",
    "start",
    "--dir",
    queueDir,
    "--exit-when-idle",
  ]);
  assert.equal(first.status, 2, first.stderr);
  let status = queueStatus(queueDir);
  assert.equal(statusJob(status, "retry-job").state, "failed");
  assert.equal(statusJob(status, "retry-job").reason, "exit_nonzero");
  const firstOut = join(queueDir, "out", "retry-job-1.txt");
  const firstErr = join(queueDir, "out", "retry-job-1.stderr.txt");
  assert.equal(readFileSync(firstOut, "utf8"), "attempt-1");
  assert.equal(readFileSync(firstErr, "utf8"), "stderr-1");
  assertPrivateFile(firstOut);
  assertPrivateFile(firstErr);

  const retried = runNode([
    "queue",
    "retry",
    "--dir",
    queueDir,
    "--job",
    "retry-job",
  ]);
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(statusJob(queueStatus(queueDir), "retry-job").state, "queued");

  const second = runNode([
    "queue",
    "start",
    "--dir",
    queueDir,
    "--exit-when-idle",
  ]);
  assert.equal(second.status, 0, second.stderr);
  status = queueStatus(queueDir);
  assert.equal(statusJob(status, "retry-job").state, "done");
  const secondOut = join(queueDir, "out", "retry-job-2.txt");
  const secondErr = join(queueDir, "out", "retry-job-2.stderr.txt");
  assert.equal(readFileSync(secondOut, "utf8"), "attempt-2");
  assert.equal(readFileSync(secondErr, "utf8"), "stderr-2");
  assertPrivateFile(secondOut);
  assertPrivateFile(secondErr);
  assert.equal(readFileSync(counter, "utf8"), "2");
});

test("conflicts inside one batch follow file order without needs_decision and do not block unrelated batch work", { timeout: 20000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/shared.txt", "src/unrelated.txt"]);
  const names = ["first", "second", "unrelated"];
  const data = Object.fromEntries(
    names.map((name) => [
      name,
      { events: join(eventsDir, `${name}.jsonl`), release: join(releases, name) },
    ]),
  );
  const jobsFile = join(directory, "jobs.json");
  writeJson(jobsFile, {
    jobs: [
      controlledJob({
        name: "first",
        cwd: work,
        script,
        ...data.first,
        writes: ["src/shared.txt"],
      }),
      controlledJob({
        name: "second",
        cwd: work,
        script,
        ...data.second,
        writes: ["src/shared.txt"],
      }),
      controlledJob({
        name: "unrelated",
        cwd: work,
        script,
        ...data.unrelated,
        writes: ["src/unrelated.txt"],
      }),
    ],
  });

  const runner = startRunner(t, queueDir, jobsFile, { concurrency: 3 });
  const first = await waitForEvent(
    data.first.events,
    (event) => event.type === "start",
    runner,
    "the first conflicting batch job",
  );
  const unrelated = await waitForEvent(
    data.unrelated.events,
    (event) => event.type === "start",
    runner,
    "the unrelated batch job",
  );
  trackPid(t, first.pid);
  trackPid(t, unrelated.pid);
  assert.equal(existsSync(data.second.events), false);
  let status = queueStatus(queueDir);
  assert.deepEqual(status.needsDecision, []);
  assert.equal(statusJob(status, "second").state, "queued");

  writeFileSync(data.first.release, "release");
  const second = await waitForEvent(
    data.second.events,
    (event) => event.type === "start",
    runner,
    "the second conflicting batch job",
  );
  trackPid(t, second.pid);
  writeFileSync(data.second.release, "release");
  writeFileSync(data.unrelated.release, "release");
  const result = await runner.result;
  assert.equal(result.status, 0, result.stderr);
  status = queueStatus(queueDir);
  assert.deepEqual(status.needsDecision, []);
  for (const name of names) assert.equal(statusJob(status, name).state, "done");
});

test("duplicate names reject an entire add batch both within the batch and against queue history", (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const script = writeControlledWorker(directory);
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/seed.txt", "src/fresh.txt", "src/dup.txt"]);

  const make = (name, write) =>
    controlledJob({
      name,
      cwd: work,
      script,
      events: join(eventsDir, `${name}-${write}.jsonl`),
      release: join(releases, `${name}-${write}`),
      writes: [write],
    });
  const seedFile = join(directory, "seed.json");
  writeJson(seedFile, { jobs: [make("seed", "src/seed.txt")] });
  initializeQueue(queueDir);
  assert.equal(
    runNode(["queue", "add", "--dir", queueDir, "--file", seedFile]).status,
    0,
  );

  const existingDuplicate = join(directory, "existing-duplicate.json");
  writeJson(existingDuplicate, {
    jobs: [make("fresh", "src/fresh.txt"), make("seed", "src/seed.txt")],
  });
  parseError(
    runNode(["queue", "add", "--dir", queueDir, "--file", existingDuplicate]),
    "INVALID_ARGUMENT",
  );
  assert.deepEqual(queueStatus(queueDir).jobs.map((job) => job.name), ["seed"]);

  const internalDuplicate = join(directory, "internal-duplicate.json");
  writeJson(internalDuplicate, {
    jobs: [make("dup", "src/dup.txt"), make("dup", "src/fresh.txt")],
  });
  parseError(
    runNode(["queue", "add", "--dir", queueDir, "--file", internalDuplicate]),
    "INVALID_ARGUMENT",
  );
  assert.deepEqual(queueStatus(queueDir).jobs.map((job) => job.name), ["seed"]);
});

test("concurrent add commands are serialized without losing either batch", { timeout: 20000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  const names = ["seed", "left-a", "left-b", "right-a", "right-b"];
  createFiles(work, names.map((name) => `src/${name}.txt`));
  for (const name of names) writeFileSync(join(releases, name), "release");

  const make = (name) =>
    controlledJob({
      name,
      cwd: work,
      script,
      events: join(eventsDir, `${name}.jsonl`),
      release: join(releases, name),
      writes: [`src/${name}.txt`],
    });
  const seedFile = join(directory, "seed.json");
  const leftFile = join(directory, "left.json");
  const rightFile = join(directory, "right.json");
  writeJson(seedFile, { jobs: [make("seed")] });
  writeJson(leftFile, { jobs: [make("left-a"), make("left-b")] });
  writeJson(rightFile, { jobs: [make("right-a"), make("right-b")] });
  initializeQueue(queueDir);
  assert.equal(
    runNode(["queue", "add", "--dir", queueDir, "--file", seedFile]).status,
    0,
  );

  const left = spawnNode(["queue", "add", "--dir", queueDir, "--file", leftFile]);
  const right = spawnNode(["queue", "add", "--dir", queueDir, "--file", rightFile]);
  const [leftResult, rightResult] = await Promise.all([left.result, right.result]);
  assert.equal(leftResult.status, 0, leftResult.stderr);
  assert.equal(rightResult.status, 0, rightResult.stderr);
  parseSingleJsonLine(leftResult.stdout);
  parseSingleJsonLine(rightResult.stdout);
  assert.deepEqual(
    queueStatus(queueDir).jobs.map((job) => job.name).sort(),
    [...names].sort(),
  );

  const run = runNode([
    "queue",
    "start",
    "--dir",
    queueDir,
    "--concurrency",
    "5",
    "--exit-when-idle",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const final = queueStatus(queueDir);
  for (const name of names) assert.equal(statusJob(final, name).state, "done");
});

test("closed runner stdout does not prevent running work from finishing and being recorded", { timeout: 20000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  const events = join(eventsDir, "closed-stdout.jsonl");
  const release = join(releases, "closed-stdout");
  const jobsFile = join(directory, "jobs.json");
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/closed-stdout.txt"]);
  writeJson(jobsFile, {
    jobs: [
      controlledJob({
        name: "closed-stdout",
        cwd: work,
        script,
        events,
        release,
        writes: ["src/closed-stdout.txt"],
      }),
    ],
  });

  const runner = startRunner(t, queueDir, jobsFile, { concurrency: 1 });
  const start = await waitForEvent(
    events,
    (event) => event.type === "start",
    runner,
    "the closed-stdout task",
  );
  trackPid(t, start.pid);
  runner.child.stdout.destroy();
  assert.equal(runner.child.stdout.destroyed, true);
  await boundedDelay(100);
  assert.equal(runner.child.exitCode, null);
  assert.equal(runner.child.signalCode, null);
  assert.equal(processExists(start.pid), true);
  assert.deepEqual(readEvents(events).filter((event) => event.type === "signal"), []);

  writeFileSync(release, "release");
  await waitForEvent(
    events,
    (event) => event.type === "end" && event.why === "release",
    runner,
    "the closed-stdout task to finish",
  );
  const result = await runner.result;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.signal, null);
  const status = queueStatus(queueDir);
  const job = statusJob(status, "closed-stdout");
  assert.equal(job.state, "done");
  assert.equal(job.ok, true);
  assert.equal(readFileSync(job.out, "utf8").startsWith("output:closed-stdout:"), true);
  assert.deepEqual(readEvents(events).filter((event) => event.type === "signal"), []);
});

test("one SIGTERM stops dispatch but sends no worker signal; a later runner completes queued work", { timeout: 25000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX signal semantics are required by this contract");
    return;
  }
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/a.txt", "src/b.txt"]);
  const aEvents = join(eventsDir, "a.jsonl");
  const bEvents = join(eventsDir, "b.jsonl");
  const aRelease = join(releases, "a");
  const bRelease = join(releases, "b");
  const jobsFile = join(directory, "jobs.json");
  writeJson(jobsFile, {
    jobs: [
      controlledJob({
        name: "a",
        cwd: work,
        script,
        events: aEvents,
        release: aRelease,
        writes: ["src/a.txt"],
      }),
      controlledJob({
        name: "b",
        cwd: work,
        script,
        events: bEvents,
        release: bRelease,
        writes: ["src/b.txt"],
      }),
    ],
  });

  const runner = startRunner(t, queueDir, jobsFile, { concurrency: 1 });
  const start = await waitForEvent(
    aEvents,
    (event) => event.type === "start",
    runner,
    "the first signal-test task",
  );
  trackPid(t, start.pid);
  assert.equal(runner.child.kill("SIGTERM"), true);
  await boundedDelay(200);
  assert.equal(runner.child.exitCode, null);
  assert.equal(runner.child.signalCode, null);
  assert.equal(processExists(start.pid), true);
  assert.deepEqual(readEvents(aEvents).filter((event) => event.type === "signal"), []);
  writeFileSync(aRelease, "release");
  const stopped = await runner.result;
  assert.equal(stopped.signal, null);
  assert.equal(Number.isInteger(stopped.status), true);
  let status = queueStatus(queueDir);
  assert.equal(statusJob(status, "a").state, "done");
  assert.equal(statusJob(status, "b").state, "queued");
  assert.equal(existsSync(bEvents), false);
  assert.deepEqual(readEvents(aEvents).filter((event) => event.type === "signal"), []);

  writeFileSync(bRelease, "release");
  const restarted = runNode([
    "queue",
    "start",
    "--dir",
    queueDir,
    "--concurrency",
    "1",
    "--exit-when-idle",
  ]);
  assert.equal(restarted.status, 0, restarted.stderr);
  status = queueStatus(queueDir);
  assert.equal(statusJob(status, "b").state, "done");
});

test("a second SIGTERM stops the running worker exactly once and records failed/stopped", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX signal semantics are required by this contract");
    return;
  }
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  const events = join(eventsDir, "worker.jsonl");
  const release = join(releases, "never-released");
  const jobsFile = join(directory, "jobs.json");
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/signal.txt"]);
  writeJson(jobsFile, {
    jobs: [
      controlledJob({
        name: "signal-job",
        cwd: work,
        script,
        events,
        release,
        writes: ["src/signal.txt"],
        signalAction: "exit",
      }),
    ],
  });

  const runner = startRunner(t, queueDir, jobsFile, { concurrency: 1 });
  const start = await waitForEvent(
    events,
    (event) => event.type === "start",
    runner,
    "the double-signal worker",
  );
  trackPid(t, start.pid);
  assert.equal(runner.child.kill("SIGTERM"), true);
  await boundedDelay(200);
  assert.equal(runner.child.exitCode, null);
  assert.equal(runner.child.signalCode, null);
  assert.equal(processExists(start.pid), true);
  assert.deepEqual(readEvents(events).filter((event) => event.type === "signal"), []);
  assert.equal(runner.child.kill("SIGTERM"), true);
  await waitForEvent(
    events,
    (event) => event.type === "signal" && event.signal === "SIGTERM",
    runner,
    "the worker SIGTERM from the second runner signal",
  );
  const result = await runner.result;
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.signal, null);
  const signals = readEvents(events).filter((event) => event.type === "signal");
  assert.deepEqual(signals.map((event) => event.signal), ["SIGTERM"]);
  const status = queueStatus(queueDir);
  const job = statusJob(status, "signal-job");
  assert.equal(job.state, "failed");
  assert.equal(job.reason, "stopped");
  assert.equal(job.ok, false);
});

test("SIGKILL leaves a stale runner lock; restart marks running work interrupted without rerunning it", { timeout: 20000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX signal semantics are required by this contract");
    return;
  }
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  const events = join(eventsDir, "orphan.jsonl");
  const release = join(releases, "orphan");
  const jobsFile = join(directory, "jobs.json");
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/orphan.txt"]);
  writeJson(jobsFile, {
    jobs: [
      controlledJob({
        name: "orphaned",
        cwd: work,
        script,
        events,
        release,
        writes: ["src/orphan.txt"],
      }),
    ],
  });

  const runner = startRunner(t, queueDir, jobsFile, { concurrency: 1 });
  const start = await waitForEvent(
    events,
    (event) => event.type === "start",
    runner,
    "the task whose runner will be killed",
  );
  trackPid(t, start.pid);
  runner.child.kill("SIGKILL");
  const killed = await runner.result;
  assert.equal(killed.signal, "SIGKILL");
  assert.equal(processExists(start.pid), true);

  const restarted = runNode(
    ["queue", "start", "--dir", queueDir, "--exit-when-idle"],
    { timeout: 10000 },
  );
  assert.notEqual(restarted.status, 1, restarted.stderr);
  assert.equal(restarted.signal, null);
  const status = queueStatus(queueDir);
  assert.equal(statusJob(status, "orphaned").state, "interrupted");
  assert.equal(readEvents(events).filter((event) => event.type === "start").length, 1);
  assert.deepEqual(readEvents(events).filter((event) => event.type === "signal"), []);
  assert.equal(processExists(start.pid), true);

  writeFileSync(release, "release");
  await waitForEvent(
    events,
    (event) => event.type === "end",
    null,
    "the orphaned process to finish after explicit release",
  );
  assert.equal(readEvents(events).filter((event) => event.type === "start").length, 1);
  assert.equal(statusJob(queueStatus(queueDir), "orphaned").state, "interrupted");
});

test("start marks running state interrupted without a runner lock and does not rerun the task", { timeout: 15000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  const events = join(eventsDir, "interrupted-without-lock.jsonl");
  const release = join(releases, "interrupted-without-lock");
  const jobsFile = join(directory, "jobs.json");
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/interrupted.txt"]);
  writeJson(jobsFile, {
    jobs: [
      controlledJob({
        name: "interrupted-without-lock",
        cwd: work,
        script,
        events,
        release,
        writes: ["src/interrupted.txt"],
      }),
    ],
  });

  const runner = startRunner(t, queueDir, jobsFile, { concurrency: 1 });
  const started = await waitForEvent(
    events,
    (event) => event.type === "start",
    runner,
    "the task whose running state will be restored",
  );
  trackPid(t, started.pid);
  await waitForState(
    queueDir,
    (state) =>
      state.jobs.find((job) => job.name === "interrupted-without-lock")
        ?.state === "running",
    runner,
    "the genuine running state to be persisted",
  );
  const statePath = join(queueDir, "state.json");
  const runningStateBytes = readFileSync(statePath);

  writeFileSync(release, "release");
  const completed = await runner.result;
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(completed.signal, null);
  let status = queueStatus(queueDir);
  assert.equal(status.runner.active, false);
  assert.equal(statusJob(status, "interrupted-without-lock").state, "done");
  assert.equal(readEvents(events).filter((event) => event.type === "start").length, 1);

  writeFileSync(statePath, runningStateBytes);
  status = queueStatus(queueDir);
  assert.equal(status.runner.active, false);
  assert.equal(statusJob(status, "interrupted-without-lock").state, "running");

  const restarted = runNode(
    ["queue", "start", "--dir", queueDir, "--exit-when-idle"],
    { timeout: 10000 },
  );
  assert.notEqual(restarted.status, 1, restarted.stderr);
  assert.equal(restarted.signal, null);

  status = queueStatus(queueDir);
  assert.equal(status.runner.active, false);
  assert.equal(
    statusJob(status, "interrupted-without-lock").state,
    "interrupted",
  );
  assert.equal(readEvents(events).filter((event) => event.type === "start").length, 1);
});

test("corrupted and future state files are rejected as INVALID_STATE without replacement", (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const script = writeControlledWorker(directory);
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const jobsFile = join(directory, "jobs.json");
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/state.txt", "src/other.txt"]);
  const job = controlledJob({
    name: "state-job",
    cwd: work,
    script,
    events: join(eventsDir, "state.jsonl"),
    release: join(releases, "state"),
    writes: ["src/state.txt"],
  });
  writeJson(jobsFile, { jobs: [job] });
  initializeQueue(queueDir);
  assert.equal(
    runNode(["queue", "add", "--dir", queueDir, "--file", jobsFile]).status,
    0,
  );
  const statePath = join(queueDir, "state.json");
  const validText = readFileSync(statePath, "utf8");
  const valid = JSON.parse(validText);
  assert.equal(valid.contract, "pm.task-queue");
  assert.equal(valid.version, 1);

  const corrupted = '{"contract":"pm.task-queue","version":1';
  writeFileSync(statePath, corrupted);
  const corruptResult = runNode(["queue", "status", "--dir", queueDir]);
  parseError(corruptResult, "INVALID_STATE");
  assert.equal(readFileSync(statePath, "utf8"), corrupted);

  writeFileSync(statePath, validText);
  const future = { ...valid, version: valid.version + 1 };
  const futureText = `${JSON.stringify(future)}\n`;
  writeFileSync(statePath, futureText);
  const secondFile = join(directory, "second.json");
  writeJson(secondFile, {
    jobs: [
      controlledJob({
        name: "other-job",
        cwd: work,
        script,
        events: join(eventsDir, "other.jsonl"),
        release: join(releases, "other"),
        writes: ["src/other.txt"],
      }),
    ],
  });
  const futureResult = runNode([
    "queue",
    "add",
    "--dir",
    queueDir,
    "--file",
    secondFile,
  ]);
  parseError(futureResult, "INVALID_STATE");
  assert.equal(readFileSync(statePath, "utf8"), futureText);
});

test("state omits prompt text and environment, while queue, state, prompt, stdout and stderr files stay private", { timeout: 15000 }, (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const queueDir = join(directory, "queue");
  const eventsDir = join(directory, "events");
  const releases = join(directory, "releases");
  const script = writeControlledWorker(directory);
  const events = join(eventsDir, "private.jsonl");
  const release = join(releases, "private");
  const jobsFile = join(directory, "jobs.json");
  const prompt = "T037 private prompt body must not enter state.json";
  const environmentName = "T037_PRIVATE_ENVIRONMENT_NAME";
  const environmentValue = `environment-value-${process.pid}-${basename(directory)}`;
  const env = { [environmentName]: environmentValue };
  mkdirSync(work);
  mkdirSync(eventsDir);
  mkdirSync(releases);
  createFiles(work, ["src/private.txt"]);
  writeFileSync(release, "release");
  writeJson(jobsFile, {
    jobs: [
      controlledJob({
        name: "private-job",
        cwd: work,
        script,
        events,
        release,
        writes: ["src/private.txt"],
        prompt,
        stderr: "synthetic stderr",
      }),
    ],
  });

  initializeQueue(queueDir, { env });
  const added = runNode(
    ["queue", "add", "--dir", queueDir, "--file", jobsFile],
    { env },
  );
  assert.equal(added.status, 0, added.stderr);
  const statePath = join(queueDir, "state.json");
  const initialStateText = readFileSync(statePath, "utf8");
  assert.equal(initialStateText.includes(prompt), false);
  assert.equal(initialStateText.includes(environmentName), false);
  assert.equal(initialStateText.includes(environmentValue), false);
  assertPosixMode(statSync(queueDir).mode, 0o700);
  assertPrivateFile(statePath);

  const promptFiles = allRegularFiles(queueDir).filter((path) => {
    if (path === statePath) return false;
    try {
      return readFileSync(path, "utf8").includes(prompt);
    } catch {
      return false;
    }
  });
  assert.equal(promptFiles.length, 1);
  assertPrivateFile(promptFiles[0]);

  const run = runNode(
    ["queue", "start", "--dir", queueDir, "--exit-when-idle"],
    { env },
  );
  assert.equal(run.status, 0, run.stderr);
  const status = queueStatus(queueDir, { env });
  assertStatusShape(status);
  const job = statusJob(status, "private-job");
  assert.equal(job.state, "done");
  assert.equal(job.ok, true);
  assert.equal(basename(job.out), "private-job-1.txt");
  assert.equal(readFileSync(job.out, "utf8").startsWith("output:private-job:"), true);
  const stderrPath = join(dirname(job.out), "private-job-1.stderr.txt");
  assert.equal(readFileSync(stderrPath, "utf8"), "synthetic stderr");
  assertPrivateFile(job.out);
  assertPrivateFile(stderrPath);
  assertPrivateFile(statePath);
  const finalStateText = readFileSync(statePath, "utf8");
  assert.equal(finalStateText.includes(prompt), false);
  assert.equal(finalStateText.includes(environmentName), false);
  assert.equal(finalStateText.includes(environmentValue), false);
});

test("existing run and jobs commands retain their output contracts and jobs still rejects writes", (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "work");
  const script = join(directory, "legacy-worker.mjs");
  const marker = join(directory, "must-not-run");
  const runOut = join(directory, "run-output.txt");
  const jobsFile = join(directory, "jobs.json");
  const jobsOut = join(directory, "jobs-out");
  const invalidJobsFile = join(directory, "invalid-jobs.json");
  const invalidOut = join(directory, "invalid-out");
  mkdirSync(work);
  writeFileSync(
    script,
    `
      import { writeFileSync } from "node:fs";
      if (process.argv[2] !== "-") writeFileSync(process.argv[2], "ran");
      process.stdout.write("legacy-output");
    `,
  );

  const run = runNode([
    "run",
    "--cwd",
    work,
    "--out",
    runOut,
    "--",
    process.execPath,
    script,
    "-",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const runPayload = parseSingleJsonLine(run.stdout);
  assert.equal(runPayload.ok, true);
  assert.equal(runPayload.reason, null);
  assert.equal(runPayload.out, runOut);
  assert.equal(Object.hasOwn(runPayload, "text"), false);
  assert.equal(readFileSync(runOut, "utf8"), "legacy-output");
  assertPrivateFile(runOut);

  writeJson(jobsFile, {
    jobs: [
      {
        name: "legacy-job",
        command: [process.execPath, script, "-"],
        cwd: work,
        timeoutSeconds: 0,
      },
    ],
  });
  const jobs = runNode([
    "jobs",
    "--file",
    jobsFile,
    "--out-dir",
    jobsOut,
  ]);
  assert.equal(jobs.status, 0, jobs.stderr);
  const jobLines = parseJsonLines(jobs.stdout);
  assert.equal(jobLines.length, 2);
  assert.equal(jobLines[0].name, "legacy-job");
  assert.equal(jobLines[0].ok, true);
  assert.deepEqual(jobLines[1], {
    summary: { rounds: 1, completed: 1, failed: 0, stoppedBy: "repeat" },
  });
  assert.equal(
    readFileSync(join(jobsOut, "round-1", "legacy-job.txt"), "utf8"),
    "legacy-output",
  );

  writeJson(invalidJobsFile, {
    jobs: [
      {
        name: "must-not-run",
        command: [process.execPath, script, marker],
        cwd: work,
        timeoutSeconds: 0,
        writes: ["src/file.txt"],
      },
    ],
  });
  const invalid = runNode([
    "jobs",
    "--file",
    invalidJobsFile,
    "--out-dir",
    invalidOut,
  ]);
  parseError(invalid, "INVALID_ARGUMENT");
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(invalidOut), false);
});
