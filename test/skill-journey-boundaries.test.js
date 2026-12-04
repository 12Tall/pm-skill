import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const SYNTHETIC = "SYNTHETIC TEST ONLY";
const REMOVED_ENV_KEYS = [
  "NODE_OPTIONS",
  "NODE_NO_WARNINGS",
  "NODE_REDIRECT_WARNINGS",
  "NODE_PENDING_DEPRECATION",
];

function configurationError(message) {
  const error = new Error(message);
  error.code = "UNSAFE_TEST_CONFIGURATION";
  return error;
}

function requiredAbsolutePath(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.length === 0) {
    throw configurationError(`${name} is required`);
  }
  if (!isAbsolute(value) || resolve(value) !== value) {
    throw configurationError(`${name} must be a normalized absolute path`);
  }
  return value;
}

const bundleInput = requiredAbsolutePath("PM_SKILL_BUNDLE");
const journeyRoot = requiredAbsolutePath("PM_JOURNEY_ROOT");
if (!existsSync(bundleInput) || !statSync(bundleInput).isDirectory()) {
  throw configurationError("PM_SKILL_BUNDLE must be an existing directory");
}
const bundle = realpathSync(bundleInput);
const cliPath = join(bundle, "src", "project-cli.js");
if (!existsSync(cliPath) || !statSync(cliPath).isFile()) {
  throw configurationError("PM_SKILL_BUNDLE does not contain src/project-cli.js");
}
if (existsSync(journeyRoot)) {
  throw configurationError("PM_JOURNEY_ROOT must not already exist");
}
if (
  journeyRoot === bundle ||
  journeyRoot.startsWith(`${bundle}${sep}`) ||
  bundle.startsWith(`${journeyRoot}${sep}`) ||
  journeyRoot === resolve(process.cwd())
) {
  throw configurationError("PM_JOURNEY_ROOT overlaps an unsafe location");
}

mkdirSync(journeyRoot);
const receiptsDir = join(journeyRoot, "receipts");
const projectsDir = join(journeyRoot, "projects");
const configFixturesDir = join(journeyRoot, "config-negative-fixtures");
mkdirSync(receiptsDir);
mkdirSync(projectsDir);
mkdirSync(configFixturesDir);

const project = join(projectsDir, "合成 边界项目");
mkdirSync(project);
writeFileSync(join(project, ".gitignore"), ".pm/\n", { flag: "wx" });

const testDir = dirname(fileURLToPath(import.meta.url));
const originalJourneyPath = join(testDir, "skill-journey-acceptance.test.js");
if (!existsSync(originalJourneyPath) || !statSync(originalJourneyPath).isFile()) {
  throw configurationError("original journey test must be copied beside boundary test");
}

const nestedIndexPath = join(receiptsDir, "nested-commands.json");
const nestedCommands = [];
let commandSequence = 0;
let batchSequence = 0;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function cleanEnvironment({ set = {}, unset = [] } = {}) {
  const env = { ...process.env };
  for (const key of REMOVED_ENV_KEYS) delete env[key];
  for (const key of unset) delete env[key];
  for (const [key, value] of Object.entries(set)) env[key] = value;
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
          bundle,
          journeyRoot,
          removedEnvironmentKeys: REMOVED_ENV_KEYS,
        },
        commands: nestedCommands,
      },
      null,
      2,
    )}\n`,
  );
}

function persistExecution(label, classification, argv, cwd, timeoutMs, result, durationMs, extra = {}) {
  commandSequence += 1;
  const receiptBase = `${String(commandSequence).padStart(3, "0")}-${safeLabel(label)}`;
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
  const stderr = Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr ?? "");
  const stdoutPath = join(receiptsDir, `${receiptBase}.stdout.bin`);
  const stderrPath = join(receiptsDir, `${receiptBase}.stderr.bin`);
  const receiptPath = join(receiptsDir, `${receiptBase}.json`);
  writeFileSync(stdoutPath, stdout);
  writeFileSync(stderrPath, stderr);
  const record = {
    sequence: commandSequence,
    label,
    classification,
    binary: process.execPath,
    args: argv,
    cwd,
    measuredVersion: process.version,
    timeoutMs,
    durationMs,
    exit: result.status,
    signal: result.signal ?? null,
    error: errorRecord(result.error),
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
    ...extra,
  };
  writeFileSync(receiptPath, `${JSON.stringify(record, null, 2)}\n`);
  nestedCommands.push({ ...record, receipt: relative(journeyRoot, receiptPath) });
  persistNestedIndex();
  return { record, stdout, stderr };
}

function runCli(label, args, expectation) {
  const argv = [cliPath, ...args];
  const started = performance.now();
  const result = spawnSync(process.execPath, argv, {
    cwd: bundle,
    env: cleanEnvironment(),
    encoding: "buffer",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return persistExecution(
    label,
    expectation.kind,
    argv,
    bundle,
    120_000,
    result,
    performance.now() - started,
    {
      expectedExit: expectation.exit,
      expectedErrorCode: expectation.errorCode ?? null,
      environmentBoundary: {
        inherited: true,
        removedKeys: REMOVED_ENV_KEYS,
        valuesPrinted: false,
      },
    },
  );
}

function parseSingleJson(buffer, streamName) {
  const text = buffer.toString("utf8");
  assert.ok(text.endsWith("\n"), `${streamName} must end with a newline`);
  assert.equal(text.trim().split("\n").length, 1, `${streamName} must be one line`);
  return JSON.parse(text);
}

function cliOk(label, args) {
  const execution = runCli(label, args, { kind: "success", exit: 0 });
  assert.equal(execution.record.error, null, `${label}: spawn error`);
  assert.equal(execution.record.signal, null, `${label}: unexpected signal`);
  assert.equal(execution.record.exit, 0, `${label}: expected exit 0`);
  assert.equal(execution.stderr.length, 0, `${label}: expected empty stderr`);
  return parseSingleJson(execution.stdout, `${label} stdout`);
}

function cliReject(label, args, errorCode) {
  const execution = runCli(label, args, {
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
  return payload;
}

function writeBatch(label, expectedRevision, changes) {
  batchSequence += 1;
  const batchDir = join(project, ".pm", "boundary-batches");
  mkdirSync(batchDir, { recursive: true });
  const path = join(
    batchDir,
    `${String(batchSequence).padStart(3, "0")}-${safeLabel(label)}.json`,
  );
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        expectedRevision,
        actor: `${SYNTHETIC} boundary-implementer`,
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

function applyOk(label, expectedRevision, changes) {
  const file = writeBatch(label, expectedRevision, changes);
  return cliOk(label, ["apply", "--project", project, "--file", file]);
}

function applyReject(label, expectedRevision, changes, errorCode) {
  const file = writeBatch(label, expectedRevision, changes);
  return cliReject(label, ["apply", "--project", project, "--file", file], errorCode);
}

function queryInfo(label) {
  return cliOk(label, ["info", "--project", project]);
}

const WORKLOAD_NODE_IDS = [
  "C-CANCEL",
  "C-LIVE",
  "E-CANCEL",
  "N-NOACC",
  "N-QUESTION",
  "N-WEIGHT",
  "P-CANCEL",
  "P-CONFLICT",
  "P-EMPTY",
  "P-WEIGHT",
  "X-CHILD",
];
const PROGRESS_ROOT_IDS = [
  null,
  "N-NOACC",
  "N-QUESTION",
  "P-WEIGHT",
  "P-CANCEL",
  "P-EMPTY",
  "P-CONFLICT",
];

function queryProgress(rootId, label) {
  const args = ["progress", "--project", project];
  if (rootId !== null) args.push("--root", rootId);
  return cliOk(label, args);
}

function fullState(label) {
  const workloads = {};
  for (const id of WORKLOAD_NODE_IDS) {
    workloads[id] = cliOk(`${label}-workload-${id}`, [
      "workload",
      "--project",
      project,
      "--id",
      id,
    ]);
  }
  const progress = {};
  for (const rootId of PROGRESS_ROOT_IDS) {
    const key = rootId ?? "<project>";
    progress[key] = queryProgress(rootId, `${label}-progress-${rootId ?? "project"}`);
  }
  return {
    info: queryInfo(`${label}-info`),
    tree: cliOk(`${label}-tree`, ["tree", "--project", project]),
    brief: cliOk(`${label}-brief`, ["brief", "--project", project, "--limit", "50"]),
    next: cliOk(`${label}-next`, ["next", "--project", project]),
    workloads,
    progress,
    history: cliOk(`${label}-history`, [
      "history",
      "--project",
      project,
      "--after",
      "0",
      "--limit",
      "50",
    ]),
  };
}

function rejectWithoutStateChange(label, expectedRevision, changes, errorCode) {
  const before = fullState(`${label}-before`);
  applyReject(label, expectedRevision, changes, errorCode);
  const after = fullState(`${label}-after`);
  assert.deepEqual(after, before, `${label}: complete project/query/audit state changed`);
}

function snapshotPath(path) {
  if (!existsSync(path)) return { path, exists: false, entries: [] };
  const entries = [];
  function visit(current, relativePath) {
    const stat = lstatSync(current);
    const common = {
      path: relativePath || ".",
      mode: stat.mode,
      size: stat.size,
    };
    if (stat.isSymbolicLink()) {
      entries.push({ ...common, type: "symlink", target: readlinkSync(current) });
      return;
    }
    if (stat.isDirectory()) {
      entries.push({ ...common, type: "directory" });
      for (const name of readdirSync(current).sort()) {
        visit(join(current, name), relativePath ? join(relativePath, name) : name);
      }
      return;
    }
    if (stat.isFile()) {
      const content = readFileSync(current);
      entries.push({ ...common, type: "file", sha256: sha256(content) });
      return;
    }
    entries.push({ ...common, type: "other" });
  }
  visit(path, "");
  return { path, exists: true, entries };
}

function snapshotLocations(paths) {
  return [...new Set(paths)].sort().map(snapshotPath);
}

function makeSyntheticBundle(path) {
  mkdirSync(join(path, "src"), { recursive: true });
  writeFileSync(
    join(path, "src", "project-cli.js"),
    `throw new Error(${JSON.stringify(`${SYNTHETIC} config guard: must never execute`)});\n`,
    { flag: "wx" },
  );
  writeFileSync(join(path, "SENTINEL.txt"), `${SYNTHETIC}\n`, { flag: "wx" });
}

function runConfigurationProbe(probe) {
  const evidenceDir = join(receiptsDir, "configuration-probes", probe.label);
  mkdirSync(evidenceDir, { recursive: true });
  const watched = [resolve(process.cwd()), probe.fixtureDir, ...(probe.watch ?? [])];
  const before = snapshotLocations(watched);
  const beforePath = join(evidenceDir, "before.json");
  writeFileSync(beforePath, `${JSON.stringify(before, null, 2)}\n`);

  // A nested `node --test` inherits Node's test-context marker and is skipped as
  // recursive. Direct execution still evaluates the unchanged original file and
  // reaches its top-level configuration gate before any test can register.
  const argv = [originalJourneyPath];
  const started = performance.now();
  const result = spawnSync(process.execPath, argv, {
    cwd: process.cwd(),
    env: cleanEnvironment({
      set: probe.set,
      unset: ["PM_SKILL_BUNDLE", "PM_JOURNEY_ROOT"],
    }),
    encoding: "buffer",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const durationMs = performance.now() - started;
  const after = snapshotLocations(watched);
  const afterPath = join(evidenceDir, "after.json");
  writeFileSync(afterPath, `${JSON.stringify(after, null, 2)}\n`);
  assert.deepEqual(after, before, `${probe.label}: rejected configuration caused side effects`);

  const execution = persistExecution(
    `config-${probe.label}`,
    "expected_configuration_negative",
    argv,
    process.cwd(),
    120_000,
    result,
    durationMs,
    {
      expectedExit: "nonzero",
      expectedErrorCode: "UNSAFE_TEST_CONFIGURATION (uncaught original-test configuration error)",
      environmentBoundary: {
        inherited: true,
        removedKeys: REMOVED_ENV_KEYS,
        explicitlyUnsetKeys: ["PM_SKILL_BUNDLE", "PM_JOURNEY_ROOT"],
        overriddenKeys: Object.keys(probe.set),
        valuesPrinted: false,
      },
      sideEffects: {
        before: relative(journeyRoot, beforePath),
        beforeBytes: statSync(beforePath).size,
        beforeSha256: sha256(readFileSync(beforePath)),
        after: relative(journeyRoot, afterPath),
        afterBytes: statSync(afterPath).size,
        afterSha256: sha256(readFileSync(afterPath)),
        equal: true,
      },
    },
  );
  assert.equal(execution.record.error, null, `${probe.label}: spawn error`);
  assert.equal(execution.record.signal, null, `${probe.label}: unexpected signal`);
  assert.notEqual(execution.record.exit, 0, `${probe.label}: expected configuration failure`);
}

persistNestedIndex();

test("C1 packaged journey boundaries — SYNTHETIC TEST ONLY", async (t) => {
  let revision = null;
  let projectId = null;

  await t.test("fixture setup and valid fact/source fields", () => {
    const initialized = cliOk("init-boundary-project", [
      "init",
      "--project",
      project,
      "--name",
      `${SYNTHETIC} 边界回归项目`,
      "--objective",
      `${SYNTHETIC} 验证拒绝、回滚、进度诊断和配置门禁`,
    ]);
    revision = initialized.revision;
    projectId = initialized.id;
    assert.equal(revision, 1);

    const setup = applyOk("setup-boundary-fixtures", revision, [
      {
        op: "input.add",
        id: "U-SOURCE",
        kind: "user",
        text: `${SYNTHETIC} user source`,
        source: `${SYNTHETIC} synthetic user turn`,
      },
      {
        op: "input.add",
        id: "O-SOURCE",
        kind: "observation",
        text: `${SYNTHETIC} observation source`,
        source: `${SYNTHETIC} synthetic tool receipt`,
      },
      {
        op: "input.add",
        id: "U-PROPOSE",
        kind: "user",
        text: `${SYNTHETIC} proposed source`,
        source: `${SYNTHETIC} synthetic proposal context`,
      },
      {
        op: "fact.set",
        key: "F.confirmed",
        value: `${SYNTHETIC} confirmed value`,
        certainty: "confirmed",
        inputId: "U-SOURCE",
      },
      {
        op: "fact.set",
        key: "F.observed",
        value: `${SYNTHETIC} observed value`,
        certainty: "observed",
        inputId: "O-SOURCE",
      },
      {
        op: "fact.set",
        key: "F.proposed",
        value: `${SYNTHETIC} proposed value`,
        certainty: "proposed",
        inputId: "U-PROPOSE",
      },
      {
        op: "question.add",
        id: "Q-OPEN",
        text: `${SYNTHETIC} may this node complete?`,
        inputId: "U-SOURCE",
      },
      {
        op: "node.add",
        id: "N-NOACC",
        title: `${SYNTHETIC} missing acceptance node`,
        state: "planned",
      },
      {
        op: "node.add",
        id: "N-QUESTION",
        title: `${SYNTHETIC} open question node`,
        state: "planned",
        acceptance: `${SYNTHETIC} question answered before completion`,
        questionIds: ["Q-OPEN"],
      },
      {
        op: "node.add",
        id: "P-WEIGHT",
        title: `${SYNTHETIC} unconfirmed weight scope`,
        state: "planned",
      },
      {
        op: "node.add",
        id: "N-WEIGHT",
        parentId: "P-WEIGHT",
        title: `${SYNTHETIC} done leaf with pending weight`,
        state: "done",
        acceptance: `${SYNTHETIC} leaf acceptance`,
        evidence: `${SYNTHETIC} leaf evidence`,
      },
      {
        op: "node.add",
        id: "P-CANCEL",
        title: `${SYNTHETIC} cancellation exclusion scope`,
        state: "planned",
      },
      {
        op: "node.add",
        id: "C-LIVE",
        parentId: "P-CANCEL",
        title: `${SYNTHETIC} included done leaf`,
        state: "done",
        acceptance: `${SYNTHETIC} included acceptance`,
        evidence: `${SYNTHETIC} included evidence`,
      },
      {
        op: "node.add",
        id: "C-CANCEL",
        parentId: "P-CANCEL",
        title: `${SYNTHETIC} directly cancelled leaf`,
        state: "cancelled",
      },
      {
        op: "node.add",
        id: "P-EMPTY",
        title: `${SYNTHETIC} all cancelled scope`,
        state: "planned",
      },
      {
        op: "node.add",
        id: "E-CANCEL",
        parentId: "P-EMPTY",
        title: `${SYNTHETIC} only cancelled leaf`,
        state: "cancelled",
      },
      {
        op: "node.add",
        id: "P-CONFLICT",
        title: `${SYNTHETIC} cancelled ancestor`,
        state: "cancelled",
      },
      {
        op: "node.add",
        id: "X-CHILD",
        parentId: "P-CONFLICT",
        title: `${SYNTHETIC} active child below cancelled ancestor`,
        state: "planned",
        acceptance: `${SYNTHETIC} conflict child acceptance`,
      },
    ]);
    revision = setup.revision;
    assert.equal(revision, 2);

    const proposed = applyOk("propose-diagnostic-weights", revision, [
      {
        op: "workload.propose",
        id: "W-PENDING",
        nodeId: "N-WEIGHT",
        points: 2,
        rationale: `${SYNTHETIC} two points, not time`,
      },
      {
        op: "workload.propose",
        id: "W-LIVE",
        nodeId: "C-LIVE",
        points: 3,
        rationale: `${SYNTHETIC} three points, not time`,
      },
    ]);
    revision = proposed.revision;
    assert.equal(revision, 3);

    const confirmed = applyOk("confirm-cancellation-scope-weight", revision, [
      {
        op: "input.add",
        id: "U-LIVE-WEIGHT",
        kind: "user",
        text: `${SYNTHETIC} explicitly confirm W-LIVE as 3 points`,
        source: `${SYNTHETIC} synthetic workload answer`,
      },
      { op: "workload.confirm", id: "W-LIVE", inputId: "U-LIVE-WEIGHT" },
    ]);
    revision = confirmed.revision;
    assert.equal(revision, 4);

    const expectedInputs = {
      "U-SOURCE": {
        id: "U-SOURCE",
        kind: "user",
        text: `${SYNTHETIC} user source`,
        source: `${SYNTHETIC} synthetic user turn`,
      },
      "O-SOURCE": {
        id: "O-SOURCE",
        kind: "observation",
        text: `${SYNTHETIC} observation source`,
        source: `${SYNTHETIC} synthetic tool receipt`,
      },
      "U-PROPOSE": {
        id: "U-PROPOSE",
        kind: "user",
        text: `${SYNTHETIC} proposed source`,
        source: `${SYNTHETIC} synthetic proposal context`,
      },
    };
    for (const [id, expected] of Object.entries(expectedInputs)) {
      assert.deepEqual(
        cliOk(`read-source-${id}`, ["input", "--project", project, "--id", id]),
        expected,
      );
    }
    const brief = cliOk("read-complete-positive-facts", [
      "brief",
      "--project",
      project,
      "--limit",
      "50",
    ]);
    assert.equal(brief.truncated, false);
    assert.deepEqual(brief.facts, [
      {
        key: "F.confirmed",
        value: `${SYNTHETIC} confirmed value`,
        certainty: "confirmed",
        inputId: "U-SOURCE",
      },
      {
        key: "F.observed",
        value: `${SYNTHETIC} observed value`,
        certainty: "observed",
        inputId: "O-SOURCE",
      },
      {
        key: "F.proposed",
        value: `${SYNTHETIC} proposed value`,
        certainty: "proposed",
        inputId: "U-PROPOSE",
      },
    ]);
  });

  await t.test("missing acceptance rejects active/done and valid acceptance succeeds", () => {
    rejectWithoutStateChange(
      "reject-in-progress-without-acceptance",
      revision,
      [{ op: "node.update", id: "N-NOACC", patch: { state: "in_progress" } }],
      "INVALID_STATE",
    );
    rejectWithoutStateChange(
      "reject-done-without-acceptance",
      revision,
      [
        {
          op: "node.update",
          id: "N-NOACC",
          patch: { state: "done", evidence: `${SYNTHETIC} isolated evidence` },
        },
      ],
      "INVALID_STATE",
    );
    const completed = applyOk("complete-after-valid-acceptance", revision, [
      {
        op: "node.update",
        id: "N-NOACC",
        patch: {
          state: "done",
          acceptance: `${SYNTHETIC} explicit acceptance`,
          evidence: `${SYNTHETIC} explicit evidence`,
        },
      },
    ]);
    revision = completed.revision;
    assert.equal(revision, 5);
    const node = cliOk("verify-valid-acceptance-control", [
      "tree",
      "--project",
      project,
      "--root",
      "N-NOACC",
    ])[0];
    assert.equal(node.state, "done");
    assert.equal(node.acceptance, `${SYNTHETIC} explicit acceptance`);
    assert.equal(node.evidence, `${SYNTHETIC} explicit evidence`);
  });

  await t.test("open linked question rejects done and synthetic answer permits completion", () => {
    rejectWithoutStateChange(
      "reject-done-with-open-question",
      revision,
      [
        {
          op: "node.update",
          id: "N-QUESTION",
          patch: { state: "done", evidence: `${SYNTHETIC} premature evidence` },
        },
      ],
      "INVALID_STATE",
    );
    const answered = applyOk("answer-question-and-complete", revision, [
      {
        op: "input.add",
        id: "U-Q-ANSWER",
        kind: "user",
        text: `${SYNTHETIC} explicitly answer Q-OPEN`,
        source: `${SYNTHETIC} synthetic question answer`,
      },
      {
        op: "question.answer",
        id: "Q-OPEN",
        answerInputId: "U-Q-ANSWER",
        decision: `${SYNTHETIC} completion permitted for fixture`,
      },
      {
        op: "node.update",
        id: "N-QUESTION",
        patch: { state: "done", evidence: `${SYNTHETIC} answered-question evidence` },
      },
    ]);
    revision = answered.revision;
    assert.equal(revision, 6);
    assert.equal(cliOk("verify-no-open-question", ["next", "--project", project]), null);
    const node = cliOk("verify-question-control", [
      "tree",
      "--project",
      project,
      "--root",
      "N-QUESTION",
    ])[0];
    assert.equal(node.state, "done");
  });

  await t.test("fact role errors, mid-batch failure, and stale batch leave complete state unchanged", () => {
    rejectWithoutStateChange(
      "reject-confirmed-from-observation",
      revision,
      [
        {
          op: "fact.set",
          key: "F.badConfirmed",
          value: `${SYNTHETIC} invalid confirmed source`,
          certainty: "confirmed",
          inputId: "O-SOURCE",
        },
      ],
      "INVALID_STATE",
    );
    rejectWithoutStateChange(
      "reject-observed-from-user",
      revision,
      [
        {
          op: "fact.set",
          key: "F.badObserved",
          value: `${SYNTHETIC} invalid observed source`,
          certainty: "observed",
          inputId: "U-SOURCE",
        },
      ],
      "INVALID_STATE",
    );
    rejectWithoutStateChange(
      "reject-mid-batch-and-rollback-first-change",
      revision,
      [
        {
          op: "input.add",
          id: "U-ROLLBACK",
          kind: "user",
          text: `${SYNTHETIC} must roll back`,
          source: `${SYNTHETIC} rollback fixture`,
        },
        {
          op: "fact.set",
          key: "F.rollback",
          value: `${SYNTHETIC} invalid observed source after successful insert`,
          certainty: "observed",
          inputId: "U-ROLLBACK",
        },
      ],
      "INVALID_STATE",
    );
    cliReject(
      "verify-rolled-back-input-absent",
      ["input", "--project", project, "--id", "U-ROLLBACK"],
      "NOT_FOUND",
    );
    rejectWithoutStateChange(
      "reject-stale-batch-without-audit",
      revision - 1,
      [
        {
          op: "input.add",
          id: "U-STALE",
          kind: "user",
          text: `${SYNTHETIC} stale input must not persist`,
          source: `${SYNTHETIC} stale fixture`,
        },
      ],
      "STALE_REVISION",
    );
    cliReject(
      "verify-stale-input-absent",
      ["input", "--project", project, "--id", "U-STALE"],
      "NOT_FOUND",
    );
  });

  await t.test("progress exposes complete null/totals and diagnostic arrays", () => {
    let metric = queryProgress("P-WEIGHT", "pending-weight-progress");
    assert.deepEqual(metric, {
      projectId,
      revision,
      rootId: "P-WEIGHT",
      status: "missing_weights",
      totalPoints: null,
      completedPoints: null,
      percentage: null,
      knownTotalPoints: 0,
      knownCompletedPoints: 0,
      includedLeafIds: ["N-WEIGHT"],
      cancelledLeafIds: [],
      missingWeightIds: ["N-WEIGHT"],
      scopeConflictIds: [],
    });
    const pending = cliOk("pending-workload-details", [
      "workload",
      "--project",
      project,
      "--id",
      "N-WEIGHT",
    ]);
    assert.equal(pending.proposal.id, "W-PENDING");
    assert.equal(pending.proposal.state, "proposed");
    assert.equal(pending.confirmed, null);
    assert.equal(pending.effectivePoints, null);

    const confirmed = applyOk("confirm-pending-weight", revision, [
      {
        op: "input.add",
        id: "U-PENDING-WEIGHT",
        kind: "user",
        text: `${SYNTHETIC} explicitly confirm W-PENDING as 2 points`,
        source: `${SYNTHETIC} synthetic pending-weight answer`,
      },
      { op: "workload.confirm", id: "W-PENDING", inputId: "U-PENDING-WEIGHT" },
    ]);
    revision = confirmed.revision;
    assert.equal(revision, 7);

    metric = queryProgress("P-WEIGHT", "confirmed-ready-progress");
    assert.deepEqual(metric, {
      projectId,
      revision,
      rootId: "P-WEIGHT",
      status: "ready",
      totalPoints: 2,
      completedPoints: 2,
      percentage: 100,
      knownTotalPoints: 2,
      knownCompletedPoints: 2,
      includedLeafIds: ["N-WEIGHT"],
      cancelledLeafIds: [],
      missingWeightIds: [],
      scopeConflictIds: [],
    });

    metric = queryProgress("P-CANCEL", "cancelled-exclusion-progress");
    assert.deepEqual(metric, {
      projectId,
      revision,
      rootId: "P-CANCEL",
      status: "ready",
      totalPoints: 3,
      completedPoints: 3,
      percentage: 100,
      knownTotalPoints: 3,
      knownCompletedPoints: 3,
      includedLeafIds: ["C-LIVE"],
      cancelledLeafIds: ["C-CANCEL"],
      missingWeightIds: [],
      scopeConflictIds: [],
    });

    metric = queryProgress("P-EMPTY", "empty-cancelled-progress");
    assert.deepEqual(metric, {
      projectId,
      revision,
      rootId: "P-EMPTY",
      status: "empty",
      totalPoints: 0,
      completedPoints: 0,
      percentage: null,
      knownTotalPoints: 0,
      knownCompletedPoints: 0,
      includedLeafIds: [],
      cancelledLeafIds: ["E-CANCEL"],
      missingWeightIds: [],
      scopeConflictIds: [],
    });

    metric = queryProgress("P-CONFLICT", "scope-conflict-progress");
    assert.deepEqual(metric, {
      projectId,
      revision,
      rootId: "P-CONFLICT",
      status: "scope_conflict",
      totalPoints: null,
      completedPoints: null,
      percentage: null,
      knownTotalPoints: 0,
      knownCompletedPoints: 0,
      includedLeafIds: [],
      cancelledLeafIds: [],
      missingWeightIds: [],
      scopeConflictIds: ["X-CHILD"],
    });
  });

  await t.test("original journey dynamically rejects every unsafe configuration without side effects", () => {
    const probes = [];
    function fixture(label) {
      const fixtureDir = join(configFixturesDir, label);
      mkdirSync(fixtureDir);
      writeFileSync(join(fixtureDir, "SENTINEL.txt"), `${SYNTHETIC}\n`, { flag: "wx" });
      return fixtureDir;
    }

    {
      const fixtureDir = fixture("both-missing");
      probes.push({ label: "both-missing", fixtureDir, set: {}, watch: [bundle] });
    }
    {
      const fixtureDir = fixture("bundle-missing-variable");
      probes.push({
        label: "bundle-missing-variable",
        fixtureDir,
        set: { PM_JOURNEY_ROOT: join(fixtureDir, "fresh root") },
        watch: [bundle],
      });
    }
    {
      const fixtureDir = fixture("root-missing-variable");
      probes.push({
        label: "root-missing-variable",
        fixtureDir,
        set: { PM_SKILL_BUNDLE: bundle },
        watch: [bundle],
      });
    }
    {
      const fixtureDir = fixture("relative-bundle");
      const syntheticBundle = join(fixtureDir, "relative bundle");
      makeSyntheticBundle(syntheticBundle);
      probes.push({
        label: "relative-bundle",
        fixtureDir,
        set: {
          PM_SKILL_BUNDLE: relative(process.cwd(), syntheticBundle),
          PM_JOURNEY_ROOT: join(fixtureDir, "fresh root"),
        },
      });
    }
    {
      const fixtureDir = fixture("unnormalized-root");
      mkdirSync(join(fixtureDir, "segment"));
      probes.push({
        label: "unnormalized-root",
        fixtureDir,
        set: {
          PM_SKILL_BUNDLE: bundle,
          PM_JOURNEY_ROOT: `${join(fixtureDir, "segment")}${sep}..${sep}fresh root`,
        },
        watch: [bundle],
      });
    }
    {
      const fixtureDir = fixture("missing-bundle");
      probes.push({
        label: "missing-bundle",
        fixtureDir,
        set: {
          PM_SKILL_BUNDLE: join(fixtureDir, "does-not-exist"),
          PM_JOURNEY_ROOT: join(fixtureDir, "fresh root"),
        },
      });
    }
    {
      const fixtureDir = fixture("bundle-without-cli");
      const noCliBundle = join(fixtureDir, "bundle without cli");
      mkdirSync(noCliBundle);
      writeFileSync(join(noCliBundle, "SENTINEL.txt"), `${SYNTHETIC}\n`, { flag: "wx" });
      probes.push({
        label: "bundle-without-cli",
        fixtureDir,
        set: {
          PM_SKILL_BUNDLE: noCliBundle,
          PM_JOURNEY_ROOT: join(fixtureDir, "fresh root"),
        },
      });
    }
    {
      const fixtureDir = fixture("existing-root");
      const existingRoot = join(fixtureDir, "existing root");
      mkdirSync(existingRoot);
      writeFileSync(join(existingRoot, "SENTINEL.txt"), `${SYNTHETIC}\n`, { flag: "wx" });
      probes.push({
        label: "existing-root",
        fixtureDir,
        set: { PM_SKILL_BUNDLE: bundle, PM_JOURNEY_ROOT: existingRoot },
        watch: [bundle],
      });
    }
    {
      const fixtureDir = fixture("root-equals-bundle");
      const syntheticBundle = join(fixtureDir, "synthetic bundle");
      makeSyntheticBundle(syntheticBundle);
      probes.push({
        label: "root-equals-bundle",
        fixtureDir,
        set: { PM_SKILL_BUNDLE: syntheticBundle, PM_JOURNEY_ROOT: syntheticBundle },
      });
    }
    {
      const fixtureDir = fixture("root-equals-cwd");
      probes.push({
        label: "root-equals-cwd",
        fixtureDir,
        set: { PM_SKILL_BUNDLE: bundle, PM_JOURNEY_ROOT: resolve(process.cwd()) },
        watch: [bundle],
      });
    }
    {
      const fixtureDir = fixture("fresh-root-inside-bundle");
      const syntheticBundle = join(fixtureDir, "synthetic bundle");
      makeSyntheticBundle(syntheticBundle);
      probes.push({
        label: "fresh-root-inside-bundle",
        fixtureDir,
        set: {
          PM_SKILL_BUNDLE: syntheticBundle,
          PM_JOURNEY_ROOT: join(syntheticBundle, "fresh root"),
        },
      });
    }

    assert.equal(probes.length, 11);
    for (const probe of probes) runConfigurationProbe(probe);
  });
});
