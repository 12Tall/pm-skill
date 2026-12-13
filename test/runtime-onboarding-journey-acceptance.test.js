import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

const MARK = "SYNTHETIC TEST ONLY";
const REMOVED_NODE_ENV = [
  "NODE_OPTIONS",
  "NODE_NO_WARNINGS",
  "NODE_REDIRECT_WARNINGS",
  "NODE_PENDING_DEPRECATION",
];
const COMMAND_TIMEOUT_MS = 20_000;

function unsafe(message) {
  const error = new Error(message);
  error.code = "UNSAFE_TEST_CONFIGURATION";
  throw error;
}

function configuredPath(name, mustExist) {
  const value = process.env[name];
  if (typeof value !== "string" || !isAbsolute(value) || resolve(value) !== value) {
    unsafe(`${name} must be a normalized absolute path`);
  }
  if (mustExist) {
    if (!existsSync(value) || realpathSync(value) !== value) unsafe(`${name} must be canonical and exist`);
  } else {
    if (existsSync(value)) unsafe(`${name} must not exist`);
    const parent = dirname(value);
    if (!existsSync(parent) || !statSync(parent).isDirectory() || realpathSync(parent) !== parent) {
      unsafe(`${name} parent must be an existing canonical directory`);
    }
  }
  return value;
}

const bundle = configuredPath("PM_SKILL_BUNDLE", true);
const root = configuredPath("PM_JOURNEY_ROOT", false);
if (!statSync(bundle).isDirectory()) unsafe("PM_SKILL_BUNDLE must be a directory");
if (
  root === bundle ||
  root.startsWith(`${bundle}${sep}`) ||
  bundle.startsWith(`${root}${sep}`) ||
  root === resolve(process.cwd())
) {
  unsafe("journey root overlaps bundle or cwd");
}
if (!root.includes(" ") || !/[\u3400-\u9fff]/u.test(root)) {
  unsafe("PM_JOURNEY_ROOT must contain a space and Chinese characters");
}

const projectCli = join(bundle, "src", "project-cli.js");
const runtimeCli = join(bundle, "src", "cli.js");
for (const path of [projectCli, runtimeCli]) {
  if (!existsSync(path) || !statSync(path).isFile()) unsafe(`missing public CLI: ${path}`);
}

mkdirSync(root);
const artifacts = join(root, "command evidence");
const fixtures = join(root, "synthetic fixtures");
const projects = join(root, "synthetic projects");
for (const path of [artifacts, fixtures, projects]) mkdirSync(path);

const projectOne = join(projects, "甲 合成项目");
const projectTwo = join(projects, "乙 合成项目");
for (const path of [projectOne, projectTwo]) {
  mkdirSync(path);
  writeFileSync(join(path, ".gitignore"), ".pm/\n", { flag: "wx" });
}

const commandIndexPath = join(artifacts, "commands.index.json");
const commands = [];
let commandNumber = 0;
let fixtureNumber = 0;

function hash(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function cleanEnv() {
  const env = { ...process.env };
  for (const name of REMOVED_NODE_ENV) delete env[name];
  return env;
}

function slug(value) {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-|-$/g, "");
}

function errorSummary(error) {
  return error
    ? { name: error.name, code: error.code ?? null, message: error.message }
    : null;
}

function saveIndex() {
  writeFileSync(
    commandIndexPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        marker: MARK,
        process: {
          binary: process.execPath,
          argv: process.argv,
          cwd: process.cwd(),
          measuredVersion: process.version,
          platform: process.platform,
          arch: process.arch,
          timeoutMsForNestedCommands: COMMAND_TIMEOUT_MS,
          removedEnvironmentNames: REMOVED_NODE_ENV,
          environmentValuesRecorded: false,
        },
        commands,
      },
      null,
      2,
    )}\n`,
  );
}

function execute(label, kind, args, expected) {
  const cli = kind === "project" ? projectCli : runtimeCli;
  const argv = [cli, ...args];
  const start = performance.now();
  const result = spawnSync(process.execPath, argv, {
    cwd: bundle,
    env: cleanEnv(),
    timeout: COMMAND_TIMEOUT_MS,
    encoding: "buffer",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  const durationMs = performance.now() - start;
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
  const stderr = Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr ?? "");
  commandNumber += 1;
  const base = `${String(commandNumber).padStart(3, "0")}-${slug(label)}`;
  const stdoutPath = join(artifacts, `${base}.stdout.bin`);
  const stderrPath = join(artifacts, `${base}.stderr.bin`);
  const receiptPath = join(artifacts, `${base}.receipt.json`);
  writeFileSync(stdoutPath, stdout);
  writeFileSync(stderrPath, stderr);
  const receipt = {
    index: commandNumber,
    label,
    kind,
    expectation: expected,
    binary: process.execPath,
    argv,
    cwd: bundle,
    measuredVersion: process.version,
    timeoutMs: COMMAND_TIMEOUT_MS,
    durationMs,
    exit: result.status,
    signal: result.signal ?? null,
    error: errorSummary(result.error),
    removedEnvironmentNames: REMOVED_NODE_ENV,
    environmentValuesRecorded: false,
    stdout: { path: relative(root, stdoutPath), bytes: stdout.length, sha256: hash(stdout) },
    stderr: { path: relative(root, stderrPath), bytes: stderr.length, sha256: hash(stderr) },
  };
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  commands.push({ ...receipt, receipt: relative(root, receiptPath) });
  saveIndex();
  return { receipt, stdout, stderr };
}

function oneJsonLine(buffer, label) {
  const text = buffer.toString("utf8");
  assert.ok(text.endsWith("\n"), `${label}: stream must end in newline`);
  assert.equal(text.trimEnd().split("\n").length, 1, `${label}: stream must contain one line`);
  return JSON.parse(text);
}

function ok(label, kind, args) {
  const run = execute(label, kind, args, { exit: 0, stream: "stdout" });
  assert.equal(run.receipt.error, null, `${label}: spawn error`);
  assert.equal(run.receipt.signal, null, `${label}: signal`);
  assert.equal(run.receipt.exit, 0, `${label}: exit`);
  assert.equal(run.stderr.length, 0, `${label}: stderr`);
  return oneJsonLine(run.stdout, `${label} stdout`);
}

function reject(label, kind, args, code) {
  const run = execute(label, kind, args, { exit: "nonzero", errorCode: code, stream: "stderr" });
  assert.equal(run.receipt.error, null, `${label}: spawn error`);
  assert.equal(run.receipt.signal, null, `${label}: signal`);
  assert.notEqual(run.receipt.exit, 0, `${label}: exit must be nonzero`);
  assert.equal(run.stdout.length, 0, `${label}: stdout`);
  const payload = oneJsonLine(run.stderr, `${label} stderr`);
  assert.equal(payload?.error?.code, code, `${label}: error code`);
  return { payload, run };
}

const projectOk = (label, args) => ok(label, "project", args);
const runtimeOk = (label, args) => ok(label, "runtime", args);
const projectReject = (label, args, code) => reject(label, "project", args, code);
const runtimeReject = (label, args, code) => reject(label, "runtime", args, code);

function fixture(label, value) {
  fixtureNumber += 1;
  const path = join(fixtures, `${String(fixtureNumber).padStart(3, "0")}-${slug(label)}.json`);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
  return path;
}

function config(tag, overrides = {}) {
  const value = {
    schemaVersion: 1,
    host: `${MARK} host ${tag}`,
    dispatchMode: "host",
    scheduler: { provider: `${MARK} provider scheduler ${tag}`, model: `${MARK} model scheduler ${tag}` },
    implementer: { provider: `${MARK} provider implementer ${tag}`, model: `${MARK} model implementer ${tag}` },
    tester: { provider: `${MARK} provider tester ${tag}`, model: `${MARK} model tester ${tag}` },
    compaction: { threshold: 0.7, capability: "unknown" },
  };
  return { ...value, ...overrides };
}

function showCandidate(t, label, value) {
  t.diagnostic(`${MARK} complete candidate ${label}: ${JSON.stringify(value)}`);
  return fixture(label, value);
}

function confirmation(t, tag) {
  const value = {
    actor: `${MARK} actor ${tag}`,
    evidence: `${MARK} explicit confirmation ${tag}; fixture only, not authorization`,
  };
  t.diagnostic(`${MARK} explicit confirmation: ${JSON.stringify(value)}`);
  return value;
}

function runtimeSnapshot(db, label) {
  return {
    profile: runtimeOk(`${label}-show`, ["show", "--db", db]),
    history: runtimeOk(`${label}-history`, ["history", "--db", db]),
  };
}

// show no longer creates a missing database; fixtures start from an empty SQLite file.
function emptySqliteFixture(dbPath) {
  new DatabaseSync(dbPath).close();
  return dbPath;
}

function seedStoredRuntimeDirectly(
  dbPath,
  {
    config: runtimeConfig,
    revision = 1,
    state = "pending",
    confirmedBy = `${MARK} legacy actor`,
    confirmationEvidence = `${MARK} legacy explicit confirmation; fixture only`,
    history = [],
  },
) {
  const db = new DatabaseSync(dbPath);
  try {
    const confirmed = state === "confirmed";
    db.prepare("DELETE FROM pm_runtime_history").run();
    db.prepare("DELETE FROM sqlite_sequence WHERE name = 'pm_runtime_history'").run();
    db.prepare(`
      INSERT INTO pm_runtime_profile (
        id, revision, state, config_json, confirmed_by, confirmation_evidence
      ) VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        revision = excluded.revision,
        state = excluded.state,
        config_json = excluded.config_json,
        confirmed_by = excluded.confirmed_by,
        confirmation_evidence = excluded.confirmation_evidence
    `).run(
      revision,
      state,
      JSON.stringify(runtimeConfig),
      confirmed ? confirmedBy : null,
      confirmed ? confirmationEvidence : null,
    );
    const insertHistory = db.prepare(`
      INSERT INTO pm_runtime_history (id, action, revision, actor, evidence)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const entry of history) {
      insertHistory.run(
        entry.id,
        entry.action,
        entry.revision,
        entry.actor,
        entry.evidence,
      );
    }
  } finally {
    db.close();
  }
}

function rawStoredRuntime(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const schemaVersion = db
      .prepare("SELECT version FROM pm_runtime_schema WHERE id = 1")
      .get().version;
    const profile = db
      .prepare(`
        SELECT revision, state, config_json, confirmed_by, confirmation_evidence
        FROM pm_runtime_profile
        WHERE id = 1
      `)
      .get();
    const history = db
      .prepare(`
        SELECT id, action, revision, actor, evidence
        FROM pm_runtime_history
        ORDER BY id ASC
      `)
      .all();
    return {
      schemaVersion,
      profile: profile ? { ...profile } : null,
      history: history.map((entry) => ({ ...entry })),
    };
  } finally {
    db.close();
  }
}

function projectSnapshot(project, label) {
  return {
    info: projectOk(`${label}-info`, ["info", "--project", project]),
    tree: projectOk(`${label}-tree`, ["tree", "--project", project]),
    brief: projectOk(`${label}-brief`, ["brief", "--project", project, "--limit", "50"]),
    next: projectOk(`${label}-next`, ["next", "--project", project]),
    history: projectOk(`${label}-history`, ["history", "--project", project, "--after", "0", "--limit", "50"]),
    progress: projectOk(`${label}-progress`, ["progress", "--project", project]),
  };
}

function unchangedRuntimeAfterReject(db, label, args, code) {
  const before = runtimeSnapshot(db, `${label}-before`);
  const failure = runtimeReject(label, args, code);
  const after = runtimeSnapshot(db, `${label}-after`);
  assert.deepEqual(after, before, `${label}: runtime state/history changed`);
  return failure;
}

function batch(label, expectedRevision, id) {
  return fixture(`batch-${label}`, {
    expectedRevision,
    actor: `${MARK} project actor ${label}`,
    reason: `${MARK} project change ${label}`,
    changes: [
      {
        op: "input.add",
        id,
        kind: "user",
        text: `${MARK} project input ${label}`,
        source: `${MARK} fixture source ${label}; not real consent`,
      },
    ],
  });
}

saveIndex();

let dbOne;
let dbTwo;
let projectRevision = 0;
let runtimeRevision = 0;
let runtimeStage = "uninitialized";
let projectTwoReady = false;
let activeConfig;
let activeConfigPath;

await test("C3 independent runtime onboarding acceptance — SYNTHETIC TEST ONLY", async (t) => {
  await t.test("group 1: a displayed proposal remains pending and cannot pass the guard", () => {
    const initialized = projectOk("one-init", [
      "init", "--project", projectOne,
      "--name", `${MARK} 项目甲`,
      "--objective", `${MARK} runtime onboarding acceptance`,
    ]);
    projectRevision = initialized.revision;
    assert.equal(projectRevision, 1);
    const info = projectOk("one-info", ["info", "--project", projectOne]);
    dbOne = info.dbPath;
    assert.equal(dbOne, join(projectOne, ".pm", "project.sqlite"));
    assert.equal(runtimeOk("one-empty-show", ["show", "--db", dbOne]), null);
    assert.deepEqual(runtimeOk("one-empty-history", ["history", "--db", dbOne]), []);

    activeConfig = config("alpha");
    activeConfigPath = showCandidate(t, "candidate-alpha", activeConfig);
    const proposed = runtimeOk("one-propose-alpha", ["propose", "--db", dbOne, "--config", activeConfigPath]);
    runtimeRevision = proposed.revision;
    assert.deepEqual(proposed, {
      revision: 1,
      state: "pending",
      config: activeConfig,
      confirmedBy: null,
      confirmationEvidence: null,
    });
    unchangedRuntimeAfterReject(
      dbOne,
      "one-check-before-confirm",
      ["check", "--db", dbOne, "--host", activeConfig.host, "--revision", "1"],
      "NOT_CONFIRMED",
    );
    runtimeStage = "pending-1";
  });

  await t.test("group 2: explicit current-runtime confirmation persists across CLI processes", (subtest) => {
    if (runtimeStage !== "pending-1") {
      subtest.skip("requires the accepted threshold-0.7 proposal from group 1");
      return;
    }
    const proof = confirmation(t, "alpha revision 1");
    const confirmed = runtimeOk("one-confirm-alpha", [
      "confirm", "--db", dbOne, "--revision", String(runtimeRevision),
      "--by", proof.actor, "--evidence", proof.evidence,
    ]);
    assert.deepEqual(confirmed, {
      revision: runtimeRevision,
      state: "confirmed",
      config: activeConfig,
      confirmedBy: proof.actor,
      confirmationEvidence: proof.evidence,
    });
    assert.deepEqual(
      runtimeOk("one-check-alpha", ["check", "--db", dbOne, "--host", activeConfig.host, "--revision", "1"]),
      confirmed,
    );
    assert.deepEqual(runtimeOk("one-reopen-alpha", ["show", "--db", dbOne]), confirmed);
    assert.deepEqual(runtimeOk("one-history-confirmed", ["history", "--db", dbOne]), [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      { id: 2, action: "confirm", revision: 1, actor: proof.actor, evidence: proof.evidence },
    ]);
    runtimeStage = "confirmed-1";
  });

  await t.test("group 3: stale, duplicate, host, revoke, and reconfirm failures are atomic", (subtest) => {
    if (runtimeStage !== "confirmed-1") {
      subtest.skip("requires group 2 confirmation");
      return;
    }
    unchangedRuntimeAfterReject(
      dbOne,
      "one-confirm-stale",
      ["confirm", "--db", dbOne, "--revision", "2", "--by", `${MARK} stale actor`, "--evidence", `${MARK} stale evidence`],
      "STALE_REVISION",
    );
    unchangedRuntimeAfterReject(
      dbOne,
      "one-confirm-duplicate",
      ["confirm", "--db", dbOne, "--revision", "1", "--by", `${MARK} duplicate actor`, "--evidence", `${MARK} duplicate evidence`],
      "INVALID_STATE",
    );
    unchangedRuntimeAfterReject(
      dbOne,
      "one-check-wrong-host",
      ["check", "--db", dbOne, "--host", `${MARK} other host`, "--revision", "1"],
      "HOST_MISMATCH",
    );
    unchangedRuntimeAfterReject(
      dbOne,
      "one-check-wrong-revision",
      ["check", "--db", dbOne, "--host", activeConfig.host, "--revision", "9"],
      "STALE_REVISION",
    );

    const beforeRevoke = runtimeSnapshot(dbOne, "one-before-revoke");
    const revoked = runtimeOk("one-revoke-alpha", ["revoke", "--db", dbOne, "--reason", `${MARK} revoke alpha`]);
    assert.equal(revoked.state, "revoked");
    assert.equal(revoked.confirmedBy, null);
    assert.equal(revoked.confirmationEvidence, null);
    const afterRevoke = runtimeSnapshot(dbOne, "one-after-revoke");
    assert.deepEqual(afterRevoke.history.slice(0, -1), beforeRevoke.history);
    assert.deepEqual(afterRevoke.history.at(-1), {
      id: 3, action: "revoke", revision: 1, actor: null, evidence: `${MARK} revoke alpha`,
    });
    unchangedRuntimeAfterReject(
      dbOne,
      "one-check-revoked",
      ["check", "--db", dbOne, "--host", activeConfig.host, "--revision", "1"],
      "NOT_CONFIRMED",
    );
    unchangedRuntimeAfterReject(
      dbOne,
      "one-reconfirm-revoked",
      ["confirm", "--db", dbOne, "--revision", "1", "--by", `${MARK} actor revoked`, "--evidence", `${MARK} evidence revoked`],
      "INVALID_STATE",
    );
    runtimeStage = "revoked-1";
  });

  await t.test("group 4: changed and identical proposals clear confirmation; new proposal recovers", (subtest) => {
    if (runtimeStage !== "revoked-1") {
      subtest.skip("requires group 3 revocation");
      return;
    }
    activeConfig = config("beta", { dispatchMode: "external-cli" });
    activeConfigPath = showCandidate(t, "candidate-beta", activeConfig);
    let pending = runtimeOk("one-propose-beta", ["propose", "--db", dbOne, "--config", activeConfigPath]);
    runtimeRevision = pending.revision;
    assert.equal(runtimeRevision, 2);
    assert.deepEqual(pending.config, activeConfig);
    assert.equal(pending.state, "pending");
    assert.equal(pending.confirmedBy, null);
    unchangedRuntimeAfterReject(
      dbOne,
      "one-beta-unconfirmed",
      ["check", "--db", dbOne, "--host", activeConfig.host, "--revision", "2"],
      "NOT_CONFIRMED",
    );
    const betaProof = confirmation(t, "beta revision 2");
    let confirmed = runtimeOk("one-confirm-beta", [
      "confirm", "--db", dbOne, "--revision", "2", "--by", betaProof.actor, "--evidence", betaProof.evidence,
    ]);
    assert.equal(confirmed.state, "confirmed");
    assert.equal(runtimeOk("one-check-beta", ["check", "--db", dbOne, "--host", activeConfig.host, "--revision", "2"]).revision, 2);
    unchangedRuntimeAfterReject(
      dbOne,
      "one-old-host-after-change",
      ["check", "--db", dbOne, "--host", `${MARK} host alpha`, "--revision", "2"],
      "HOST_MISMATCH",
    );

    t.diagnostic(`${MARK} identical candidate is displayed again: ${JSON.stringify(activeConfig)}`);
    pending = runtimeOk("one-repropose-identical", ["propose", "--db", dbOne, "--config", activeConfigPath]);
    runtimeRevision = pending.revision;
    assert.equal(runtimeRevision, 3);
    assert.equal(pending.state, "pending");
    assert.equal(pending.confirmedBy, null);
    assert.deepEqual(pending.config, activeConfig);
    unchangedRuntimeAfterReject(
      dbOne,
      "one-identical-unconfirmed",
      ["check", "--db", dbOne, "--host", activeConfig.host, "--revision", "3"],
      "NOT_CONFIRMED",
    );
    const sameProof = confirmation(t, "identical revision 3");
    confirmed = runtimeOk("one-confirm-identical", [
      "confirm", "--db", dbOne, "--revision", "3", "--by", sameProof.actor, "--evidence", sameProof.evidence,
    ]);
    assert.equal(confirmed.state, "confirmed");
    runtimeOk("one-revoke-identical", ["revoke", "--db", dbOne, "--reason", `${MARK} revoke identical`]);
    pending = runtimeOk("one-propose-recovery", ["propose", "--db", dbOne, "--config", activeConfigPath]);
    runtimeRevision = pending.revision;
    assert.equal(runtimeRevision, 4);
    const recoveryProof = confirmation(t, "recovery revision 4");
    confirmed = runtimeOk("one-confirm-recovery", [
      "confirm", "--db", dbOne, "--revision", "4", "--by", recoveryProof.actor, "--evidence", recoveryProof.evidence,
    ]);
    assert.equal(runtimeOk("one-check-recovery", ["check", "--db", dbOne, "--host", activeConfig.host, "--revision", "4"]).revision, 4);
    assert.equal(confirmed.config.compaction.threshold, 0.7);
    assert.equal(confirmed.config.compaction.capability, "unknown");
    runtimeStage = "confirmed-4";
  });

  await t.test("group 5: divergent project/runtime revisions are isolated in both directions", (subtest) => {
    if (runtimeStage !== "confirmed-4") {
      subtest.skip("requires group 4 recovery confirmation");
      return;
    }
    const runtimeBeforeProject = runtimeSnapshot(dbOne, "separation-runtime-before-project");
    const firstBatch = batch("advance project to 2", projectRevision, "U-C3-ONE");
    const appliedOne = projectOk("one-project-apply-2", ["apply", "--project", projectOne, "--file", firstBatch]);
    projectRevision = appliedOne.revision;
    const secondBatch = batch("advance project to 3", projectRevision, "U-C3-TWO");
    const appliedTwo = projectOk("one-project-apply-3", ["apply", "--project", projectOne, "--file", secondBatch]);
    projectRevision = appliedTwo.revision;
    assert.equal(projectRevision, 3);
    assert.equal(runtimeRevision, 4);
    assert.notEqual(projectRevision, runtimeRevision);
    assert.deepEqual(runtimeSnapshot(dbOne, "separation-runtime-after-project"), runtimeBeforeProject);

    unchangedRuntimeAfterReject(
      dbOne,
      "separation-project-revision-in-runtime",
      ["check", "--db", dbOne, "--host", activeConfig.host, "--revision", String(projectRevision)],
      "STALE_REVISION",
    );

    const projectBeforeStale = projectSnapshot(projectOne, "separation-project-before-stale");
    const staleBatch = batch("runtime revision must be stale", runtimeRevision, "U-C3-STALE");
    projectReject("separation-runtime-revision-in-project", ["apply", "--project", projectOne, "--file", staleBatch], "STALE_REVISION");
    assert.deepEqual(projectSnapshot(projectOne, "separation-project-after-stale"), projectBeforeStale);

    const projectBeforeRuntime = projectSnapshot(projectOne, "separation-project-before-runtime");
    const pending = runtimeOk("separation-runtime-propose-5", ["propose", "--db", dbOne, "--config", activeConfigPath]);
    runtimeRevision = pending.revision;
    assert.equal(runtimeRevision, 5);
    assert.deepEqual(projectSnapshot(projectOne, "separation-project-after-runtime"), projectBeforeRuntime);
    runtimeStage = "pending-5";
  });

  await t.test("group 6: a second project starts empty and remains isolated", (subtest) => {
    if (runtimeStage !== "pending-5") {
      subtest.skip("requires the completed first-project runtime flow");
      return;
    }
    const beforeProjectOne = projectSnapshot(projectOne, "isolation-one-before-two");
    projectOk("two-init", [
      "init", "--project", projectTwo,
      "--name", `${MARK} 项目乙`,
      "--objective", `${MARK} isolation acceptance`,
    ]);
    const info = projectOk("two-info", ["info", "--project", projectTwo]);
    dbTwo = info.dbPath;
    assert.notEqual(dbTwo, dbOne);
    const twoProjectBeforeRuntime = projectSnapshot(projectTwo, "isolation-two-before-runtime");
    assert.equal(runtimeOk("two-empty-show", ["show", "--db", dbTwo]), null);
    assert.deepEqual(runtimeOk("two-empty-history", ["history", "--db", dbTwo]), []);
    assert.deepEqual(projectSnapshot(projectTwo, "isolation-two-after-runtime"), twoProjectBeforeRuntime);
    assert.deepEqual(projectSnapshot(projectOne, "isolation-one-after-two"), beforeProjectOne);

    const oneBeforeTwoMutation = projectSnapshot(projectOne, "isolation-one-before-two-mutation");
    const twoBatch = batch("mutate project two only", 1, "U-C3-PROJECT-TWO");
    projectOk("two-project-apply", ["apply", "--project", projectTwo, "--file", twoBatch]);
    assert.deepEqual(projectSnapshot(projectOne, "isolation-one-after-two-mutation"), oneBeforeTwoMutation);
    assert.notDeepEqual(runtimeSnapshot(dbOne, "isolation-one-runtime-present"), { profile: null, history: [] });
    projectTwoReady = true;
  });

  await t.test("group 7: strict arguments and invalid v1 candidates reject before writes", (subtest) => {
    if (!projectTwoReady) {
      subtest.skip("requires the isolated second project from group 6");
      return;
    }
    const runtimeBefore = runtimeSnapshot(dbTwo, "invalid-runtime-before");
    const projectBefore = projectSnapshot(projectTwo, "invalid-project-before");
    runtimeReject("invalid-missing-config", ["propose", "--db", dbTwo], "INVALID_ARGUMENT");
    runtimeReject("invalid-unknown-option", ["show", "--db", dbTwo, "--extra", `${MARK} extra`], "INVALID_ARGUMENT");

    const sentinel = "SYNTHETIC_SECRET_SENTINEL_4d72_TEST_ONLY";
    const withSensitiveKey = { ...config("invalid-sensitive"), token: sentinel };
    const sensitivePath = showCandidate(t, "invalid-sensitive", withSensitiveKey);
    const sensitiveFailure = runtimeReject(
      "invalid-sensitive-key",
      ["propose", "--db", dbTwo, "--config", sensitivePath],
      "INVALID_CONFIG",
    );
    assert.equal(sensitiveFailure.run.stdout.includes(Buffer.from(sentinel)), false);
    assert.equal(sensitiveFailure.run.stderr.includes(Buffer.from(sentinel)), false);

    const threshold = config("invalid-threshold");
    threshold.compaction.threshold = 0.5;
    const thresholdPath = showCandidate(t, "invalid-threshold", threshold);
    const thresholdFailure = runtimeReject(
      "invalid-threshold",
      ["propose", "--db", dbTwo, "--config", thresholdPath],
      "INVALID_CONFIG",
    );
    assert.equal(
      thresholdFailure.payload.error.message,
      "compaction.threshold must be 0.7",
    );

    const extraCap = config("invalid-cap");
    extraCap.compaction.maxPasses = 5;
    const extraCapPath = showCandidate(t, "invalid-cap", extraCap);
    runtimeReject("invalid-extra-cap", ["propose", "--db", dbTwo, "--config", extraCapPath], "INVALID_CONFIG");

    assert.deepEqual(runtimeSnapshot(dbTwo, "invalid-runtime-after"), runtimeBefore);
    assert.deepEqual(projectSnapshot(projectTwo, "invalid-project-after"), projectBefore);
  });

  await t.test("group 8: exact Node matrix boundary and complete nested command receipts", (subtest) => {
    if (!projectTwoReady || runtimeStage !== "pending-5") {
      subtest.skip("requires the completed shared runtime journey");
      return;
    }
    // Journeys also run on Windows/macOS in CI (scripts/test-full.js); the Linux x64 matrix applies on Linux.
    if (process.platform === "linux") assert.equal(process.arch, "x64");
    else assert.ok(["win32", "darwin"].includes(process.platform));
    assert.ok(["v22.13.0", "v26.13.1"].includes(process.version));
    assert.equal(realpathSync(bundle), bundle);
    assert.equal(existsSync(commandIndexPath), true);
    assert.ok(commands.length >= 100);
    assert.equal(commands.every((entry) => entry.binary === process.execPath), true);
    assert.equal(commands.every((entry) => entry.measuredVersion === process.version), true);
    assert.equal(commands.every((entry) => entry.timeoutMs === COMMAND_TIMEOUT_MS), true);
    assert.equal(commands.every((entry) => entry.signal === null && entry.error === null), true);
    assert.equal(commands.every((entry) => entry.stdout.sha256 && entry.stderr.sha256), true);
    assert.equal(runtimeRevision, 5);
    assert.equal(projectRevision, 3);
    assert.notEqual(runtimeRevision, projectRevision);
  });

  await t.test("group 9: confirmed replacement and reproposal preserve a seeded project", () => {
    const projectThree = join(projects, "丙 合成审查项目");
    mkdirSync(projectThree);
    writeFileSync(join(projectThree, ".gitignore"), ".pm/\n", { flag: "wx" });

    const initialized = projectOk("focused-three-init", [
      "init", "--project", projectThree,
      "--name", `${MARK} 项目丙`,
      "--objective", `${MARK} independently verify confirmed runtime replacement`,
    ]);
    assert.equal(initialized.revision, 1);
    const info = projectOk("focused-three-info", ["info", "--project", projectThree]);
    const db = info.dbPath;
    assert.equal(db, join(projectThree, ".pm", "project.sqlite"));

    assert.equal(runtimeOk("focused-three-runtime-initialize", ["show", "--db", db]), null);
    assert.deepEqual(runtimeOk("focused-three-runtime-empty-history", ["history", "--db", db]), []);

    const inputId = "U-C3-FOCUSED";
    const questionId = "Q-C3-FOCUSED";
    const nodeId = "P-C3-FOCUSED";
    const factKey = "focused.synthetic.requirement";
    const seedChanges = [
      {
        op: "input.add",
        id: inputId,
        kind: "user",
        text: `${MARK} synthetic project input for runtime isolation`,
        source: `${MARK} fixture conversation reference; not real consent`,
      },
      {
        op: "fact.set",
        key: factKey,
        value: `${MARK} confirmed synthetic project fact`,
        certainty: "confirmed",
        inputId,
      },
      {
        op: "question.add",
        id: questionId,
        text: `${MARK} open synthetic project question`,
        inputId,
      },
      {
        op: "node.add",
        id: nodeId,
        title: `${MARK} planned synthetic leaf`,
        category: `${MARK} acceptance fixture`,
        state: "planned",
        inputId,
        questionIds: [questionId],
      },
    ];
    const seedPath = fixture("focused-seeded-project-batch", {
      expectedRevision: 1,
      actor: `${MARK} project fixture actor`,
      reason: `${MARK} seed nonempty project views`,
      changes: seedChanges,
    });
    assert.deepEqual(
      projectOk("focused-three-seed", ["apply", "--project", projectThree, "--file", seedPath]),
      { revision: 2, applied: seedChanges.length },
    );

    const frozenProject = projectSnapshot(projectThree, "focused-project-frozen");
    assertFocusedProject(frozenProject, { db, inputId, questionId, nodeId, factKey, seedChanges });

    const firstConfig = focusedRuntimeConfig("first");
    const changedConfig = focusedRuntimeConfig("changed");
    assert.notEqual(changedConfig.host, firstConfig.host);
    assert.notEqual(changedConfig.dispatchMode, firstConfig.dispatchMode);
    for (const role of ["scheduler", "implementer", "tester"]) {
      assert.notEqual(changedConfig[role].model, firstConfig[role].model);
    }
    const firstPath = showCandidate(t, "focused-runtime-first", firstConfig);
    const changedPath = showCandidate(t, "focused-runtime-changed", changedConfig);

    const firstActor = `${MARK} focused actor first`;
    const firstEvidence = `${MARK} explicit focused confirmation first; fixture only`;
    const changedActor = `${MARK} focused actor changed`;
    const changedEvidence = `${MARK} explicit focused confirmation changed; fixture only`;
    const repeatedActor = `${MARK} focused actor repeated`;
    const repeatedEvidence = `${MARK} explicit focused confirmation repeated; fixture only`;

    const pendingOne = focusedProfile(1, "pending", firstConfig, null, null);
    const historyOne = [focusedHistory(1, "propose", 1, null, null)];
    focusedSuccess({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-propose-first",
      invoke: () => runtimeOk("focused-runtime-propose-first", [
        "propose", "--db", db, "--config", firstPath,
      ]),
      expectedResult: pendingOne,
      expectedProfile: pendingOne,
      expectedHistory: historyOne,
    });

    const confirmedOne = focusedProfile(1, "confirmed", firstConfig, firstActor, firstEvidence);
    const historyTwo = [
      ...historyOne,
      focusedHistory(2, "confirm", 1, firstActor, firstEvidence),
    ];
    focusedSuccess({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-confirm-first",
      invoke: () => runtimeOk("focused-runtime-confirm-first", [
        "confirm", "--db", db, "--revision", "1", "--by", firstActor, "--evidence", firstEvidence,
      ]),
      expectedResult: confirmedOne,
      expectedProfile: confirmedOne,
      expectedHistory: historyTwo,
    });
    focusedSuccess({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-check-first",
      invoke: () => runtimeOk("focused-runtime-check-first", [
        "check", "--db", db, "--host", firstConfig.host, "--revision", "1",
      ]),
      expectedResult: confirmedOne,
      expectedProfile: confirmedOne,
      expectedHistory: historyTwo,
    });

    const pendingTwo = focusedProfile(2, "pending", changedConfig, null, null);
    const historyThree = [
      ...historyTwo,
      focusedHistory(3, "propose", 2, null, null),
    ];
    focusedSuccess({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-replace-confirmed",
      beforeExpectedProfile: confirmedOne,
      beforeExpectedHistory: historyTwo,
      beforeInvoke: (state) => {
        assert.deepEqual(state, { profile: confirmedOne, history: historyTwo });
        assert.equal(state.profile.state, "confirmed");
        assert.equal(state.profile.confirmedBy, firstActor);
        assert.equal(state.profile.confirmationEvidence, firstEvidence);
        assert.ok(state.profile.confirmedBy.length > 0);
        assert.ok(state.profile.confirmationEvidence.length > 0);
      },
      invoke: () => runtimeOk("focused-runtime-propose-changed", [
        "propose", "--db", db, "--config", changedPath,
      ]),
      expectedResult: pendingTwo,
      expectedProfile: pendingTwo,
      expectedHistory: historyThree,
    });
    focusedRejectedCheck({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-check-changed-pending",
      args: ["check", "--db", db, "--host", changedConfig.host, "--revision", "2"],
      expectedProfile: pendingTwo,
      expectedHistory: historyThree,
    });

    const confirmedTwo = focusedProfile(2, "confirmed", changedConfig, changedActor, changedEvidence);
    const historyFour = [
      ...historyThree,
      focusedHistory(4, "confirm", 2, changedActor, changedEvidence),
    ];
    focusedSuccess({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-confirm-changed",
      invoke: () => runtimeOk("focused-runtime-confirm-changed", [
        "confirm", "--db", db, "--revision", "2", "--by", changedActor, "--evidence", changedEvidence,
      ]),
      expectedResult: confirmedTwo,
      expectedProfile: confirmedTwo,
      expectedHistory: historyFour,
    });
    focusedSuccess({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-check-changed",
      invoke: () => runtimeOk("focused-runtime-check-changed", [
        "check", "--db", db, "--host", changedConfig.host, "--revision", "2",
      ]),
      expectedResult: confirmedTwo,
      expectedProfile: confirmedTwo,
      expectedHistory: historyFour,
    });

    const pendingThree = focusedProfile(3, "pending", changedConfig, null, null);
    const historyFive = [
      ...historyFour,
      focusedHistory(5, "propose", 3, null, null),
    ];
    focusedSuccess({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-repropose-identical",
      invoke: () => runtimeOk("focused-runtime-repropose-identical", [
        "propose", "--db", db, "--config", changedPath,
      ]),
      expectedResult: pendingThree,
      expectedProfile: pendingThree,
      expectedHistory: historyFive,
    });
    focusedRejectedCheck({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-check-identical-pending",
      args: ["check", "--db", db, "--host", changedConfig.host, "--revision", "3"],
      expectedProfile: pendingThree,
      expectedHistory: historyFive,
    });

    const confirmedThree = focusedProfile(3, "confirmed", changedConfig, repeatedActor, repeatedEvidence);
    const historySix = [
      ...historyFive,
      focusedHistory(6, "confirm", 3, repeatedActor, repeatedEvidence),
    ];
    focusedSuccess({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-confirm-identical",
      invoke: () => runtimeOk("focused-runtime-confirm-identical", [
        "confirm", "--db", db, "--revision", "3", "--by", repeatedActor, "--evidence", repeatedEvidence,
      ]),
      expectedResult: confirmedThree,
      expectedProfile: confirmedThree,
      expectedHistory: historySix,
    });
    focusedSuccess({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-check-identical",
      invoke: () => runtimeOk("focused-runtime-check-identical", [
        "check", "--db", db, "--host", changedConfig.host, "--revision", "3",
      ]),
      expectedResult: confirmedThree,
      expectedProfile: confirmedThree,
      expectedHistory: historySix,
    });

    const revokeReason = `${MARK} focused explicit revocation; fixture only`;
    const revokedThree = focusedProfile(3, "revoked", changedConfig, null, null);
    const historySeven = [
      ...historySix,
      focusedHistory(7, "revoke", 3, null, revokeReason),
    ];
    focusedSuccess({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-revoke-identical",
      invoke: () => runtimeOk("focused-runtime-revoke-identical", [
        "revoke", "--db", db, "--reason", revokeReason,
      ]),
      expectedResult: revokedThree,
      expectedProfile: revokedThree,
      expectedHistory: historySeven,
    });
    focusedRejectedCheck({
      project: projectThree,
      frozenProject,
      db,
      label: "focused-check-revoked",
      args: ["check", "--db", db, "--host", changedConfig.host, "--revision", "3"],
      expectedProfile: revokedThree,
      expectedHistory: historySeven,
    });
  });

  await t.test("group 10: a directly stored confirmed 0.5 profile checks successfully and is replaced only by 0.7", () => {
    const projectFour = join(projects, "丁 合成旧配置项目");
    mkdirSync(projectFour);
    writeFileSync(join(projectFour, ".gitignore"), ".pm/\n", { flag: "wx" });
    projectOk("legacy-four-init", [
      "init", "--project", projectFour,
      "--name", `${MARK} 项目丁`,
      "--objective", `${MARK} verify directly stored legacy runtime compatibility`,
    ]);
    const db = projectOk("legacy-four-info", ["info", "--project", projectFour]).dbPath;
    assert.equal(runtimeOk("legacy-four-runtime-initialize", ["show", "--db", db]), null);
    assert.deepEqual(runtimeOk("legacy-four-runtime-empty-history", ["history", "--db", db]), []);
    const frozenProject = projectSnapshot(projectFour, "legacy-four-project-frozen");

    const legacyConfig = config("legacy-direct-0.5");
    legacyConfig.compaction.threshold = 0.5;
    const legacyActor = `${MARK} directly stored legacy actor`;
    const legacyEvidence = `${MARK} directly stored explicit legacy confirmation; fixture only`;
    const legacyHistory = [
      { id: 1, action: "propose", revision: 1, actor: null, evidence: null },
      {
        id: 2,
        action: "confirm",
        revision: 1,
        actor: legacyActor,
        evidence: legacyEvidence,
      },
    ];
    seedStoredRuntimeDirectly(db, {
      config: legacyConfig,
      revision: 1,
      state: "confirmed",
      confirmedBy: legacyActor,
      confirmationEvidence: legacyEvidence,
      history: legacyHistory,
    });
    const expectedLegacy = {
      revision: 1,
      state: "confirmed",
      config: legacyConfig,
      confirmedBy: legacyActor,
      confirmationEvidence: legacyEvidence,
    };
    const rawLegacy = rawStoredRuntime(db);
    assert.equal(rawLegacy.schemaVersion, 1);
    assert.equal(JSON.parse(rawLegacy.profile.config_json).schemaVersion, 1);
    assert.equal(JSON.parse(rawLegacy.profile.config_json).compaction.threshold, 0.5);
    assert.deepEqual(runtimeOk("legacy-four-show-0.5", ["show", "--db", db]), expectedLegacy);
    assert.deepEqual(
      runtimeOk("legacy-four-check-0.5", [
        "check", "--db", db, "--host", legacyConfig.host, "--revision", "1",
      ]),
      expectedLegacy,
    );
    assert.deepEqual(rawStoredRuntime(db), rawLegacy, "show/check must not rewrite legacy JSON");

    for (const threshold of [0.5, 0.6, "0.7"]) {
      const refused = config(`legacy-refused-${String(threshold)}`);
      refused.compaction.threshold = threshold;
      const refusedPath = showCandidate(
        t,
        `legacy-refused-${String(threshold)}`,
        refused,
      );
      const before = runtimeSnapshot(db, `legacy-refused-${String(threshold)}-before`);
      const beforeRaw = rawStoredRuntime(db);
      const failure = runtimeReject(
        `legacy-refused-${String(threshold)}`,
        ["propose", "--db", db, "--config", refusedPath],
        "INVALID_CONFIG",
      );
      assert.equal(
        failure.payload.error.message,
        "compaction.threshold must be 0.7",
      );
      assert.deepEqual(
        runtimeSnapshot(db, `legacy-refused-${String(threshold)}-after`),
        before,
      );
      assert.deepEqual(rawStoredRuntime(db), beforeRaw);
    }

    const replacementConfig = config("legacy-replacement-0.7");
    const replacementPath = showCandidate(
      t,
      "legacy-replacement-0.7",
      replacementConfig,
    );
    const replacement = runtimeOk("legacy-four-propose-replacement-0.7", [
      "propose", "--db", db, "--config", replacementPath,
    ]);
    assert.deepEqual(replacement, {
      revision: 2,
      state: "pending",
      config: replacementConfig,
      confirmedBy: null,
      confirmationEvidence: null,
    });
    assert.deepEqual(runtimeOk("legacy-four-history-after-replacement", ["history", "--db", db]), [
      ...legacyHistory,
      { id: 3, action: "propose", revision: 2, actor: null, evidence: null },
    ]);
    assert.equal(
      JSON.parse(rawStoredRuntime(db).profile.config_json).compaction.threshold,
      0.7,
    );
    assert.deepEqual(projectSnapshot(projectFour, "legacy-four-project-after"), frozenProject);
  });

  await t.test("group 11: CLI confirm and revoke preserve directly stored threshold 0.5", () => {
    const confirmDb = join(fixtures, "legacy-confirm-0.5.sqlite");
    assert.equal(runtimeOk("legacy-confirm-initialize", ["show", "--db", emptySqliteFixture(confirmDb)]), null);
    const confirmConfig = config("legacy-confirm-0.5");
    confirmConfig.compaction.threshold = 0.5;
    seedStoredRuntimeDirectly(confirmDb, {
      config: confirmConfig,
      revision: 8,
      state: "pending",
    });
    const confirmed = runtimeOk("legacy-confirm-direct-0.5", [
      "confirm", "--db", confirmDb, "--revision", "8",
      "--by", `${MARK} legacy confirm actor`,
      "--evidence", `${MARK} legacy confirm evidence; fixture only`,
    ]);
    assert.equal(confirmed.state, "confirmed");
    assert.equal(confirmed.config.compaction.threshold, 0.5);
    assert.equal(
      JSON.parse(rawStoredRuntime(confirmDb).profile.config_json).compaction.threshold,
      0.5,
    );

    const revokeDb = join(fixtures, "legacy-revoke-0.5.sqlite");
    assert.equal(runtimeOk("legacy-revoke-initialize", ["show", "--db", emptySqliteFixture(revokeDb)]), null);
    const revokeConfig = config("legacy-revoke-0.5");
    revokeConfig.compaction.threshold = 0.5;
    seedStoredRuntimeDirectly(revokeDb, {
      config: revokeConfig,
      revision: 9,
      state: "pending",
    });
    const revoked = runtimeOk("legacy-revoke-direct-0.5", [
      "revoke", "--db", revokeDb, "--reason", `${MARK} legacy revoke reason`,
    ]);
    assert.equal(revoked.state, "revoked");
    assert.equal(revoked.config.compaction.threshold, 0.5);
    assert.equal(
      JSON.parse(rawStoredRuntime(revokeDb).profile.config_json).compaction.threshold,
      0.5,
    );
  });

  await t.test("group 12: every CLI stored read rejects other thresholds as INVALID_STATE without writes", () => {
    const operations = [
      {
        name: "show",
        state: "pending",
        args: (db) => ["show", "--db", db],
      },
      {
        name: "confirm",
        state: "pending",
        args: (db) => [
          "confirm", "--db", db, "--revision", "11",
          "--by", `${MARK} invalid stored actor`,
          "--evidence", `${MARK} invalid stored evidence; fixture only`,
        ],
      },
      {
        name: "revoke",
        state: "pending",
        args: (db) => [
          "revoke", "--db", db, "--reason", `${MARK} invalid stored reason`,
        ],
      },
      {
        name: "check",
        state: "confirmed",
        args: (db, runtimeConfig) => [
          "check", "--db", db, "--host", runtimeConfig.host, "--revision", "11",
        ],
      },
    ];

    for (const threshold of [0.6, "0.7"]) {
      for (const operation of operations) {
        const suffix = `${operation.name}-${String(threshold)}`;
        const db = join(fixtures, `invalid-stored-${suffix}.sqlite`);
        assert.equal(
          runtimeOk(`invalid-stored-${suffix}-initialize`, ["show", "--db", emptySqliteFixture(db)]),
          null,
        );
        const invalidConfig = config(`invalid-stored-${suffix}`);
        invalidConfig.compaction.threshold = threshold;
        seedStoredRuntimeDirectly(db, {
          config: invalidConfig,
          revision: 11,
          state: operation.state,
        });
        const before = rawStoredRuntime(db);
        runtimeReject(
          `invalid-stored-${suffix}`,
          operation.args(db, invalidConfig),
          "INVALID_STATE",
        );
        assert.deepEqual(rawStoredRuntime(db), before);
      }
    }

    const malformedLegacyDb = join(fixtures, "invalid-stored-legacy-fields.sqlite");
    assert.equal(
      runtimeOk("invalid-stored-legacy-fields-initialize", [
        "show", "--db", emptySqliteFixture(malformedLegacyDb),
      ]),
      null,
    );
    const malformedLegacy = config("invalid-stored-legacy-fields");
    malformedLegacy.compaction.threshold = 0.5;
    malformedLegacy.scheduler.unexpected = true;
    seedStoredRuntimeDirectly(malformedLegacyDb, {
      config: malformedLegacy,
      revision: 12,
      state: "pending",
    });
    const malformedBefore = rawStoredRuntime(malformedLegacyDb);
    runtimeReject(
      "invalid-stored-legacy-fields-show",
      ["show", "--db", malformedLegacyDb],
      "INVALID_STATE",
    );
    assert.deepEqual(rawStoredRuntime(malformedLegacyDb), malformedBefore);
  });
});

function focusedRuntimeConfig(kind) {
  const changed = kind === "changed";
  return {
    schemaVersion: 1,
    host: `${MARK} focused host ${changed ? "changed" : "first"}`,
    dispatchMode: changed ? "manual" : "host",
    scheduler: {
      provider: `${MARK} focused scheduler provider`,
      model: `${MARK} focused scheduler model ${changed ? "changed" : "first"}`,
    },
    implementer: {
      provider: `${MARK} focused implementer provider`,
      model: `${MARK} focused implementer model ${changed ? "changed" : "first"}`,
    },
    tester: {
      provider: `${MARK} focused tester provider`,
      model: `${MARK} focused tester model ${changed ? "changed" : "first"}`,
    },
    compaction: { threshold: 0.7, capability: "unknown" },
  };
}

function focusedProfile(revision, state, runtimeConfig, confirmedBy, confirmationEvidence) {
  return {
    revision,
    state,
    config: runtimeConfig,
    confirmedBy,
    confirmationEvidence,
  };
}

function focusedHistory(id, action, revision, actor, evidence) {
  return { id, action, revision, actor, evidence };
}

function assertFocusedProject(state, fixtureState) {
  const { db, inputId, questionId, nodeId, factKey, seedChanges } = fixtureState;
  assert.equal(state.info.dbPath, db);
  assert.equal(state.info.revision, 2);
  assert.deepEqual(state.tree, [
    {
      id: nodeId,
      title: `${MARK} planned synthetic leaf`,
      parentId: null,
      description: "",
      category: `${MARK} acceptance fixture`,
      state: "planned",
      acceptance: "",
      evidence: "",
      inputId,
      questionIds: [questionId],
      children: [],
    },
  ]);
  assert.equal(state.brief.project.revision, 2);
  assert.deepEqual(state.brief.counts, {
    inputs: 1,
    facts: 1,
    nodes: 1,
    openQuestions: 1,
    answeredQuestions: 0,
    nodesByState: { planned: 1, in_progress: 0, blocked: 0, done: 0, cancelled: 0 },
  });
  assert.deepEqual(state.brief.facts, [
    {
      key: factKey,
      value: `${MARK} confirmed synthetic project fact`,
      certainty: "confirmed",
      inputId,
    },
  ]);
  assert.deepEqual(state.brief.nodes, [
    { id: nodeId, title: `${MARK} planned synthetic leaf`, parentId: null, state: "planned" },
  ]);
  const expectedQuestion = {
    id: questionId,
    text: `${MARK} open synthetic project question`,
    inputId,
    state: "open",
    answerInputId: null,
    decision: null,
  };
  assert.deepEqual(state.next, expectedQuestion);
  assert.deepEqual(state.brief.nextQuestion, expectedQuestion);
  assert.equal(state.brief.truncated, false);
  assert.equal(state.history.length, 2);
  assert.equal(state.history[0].revision, 1);
  assert.equal(state.history[1].revision, 2);
  assert.deepEqual(state.history[1].changes, [
    ...seedChanges.slice(0, 3),
    {
      ...seedChanges[3],
      parentId: null,
      description: "",
      acceptance: "",
      evidence: "",
    },
  ]);
  assert.deepEqual(state.progress, {
    projectId: state.info.id,
    revision: 2,
    rootId: null,
    status: "missing_weights",
    totalPoints: null,
    completedPoints: null,
    percentage: null,
    knownTotalPoints: 0,
    knownCompletedPoints: 0,
    includedLeafIds: [nodeId],
    cancelledLeafIds: [],
    missingWeightIds: [nodeId],
    scopeConflictIds: [],
  });
}

function focusedRuntimeState(db, label, expectedProfile, expectedHistory) {
  const state = runtimeSnapshot(db, label);
  assert.deepEqual(state, { profile: expectedProfile, history: expectedHistory });
  return state;
}

function focusedSuccess({
  project,
  frozenProject,
  db,
  label,
  beforeInvoke = null,
  beforeExpectedProfile = null,
  beforeExpectedHistory = null,
  invoke,
  expectedResult,
  expectedProfile,
  expectedHistory,
}) {
  assert.deepEqual(projectSnapshot(project, `${label}-project-before`), frozenProject);
  if (beforeInvoke) {
    beforeInvoke(
      focusedRuntimeState(
        db,
        `${label}-immediate-runtime-before`,
        beforeExpectedProfile,
        beforeExpectedHistory,
      ),
    );
  }
  const result = invoke();
  assert.deepEqual(result, expectedResult);
  focusedRuntimeState(db, `${label}-runtime-after`, expectedProfile, expectedHistory);
  assert.deepEqual(projectSnapshot(project, `${label}-project-after`), frozenProject);
  return result;
}

function focusedRejectedCheck({
  project,
  frozenProject,
  db,
  label,
  args,
  expectedProfile,
  expectedHistory,
}) {
  assert.deepEqual(projectSnapshot(project, `${label}-project-before`), frozenProject);
  const before = focusedRuntimeState(db, `${label}-runtime-before`, expectedProfile, expectedHistory);
  runtimeReject(label, args, "NOT_CONFIRMED");
  const after = focusedRuntimeState(db, `${label}-runtime-after`, expectedProfile, expectedHistory);
  assert.deepEqual(after, before);
  assert.deepEqual(projectSnapshot(project, `${label}-project-after`), frozenProject);
}
