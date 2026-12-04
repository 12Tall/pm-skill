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

const MARK = "SYNTHETIC TEST ONLY";
const REMOVED_NODE_ENV = [
  "NODE_OPTIONS",
  "NODE_NO_WARNINGS",
  "NODE_REDIRECT_WARNINGS",
  "NODE_PENDING_DEPRECATION",
];

function unsafe(message) {
  const error = new Error(message);
  error.code = "UNSAFE_TEST_CONFIGURATION";
  return error;
}

function exactAbsoluteEnv(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.length === 0) throw unsafe(`${name} is required`);
  if (!isAbsolute(value) || resolve(value) !== value) {
    throw unsafe(`${name} must be a normalized absolute path`);
  }
  return value;
}

const bundleArgument = exactAbsoluteEnv("PM_SKILL_BUNDLE");
const runRoot = exactAbsoluteEnv("PM_JOURNEY_ROOT");
if (!existsSync(bundleArgument) || !statSync(bundleArgument).isDirectory()) {
  throw unsafe("PM_SKILL_BUNDLE must be an existing directory");
}
const bundle = realpathSync(bundleArgument);
const productCli = join(bundle, "src", "project-cli.js");
if (!existsSync(productCli) || !statSync(productCli).isFile()) {
  throw unsafe("PM_SKILL_BUNDLE does not contain src/project-cli.js");
}
if (existsSync(runRoot)) throw unsafe("PM_JOURNEY_ROOT must not already exist");
if (
  runRoot === bundle ||
  runRoot.startsWith(`${bundle}${sep}`) ||
  bundle.startsWith(`${runRoot}${sep}`) ||
  runRoot === resolve(process.cwd())
) {
  throw unsafe("PM_JOURNEY_ROOT overlaps an unsafe location");
}

mkdirSync(runRoot);
const projects = join(runRoot, "projects");
const commandsDir = join(runRoot, "commands");
const batchesDir = join(runRoot, "batches");
const negativeDir = join(runRoot, "configuration negatives");
for (const path of [projects, commandsDir, batchesDir, negativeDir]) mkdirSync(path);
const project = join(projects, "独立 合成边界");
mkdirSync(project);
writeFileSync(join(project, ".gitignore"), ".pm/\n", { flag: "wx" });

const thisDir = dirname(fileURLToPath(import.meta.url));
const originalJourney = join(thisDir, "skill-journey-acceptance.test.js");
if (!existsSync(originalJourney) || !statSync(originalJourney).isFile()) {
  throw unsafe("clean original journey test must be beside this acceptance test");
}

const commandIndex = [];
const commandIndexPath = join(commandsDir, "index.json");
let commandNumber = 0;
let batchNumber = 0;

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function childEnv({ set = {}, unset = [] } = {}) {
  const env = { ...process.env };
  for (const name of REMOVED_NODE_ENV) delete env[name];
  for (const name of unset) delete env[name];
  Object.assign(env, set);
  return env;
}

function slug(value) {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-|-$/g, "") || "command";
}

function serializedError(error) {
  if (!error) return null;
  return { name: error.name, code: error.code ?? null, message: error.message };
}

function flushCommandIndex() {
  writeFileSync(
    commandIndexPath,
    `${JSON.stringify(
      {
        schema: 1,
        synthetic: MARK,
        runtime: {
          binary: process.execPath,
          version: process.version,
          cwd: process.cwd(),
          bundle,
          runRoot,
          removedEnvironmentNames: REMOVED_NODE_ENV,
        },
        commands: commandIndex,
      },
      null,
      2,
    )}\n`,
  );
}

function recordCommand({ label, classification, args, cwd, timeoutMs, result, durationMs, extra }) {
  commandNumber += 1;
  const base = `${String(commandNumber).padStart(3, "0")}-${slug(label)}`;
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
  const stderr = Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr ?? "");
  const stdoutPath = join(commandsDir, `${base}.stdout.bin`);
  const stderrPath = join(commandsDir, `${base}.stderr.bin`);
  const receiptPath = join(commandsDir, `${base}.json`);
  writeFileSync(stdoutPath, stdout);
  writeFileSync(stderrPath, stderr);
  const receipt = {
    index: commandNumber,
    label,
    classification,
    binary: process.execPath,
    args,
    cwd,
    measuredVersion: process.version,
    timeoutMs,
    durationMs,
    exit: result.status,
    signal: result.signal ?? null,
    error: serializedError(result.error),
    stdout: {
      path: relative(runRoot, stdoutPath),
      bytes: stdout.length,
      sha256: hash(stdout),
    },
    stderr: {
      path: relative(runRoot, stderrPath),
      bytes: stderr.length,
      sha256: hash(stderr),
    },
    environment: {
      inherited: true,
      removedNames: REMOVED_NODE_ENV,
      valuesRecorded: false,
    },
    ...extra,
  };
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  commandIndex.push({ ...receipt, receipt: relative(runRoot, receiptPath) });
  flushCommandIndex();
  return { receipt, stdout, stderr };
}

function spawnRecorded(label, classification, args, options = {}, extra = {}) {
  const cwd = options.cwd ?? bundle;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const started = performance.now();
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: options.env ?? childEnv(),
    encoding: "buffer",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return recordCommand({
    label,
    classification,
    args,
    cwd,
    timeoutMs,
    result,
    durationMs: performance.now() - started,
    extra,
  });
}

function oneJson(buffer, label) {
  const text = buffer.toString("utf8");
  assert.ok(text.endsWith("\n"), `${label}: missing newline`);
  assert.equal(text.trim().split("\n").length, 1, `${label}: expected one JSON line`);
  return JSON.parse(text);
}

function ok(label, cliArgs) {
  const run = spawnRecorded(label, "expected-success", [productCli, ...cliArgs]);
  assert.equal(run.receipt.error, null, `${label}: spawn error`);
  assert.equal(run.receipt.signal, null, `${label}: signal`);
  assert.equal(run.receipt.exit, 0, `${label}: exit`);
  assert.equal(run.stderr.length, 0, `${label}: stderr`);
  return oneJson(run.stdout, `${label} stdout`);
}

function rejected(label, cliArgs, code) {
  const run = spawnRecorded(label, "expected-product-rejection", [productCli, ...cliArgs], {}, {
    expectedErrorCode: code,
  });
  assert.equal(run.receipt.error, null, `${label}: spawn error`);
  assert.equal(run.receipt.signal, null, `${label}: signal`);
  assert.notEqual(run.receipt.exit, 0, `${label}: should reject`);
  assert.equal(run.stdout.length, 0, `${label}: stdout must be empty`);
  const payload = oneJson(run.stderr, `${label} stderr`);
  assert.equal(payload?.error?.code, code, `${label}: error code`);
  return payload;
}

function batchFile(label, revision, changes) {
  batchNumber += 1;
  const path = join(batchesDir, `${String(batchNumber).padStart(3, "0")}-${slug(label)}.json`);
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        expectedRevision: revision,
        actor: `${MARK} independent boundary acceptance`,
        reason: `${MARK} ${label}`,
        changes,
      },
      null,
      2,
    )}\n`,
    { flag: "wx" },
  );
  return path;
}

function apply(label, revision, changes) {
  return ok(label, ["apply", "--project", project, "--file", batchFile(label, revision, changes)]);
}

function rejectApply(label, revision, changes, code) {
  return rejected(
    label,
    ["apply", "--project", project, "--file", batchFile(label, revision, changes)],
    code,
  );
}

const workloadNodes = ["A-NODE", "Q-NODE", "W-LEAF", "C-LIVE", "C-OFF", "E-OFF", "X-LEAF"];
const progressRoots = [null, "A-NODE", "Q-NODE", "W-ROOT", "C-ROOT", "E-ROOT", "X-ROOT"];

function stateSnapshot(label) {
  const workloads = {};
  for (const id of workloadNodes) {
    workloads[id] = ok(`${label}-workload-${id}`, ["workload", "--project", project, "--id", id]);
  }
  const progress = {};
  for (const root of progressRoots) {
    const args = ["progress", "--project", project];
    if (root !== null) args.push("--root", root);
    progress[root ?? "<all>"] = ok(`${label}-progress-${root ?? "all"}`, args);
  }
  return {
    info: ok(`${label}-info`, ["info", "--project", project]),
    tree: ok(`${label}-tree`, ["tree", "--project", project]),
    brief: ok(`${label}-brief`, ["brief", "--project", project, "--limit", "50"]),
    next: ok(`${label}-next`, ["next", "--project", project]),
    history: ok(`${label}-history`, ["history", "--project", project, "--after", "0", "--limit", "50"]),
    workloads,
    progress,
  };
}

function rejectAtomically(label, revision, changes, code) {
  const before = stateSnapshot(`${label}-before`);
  rejectApply(label, revision, changes, code);
  const after = stateSnapshot(`${label}-after`);
  assert.deepEqual(after, before, `${label}: state or complete audit contents changed`);
}

function filesystemSnapshot(path) {
  if (!existsSync(path)) return { path, exists: false, entries: [] };
  const entries = [];
  function walk(current, name) {
    const stat = lstatSync(current);
    const common = { name: name || ".", mode: stat.mode, size: stat.size };
    if (stat.isSymbolicLink()) {
      entries.push({ ...common, type: "symlink", target: readlinkSync(current) });
    } else if (stat.isDirectory()) {
      entries.push({ ...common, type: "directory" });
      for (const child of readdirSync(current).sort()) {
        walk(join(current, child), name ? join(name, child) : child);
      }
    } else if (stat.isFile()) {
      const bytes = readFileSync(current);
      entries.push({ ...common, type: "file", sha256: hash(bytes) });
    } else {
      entries.push({ ...common, type: "other" });
    }
  }
  walk(path, "");
  return { path, exists: true, entries };
}

function fixture(label) {
  const path = join(negativeDir, label);
  mkdirSync(path);
  writeFileSync(join(path, "SENTINEL.txt"), `${MARK}\n`, { flag: "wx" });
  return path;
}

function fakeBundle(path, withCli = true) {
  mkdirSync(path);
  writeFileSync(join(path, "SENTINEL.txt"), `${MARK}\n`, { flag: "wx" });
  if (withCli) {
    mkdirSync(join(path, "src"));
    writeFileSync(
      join(path, "src", "project-cli.js"),
      `throw new Error(${JSON.stringify(`${MARK} unreachable fake CLI`)});\n`,
      { flag: "wx" },
    );
  }
}

function configProbe(probe) {
  const watched = [...new Set([probe.fixture, ...(probe.watch ?? [])])].sort();
  const before = watched.map(filesystemSnapshot);
  const run = spawnRecorded(
    `config-${probe.label}`,
    "expected-configuration-rejection",
    [originalJourney],
    {
      cwd: process.cwd(),
      env: childEnv({
        unset: ["PM_SKILL_BUNDLE", "PM_JOURNEY_ROOT"],
        set: probe.set,
      }),
    },
    {
      configuredEnvironmentNames: Object.keys(probe.set).sort(),
      configuredEnvironmentValuesRecorded: false,
      expected: "nonzero before project test execution",
      branchClaim: probe.branchClaim,
    },
  );
  const after = watched.map(filesystemSnapshot);
  assert.deepEqual(after, before, `${probe.label}: rejected configuration changed watched paths`);
  assert.equal(run.receipt.error, null, `${probe.label}: spawn error`);
  assert.equal(run.receipt.signal, null, `${probe.label}: signal`);
  assert.notEqual(run.receipt.exit, 0, `${probe.label}: expected nonzero`);
  assert.equal(run.stdout.length, 0, `${probe.label}: expected no stdout`);
  assert.match(run.stderr.toString("utf8"), /UNSAFE_TEST_CONFIGURATION|PM_(SKILL_BUNDLE|JOURNEY_ROOT)/);
}

flushCommandIndex();

test("C1 independent packaged boundary acceptance — SYNTHETIC TEST ONLY", async (t) => {
  let revision;
  let projectId;

  await t.test("build synthetic fixture and verify complete positive fact/source projections", () => {
    const initialized = ok("initialize-independent-project", [
      "init",
      "--project",
      project,
      "--name",
      `${MARK} independent boundary project`,
      "--objective",
      `${MARK} exercise frozen C1 refusal and diagnostic contract`,
    ]);
    revision = initialized.revision;
    projectId = initialized.id;
    assert.equal(revision, 1);

    revision = apply("create-independent-fixture", revision, [
      {
        op: "input.add",
        id: "U-BASE",
        kind: "user",
        text: `${MARK} user source`,
        source: `${MARK} synthetic conversation source`,
      },
      {
        op: "input.add",
        id: "O-BASE",
        kind: "observation",
        text: `${MARK} observation source`,
        source: `${MARK} synthetic tool source`,
      },
      {
        op: "fact.set",
        key: "fact.confirmed",
        value: `${MARK} confirmed`,
        certainty: "confirmed",
        inputId: "U-BASE",
      },
      {
        op: "fact.set",
        key: "fact.observed",
        value: `${MARK} observed`,
        certainty: "observed",
        inputId: "O-BASE",
      },
      {
        op: "fact.set",
        key: "fact.proposed",
        value: `${MARK} proposed`,
        certainty: "proposed",
        inputId: null,
      },
      {
        op: "question.add",
        id: "Q-OPEN",
        text: `${MARK} can the synthetic node finish?`,
        inputId: "U-BASE",
      },
      { op: "node.add", id: "A-NODE", title: `${MARK} acceptance gate` },
      {
        op: "node.add",
        id: "Q-NODE",
        title: `${MARK} question gate`,
        acceptance: `${MARK} linked question is answered`,
        evidence: `${MARK} pre-recorded synthetic evidence`,
        questionIds: ["Q-OPEN"],
      },
      { op: "node.add", id: "W-ROOT", title: `${MARK} weight root` },
      {
        op: "node.add",
        id: "W-LEAF",
        parentId: "W-ROOT",
        title: `${MARK} pending weighted done leaf`,
        state: "done",
        acceptance: `${MARK} weighted leaf accepted`,
        evidence: `${MARK} weighted leaf evidence`,
      },
      { op: "node.add", id: "C-ROOT", title: `${MARK} cancellation root` },
      {
        op: "node.add",
        id: "C-LIVE",
        parentId: "C-ROOT",
        title: `${MARK} included leaf`,
        state: "done",
        acceptance: `${MARK} included leaf accepted`,
        evidence: `${MARK} included leaf evidence`,
      },
      {
        op: "node.add",
        id: "C-OFF",
        parentId: "C-ROOT",
        title: `${MARK} cancelled leaf`,
        state: "cancelled",
      },
      { op: "node.add", id: "E-ROOT", title: `${MARK} empty root` },
      {
        op: "node.add",
        id: "E-OFF",
        parentId: "E-ROOT",
        title: `${MARK} only cancelled leaf`,
        state: "cancelled",
      },
      {
        op: "node.add",
        id: "X-ROOT",
        title: `${MARK} cancelled ancestor`,
        state: "cancelled",
      },
      {
        op: "node.add",
        id: "X-LEAF",
        parentId: "X-ROOT",
        title: `${MARK} noncancelled descendant`,
        acceptance: `${MARK} conflict fixture acceptance`,
      },
    ]).revision;
    assert.equal(revision, 2);

    revision = apply("propose-synthetic-points", revision, [
      {
        op: "workload.propose",
        id: "WP-PENDING",
        nodeId: "W-LEAF",
        points: 2,
        rationale: `${MARK} relative two-point fixture, not time`,
      },
      {
        op: "workload.propose",
        id: "WP-LIVE",
        nodeId: "C-LIVE",
        points: 3,
        rationale: `${MARK} relative three-point fixture, not time`,
      },
    ]).revision;
    assert.equal(revision, 3);

    revision = apply("confirm-only-cancellation-scope-points", revision, [
      {
        op: "input.add",
        id: "U-C-LIVE",
        kind: "user",
        text: `${MARK} explicitly confirm WP-LIVE at 3 points`,
        source: `${MARK} synthetic workload confirmation`,
      },
      { op: "workload.confirm", id: "WP-LIVE", inputId: "U-C-LIVE" },
    ]).revision;
    assert.equal(revision, 4);

    assert.deepEqual(ok("read-user-source", ["input", "--project", project, "--id", "U-BASE"]), {
      id: "U-BASE",
      kind: "user",
      text: `${MARK} user source`,
      source: `${MARK} synthetic conversation source`,
    });
    assert.deepEqual(ok("read-observation-source", ["input", "--project", project, "--id", "O-BASE"]), {
      id: "O-BASE",
      kind: "observation",
      text: `${MARK} observation source`,
      source: `${MARK} synthetic tool source`,
    });
    const brief = ok("read-exact-positive-facts", ["brief", "--project", project, "--limit", "50"]);
    assert.equal(brief.truncated, false);
    assert.deepEqual(brief.facts, [
      { key: "fact.confirmed", value: `${MARK} confirmed`, certainty: "confirmed", inputId: "U-BASE" },
      { key: "fact.observed", value: `${MARK} observed`, certainty: "observed", inputId: "O-BASE" },
      { key: "fact.proposed", value: `${MARK} proposed`, certainty: "proposed", inputId: null },
    ]);
  });

  await t.test("acceptance gates reject both transitions and legal acceptance/evidence controls succeed", () => {
    rejectAtomically(
      "acceptance-reject-in-progress",
      revision,
      [{ op: "node.update", id: "A-NODE", patch: { state: "in_progress" } }],
      "INVALID_STATE",
    );
    rejectAtomically(
      "acceptance-reject-done",
      revision,
      [
        {
          op: "node.update",
          id: "A-NODE",
          patch: { state: "done", evidence: `${MARK} evidence cannot replace acceptance` },
        },
      ],
      "INVALID_STATE",
    );
    revision = apply("acceptance-positive-in-progress", revision, [
      {
        op: "node.update",
        id: "A-NODE",
        patch: { state: "in_progress", acceptance: `${MARK} explicit acceptance control` },
      },
    ]).revision;
    assert.equal(revision, 5);
    revision = apply("acceptance-positive-done", revision, [
      {
        op: "node.update",
        id: "A-NODE",
        patch: { state: "done", evidence: `${MARK} explicit evidence control` },
      },
    ]).revision;
    assert.equal(revision, 6);
    const node = ok("verify-acceptance-positive-control", ["tree", "--project", project, "--root", "A-NODE"])[0];
    assert.equal(node.state, "done");
    assert.equal(node.acceptance, `${MARK} explicit acceptance control`);
    assert.equal(node.evidence, `${MARK} explicit evidence control`);
  });

  await t.test("unanswered linked question rejects done and a synthetic user answer permits it", () => {
    rejectAtomically(
      "question-reject-done",
      revision,
      [{ op: "node.update", id: "Q-NODE", patch: { state: "done" } }],
      "INVALID_STATE",
    );
    revision = apply("question-answer-and-complete-control", revision, [
      {
        op: "input.add",
        id: "U-Q-ANSWER",
        kind: "user",
        text: `${MARK} explicitly answer Q-OPEN`,
        source: `${MARK} synthetic answer source`,
      },
      {
        op: "question.answer",
        id: "Q-OPEN",
        answerInputId: "U-Q-ANSWER",
        decision: `${MARK} permit completion in this fixture`,
      },
      { op: "node.update", id: "Q-NODE", patch: { state: "done" } },
    ]).revision;
    assert.equal(revision, 7);
    assert.equal(ok("verify-question-queue-empty", ["next", "--project", project]), null);
    const completed = ok("verify-question-node-complete", ["tree", "--project", project, "--root", "Q-NODE"])[0];
    assert.equal(completed.state, "done");
    const history = ok("verify-question-history-changes", [
      "history", "--project", project, "--after", "6", "--limit", "1",
    ]);
    assert.deepEqual(history[0].changes, [
      {
        op: "input.add",
        id: "U-Q-ANSWER",
        kind: "user",
        text: `${MARK} explicitly answer Q-OPEN`,
        source: `${MARK} synthetic answer source`,
      },
      {
        op: "question.answer",
        id: "Q-OPEN",
        answerInputId: "U-Q-ANSWER",
        decision: `${MARK} permit completion in this fixture`,
      },
      { op: "node.update", id: "Q-NODE", patch: { state: "done" } },
    ]);
  });

  await t.test("fact provenance, mid-batch failure, and stale revision preserve full state and audit", () => {
    rejectAtomically(
      "fact-reject-confirmed-observation",
      revision,
      [
        {
          op: "fact.set",
          key: "fact.bad.confirmed",
          value: `${MARK} invalid confirmed source`,
          certainty: "confirmed",
          inputId: "O-BASE",
        },
      ],
      "INVALID_STATE",
    );
    rejectAtomically(
      "fact-reject-observed-user",
      revision,
      [
        {
          op: "fact.set",
          key: "fact.bad.observed",
          value: `${MARK} invalid observed source`,
          certainty: "observed",
          inputId: "U-BASE",
        },
      ],
      "INVALID_STATE",
    );
    rejectAtomically(
      "mid-batch-reject-after-valid-first-operation",
      revision,
      [
        {
          op: "input.add",
          id: "U-MID-ROLLBACK",
          kind: "user",
          text: `${MARK} this successful first operation must roll back`,
          source: `${MARK} synthetic rollback source`,
        },
        {
          op: "fact.set",
          key: "fact.mid.rollback",
          value: `${MARK} invalid observation after insert`,
          certainty: "observed",
          inputId: "U-MID-ROLLBACK",
        },
      ],
      "INVALID_STATE",
    );
    rejected("verify-mid-batch-input-absent", ["input", "--project", project, "--id", "U-MID-ROLLBACK"], "NOT_FOUND");
    rejectAtomically(
      "stale-revision-reject",
      revision - 1,
      [
        {
          op: "input.add",
          id: "U-STALE-INDEPENDENT",
          kind: "user",
          text: `${MARK} stale write must not persist`,
          source: `${MARK} synthetic stale source`,
        },
      ],
      "STALE_REVISION",
    );
    rejected("verify-stale-input-absent", ["input", "--project", project, "--id", "U-STALE-INDEPENDENT"], "NOT_FOUND");
  });

  await t.test("progress asserts every total, known total, and diagnostic ID before and after confirmation", () => {
    const expectedBase = { projectId, revision };
    assert.deepEqual(ok("progress-unconfirmed-proposal", ["progress", "--project", project, "--root", "W-ROOT"]), {
      ...expectedBase,
      rootId: "W-ROOT",
      status: "missing_weights",
      totalPoints: null,
      completedPoints: null,
      percentage: null,
      knownTotalPoints: 0,
      knownCompletedPoints: 0,
      includedLeafIds: ["W-LEAF"],
      cancelledLeafIds: [],
      missingWeightIds: ["W-LEAF"],
      scopeConflictIds: [],
    });
    const pending = ok("workload-unconfirmed-proposal", ["workload", "--project", project, "--id", "W-LEAF"]);
    assert.equal(pending.proposal.id, "WP-PENDING");
    assert.equal(pending.proposal.state, "proposed");
    assert.equal(pending.confirmed, null);
    assert.equal(pending.effectivePoints, null);

    revision = apply("confirm-pending-synthetic-points", revision, [
      {
        op: "input.add",
        id: "U-W-PENDING",
        kind: "user",
        text: `${MARK} explicitly confirm WP-PENDING at 2 points`,
        source: `${MARK} synthetic pending points confirmation`,
      },
      { op: "workload.confirm", id: "WP-PENDING", inputId: "U-W-PENDING" },
    ]).revision;
    assert.equal(revision, 8);

    assert.deepEqual(ok("progress-ready-after-confirmation", ["progress", "--project", project, "--root", "W-ROOT"]), {
      projectId,
      revision,
      rootId: "W-ROOT",
      status: "ready",
      totalPoints: 2,
      completedPoints: 2,
      percentage: 100,
      knownTotalPoints: 2,
      knownCompletedPoints: 2,
      includedLeafIds: ["W-LEAF"],
      cancelledLeafIds: [],
      missingWeightIds: [],
      scopeConflictIds: [],
    });
    assert.deepEqual(ok("progress-cancelled-exclusion", ["progress", "--project", project, "--root", "C-ROOT"]), {
      projectId,
      revision,
      rootId: "C-ROOT",
      status: "ready",
      totalPoints: 3,
      completedPoints: 3,
      percentage: 100,
      knownTotalPoints: 3,
      knownCompletedPoints: 3,
      includedLeafIds: ["C-LIVE"],
      cancelledLeafIds: ["C-OFF"],
      missingWeightIds: [],
      scopeConflictIds: [],
    });
    assert.deepEqual(ok("progress-empty-cancelled-only", ["progress", "--project", project, "--root", "E-ROOT"]), {
      projectId,
      revision,
      rootId: "E-ROOT",
      status: "empty",
      totalPoints: 0,
      completedPoints: 0,
      percentage: null,
      knownTotalPoints: 0,
      knownCompletedPoints: 0,
      includedLeafIds: [],
      cancelledLeafIds: ["E-OFF"],
      missingWeightIds: [],
      scopeConflictIds: [],
    });
    assert.deepEqual(ok("progress-cancelled-ancestor-conflict", ["progress", "--project", project, "--root", "X-ROOT"]), {
      projectId,
      revision,
      rootId: "X-ROOT",
      status: "scope_conflict",
      totalPoints: null,
      completedPoints: null,
      percentage: null,
      knownTotalPoints: 0,
      knownCompletedPoints: 0,
      includedLeafIds: [],
      cancelledLeafIds: [],
      missingWeightIds: [],
      scopeConflictIds: ["X-LEAF"],
    });
  });

  await t.test("clean original journey dynamically rejects unsafe configurations without side effects", () => {
    const probes = [];
    {
      const path = fixture("both absent");
      probes.push({
        label: "both-absent",
        fixture: path,
        set: {},
        watch: [resolve(process.cwd())],
        branchClaim: "first missing variable only",
      });
    }
    {
      const path = fixture("bundle absent");
      probes.push({
        label: "bundle-absent",
        fixture: path,
        set: { PM_JOURNEY_ROOT: join(path, "fresh root") },
        branchClaim: "PM_SKILL_BUNDLE missing",
      });
    }
    {
      const path = fixture("root absent");
      probes.push({
        label: "root-absent",
        fixture: path,
        set: { PM_SKILL_BUNDLE: bundle },
        watch: [resolve(process.cwd())],
        branchClaim: "PM_JOURNEY_ROOT missing",
      });
    }
    {
      const path = fixture("relative bundle");
      const fake = join(path, "bundle");
      fakeBundle(fake);
      probes.push({
        label: "relative-bundle",
        fixture: path,
        set: { PM_SKILL_BUNDLE: relative(process.cwd(), fake), PM_JOURNEY_ROOT: join(path, "fresh root") },
        branchClaim: "relative bundle path",
      });
    }
    {
      const path = fixture("relative root");
      probes.push({
        label: "relative-root",
        fixture: path,
        set: { PM_SKILL_BUNDLE: bundle, PM_JOURNEY_ROOT: relative(process.cwd(), join(path, "fresh root")) },
        branchClaim: "relative journey root",
      });
    }
    {
      const path = fixture("unnormalized bundle");
      const fake = join(path, "bundle");
      fakeBundle(fake);
      probes.push({
        label: "unnormalized-bundle",
        fixture: path,
        set: { PM_SKILL_BUNDLE: `${path}${sep}.${sep}bundle`, PM_JOURNEY_ROOT: join(path, "fresh root") },
        branchClaim: "unnormalized bundle path",
      });
    }
    {
      const path = fixture("unnormalized root");
      mkdirSync(join(path, "segment"));
      probes.push({
        label: "unnormalized-root",
        fixture: path,
        set: { PM_SKILL_BUNDLE: bundle, PM_JOURNEY_ROOT: `${join(path, "segment")}${sep}..${sep}fresh root` },
        branchClaim: "unnormalized journey root",
      });
    }
    {
      const path = fixture("missing bundle path");
      probes.push({
        label: "missing-bundle-path",
        fixture: path,
        set: { PM_SKILL_BUNDLE: join(path, "missing"), PM_JOURNEY_ROOT: join(path, "fresh root") },
        branchClaim: "missing bundle directory",
      });
    }
    {
      const path = fixture("bundle missing cli");
      const fake = join(path, "bundle");
      fakeBundle(fake, false);
      probes.push({
        label: "bundle-missing-cli",
        fixture: path,
        set: { PM_SKILL_BUNDLE: fake, PM_JOURNEY_ROOT: join(path, "fresh root") },
        branchClaim: "bundle without CLI",
      });
    }
    {
      const path = fixture("existing root");
      const existing = join(path, "existing root");
      mkdirSync(existing);
      writeFileSync(join(existing, "SENTINEL.txt"), `${MARK}\n`, { flag: "wx" });
      probes.push({
        label: "existing-root",
        fixture: path,
        set: { PM_SKILL_BUNDLE: bundle, PM_JOURNEY_ROOT: existing },
        branchClaim: "existing-root branch",
      });
    }
    {
      const path = fixture("root equals bundle precedence");
      const fake = join(path, "bundle");
      fakeBundle(fake);
      probes.push({
        label: "root-equals-bundle",
        fixture: path,
        set: { PM_SKILL_BUNDLE: fake, PM_JOURNEY_ROOT: fake },
        branchClaim: "rejection observed; existing-root precedence means equality branch is not isolated",
      });
    }
    {
      const path = fixture("root equals cwd precedence");
      probes.push({
        label: "root-equals-cwd",
        fixture: path,
        set: { PM_SKILL_BUNDLE: bundle, PM_JOURNEY_ROOT: resolve(process.cwd()) },
        watch: [resolve(process.cwd())],
        branchClaim: "rejection observed; existing-root precedence means cwd-overlap branch is not isolated",
      });
    }
    {
      const path = fixture("root inside bundle");
      const fake = join(path, "bundle");
      fakeBundle(fake);
      probes.push({
        label: "fresh-root-inside-bundle",
        fixture: path,
        set: { PM_SKILL_BUNDLE: fake, PM_JOURNEY_ROOT: join(fake, "fresh root") },
        branchClaim: "fresh root inside bundle overlap",
      });
    }
    {
      const path = fixture("bundle inside root");
      const futureRoot = join(path, "fresh root");
      const fake = join(futureRoot, "bundle");
      mkdirSync(futureRoot);
      fakeBundle(fake);
      probes.push({
        label: "bundle-inside-root-precedence",
        fixture: path,
        set: { PM_SKILL_BUNDLE: fake, PM_JOURNEY_ROOT: futureRoot },
        branchClaim: "rejection observed; existing-root precedence means reverse overlap is not isolated",
      });
    }

    assert.equal(probes.length, 14);
    for (const probe of probes) configProbe(probe);
  });
});
