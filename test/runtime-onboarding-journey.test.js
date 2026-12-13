import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";

const SYNTHETIC = "SYNTHETIC TEST ONLY";
const REMOVED_ENV_KEYS = [
  "NODE_OPTIONS",
  "NODE_NO_WARNINGS",
  "NODE_REDIRECT_WARNINGS",
  "NODE_PENDING_DEPRECATION",
];
const CLI_TIMEOUT_MS = 120_000;

function configurationError(message) {
  const error = new Error(message);
  error.code = "UNSAFE_TEST_CONFIGURATION";
  return error;
}

function requiredCanonicalPath(name, { mustExist }) {
  const value = process.env[name];
  if (typeof value !== "string" || value.length === 0) {
    throw configurationError(`${name} is required`);
  }
  if (!isAbsolute(value) || resolve(value) !== value) {
    throw configurationError(`${name} must be a normalized absolute path`);
  }
  if (mustExist) {
    if (!existsSync(value) || realpathSync(value) !== value) {
      throw configurationError(`${name} must be an existing canonical path`);
    }
  } else {
    if (existsSync(value)) {
      throw configurationError(`${name} must not already exist`);
    }
    const parent = dirname(value);
    if (!existsSync(parent) || !statSync(parent).isDirectory() || realpathSync(parent) !== parent) {
      throw configurationError(`${name} must have an existing canonical parent`);
    }
  }
  return value;
}

const bundle = requiredCanonicalPath("PM_SKILL_BUNDLE", { mustExist: true });
const journeyRoot = requiredCanonicalPath("PM_JOURNEY_ROOT", { mustExist: false });
if (!statSync(bundle).isDirectory()) {
  throw configurationError("PM_SKILL_BUNDLE must be a directory");
}
if (
  journeyRoot === bundle ||
  journeyRoot.startsWith(`${bundle}${sep}`) ||
  bundle.startsWith(`${journeyRoot}${sep}`) ||
  journeyRoot === resolve(process.cwd())
) {
  throw configurationError("PM_JOURNEY_ROOT overlaps an unsafe location");
}

const projectCliPath = join(bundle, "src", "project-cli.js");
const runtimeCliPath = join(bundle, "src", "cli.js");
for (const [name, path] of [
  ["project CLI", projectCliPath],
  ["runtime CLI", runtimeCliPath],
]) {
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw configurationError(`PM_SKILL_BUNDLE does not contain the ${name}`);
  }
}

mkdirSync(journeyRoot);
const receiptsDir = join(journeyRoot, "receipts");
const projectsDir = join(journeyRoot, "projects");
const fixturesDir = join(journeyRoot, "fixtures");
mkdirSync(receiptsDir);
mkdirSync(projectsDir);
mkdirSync(fixturesDir);

const projectA = join(projectsDir, "合成 运行项目甲");
const projectB = join(projectsDir, "合成 运行项目乙");
for (const project of [projectA, projectB]) {
  mkdirSync(project);
  writeFileSync(join(project, ".gitignore"), ".pm/\n", { flag: "wx" });
}

const nestedIndexPath = join(receiptsDir, "nested-commands.json");
const disclosurePath = join(receiptsDir, "synthetic-disclosures.jsonl");
const nestedCommands = [];
let commandSequence = 0;
let fixtureSequence = 0;
let batchSequence = 0;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function cleanEnvironment() {
  const env = { ...process.env };
  for (const key of REMOVED_ENV_KEYS) delete env[key];
  return env;
}

function safeLabel(value) {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
}

function errorRecord(error) {
  return error
    ? {
        name: error.name,
        code: error.code ?? null,
        message: error.message,
      }
    : null;
}

function persistNestedIndex() {
  writeFileSync(
    nestedIndexPath,
    `${JSON.stringify(
      {
        schema: 1,
        synthetic: true,
        label: SYNTHETIC,
        runtime: {
          binary: process.execPath,
          measuredVersion: process.version,
          platform: process.platform,
          arch: process.arch,
          bundle,
          journeyRoot,
          removedEnvironmentKeys: REMOVED_ENV_KEYS,
          environmentValuesPrinted: false,
        },
        commands: nestedCommands,
      },
      null,
      2,
    )}\n`,
  );
}

function persistExecution(label, cliKind, cliPath, args, expectation) {
  const argv = [cliPath, ...args];
  const started = performance.now();
  const result = spawnSync(process.execPath, argv, {
    cwd: bundle,
    env: cleanEnvironment(),
    encoding: "buffer",
    timeout: CLI_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const durationMs = performance.now() - started;
  commandSequence += 1;
  const base = `${String(commandSequence).padStart(3, "0")}-${safeLabel(label)}`;
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
  const stderr = Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr ?? "");
  const stdoutPath = join(receiptsDir, `${base}.stdout.bin`);
  const stderrPath = join(receiptsDir, `${base}.stderr.bin`);
  const receiptPath = join(receiptsDir, `${base}.json`);
  writeFileSync(stdoutPath, stdout);
  writeFileSync(stderrPath, stderr);

  const record = {
    sequence: commandSequence,
    label,
    cliKind,
    classification: expectation.kind,
    expectedExit: expectation.exit,
    expectedErrorCode: expectation.errorCode ?? null,
    binary: process.execPath,
    args: argv,
    cwd: bundle,
    measuredVersion: process.version,
    timeoutMs: CLI_TIMEOUT_MS,
    durationMs,
    exit: result.status,
    signal: result.signal ?? null,
    error: errorRecord(result.error),
    environmentBoundary: {
      inherited: true,
      removedKeys: REMOVED_ENV_KEYS,
      valuesPrinted: false,
    },
    stdout: {
      path: relative(journeyRoot, stdoutPath),
      bytes: stdout.length,
      sha256: sha256(stdout),
    },
    stderr: {
      path: relative(journeyRoot, stderrPath),
      bytes: stderr.length,
      sha256: sha256(stderr),
    },
  };
  writeFileSync(receiptPath, `${JSON.stringify(record, null, 2)}\n`);
  nestedCommands.push({ ...record, receipt: relative(journeyRoot, receiptPath) });
  persistNestedIndex();
  return { record, stdout, stderr };
}

function parseSingleJson(buffer, streamName) {
  const text = buffer.toString("utf8");
  assert.ok(text.endsWith("\n"), `${streamName} must end with newline`);
  assert.equal(text.trim().split("\n").length, 1, `${streamName} must be one JSON line`);
  return JSON.parse(text);
}

function runOk(label, cliKind, args) {
  const cliPath = cliKind === "project" ? projectCliPath : runtimeCliPath;
  const execution = persistExecution(label, cliKind, cliPath, args, {
    kind: "success",
    exit: 0,
  });
  assert.equal(execution.record.error, null, `${label}: spawn error`);
  assert.equal(execution.record.signal, null, `${label}: unexpected signal`);
  assert.equal(execution.record.exit, 0, `${label}: expected exit 0`);
  assert.equal(execution.stderr.length, 0, `${label}: expected empty stderr`);
  return parseSingleJson(execution.stdout, `${label} stdout`);
}

function runReject(label, cliKind, args, errorCode) {
  const cliPath = cliKind === "project" ? projectCliPath : runtimeCliPath;
  const execution = persistExecution(label, cliKind, cliPath, args, {
    kind: "expected_negative",
    exit: "nonzero",
    errorCode,
  });
  assert.equal(execution.record.error, null, `${label}: spawn error`);
  assert.equal(execution.record.signal, null, `${label}: unexpected signal`);
  assert.notEqual(execution.record.exit, 0, `${label}: expected nonzero exit`);
  assert.equal(execution.stdout.length, 0, `${label}: expected empty stdout`);
  const payload = parseSingleJson(execution.stderr, `${label} stderr`);
  assert.equal(payload?.error?.code, errorCode, `${label}: wrong error code`);
  return { payload, execution };
}

function projectOk(label, args) {
  return runOk(label, "project", args);
}

function projectReject(label, args, code) {
  return runReject(label, "project", args, code);
}

function runtimeOk(label, args) {
  return runOk(label, "runtime", args);
}

function runtimeReject(label, args, code) {
  return runReject(label, "runtime", args, code);
}

function disclose(t, kind, value) {
  fixtureSequence += 1;
  const record = {
    sequence: fixtureSequence,
    label: SYNTHETIC,
    kind,
    value,
    disclaimer: `${SYNTHETIC}; fixture data only; not real user consent`,
  };
  appendFileSync(disclosurePath, `${JSON.stringify(record)}\n`);
  t.diagnostic(`${SYNTHETIC} ${kind}: ${JSON.stringify(value)}`);
  return record;
}

function writeJsonFixture(label, value) {
  const path = join(fixturesDir, `${String(++fixtureSequence).padStart(3, "0")}-${safeLabel(label)}.json`);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
  return path;
}

function runtimeConfig(version = 1) {
  const suffix = `v${version}`;
  return {
    schemaVersion: 1,
    host: `${SYNTHETIC} host-${suffix}`,
    dispatchMode: version === 1 ? "host" : "external-cli",
    scheduler: {
      provider: `${SYNTHETIC} scheduler-provider-${suffix}`,
      model: `${SYNTHETIC} scheduler-model-${suffix}`,
    },
    implementer: {
      provider: `${SYNTHETIC} implementer-provider-${suffix}`,
      model: `${SYNTHETIC} implementer-model-${suffix}`,
    },
    tester: {
      provider: `${SYNTHETIC} tester-provider-${suffix}`,
      model: `${SYNTHETIC} tester-model-${suffix}`,
    },
    compaction: { threshold: 0.7, capability: "unknown" },
  };
}

function presentCandidate(t, label, config) {
  disclose(t, "complete runtime candidate", config);
  return writeJsonFixture(label, config);
}

function presentConfirmation(t, label) {
  const confirmation = {
    actor: `${SYNTHETIC} fixture-actor-${label}`,
    evidence: `${SYNTHETIC} explicit fixture confirmation ${label}; not real user consent`,
  };
  disclose(t, "explicit fixture confirmation", confirmation);
  return confirmation;
}

function runtimeShow(dbPath, label) {
  return runtimeOk(label, ["show", "--db", dbPath]);
}

function runtimeHistory(dbPath, label) {
  return runtimeOk(label, ["history", "--db", dbPath]);
}

function runtimeState(dbPath, label) {
  return {
    profile: runtimeShow(dbPath, `${label}-show`),
    history: runtimeHistory(dbPath, `${label}-history`),
  };
}

function projectInfo(project, label) {
  return projectOk(label, ["info", "--project", project]);
}

function projectState(project, label) {
  return {
    info: projectInfo(project, `${label}-info`),
    tree: projectOk(`${label}-tree`, ["tree", "--project", project]),
    brief: projectOk(`${label}-brief`, ["brief", "--project", project, "--limit", "50"]),
    next: projectOk(`${label}-next`, ["next", "--project", project]),
    history: projectOk(`${label}-history`, [
      "history",
      "--project",
      project,
      "--after",
      "0",
      "--limit",
      "50",
    ]),
    progress: projectOk(`${label}-progress`, ["progress", "--project", project]),
  };
}

function writeProjectBatch(project, label, expectedRevision, changes) {
  batchSequence += 1;
  const directory = join(project, ".pm", "runtime-journey-batches");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${String(batchSequence).padStart(3, "0")}-${safeLabel(label)}.json`);
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        expectedRevision,
        actor: `${SYNTHETIC} fixture-project-actor`,
        reason: `${SYNTHETIC} ${label}`,
        changes,
      },
      null,
      2,
    )}\n`,
    { flag: "wx" },
  );
  return path;
}

function applyProject(project, label, expectedRevision, changes) {
  const path = writeProjectBatch(project, label, expectedRevision, changes);
  return projectOk(label, ["apply", "--project", project, "--file", path]);
}

function rejectWithoutRuntimeChange(dbPath, label, args, code) {
  const before = runtimeState(dbPath, `${label}-before`);
  runtimeReject(label, args, code);
  const after = runtimeState(dbPath, `${label}-after`);
  assert.deepEqual(after, before, `${label}: runtime profile/history changed`);
}

persistNestedIndex();

let dbA;
let dbB;
let runtimeRevisionA = 0;
let projectRevisionA = 0;
let configA = runtimeConfig(1);
let configAPath;

test("C3 runtime onboarding journey — SYNTHETIC TEST ONLY", async (t) => {
  await t.test("1. first synthetic project is pending and unconfirmed", () => {
    const initialized = projectOk("init-project-A", [
      "init",
      "--project",
      projectA,
      "--name",
      `${SYNTHETIC} 合成运行项目甲`,
      "--objective",
      `${SYNTHETIC} 验证运行配置首次上手链路`,
    ]);
    projectRevisionA = initialized.revision;
    assert.equal(projectRevisionA, 1);

    const info = projectInfo(projectA, "info-project-A");
    dbA = info.dbPath;
    assert.equal(info.revision, projectRevisionA);
    assert.equal(dbA, join(projectA, ".pm", "project.sqlite"));

    assert.equal(runtimeShow(dbA, "runtime-A-initial-show"), null);
    assert.deepEqual(runtimeHistory(dbA, "runtime-A-initial-history"), []);

    configAPath = presentCandidate(t, "candidate-A-v1", configA);
    const pending = runtimeOk("runtime-A-propose-v1", [
      "propose",
      "--db",
      dbA,
      "--config",
      configAPath,
    ]);
    runtimeRevisionA = pending.revision;
    assert.deepEqual(pending, {
      revision: 1,
      state: "pending",
      config: configA,
      confirmedBy: null,
      confirmationEvidence: null,
    });
    runtimeReject(
      "runtime-A-check-before-confirm",
      ["check", "--db", dbA, "--host", configA.host, "--revision", "1"],
      "NOT_CONFIRMED",
    );
    assert.deepEqual(runtimeShow(dbA, "runtime-A-show-still-pending"), pending);
    assert.deepEqual(runtimeHistory(dbA, "runtime-A-history-only-propose"), [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
    ]);
  });

  await t.test("2. explicit synthetic confirmation persists and reopens", () => {
    const confirmation = presentConfirmation(t, "A-v1");
    const confirmed = runtimeOk("runtime-A-confirm-v1", [
      "confirm",
      "--db",
      dbA,
      "--revision",
      String(runtimeRevisionA),
      "--by",
      confirmation.actor,
      "--evidence",
      confirmation.evidence,
    ]);
    assert.deepEqual(confirmed, {
      revision: runtimeRevisionA,
      state: "confirmed",
      config: configA,
      confirmedBy: confirmation.actor,
      confirmationEvidence: confirmation.evidence,
    });
    assert.deepEqual(
      runtimeOk("runtime-A-check-v1", [
        "check",
        "--db",
        dbA,
        "--host",
        configA.host,
        "--revision",
        String(runtimeRevisionA),
      ]),
      confirmed,
    );
    assert.deepEqual(runtimeShow(dbA, "runtime-A-reopen-show-v1"), confirmed);
  });

  await t.test("3. stale, duplicate, host, revoked, and reconfirm failures are atomic", () => {
    rejectWithoutRuntimeChange(
      dbA,
      "runtime-A-stale-confirm-v1",
      [
        "confirm",
        "--db",
        dbA,
        "--revision",
        String(runtimeRevisionA + 1),
        "--by",
        `${SYNTHETIC} stale-actor`,
        "--evidence",
        `${SYNTHETIC} stale fixture evidence; not consent`,
      ],
      "STALE_REVISION",
    );
    rejectWithoutRuntimeChange(
      dbA,
      "runtime-A-duplicate-confirm-v1",
      [
        "confirm",
        "--db",
        dbA,
        "--revision",
        String(runtimeRevisionA),
        "--by",
        `${SYNTHETIC} duplicate-actor`,
        "--evidence",
        `${SYNTHETIC} duplicate fixture evidence; not consent`,
      ],
      "INVALID_STATE",
    );
    rejectWithoutRuntimeChange(
      dbA,
      "runtime-A-wrong-host-v1",
      [
        "check",
        "--db",
        dbA,
        "--host",
        `${SYNTHETIC} wrong-host`,
        "--revision",
        String(runtimeRevisionA),
      ],
      "HOST_MISMATCH",
    );
    rejectWithoutRuntimeChange(
      dbA,
      "runtime-A-wrong-revision-check-v1",
      [
        "check",
        "--db",
        dbA,
        "--host",
        configA.host,
        "--revision",
        String(runtimeRevisionA + 1),
      ],
      "STALE_REVISION",
    );

    const historyBeforeRevoke = runtimeHistory(dbA, "runtime-A-history-before-revoke-v1");
    const revoked = runtimeOk("runtime-A-revoke-v1", [
      "revoke",
      "--db",
      dbA,
      "--reason",
      `${SYNTHETIC} fixture revocation v1`,
    ]);
    assert.equal(revoked.state, "revoked");
    assert.equal(revoked.confirmedBy, null);
    assert.equal(revoked.confirmationEvidence, null);
    const historyAfterRevoke = runtimeHistory(dbA, "runtime-A-history-after-revoke-v1");
    assert.deepEqual(historyAfterRevoke.slice(0, -1), historyBeforeRevoke);
    assert.deepEqual(historyAfterRevoke.at(-1), {
      id: historyBeforeRevoke.length + 1,
      action: "revoke",
      revision: runtimeRevisionA,
      actor: null,
      evidence: `${SYNTHETIC} fixture revocation v1`,
    });
    rejectWithoutRuntimeChange(
      dbA,
      "runtime-A-check-after-revoke-v1",
      ["check", "--db", dbA, "--host", configA.host, "--revision", String(runtimeRevisionA)],
      "NOT_CONFIRMED",
    );
    rejectWithoutRuntimeChange(
      dbA,
      "runtime-A-reconfirm-in-place-v1",
      [
        "confirm",
        "--db",
        dbA,
        "--revision",
        String(runtimeRevisionA),
        "--by",
        `${SYNTHETIC} in-place-actor`,
        "--evidence",
        `${SYNTHETIC} in-place fixture evidence; not consent`,
      ],
      "INVALID_STATE",
    );
  });

  await t.test("4. changed and same candidates always require fresh confirmation", () => {
    configA = runtimeConfig(2);
    configAPath = presentCandidate(t, "candidate-A-v2", configA);
    let pending = runtimeOk("runtime-A-propose-changed-v2", [
      "propose",
      "--db",
      dbA,
      "--config",
      configAPath,
    ]);
    runtimeRevisionA = pending.revision;
    assert.equal(runtimeRevisionA, 2);
    assert.equal(pending.state, "pending");
    assert.equal(pending.confirmedBy, null);
    assert.deepEqual(pending.config, configA);
    runtimeReject(
      "runtime-A-check-changed-before-confirm-v2",
      ["check", "--db", dbA, "--host", configA.host, "--revision", "2"],
      "NOT_CONFIRMED",
    );

    let confirmation = presentConfirmation(t, "A-v2-new-host");
    let confirmed = runtimeOk("runtime-A-confirm-v2", [
      "confirm",
      "--db",
      dbA,
      "--revision",
      "2",
      "--by",
      confirmation.actor,
      "--evidence",
      confirmation.evidence,
    ]);
    assert.equal(confirmed.state, "confirmed");
    assert.equal(confirmed.config.host, configA.host);
    assert.equal(
      runtimeOk("runtime-A-check-new-host-v2", [
        "check",
        "--db",
        dbA,
        "--host",
        configA.host,
        "--revision",
        "2",
      ]).revision,
      2,
    );

    presentCandidate(t, "candidate-A-v2-same-reproposal", configA);
    pending = runtimeOk("runtime-A-propose-same-v3", [
      "propose",
      "--db",
      dbA,
      "--config",
      configAPath,
    ]);
    runtimeRevisionA = pending.revision;
    assert.equal(runtimeRevisionA, 3);
    assert.equal(pending.state, "pending");
    assert.equal(pending.confirmedBy, null);
    runtimeReject(
      "runtime-A-check-same-before-confirm-v3",
      ["check", "--db", dbA, "--host", configA.host, "--revision", "3"],
      "NOT_CONFIRMED",
    );

    confirmation = presentConfirmation(t, "A-v3-same-config");
    confirmed = runtimeOk("runtime-A-confirm-v3", [
      "confirm",
      "--db",
      dbA,
      "--revision",
      "3",
      "--by",
      confirmation.actor,
      "--evidence",
      confirmation.evidence,
    ]);
    assert.equal(confirmed.state, "confirmed");
    const historyBeforeSecondRevoke = runtimeHistory(dbA, "runtime-A-history-before-revoke-v3");
    runtimeOk("runtime-A-revoke-v3", [
      "revoke",
      "--db",
      dbA,
      "--reason",
      `${SYNTHETIC} fixture revocation v3`,
    ]);
    const historyAfterSecondRevoke = runtimeHistory(dbA, "runtime-A-history-after-revoke-v3");
    assert.deepEqual(historyAfterSecondRevoke.slice(0, -1), historyBeforeSecondRevoke);

    presentCandidate(t, "candidate-A-v2-recovery", configA);
    pending = runtimeOk("runtime-A-propose-recovery-v4", [
      "propose",
      "--db",
      dbA,
      "--config",
      configAPath,
    ]);
    runtimeRevisionA = pending.revision;
    assert.equal(runtimeRevisionA, 4);
    confirmation = presentConfirmation(t, "A-v4-recovery");
    confirmed = runtimeOk("runtime-A-confirm-recovery-v4", [
      "confirm",
      "--db",
      dbA,
      "--revision",
      "4",
      "--by",
      confirmation.actor,
      "--evidence",
      confirmation.evidence,
    ]);
    assert.equal(confirmed.state, "confirmed");
    assert.equal(
      runtimeOk("runtime-A-check-recovered-v4", [
        "check",
        "--db",
        dbA,
        "--host",
        configA.host,
        "--revision",
        "4",
      ]).revision,
      4,
    );
  });

  await t.test("5. project and runtime revisions and observable state never mix", () => {
    const projectBeforeRuntimeWrite = projectState(projectA, "mixing-before-runtime-write");
    presentCandidate(t, "candidate-A-v2-pending-mixing", configA);
    const pending = runtimeOk("runtime-A-propose-pending-v5", [
      "propose",
      "--db",
      dbA,
      "--config",
      configAPath,
    ]);
    runtimeRevisionA = pending.revision;
    assert.equal(runtimeRevisionA, 5);
    const projectAfterRuntimeWrite = projectState(projectA, "mixing-after-runtime-write");
    assert.deepEqual(projectAfterRuntimeWrite, projectBeforeRuntimeWrite);

    const runtimeBeforeProjectWrite = runtimeState(dbA, "mixing-before-project-write");
    const applied = applyProject(projectA, "project-A-advance-revision", projectRevisionA, [
      {
        op: "input.add",
        id: "U-RUNTIME-MIX",
        kind: "user",
        text: `${SYNTHETIC} fixture project revision separation`,
        source: `${SYNTHETIC} fixture source; not real consent`,
      },
    ]);
    projectRevisionA = applied.revision;
    assert.equal(projectRevisionA, 2);
    assert.notEqual(projectRevisionA, runtimeRevisionA);
    const runtimeAfterProjectWrite = runtimeState(dbA, "mixing-after-project-write");
    assert.deepEqual(runtimeAfterProjectWrite, runtimeBeforeProjectWrite);

    rejectWithoutRuntimeChange(
      dbA,
      "mixing-project-revision-into-runtime",
      [
        "confirm",
        "--db",
        dbA,
        "--revision",
        String(projectRevisionA),
        "--by",
        `${SYNTHETIC} mixed-revision-actor`,
        "--evidence",
        `${SYNTHETIC} mixed revision fixture; not consent`,
      ],
      "STALE_REVISION",
    );

    const projectBeforeStaleApply = projectState(projectA, "mixing-before-stale-project-apply");
    const staleBatch = writeProjectBatch(projectA, "project-A-runtime-revision-stale", runtimeRevisionA, [
      {
        op: "input.add",
        id: "U-STALE-RUNTIME-REV",
        kind: "user",
        text: `${SYNTHETIC} must not persist`,
        source: `${SYNTHETIC} stale fixture`,
      },
    ]);
    projectReject(
      "mixing-runtime-revision-into-project",
      ["apply", "--project", projectA, "--file", staleBatch],
      "STALE_REVISION",
    );
    const projectAfterStaleApply = projectState(projectA, "mixing-after-stale-project-apply");
    assert.deepEqual(projectAfterStaleApply, projectBeforeStaleApply);
  });

  await t.test("6. second synthetic project has no inherited runtime or confirmation", () => {
    const initialized = projectOk("init-project-B", [
      "init",
      "--project",
      projectB,
      "--name",
      `${SYNTHETIC} 合成运行项目乙`,
      "--objective",
      `${SYNTHETIC} 验证项目间运行配置隔离`,
    ]);
    assert.equal(initialized.revision, 1);
    const info = projectInfo(projectB, "info-project-B");
    dbB = info.dbPath;
    assert.notEqual(dbB, dbA);

    const beforeRuntimeInitialization = projectState(projectB, "project-B-before-runtime-init");
    assert.equal(runtimeShow(dbB, "runtime-B-initial-show"), null);
    assert.deepEqual(runtimeHistory(dbB, "runtime-B-initial-history"), []);
    const afterRuntimeInitialization = projectState(projectB, "project-B-after-runtime-init");
    assert.deepEqual(afterRuntimeInitialization, beforeRuntimeInitialization);
    assert.notDeepEqual(runtimeState(dbA, "runtime-A-still-present"), {
      profile: null,
      history: [],
    });
  });

  await t.test("7. invalid arguments and v1-invalid candidates reject before writes", () => {
    const baselineRuntime = runtimeState(dbB, "invalid-baseline-runtime-B");
    const baselineProject = projectState(projectB, "invalid-baseline-project-B");

    runtimeReject("invalid-missing-config-option", ["propose", "--db", dbB], "INVALID_ARGUMENT");
    runtimeReject(
      "invalid-unknown-option",
      ["show", "--db", dbB, "--unknown", `${SYNTHETIC} value`],
      "INVALID_ARGUMENT",
    );

    const secretSentinel = `${SYNTHETIC}_SECRET_SENTINEL_DO_NOT_ECHO_7f91`;
    const sensitive = { ...runtimeConfig(7), apiKey: secretSentinel };
    const sensitivePath = presentCandidate(t, "invalid-sensitive-key", sensitive);
    const sensitiveFailure = runtimeReject(
      "invalid-sensitive-key",
      ["propose", "--db", dbB, "--config", sensitivePath],
      "INVALID_CONFIG",
    );
    assert.equal(sensitiveFailure.execution.stdout.includes(Buffer.from(secretSentinel)), false);
    assert.equal(sensitiveFailure.execution.stderr.includes(Buffer.from(secretSentinel)), false);

    const threshold = runtimeConfig(7);
    threshold.compaction.threshold = 0.5;
    const thresholdPath = presentCandidate(t, "invalid-threshold-0.5", threshold);
    runtimeReject(
      "invalid-threshold-0.5",
      ["propose", "--db", dbB, "--config", thresholdPath],
      "INVALID_CONFIG",
    );

    const extraCount = runtimeConfig(7);
    extraCount.compaction.maxPasses = 5;
    const extraCountPath = presentCandidate(t, "invalid-extra-count-field", extraCount);
    runtimeReject(
      "invalid-extra-count-field",
      ["propose", "--db", dbB, "--config", extraCountPath],
      "INVALID_CONFIG",
    );

    assert.deepEqual(runtimeState(dbB, "invalid-after-runtime-B"), baselineRuntime);
    assert.deepEqual(projectState(projectB, "invalid-after-project-B"), baselineProject);
    assert.equal(baselineRuntime.profile, null);
    assert.deepEqual(baselineRuntime.history, []);
  });

  await t.test("8. exact Linux x64 Node matrix contract and receipt coverage", () => {
    // Journeys also run on Windows/macOS in CI (scripts/test-full.js); the Linux x64 matrix applies on Linux.
    if (process.platform === "linux") assert.equal(process.arch, "x64");
    else assert.ok(["win32", "darwin"].includes(process.platform));
    assert.ok(["v22.13.0", "v26.13.1"].includes(process.version));
    assert.equal(realpathSync(bundle), bundle);
    assert.equal(dirname(journeyRoot), realpathSync(dirname(journeyRoot)));
    assert.equal(existsSync(nestedIndexPath), true);
    assert.equal(existsSync(disclosurePath), true);
    assert.ok(nestedCommands.length >= 100);
    assert.equal(nestedCommands.every((entry) => entry.measuredVersion === process.version), true);
    assert.equal(nestedCommands.every((entry) => entry.timeoutMs === CLI_TIMEOUT_MS), true);
    assert.equal(nestedCommands.every((entry) => entry.signal === null && entry.error === null), true);
    assert.equal(
      nestedCommands.every(
        (entry) => entry.stdout.bytes >= 0 && entry.stderr.bytes >= 0 && entry.stdout.sha256 && entry.stderr.sha256,
      ),
      true,
    );
    assert.equal(runtimeRevisionA, 5);
    assert.equal(projectRevisionA, 2);
    assert.notEqual(runtimeRevisionA, projectRevisionA);
  });

  await t.test("9. confirmed replacement and same-config reproposal preserve a populated project", () => {
    const project = join(projectsDir, "合成 审查返工项目丙");
    mkdirSync(project);
    writeFileSync(join(project, ".gitignore"), ".pm/\n", { flag: "wx" });

    const initialized = projectOk("review-init-project-C", [
      "init",
      "--project",
      project,
      "--name",
      `${SYNTHETIC} 合成审查返工项目丙`,
      "--objective",
      `${SYNTHETIC} 验证已确认配置替换及完整项目视图不变性`,
    ]);
    assert.equal(initialized.revision, 1);
    const dbPath = projectInfo(project, "review-info-project-C").dbPath;

    assert.equal(runtimeShow(dbPath, "review-runtime-C-initialize-show"), null);
    assert.deepEqual(runtimeHistory(dbPath, "review-runtime-C-initialize-history"), []);

    const seeded = applyProject(project, "review-seed-populated-project-C", 1, [
      {
        op: "input.add",
        id: "U-C3-REVIEW",
        kind: "user",
        text: `${SYNTHETIC} 合成用户要求保留业务计划视图`,
        source: `${SYNTHETIC} fixture conversation; not real consent`,
      },
      {
        op: "fact.set",
        key: "review.confirmed.requirement",
        value: `${SYNTHETIC} 合成已确认事实`,
        certainty: "confirmed",
        inputId: "U-C3-REVIEW",
      },
      {
        op: "question.add",
        id: "Q-C3-REVIEW",
        text: `${SYNTHETIC} 合成待确认问题`,
        inputId: "U-C3-REVIEW",
      },
      {
        op: "node.add",
        id: "P-C3-REVIEW",
        title: `${SYNTHETIC} 合成 planned 叶子`,
        category: `${SYNTHETIC} 审查覆盖`,
        state: "planned",
        inputId: "U-C3-REVIEW",
        questionIds: ["Q-C3-REVIEW"],
      },
    ]);
    assert.equal(seeded.revision, 2);
    const seededProjectState = projectState(project, "review-seeded-project-C");
    assertPopulatedProjectState(seededProjectState, "review seeded project C");
    const seededSerialized = JSON.stringify(seededProjectState);
    for (const marker of ["U-C3-REVIEW", "review.confirmed.requirement", "Q-C3-REVIEW", "P-C3-REVIEW"]) {
      assert.ok(seededSerialized.includes(marker), `seeded project state must include ${marker}`);
    }

    const initialFixtureConfig = reviewRuntimeConfig(1);
    const expectedInitialConfig = reviewRuntimeConfig(1);
    assert.notEqual(initialFixtureConfig, expectedInitialConfig);
    const initialConfigPath = presentCandidate(t, "review-candidate-C-v1", initialFixtureConfig);
    const initialActor = `${SYNTHETIC} review-known-actor-v1`;
    const initialEvidence = `${SYNTHETIC} explicit review confirmation v1; not real user consent`;
    disclose(t, "explicit fixture confirmation", { actor: initialActor, evidence: initialEvidence });

    const expectedPendingV1 = {
      revision: 1,
      state: "pending",
      config: expectedInitialConfig,
      confirmedBy: null,
      confirmationEvidence: null,
    };
    const historyAfterProposeV1 = [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
    ];
    const pendingV1 = runtimeOperationPreservingProject(project, "review-propose-v1", () =>
      runtimeOk("review-runtime-C-propose-v1", ["propose", "--db", dbPath, "--config", initialConfigPath]),
    );
    assert.deepEqual(pendingV1, expectedPendingV1);
    assertExactRuntimeState(dbPath, "review-after-propose-v1", expectedPendingV1, historyAfterProposeV1);

    const expectedConfirmedV1 = {
      revision: 1,
      state: "confirmed",
      config: expectedInitialConfig,
      confirmedBy: initialActor,
      confirmationEvidence: initialEvidence,
    };
    const historyAfterConfirmV1 = [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      { id: 2, action: "confirm", revision: 1, actor: initialActor, evidence: initialEvidence },
    ];
    const confirmedV1 = runtimeOperationPreservingProject(project, "review-confirm-v1", () =>
      runtimeOk("review-runtime-C-confirm-v1", [
        "confirm",
        "--db",
        dbPath,
        "--revision",
        "1",
        "--by",
        initialActor,
        "--evidence",
        initialEvidence,
      ]),
    );
    assert.deepEqual(confirmedV1, expectedConfirmedV1);
    assertExactRuntimeState(dbPath, "review-after-confirm-v1", expectedConfirmedV1, historyAfterConfirmV1);

    const checkedV1 = runtimeOperationPreservingProject(project, "review-successful-check-v1", () =>
      runtimeOk("review-runtime-C-check-v1", [
        "check",
        "--db",
        dbPath,
        "--host",
        expectedInitialConfig.host,
        "--revision",
        "1",
      ]),
    );
    assert.deepEqual(checkedV1, expectedConfirmedV1);
    assertExactRuntimeState(dbPath, "review-after-check-v1", expectedConfirmedV1, historyAfterConfirmV1);

    const immediatelyBeforeReplacement = runtimeState(dbPath, "review-immediately-before-replacement");
    assert.deepEqual(immediatelyBeforeReplacement, {
      profile: expectedConfirmedV1,
      history: historyAfterConfirmV1,
    });
    assert.equal(immediatelyBeforeReplacement.profile.state, "confirmed");
    assert.equal(immediatelyBeforeReplacement.profile.confirmedBy, initialActor);
    assert.equal(immediatelyBeforeReplacement.profile.confirmationEvidence, initialEvidence);
    assert.ok(initialActor.length > SYNTHETIC.length);
    assert.ok(initialEvidence.length > SYNTHETIC.length);

    const changedFixtureConfig = reviewRuntimeConfig(2);
    const expectedChangedConfig = reviewRuntimeConfig(2);
    assert.notEqual(changedFixtureConfig, expectedChangedConfig);
    const changedConfigPath = presentCandidate(t, "review-candidate-C-v2-changed", changedFixtureConfig);
    const expectedPendingV2 = {
      revision: 2,
      state: "pending",
      config: expectedChangedConfig,
      confirmedBy: null,
      confirmationEvidence: null,
    };
    const historyAfterProposeV2 = [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      { id: 2, action: "confirm", revision: 1, actor: initialActor, evidence: initialEvidence },
      { id: 3, action: "propose", revision: 2, actor: null, evidence: null },
    ];
    const pendingV2 = runtimeOperationPreservingProject(project, "review-propose-changed-v2", () =>
      runtimeOk("review-runtime-C-propose-changed-v2", [
        "propose",
        "--db",
        dbPath,
        "--config",
        changedConfigPath,
      ]),
    );
    assert.deepEqual(pendingV2, expectedPendingV2);
    assertExactRuntimeState(dbPath, "review-after-propose-changed-v2", expectedPendingV2, historyAfterProposeV2);

    rejectCheckPreservingAllState(
      project,
      dbPath,
      "review-rejected-check-v2",
      ["check", "--db", dbPath, "--host", expectedChangedConfig.host, "--revision", "2"],
      "NOT_CONFIRMED",
      expectedPendingV2,
      historyAfterProposeV2,
    );

    const changedActor = `${SYNTHETIC} review-known-actor-v2`;
    const changedEvidence = `${SYNTHETIC} explicit review confirmation v2; not real user consent`;
    disclose(t, "explicit fixture confirmation", { actor: changedActor, evidence: changedEvidence });
    const expectedConfirmedV2 = {
      revision: 2,
      state: "confirmed",
      config: expectedChangedConfig,
      confirmedBy: changedActor,
      confirmationEvidence: changedEvidence,
    };
    const historyAfterConfirmV2 = [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      { id: 2, action: "confirm", revision: 1, actor: initialActor, evidence: initialEvidence },
      { id: 3, action: "propose", revision: 2, actor: null, evidence: null },
      { id: 4, action: "confirm", revision: 2, actor: changedActor, evidence: changedEvidence },
    ];
    const confirmedV2 = runtimeOperationPreservingProject(project, "review-confirm-v2", () =>
      runtimeOk("review-runtime-C-confirm-v2", [
        "confirm",
        "--db",
        dbPath,
        "--revision",
        "2",
        "--by",
        changedActor,
        "--evidence",
        changedEvidence,
      ]),
    );
    assert.deepEqual(confirmedV2, expectedConfirmedV2);
    assertExactRuntimeState(dbPath, "review-after-confirm-v2", expectedConfirmedV2, historyAfterConfirmV2);

    const checkedV2 = runtimeOperationPreservingProject(project, "review-successful-check-v2", () =>
      runtimeOk("review-runtime-C-check-v2", [
        "check",
        "--db",
        dbPath,
        "--host",
        expectedChangedConfig.host,
        "--revision",
        "2",
      ]),
    );
    assert.deepEqual(checkedV2, expectedConfirmedV2);
    assertExactRuntimeState(dbPath, "review-after-check-v2", expectedConfirmedV2, historyAfterConfirmV2);

    const sameConfigPath = presentCandidate(t, "review-candidate-C-v3-same", reviewRuntimeConfig(2));
    const expectedPendingV3 = {
      revision: 3,
      state: "pending",
      config: reviewRuntimeConfig(2),
      confirmedBy: null,
      confirmationEvidence: null,
    };
    const historyAfterProposeV3 = [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      { id: 2, action: "confirm", revision: 1, actor: initialActor, evidence: initialEvidence },
      { id: 3, action: "propose", revision: 2, actor: null, evidence: null },
      { id: 4, action: "confirm", revision: 2, actor: changedActor, evidence: changedEvidence },
      { id: 5, action: "propose", revision: 3, actor: null, evidence: null },
    ];
    const pendingV3 = runtimeOperationPreservingProject(project, "review-propose-same-v3", () =>
      runtimeOk("review-runtime-C-propose-same-v3", [
        "propose",
        "--db",
        dbPath,
        "--config",
        sameConfigPath,
      ]),
    );
    assert.deepEqual(pendingV3, expectedPendingV3);
    assertExactRuntimeState(dbPath, "review-after-propose-same-v3", expectedPendingV3, historyAfterProposeV3);

    rejectCheckPreservingAllState(
      project,
      dbPath,
      "review-rejected-check-v3",
      ["check", "--db", dbPath, "--host", expectedChangedConfig.host, "--revision", "3"],
      "NOT_CONFIRMED",
      expectedPendingV3,
      historyAfterProposeV3,
    );

    const sameActor = `${SYNTHETIC} review-known-actor-v3`;
    const sameEvidence = `${SYNTHETIC} explicit review confirmation v3; not real user consent`;
    disclose(t, "explicit fixture confirmation", { actor: sameActor, evidence: sameEvidence });
    const expectedConfirmedV3 = {
      revision: 3,
      state: "confirmed",
      config: reviewRuntimeConfig(2),
      confirmedBy: sameActor,
      confirmationEvidence: sameEvidence,
    };
    const historyAfterConfirmV3 = [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      { id: 2, action: "confirm", revision: 1, actor: initialActor, evidence: initialEvidence },
      { id: 3, action: "propose", revision: 2, actor: null, evidence: null },
      { id: 4, action: "confirm", revision: 2, actor: changedActor, evidence: changedEvidence },
      { id: 5, action: "propose", revision: 3, actor: null, evidence: null },
      { id: 6, action: "confirm", revision: 3, actor: sameActor, evidence: sameEvidence },
    ];
    const confirmedV3 = runtimeOperationPreservingProject(project, "review-confirm-v3", () =>
      runtimeOk("review-runtime-C-confirm-v3", [
        "confirm",
        "--db",
        dbPath,
        "--revision",
        "3",
        "--by",
        sameActor,
        "--evidence",
        sameEvidence,
      ]),
    );
    assert.deepEqual(confirmedV3, expectedConfirmedV3);
    assertExactRuntimeState(dbPath, "review-after-confirm-v3", expectedConfirmedV3, historyAfterConfirmV3);

    const checkedV3 = runtimeOperationPreservingProject(project, "review-successful-check-v3", () =>
      runtimeOk("review-runtime-C-check-v3", [
        "check",
        "--db",
        dbPath,
        "--host",
        expectedChangedConfig.host,
        "--revision",
        "3",
      ]),
    );
    assert.deepEqual(checkedV3, expectedConfirmedV3);
    assertExactRuntimeState(dbPath, "review-after-check-v3", expectedConfirmedV3, historyAfterConfirmV3);

    const revokeReason = `${SYNTHETIC} explicit review revocation v3`;
    const expectedRevokedV3 = {
      revision: 3,
      state: "revoked",
      config: reviewRuntimeConfig(2),
      confirmedBy: null,
      confirmationEvidence: null,
    };
    const historyAfterRevokeV3 = [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      { id: 2, action: "confirm", revision: 1, actor: initialActor, evidence: initialEvidence },
      { id: 3, action: "propose", revision: 2, actor: null, evidence: null },
      { id: 4, action: "confirm", revision: 2, actor: changedActor, evidence: changedEvidence },
      { id: 5, action: "propose", revision: 3, actor: null, evidence: null },
      { id: 6, action: "confirm", revision: 3, actor: sameActor, evidence: sameEvidence },
      { id: 7, action: "revoke", revision: 3, actor: null, evidence: revokeReason },
    ];
    const revokedV3 = runtimeOperationPreservingProject(project, "review-revoke-v3", () =>
      runtimeOk("review-runtime-C-revoke-v3", ["revoke", "--db", dbPath, "--reason", revokeReason]),
    );
    assert.deepEqual(revokedV3, expectedRevokedV3);
    assertExactRuntimeState(dbPath, "review-after-revoke-v3", expectedRevokedV3, historyAfterRevokeV3);

    rejectCheckPreservingAllState(
      project,
      dbPath,
      "review-rejected-check-after-revoke-v3",
      ["check", "--db", dbPath, "--host", expectedChangedConfig.host, "--revision", "3"],
      "NOT_CONFIRMED",
      expectedRevokedV3,
      historyAfterRevokeV3,
    );
  });
});

function reviewRuntimeConfig(version) {
  const changed = version === 2;
  return {
    schemaVersion: 1,
    host: `${SYNTHETIC} review-host-${changed ? "changed-v2" : "initial-v1"}`,
    dispatchMode: changed ? "external-cli" : "host",
    scheduler: {
      provider: `${SYNTHETIC} review-scheduler-provider`,
      model: `${SYNTHETIC} review-scheduler-model-${changed ? "changed-v2" : "initial-v1"}`,
    },
    implementer: {
      provider: `${SYNTHETIC} review-implementer-provider`,
      model: `${SYNTHETIC} review-implementer-model-${changed ? "changed-v2" : "initial-v1"}`,
    },
    tester: {
      provider: `${SYNTHETIC} review-tester-provider`,
      model: `${SYNTHETIC} review-tester-model-${changed ? "changed-v2" : "initial-v1"}`,
    },
    compaction: { threshold: 0.7, capability: "unknown" },
  };
}

function assertPopulatedProjectState(state, label) {
  for (const key of ["info", "tree", "brief", "next", "history", "progress"]) {
    assert.notEqual(state[key], null, `${label}: ${key} must be nonnull`);
    assert.ok(JSON.stringify(state[key]).length > 2, `${label}: ${key} must be nonempty`);
  }
}

function runtimeOperationPreservingProject(project, label, operation) {
  const before = projectState(project, `${label}-project-before`);
  assertPopulatedProjectState(before, `${label} before`);
  const result = operation();
  const after = projectState(project, `${label}-project-after`);
  assertPopulatedProjectState(after, `${label} after`);
  assert.deepEqual(after, before, `${label}: project views changed`);
  return result;
}

function assertExactRuntimeState(dbPath, label, expectedProfile, expectedHistory) {
  assert.deepEqual(runtimeState(dbPath, label), {
    profile: expectedProfile,
    history: expectedHistory,
  });
}

function rejectCheckPreservingAllState(
  project,
  dbPath,
  label,
  args,
  errorCode,
  expectedProfile,
  expectedHistory,
) {
  const projectBefore = projectState(project, `${label}-project-before`);
  assertPopulatedProjectState(projectBefore, `${label} project before`);
  const runtimeBefore = runtimeState(dbPath, `${label}-runtime-before`);
  assert.deepEqual(runtimeBefore, { profile: expectedProfile, history: expectedHistory });
  runtimeReject(label, args, errorCode);
  const runtimeAfter = runtimeState(dbPath, `${label}-runtime-after`);
  const projectAfter = projectState(project, `${label}-project-after`);
  assertPopulatedProjectState(projectAfter, `${label} project after`);
  assert.deepEqual(runtimeAfter, runtimeBefore, `${label}: rejected check changed runtime state/history`);
  assert.deepEqual(runtimeAfter, { profile: expectedProfile, history: expectedHistory });
  assert.deepEqual(projectAfter, projectBefore, `${label}: rejected check changed project views`);
}
